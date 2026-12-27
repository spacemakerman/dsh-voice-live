'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { parseWhisperModel, WhisperSttSession } = require('../providers/stt/faster-whisper.js');
const {
  AutoSttSession,
  getGeminiCooldown,
  resetGeminiCooldown,
} = require('../providers/stt/auto-failover.js');

test.beforeEach(() => {
  resetGeminiCooldown();
});

class FakeProc extends EventEmitter {
  constructor() {
    super();
    this.stdin = new EventEmitter();
    this.stdin.destroyed = false;
    this.stdin.written = [];
    this.stdin.write = (data) => {
      this.stdin.written.push(JSON.parse(String(data).trim()));
      return true;
    };
    this.stdout = new EventEmitter();
    this.stdout.setEncoding = () => {};
    this.stderr = new EventEmitter();
    this.stderr.setEncoding = () => {};
    this.killed = null;
  }
  kill(sig) {
    this.killed = sig || 'SIGKILL';
  }
}

test('parseWhisperModel strips faster-whisper prefix and handles auto', () => {
  assert.equal(parseWhisperModel('faster-whisper:small'), 'small');
  assert.equal(parseWhisperModel('faster-whisper:large-v3'), 'large-v3');
  assert.equal(parseWhisperModel('auto'), 'large-v3');
  assert.equal(parseWhisperModel(''), 'large-v3');
});

test('WhisperSttSession buffers audio until ready and emits committed text', () => {
  const proc = new FakeProc();
  const events = [];
  const s = new WhisperSttSession({
    spawnFn: () => proc,
    opts: { whisperModel: 'small', languageCode: 'ru', workerPath: __filename },
    handlers: {
      onStarted: (info) => events.push(['started', info]),
      onCommitted: (text) => events.push(['committed', text]),
    },
  });
  s.start();
  s.feedAudio(Buffer.from([1, 2, 3, 4]));
  assert.equal(proc.stdin.written.length, 0);

  proc.stdout.emit('data', JSON.stringify({ type: 'ready', model: 'small', device: 'cuda', compute_type: 'int8_float16' }) + '\n');
  assert.equal(events[0][0], 'started');
  assert.equal(proc.stdin.written.length, 1);
  assert.equal(proc.stdin.written[0].type, 'audio');

  proc.stdout.emit('data', JSON.stringify({ type: 'committed', text: 'Привет мир' }) + '\n');
  assert.deepEqual(events[1], ['committed', 'Привет мир']);
  s.stop();
  assert.equal(proc.stdin.written[1].type, 'stop');
});

test('AutoSttSession fails over from Gemini to Faster-Whisper on fatal error and replays audio', () => {
  const events = [];
  const replayed = [];
  let primaryHandlers = null;
  let primaryAborted = false;

  const auto = new AutoSttSession({
    apiKey: 'fake-key',
    opts: { whisperModel: 'large-v3', startTimeoutMs: 5000 },
    handlers: {
      onBackend: (b, m, fb) => events.push(['backend', b, m, fb]),
      onFallback: (from, to, model) => events.push(['fallback', from, to, model]),
      onStarted: (info) => events.push(['started', info]),
      onCommitted: (text) => events.push(['committed', text]),
      onError: (code, msg) => events.push(['error', code, msg]),
    },
    primaryFactory: ({ handlers }) => {
      primaryHandlers = handlers;
      return {
        start() {},
        feedAudio() {},
        commit() {},
        stop() {},
        abort() { primaryAborted = true; },
      };
    },
    fallbackFactory: ({ handlers }) => ({
      start() { handlers.onStarted({ model: 'large-v3', device: 'cuda' }); },
      feedAudio(buf) { replayed.push(buf); },
      commit() {},
      stop() {},
      abort() {},
    }),
  });

  auto.start();
  auto.feedAudio(Buffer.from([10, 20]));
  assert.deepEqual(events[0], ['backend', 'gemini', 'gemini-transcribe-live-1', false]);

  primaryHandlers.onError('stt_proto', 'Gemini overloaded');
  assert.equal(primaryAborted, true);
  assert.equal(replayed.length, 1);
  assert.ok(events.some((e) => e[0] === 'fallback' && e[1] === 'gemini' && e[2] === 'faster-whisper'));
  assert.ok(events.some((e) => e[0] === 'backend' && e[1] === 'whisper' && e[3] === true));
  assert.ok(events.some((e) => e[0] === 'started' && e[1].fallback === true));
});

test('AutoSttSession fails over after repeated Gemini net errors', () => {
  const events = [];
  let primaryHandlers = null;
  const auto = new AutoSttSession({
    apiKey: 'fake-key',
    opts: { whisperModel: 'small', netErrorThreshold: 2, startTimeoutMs: 5000 },
    handlers: {
      onFallback: (from, to, model) => events.push(['fallback', from, to, model]),
      onError: (code) => events.push(['error', code]),
    },
    primaryFactory: ({ handlers }) => {
      primaryHandlers = handlers;
      return { start() {}, feedAudio() {}, commit() {}, stop() {}, abort() {} };
    },
    fallbackFactory: () => ({ start() {}, feedAudio() {}, commit() {}, stop() {}, abort() {} }),
  });

  auto.start();
  primaryHandlers.onError('stt_net', 'first blip');
  assert.deepEqual(events, [['error', 'stt_net']]);
  primaryHandlers.onError('stt_net', 'second blip');
  assert.deepEqual(events[1], ['fallback', 'gemini', 'faster-whisper', 'small']);
});

test('AutoSttSession fails over immediately when Gemini API key is missing', () => {
  const events = [];
  const auto = new AutoSttSession({
    apiKey: '',
    opts: { whisperModel: 'large-v3' },
    handlers: {
      onFallback: (from, to, model) => events.push(['fallback', from, to, model]),
      onStarted: (info) => events.push(['started', info]),
    },
    fallbackFactory: ({ handlers }) => ({
      start() { handlers.onStarted({ model: 'large-v3' }); },
      feedAudio() {}, commit() {}, stop() {}, abort() {},
    }),
  });
  auto.start();
  assert.deepEqual(events[0], ['fallback', 'gemini', 'faster-whisper', 'large-v3']);
  assert.equal(events[1][1].backend, 'whisper');
});

test('AutoSttSession fails over immediately on Gemini 1011 high demand and skips Gemini during cooldown', () => {
  const events = [];
  let primaryHandlers = null;
  let primaryCalls = 0;

  const first = new AutoSttSession({
    apiKey: 'fake-key',
    opts: { whisperModel: 'large-v3', netErrorThreshold: 2, startTimeoutMs: 5000 },
    handlers: {
      onFallback: (from, to, model, reason) => events.push(['fallback', from, to, model, reason]),
      onBackend: (b, m, fb) => events.push(['backend', b, m, fb]),
      onError: (code, msg) => events.push(['error', code, msg]),
    },
    primaryFactory: ({ handlers }) => {
      primaryCalls += 1;
      primaryHandlers = handlers;
      return { start() {}, feedAudio() {}, commit() {}, stop() {}, abort() {} };
    },
    fallbackFactory: () => ({ start() {}, feedAudio() {}, commit() {}, stop() {}, abort() {} }),
  });

  first.start();
  assert.equal(primaryCalls, 1);
  primaryHandlers.onError('stt_net', 'STT socket closed unexpectedly (1011: This model is currently experiencing high demand.)');
  assert.ok(events.some((e) => e[0] === 'fallback' && e[2] === 'faster-whisper'));
  assert.ok(!events.some((e) => e[0] === 'error'), 'must not surface red stt_net error before failover');
  assert.ok(getGeminiCooldown(), 'Gemini cooldown must be armed after 1011 high demand');

  // Next session during cooldown must skip Gemini completely and start Whisper immediately.
  const events2 = [];
  const second = new AutoSttSession({
    apiKey: 'fake-key',
    opts: { whisperModel: 'large-v3', startTimeoutMs: 5000 },
    handlers: {
      onFallback: (from, to, model) => events2.push(['fallback', from, to, model]),
      onBackend: (b, m, fb) => events2.push(['backend', b, m, fb]),
    },
    primaryFactory: () => {
      primaryCalls += 1;
      throw new Error('must not connect to Gemini during cooldown');
    },
    fallbackFactory: () => ({ start() {}, feedAudio() {}, commit() {}, stop() {}, abort() {} }),
  });

  second.start();
  assert.equal(primaryCalls, 1, 'Gemini must be skipped during cooldown');
  assert.equal(events2[0][0], 'fallback');
  assert.equal(events2[1][1], 'whisper');
});

test('whisper_stt.is_hallucination catches DimaTorzok variants and preserves normal speech', (t) => {
  const { execFileSync } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const workerDir = path.resolve(__dirname, '../providers/stt');
  const candidates = [
    path.join(os.homedir(), '.dsh', 'whisper-venv', 'Scripts', 'python.exe'),
    path.join(os.homedir(), '.dsh', 'whisper-venv', 'bin', 'python'),
    'python3',
    'python',
  ];
  const py = candidates.find((c) => {
    if (c.includes(path.sep)) return fs.existsSync(c);
    try {
      execFileSync(c, ['-c', 'print(1)'], { stdio: 'ignore', timeout: 3000 });
      return true;
    } catch (_) {
      return false;
    }
  });
  if (!py) {
    t.skip('python unavailable');
    return;
  }
  const script = [
    'import sys, json',
    `sys.path.insert(0, ${JSON.stringify(workerDir)})`,
    'from whisper_stt import is_hallucination',
    'samples = [',
    '  "Субтитры создавал DimaTorzok",',
    '  "Субтитры подготовил Иван",',
    '  "Редактор субтитров А.Семкин",',
    '  "Спасибо за просмотр!",',
    '  "Подписывайтесь на канал",',
    '  "Привет, проверь тесты",',
    '  "Да ты услышала не то",',
    '  "Расскажи про субтитры в видео"',
    ']',
    'print(json.dumps([bool(is_hallucination(s)) for s in samples]))',
  ].join('\n');
  const out = execFileSync(py, ['-c', script], { encoding: 'utf8', timeout: 5000 }).trim();
  assert.deepEqual(JSON.parse(out), [true, true, true, true, true, false, false, false]);
});
