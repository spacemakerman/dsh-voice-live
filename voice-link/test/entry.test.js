'use strict';

/**
 * entry.js — full offline lifecycle through the real stdio tunnel:
 * init → ready → attach → WS handshake → hello → listen.start →
 * mocked Gemini Live auth failure → stt.error(stt_auth) over the browser
 * socket → ping/pong → stop → stopped. No network, no API key required.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { run, defaultEnv } = require('../entry.js');
const { TunnelParser, encodeRecord } = require('../core/tunnel.js');
const { FrameDecoder, OP, buildClientRequest } = require('../core/wsio.js');
const { LIVE_WS_URL } = require('../providers/stt/gemini-live.js');
const {
  FakeWebSocket,
  FakeStdin,
  FakeStdout,
  makeMaskedFrame,
  TEXT,
} = require('./helpers.js');

const RFC_KEY = 'dGhlIHNhbXBsZSBub25jZQ==';
const TOKEN = 'tok-abc';
const PCM = Buffer.from([0x01, 0x00, 0xff, 0x7f]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function decodeStdout(stdout) {
  const parser = new TunnelParser();
  const events = parser.feed(stdout.all());
  const json = events.filter((e) => e.kind === 'json').map((e) => e.obj);
  const recs = events
    .filter((e) => e.kind === 'record')
    .map((e) => ({ connIdx: e.connIdx, payload: e.payload }));
  const frames = [];
  for (const { payload } of recs) {
    if (payload.length >= 8 && payload.subarray(0, 8).toString('ascii') === 'HTTP/1.1') continue;
    if (payload.length > 0 && payload[0] === 0x7b /* '{' → bare JSON text record */) {
      frames.push(JSON.parse(payload.toString('utf8')));
      continue;
    }
    const dec = new FrameDecoder({ requireMask: false });
    for (const f of dec.feed(payload)) {
      frames.push(f.opcode === OP.TEXT ? JSON.parse(f.payload.toString('utf8')) : f);
    }
  }
  return { json, recs, frames };
}

function ttsFetch(requests) {
  return async (url, init) => {
    requests.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: {
          mimeType: 'audio/L16;codec=pcm;rate=24000',
          data: PCM.toString('base64'),
        } }] } }],
      }),
    };
  };
}

test('defaultEnv reads GEMINI_* variables and defaults the voice to Aoede', () => {
  assert.deepEqual(defaultEnv({}), {
    apiKey: '',
    cartesiaApiKey: '',
    openaiApiKey: '',
    voiceName: 'Aoede',
    ttsModel: undefined,
    sttModel: undefined,
    language: 'ru',
    genderFilter: 'all',
    ttsFallback: true,
    whisperModel: undefined,
    whisperPython: undefined,
    tinyAsrDir: undefined,
    vadEngine: 'energy',
  });
  assert.deepEqual(defaultEnv({
    GEMINI_API_KEY: 'k',
    CARTESIA_API_KEY: 'cartesia-k',
    OPENAI_API_KEY: 'openai-k',
    GEMINI_VOICE_NAME: 'Zephyr',
    GEMINI_TTS_MODEL: 'tts-x',
    GEMINI_STT_MODEL: 'stt-x',
    GEMINI_TTS_LANGUAGE: 'en',
    DSH_WHISPER_MODEL: 'small',
    DSH_WHISPER_PYTHON: 'python',
    DSH_TINYASR_DIR: 'C:/tinyasr',
    DSH_VOICE_LIVE_VAD_ENGINE: 'silero',
  }), {
    apiKey: 'k',
    cartesiaApiKey: 'cartesia-k',
    openaiApiKey: 'openai-k',
    voiceName: 'Zephyr',
    ttsModel: 'tts-x',
    sttModel: 'stt-x',
    language: 'en',
    genderFilter: 'all',
    ttsFallback: true,
    whisperModel: 'small',
    whisperPython: 'python',
    tinyAsrDir: 'C:/tinyasr',
    vadEngine: 'silero',
  });
  assert.equal(defaultEnv({ DSH_VOICE_LIVE_VAD_ENGINE: 'off' }).vadEngine, 'off');
  assert.equal(defaultEnv({ GOOGLE_API_KEY: 'existing-google-key' }).apiKey, 'existing-google-key');
  assert.equal(
    defaultEnv({ GEMINI_API_KEY: 'preferred', GOOGLE_API_KEY: 'existing-google-key' }).apiKey,
    'preferred'
  );
});

test('boot: no API key still reaches ready, then stops cleanly', async () => {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const stderr = new FakeStdout();
  const connectStt = () => {
    throw new Error('must not connect without a key');
  };
  const runPromise = run({
    stdin,
    stdout,
    stderr,
    connectStt,
    fetchTts: async () => {
      throw new Error('must not fetch without a key');
    },
    env: { DSH_VOICE_LIVE_TTS_FALLBACK: '0' },
    exit: () => {},
  });

  stdin.push('{"type":"init","proto":1,"logLevel":"info"}\n');
  await sleep(20);
  const mid = decodeStdout(stdout);
  assert.ok(mid.json.some((o) => o.type === 'ready' && o.proto === 1 && typeof o.pid === 'number'));
  assert.ok(mid.json.some((o) => o.type === 'stopped') === false);

  stdin.push('{"type":"stop"}\n');
  await runPromise;
  const final = decodeStdout(stdout);
  assert.ok(final.json.some((o) => o.type === 'stopped'));
});

test('full voice session: mocked Gemini Live auth failure emits stt.error stt_auth', async () => {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const stderr = new FakeStdout();
  let sttWs = null;
  let sttUrl = null;
  const connectStt = (url, opts) => {
    sttUrl = url;
    sttWs = new FakeWebSocket(url, opts);
    return sttWs;
  };
  const runPromise = run({
    stdin,
    stdout,
    stderr,
    connectStt,
    fetchTts: async () => { throw new Error('TTS should not be called'); },
    env: { GEMINI_API_KEY: 'test-key', GEMINI_VOICE_NAME: 'Puck' },
    exit: () => {},
  });

  stdin.push('{"type":"init","proto":1,"logLevel":"info"}\n');
  await sleep(20);
  stdin.push('{"type":"socket.attach","connId":"c1","url":"/__dsh-voice/ws?t=tok-abc"}\n');
  await sleep(20);

  // Browser → helper: raw HTTP upgrade request through the byte tunnel.
  stdin.push(
    encodeRecord(1, buildClientRequest({ url: `http://x/__dsh-voice/ws?t=${TOKEN}`, key: RFC_KEY, headers: {} }))
  );
  await sleep(20);

  let out = decodeStdout(stdout);
  assert.ok(out.json.some((o) => o.type === 'socket.open' && o.connId === 'c1'));
  assert.ok(
    out.recs[0].payload.toString('ascii').includes('Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
  );

  stdin.push(
    encodeRecord(1, makeMaskedFrame(TEXT, JSON.stringify({ type: 'hello', token: TOKEN, proto: 1 })))
  );
  await sleep(10);
  out = decodeStdout(stdout);
  assert.ok(out.frames.some((m) => m.type === 'ready' && m.proto === 1));
  assert.ok(out.frames.some((m) => m.type === 'session.state' && m.state === 'idle'));

  // listen.start → Gemini Live WS opens → setup/setupComplete → server auth error.
  stdin.push(encodeRecord(1, makeMaskedFrame(TEXT, JSON.stringify({ type: 'listen.start', commit: 'vad' }))));
  await sleep(20);
  assert.ok(sttWs, 'STT socket created');
  assert.equal(sttUrl, LIVE_WS_URL);
  assert.equal(sttWs.opts.headers['x-goog-api-key'], 'test-key');
  sttWs._open();
  assert.equal(JSON.parse(sttWs.sent[0]).setup.model, 'models/gemini-transcribe-live-1');
  sttWs._messageText(JSON.stringify({ setupComplete: {} }));
  sttWs._messageText(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'invalid key' } }));
  await sleep(20);

  out = decodeStdout(stdout);
  const sttErrors = out.frames.filter((m) => m && m.type === 'stt.error');
  assert.equal(sttErrors.length, 1);
  assert.equal(sttErrors[0].code, 'stt_auth');
  assert.match(sttErrors[0].message, /Gemini Live error/);

  // ping → pong
  stdin.push(encodeRecord(1, makeMaskedFrame(TEXT, JSON.stringify({ type: 'ping', ts: 1234 }))));
  await sleep(10);
  out = decodeStdout(stdout);
  assert.ok(out.frames.some((m) => m.type === 'pong' && m.ts === 1234));
  assert.ok(out.recs.length > 0);
  assert.ok(out.recs.every((r) => r.connIdx === 1), 'all tunnel records use connIdx 1');

  stdin.push('{"type":"stop"}\n');
  await runPromise;
  out = decodeStdout(stdout);
  assert.ok(out.json.some((o) => o.type === 'stopped'));
});

test('host-injected tts.speak → Gemini REST WAV → tts.start/audio → done terminal → stop', async () => {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const stderr = new FakeStdout();
  const requests = [];
  const runPromise = run({
    stdin,
    stdout,
    stderr,
    connectStt: () => new FakeWebSocket('stt'),
    fetchTts: ttsFetch(requests),
    env: { GEMINI_API_KEY: 'k', GEMINI_VOICE_NAME: 'Puck' },
    exit: () => {},
  });

  stdin.push('{"type":"init","proto":1}\n');
  await sleep(10);
  stdin.push('{"type":"socket.attach","connId":"c1","url":"/__dsh-voice/ws?t=tok-abc"}\n');
  await sleep(10);

  // Host injects tts.speak as a bare JSON tunnel record (INTEGRATION §4.5).
  stdin.push(encodeRecord(1, Buffer.from('{"type":"tts.speak","id":"q1","text":"Hi there.","priority":1}')));
  await sleep(30);

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-lite-tts:generateContent');
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers['x-goog-api-key'], 'k');
  const body = JSON.parse(requests[0].init.body);
  assert.equal(
    body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,
    'Puck'
  );

  const out = decodeStdout(stdout);
  assert.ok(out.frames.some((m) => m.type === 'tts.start' && m.id === 'q1'));
  const audio = out.frames.filter((m) => m.type === 'tts.audio' && m.id === 'q1');
  assert.equal(audio.length, 2);
  assert.equal(audio[0].done, false);
  assert.equal(Buffer.from(audio[0].b64, 'base64').subarray(0, 4).toString('ascii'), 'RIFF');
  assert.deepEqual(audio[1], { type: 'tts.audio', id: 'q1', b64: '', done: true });
  const terminals = out.frames.filter(
    (m) => (m.type === 'tts.audio' && m.done === true) || m.type === 'tts.canceled' || m.type === 'tts.error'
  );
  assert.equal(terminals.filter((m) => m.id === 'q1').length, 1);

  stdin.push('{"type":"stop"}\n');
  await runPromise;
  assert.ok(decodeStdout(stdout).json.some((o) => o.type === 'stopped'));
});

test('missing API key classifies listen.start as stt_auth and tts.speak as tts_auth without network', async () => {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  let connected = false;
  let fetched = false;
  const runPromise = run({
    stdin,
    stdout,
    connectStt: () => {
      connected = true;
      return new FakeWebSocket('stt');
    },
    fetchTts: async () => {
      fetched = true;
      throw new Error('must not fetch');
    },
    env: { DSH_VOICE_LIVE_TTS_FALLBACK: '0' },
    exit: () => {},
  });

  stdin.push('{"type":"init","proto":1}\n');
  await sleep(10);
  stdin.push('{"type":"socket.attach","connId":"c1","url":"/__dsh-voice/ws?t=tok-abc"}\n');
  await sleep(10);
  stdin.push(
    encodeRecord(1, buildClientRequest({ url: `http://x/__dsh-voice/ws?t=${TOKEN}`, key: RFC_KEY, headers: {} }))
  );
  await sleep(10);
  stdin.push(encodeRecord(1, makeMaskedFrame(TEXT, JSON.stringify({ type: 'hello', token: TOKEN, proto: 1 }))));
  await sleep(10);
  stdin.push(encodeRecord(1, makeMaskedFrame(TEXT, JSON.stringify({ type: 'listen.start', commit: 'vad' }))));
  await sleep(20);

  assert.equal(connected, false, 'no network attempt without a key');
  let out = decodeStdout(stdout);
  const sttErrs = out.frames.filter((m) => m && m.type === 'stt.error');
  assert.equal(sttErrs.length, 1);
  assert.equal(sttErrs[0].code, 'stt_auth');

  stdin.push(encodeRecord(1, Buffer.from('{"type":"tts.speak","id":"no-key","text":"hello"}')));
  await sleep(20);
  assert.equal(fetched, false, 'no REST request without a key');
  out = decodeStdout(stdout);
  const ttsErrs = out.frames.filter((m) => m && m.type === 'tts.error');
  assert.equal(ttsErrs.length, 1);
  assert.equal(ttsErrs[0].code, 'tts_auth');

  stdin.push('{"type":"stop"}\n');
  await runPromise;
});

test('malformed control line stops the helper gracefully', async () => {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const stderr = new FakeStdout();
  const runPromise = run({
    stdin,
    stdout,
    stderr,
    connectStt: () => new FakeWebSocket('stt'),
    fetchTts: async () => { throw new Error('not called'); },
    env: { GEMINI_API_KEY: 'k' },
    exit: () => {},
  });
  stdin.push('{"type":"init","proto":1}\n');
  await sleep(10);
  stdin.push(Buffer.from('{definitely not json}\n'));
  await runPromise;
  const out = decodeStdout(stdout);
  assert.ok(out.json.some((o) => o.type === 'stopped'));
});
