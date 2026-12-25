'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { parseWhisperModel, WhisperSttSession } = require('../providers/stt/faster-whisper.js');
const { AutoSttSession } = require('../providers/stt/auto-failover.js');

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
