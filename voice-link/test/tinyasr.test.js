'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { isTinyAsrModel, parseTinyAsrModel } = require('../../packages/shared/catalog.js');
const { findTinyAsrAssets, TinyAsrSttSession } = require('../providers/stt/tinyasr.js');
const { joinWords, resolveSessionLanguage, pcm16ToFloat32 } = require('../providers/stt/tinyasr-worker.js');
const { findTinyAsrStatus } = require('../../packages/orchestrator/src/stt/local-status.js');

class FakeWorker extends EventEmitter {
  constructor(workerPath, options) {
    super();
    this.workerPath = workerPath;
    this.options = options;
    this.messages = [];
    this.terminated = false;
  }
  postMessage(msg) {
    this.messages.push(msg);
  }
  terminate() {
    this.terminated = true;
    return Promise.resolve(0);
  }
}

test('isTinyAsrModel and parseTinyAsrModel handle tinyasr prefixes', () => {
  assert.equal(isTinyAsrModel('tinyasr:en-ru-uk'), true);
  assert.equal(isTinyAsrModel('TINYASR:en-ru-uk'), true);
  assert.equal(isTinyAsrModel('faster-whisper:large-v3'), false);
  assert.equal(isTinyAsrModel('auto'), false);
  assert.equal(parseTinyAsrModel('tinyasr:en-ru-uk'), 'en-ru-uk');
  assert.equal(parseTinyAsrModel('tinyasr:'), 'en-ru-uk');
  assert.equal(parseTinyAsrModel('auto'), 'en-ru-uk');
});

test('joinWords, resolveSessionLanguage, and pcm16ToFloat32 work cleanly', () => {
  assert.equal(joinWords([{ text: 'Привет,' }, { text: 'мир!' }]), 'Привет, мир!');
  assert.equal(joinWords([{ text: 'Первая' }, { text: '\n', join: true }, { text: 'Вторая' }]), 'Первая\nВторая');
  assert.equal(resolveSessionLanguage(['en', 'ru', 'uk'], 'ru-RU'), 'ru');
  assert.equal(resolveSessionLanguage(['en', 'ru', 'uk'], 'EN'), 'en');
  assert.equal(resolveSessionLanguage(['en', 'ru', 'uk'], 'de'), 'ru');
  assert.equal(resolveSessionLanguage(['en', 'uk'], 'de'), 'en');

  const sample = Buffer.alloc(3);
  sample.writeInt16LE(16384, 0);
  sample[2] = 0x00;
  const r1 = pcm16ToFloat32(sample, null);
  assert.equal(r1.floats.length, 1);
  assert.ok(Math.abs(r1.floats[0] - 0.5) < 0.001);
  assert.equal(r1.nextCarry.length, 1);
  const r2 = pcm16ToFloat32(Buffer.from([0xC0]), r1.nextCarry);
  assert.equal(r2.floats.length, 1);
  assert.ok(Math.abs(r2.floats[0] - (-0.5)) < 0.001);
  assert.equal(r2.nextCarry, null);
});

test('TinyAsrSttSession buffers audio until ready and emits partial/committed/stopped', () => {
  let fake = null;
  const events = [];
  const s = new TinyAsrSttSession({
    workerFactory: (p, opts) => {
      fake = new FakeWorker(p, opts);
      return fake;
    },
    opts: {
      tinyAsrModel: 'en-ru-uk',
      languageCode: 'ru-RU',
      assets: {
        ok: true,
        dir: 'C:/fake',
        modelName: 'en-ru-uk',
        wasmPath: 'C:/fake/tinyasr-relaxed.wasm',
        wasmVariant: 'relaxed',
        vadPath: 'C:/fake/silero_vad.onnx.gz',
        modelPath: 'C:/fake/en-ru-uk.tzf.gz',
        missing: [],
      },
    },
    handlers: {
      onStarted: (info) => events.push(['started', info]),
      onPartial: (text) => events.push(['partial', text]),
      onCommitted: (text) => events.push(['committed', text]),
      onError: (code, msg) => events.push(['error', code, msg]),
      onStopped: () => events.push(['stopped']),
    },
  });

  s.start();
  assert.ok(fake);
  s.feedAudio(Buffer.from([1, 2, 3, 4]));
  assert.equal(fake.messages.length, 0);

  fake.emit('message', { type: 'ready', backend: 'tinyasr', model: 'tinyasr:en-ru-uk', wasmVariant: 'relaxed', language: 'ru' });
  assert.equal(events[0][0], 'started');
  assert.equal(events[0][1].backend, 'tinyasr');
  assert.equal(events[0][1].language, 'ru');
  assert.equal(fake.messages.length, 1);
  assert.equal(fake.messages[0].type, 'audio');

  fake.emit('message', { type: 'partial', text: 'привет' });
  fake.emit('message', { type: 'committed', text: 'Привет.' });
  assert.deepEqual(events[1], ['partial', 'привет']);
  assert.deepEqual(events[2], ['committed', 'Привет.']);

  s.stop();
  assert.equal(fake.messages[1].type, 'stop');
  fake.emit('message', { type: 'stopped' });
  assert.deepEqual(events[3], ['stopped']);
});

test('TinyAsrSttSession fails cleanly when assets are missing', () => {
  const events = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tinyasr-empty-'));
  try {
    const s = new TinyAsrSttSession({
      opts: { tinyAsrDir: tmpDir, tinyAsrModel: 'en-ru-uk' },
      handlers: {
        onError: (code, msg) => events.push(['error', code, msg]),
        onStopped: () => events.push(['stopped']),
      },
    });
    s.start();
    assert.equal(events[0][0], 'error');
    assert.equal(events[0][1], 'stt_proto');
    assert.match(events[0][2], /missing/i);
    assert.equal(events[1][0], 'stopped');
    assert.equal(findTinyAsrStatus(tmpDir).installed, false);
    assert.equal(findTinyAsrStatus(tmpDir).models['en-ru-uk'].installed, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TinyAsrSttSession runs real worker against ~/.dsh/tinyasr when installed', async (t) => {
  const assets = findTinyAsrAssets(undefined, 'en-ru-uk');
  if (!assets.ok) {
    t.skip('tinyasr assets not installed locally');
    return;
  }
  const status = findTinyAsrStatus();
  assert.equal(status.installed, true);
  assert.equal(status.models['en-ru-uk'].installed, true);

  await new Promise((resolve, reject) => {
    let startedInfo = null;
    const s = new TinyAsrSttSession({
      opts: { tinyAsrModel: 'en-ru-uk', languageCode: 'ru' },
      handlers: {
        onStarted: (info) => {
          startedInfo = info;
          s.feedAudio(Buffer.alloc(16000 * 2)); // 1s silence
          s.stop();
        },
        onError: (code, msg) => reject(new Error(`${code}: ${msg}`)),
        onStopped: () => {
          try {
            assert.ok(startedInfo);
            assert.equal(startedInfo.backend, 'tinyasr');
            assert.equal(startedInfo.language, 'ru');
            resolve();
          } catch (err) {
            reject(err);
          }
        },
      },
    });
    s.start();
  });
});
