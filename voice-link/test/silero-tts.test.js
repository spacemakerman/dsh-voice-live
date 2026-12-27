'use strict';

/** Offline unit tests for local Silero TTS adapter and warm daemon pool. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { TtsUtterance } = require('../providers/tts/registry.js');
const {
  resolveSileroSpeaker,
  parseSileroModelId,
  shutdownSileroDaemons,
  synthesizeSilero,
} = require('../providers/tts/silero-tts.js');
const {
  isSileroModel,
  ttsProviderOf,
  normalizeTtsModel,
  pickFallbackVoice,
} = require('../../packages/shared/catalog.js');

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeFakeSileroSpawn(responder) {
  let spawnCount = 0;
  const requests = [];
  const spawnFn = () => {
    spawnCount += 1;
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    let buf = '';
    proc.stdin = {
      destroyed: false,
      write(chunk) {
        buf += String(chunk);
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.type === 'stop') {
            setImmediate(() => proc.emit('close', 0));
            continue;
          }
          requests.push(msg);
          setImmediate(() => {
            const reply = responder(msg, requests.length);
            if (reply.error) {
              proc.stdout.emit('data', Buffer.from(JSON.stringify({
                id: msg.id,
                type: 'error',
                code: reply.code || 'tts_proto',
                error: reply.error,
              }) + '\n'));
            } else {
              const data = Buffer.from(reply.wav || `RIFF${msg.speaker}:${msg.text}`);
              proc.stdout.emit('data', Buffer.from(JSON.stringify({
                id: msg.id,
                type: 'done',
                b64: data.toString('base64'),
                bytes: data.length,
                synthMs: 42,
              }) + '\n'));
            }
          });
        }
      },
      end() { this.destroyed = true; },
    };
    proc.kill = () => { proc.killed = true; };
    setImmediate(() => {
      proc.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'ready',
        device: 'cpu',
        model: 'v4_ru',
        speakers: ['aidar', 'baya', 'kseniya', 'xenia', 'eugene'],
      }) + '\n'));
    });
    return proc;
  };
  return { spawnFn, requests, getSpawnCount: () => spawnCount };
}

test('catalog helpers recognize silero:* models and speakers', () => {
  assert.equal(isSileroModel('silero:v4_ru'), true);
  assert.equal(isSileroModel('edge:default'), false);
  assert.equal(ttsProviderOf('silero:v4_ru'), 'silero');
  assert.equal(normalizeTtsModel('silero:v4_ru'), 'silero:v4_ru');
  assert.equal(parseSileroModelId('silero:v5_ru'), 'v5_ru');
  assert.equal(pickFallbackVoice('silero', 'ru', 'female'), 'xenia');
  assert.equal(pickFallbackVoice('silero', 'ru', 'male'), 'aidar');
  assert.equal(resolveSileroSpeaker('Kore', 'ru', 'female'), 'xenia');
  assert.equal(resolveSileroSpeaker('kseniya', 'ru', 'male'), 'kseniya');
});

test('SileroDaemon reuses one warm Python process and streams long replies by sentence', async () => {
  const fake = makeFakeSileroSpawn((msg) => ({ wav: `RIFF(${msg.speaker}:${msg.text})` }));
  try {
    const events1 = [];
    await synthesizeSilero({
      text: 'Привет! Всё работает локально.',
      opts: {
        spawnFn: fake.spawnFn,
        pythonPath: 'fake-py',
        sileroScriptPath: 'silero-test-1.py',
        voiceName: 'baya',
      },
      log: () => {},
      isCanceled: () => false,
      beginRequest: () => null,
      emitEmptyDone: () => events1.push(['empty']),
      emitAudioDone: (b64, mime) => events1.push(['done', Buffer.from(b64, 'base64').toString('utf8'), mime]),
      emitAudioChunk: (b64, mime, _s, stream) => events1.push(['chunk', Buffer.from(b64, 'base64').toString('utf8'), mime, stream]),
      finishAudioStream: (mime) => events1.push(['finish', mime]),
      emitError: (code, msg) => events1.push(['err', code, msg]),
    }, 'silero:v4_ru');

    assert.equal(fake.getSpawnCount(), 1);
    assert.deepEqual(events1, [['done', 'RIFF(baya:Привет! Всё работает локально.)', 'audio/wav']]);

    const events2 = [];
    const longText = 'Первое предложение достаточно длинное, чтобы включить потоковую разбивку локального ответа. Второе предложение тоже идёт отдельным фрагментом и звучит сразу следом.';
    await synthesizeSilero({
      text: longText,
      opts: {
        spawnFn: fake.spawnFn,
        pythonPath: 'fake-py',
        sileroScriptPath: 'silero-test-1.py',
        voiceName: 'kseniya',
        sileroSplitThreshold: 50,
      },
      log: () => {},
      isCanceled: () => false,
      beginRequest: () => null,
      emitEmptyDone: () => events2.push(['empty']),
      emitAudioDone: (b64, mime) => events2.push(['done', Buffer.from(b64, 'base64').toString('utf8'), mime]),
      emitAudioChunk: (b64, mime, _s, stream) => events2.push(['chunk', Buffer.from(b64, 'base64').toString('utf8'), mime, stream]),
      finishAudioStream: (mime) => events2.push(['finish', mime]),
      emitError: (code, msg) => events2.push(['err', code, msg]),
    }, 'silero:v4_ru');

    assert.equal(fake.getSpawnCount(), 1, 'same warm daemon reused');
    assert.equal(events2.filter((e) => e[0] === 'chunk' && e[3] === true && e[2] === 'audio/wav').length, 2);
    assert.equal(events2.at(-1)[0], 'finish');
  } finally {
    shutdownSileroDaemons();
  }
});

test('TtsUtterance tags Silero errors with provider=silero', async () => {
  const fake = makeFakeSileroSpawn(() => ({
    code: 'tts_auth',
    error: 'MISSING_SILERO: pip install --index-url https://download.pytorch.org/whl/cpu torch omegaconf',
  }));
  const errors = [];
  try {
    const utter = new TtsUtterance({
      id: 'sl-err',
      apiKey: '',
      text: 'Тест ошибки.',
      handlers: {
        onError: (code, msg, provider) => errors.push([code, msg, provider]),
      },
      opts: {
        modelId: 'silero:v4_ru',
        spawnFn: fake.spawnFn,
        pythonPath: 'fake-py',
        sileroScriptPath: 'silero-test-err.py',
      },
    });
    utter.speak();
    for (let i = 0; i < 12; i++) await flush();

    assert.equal(errors.length, 1);
    assert.equal(errors[0][2], 'silero');
    assert.match(errors[0][1], /MISSING_SILERO/);
  } finally {
    shutdownSileroDaemons();
  }
});
