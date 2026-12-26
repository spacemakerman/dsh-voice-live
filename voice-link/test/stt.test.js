'use strict';

/** stt.js — Gemini Live transcription client tests. Offline (fake WebSocket). */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SttSession,
  DEFAULT_MODEL,
  LIVE_WS_URL,
  SAMPLE_RATE,
  buildLiveUrl,
  buildSetupMessage,
  audioChunkMessage,
  audioStreamEndMessage,
} = require('../providers/stt/gemini-live.js');
const { FakeWebSocket, resetFakes } = require('./helpers.js');

function makeSession(handlers = {}, opts = {}) {
  const ws = new FakeWebSocket(buildLiveUrl(), { headers: {} });
  let captured = null;
  const connect = (url, o) => {
    captured = { url, opts: o };
    ws.url = url;
    ws.opts = o;
    return ws;
  };
  const calls = { started: 0, partials: [], committed: [], errors: [], stopped: 0 };
  const sess = new SttSession({
    apiKey: opts.apiKey === undefined ? 'test-key' : opts.apiKey,
    connect,
    handlers: {
      onStarted: () => calls.started++,
      onPartial: (t) => calls.partials.push(t),
      onCommitted: (t) => calls.committed.push(t),
      onError: (c, m) => calls.errors.push([c, m]),
      onStopped: () => calls.stopped++,
      log: () => {},
      ...handlers,
    },
    opts: { ...opts },
  });
  return { sess, ws, calls, captured: () => captured };
}

function openWithSetup(ctx) {
  ctx.sess.start();
  ctx.ws._open();
  ctx.ws._messageText(JSON.stringify({ setupComplete: {} }));
}

test('buildLiveUrl points at the v1beta BidiGenerateContent WebSocket without a key in the URL', () => {
  assert.equal(buildLiveUrl(), LIVE_WS_URL);
  assert.equal(
    buildLiveUrl(),
    'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
  );
  assert.equal(buildLiveUrl().includes('key='), false);
});

test('buildSetupMessage requests TEXT output + input transcription for the selected model', () => {
  assert.deepEqual(buildSetupMessage(), {
    setup: {
      model: 'models/gemini-transcribe-live-1',
      generationConfig: { responseModalities: ['TEXT'] },
      inputAudioTranscription: {},
    },
  });
  assert.deepEqual(buildSetupMessage({ modelId: 'models/custom-live', languageCode: 'ru-RU' }), {
    setup: {
      model: 'models/custom-live',
      generationConfig: { responseModalities: ['TEXT'] },
      inputAudioTranscription: { languageCodes: ['ru-RU'] },
    },
  });
  assert.equal(DEFAULT_MODEL, 'gemini-transcribe-live-1');
  assert.equal(SAMPLE_RATE, 16000);
});

test('audio chunk message uses realtimeInput.mediaChunks with the required PCM MIME type', () => {
  const msg = JSON.parse(audioChunkMessage('QUJD', 16000));
  assert.deepEqual(msg, {
    realtimeInput: {
      mediaChunks: [{ data: 'QUJD', mimeType: 'audio/pcm;rate=16000' }],
    },
  });
  assert.deepEqual(JSON.parse(audioStreamEndMessage()), { realtimeInput: { audioStreamEnd: true } });
});

test('start() requires GEMINI_API_KEY (offline stt_auth path, no network)', () => {
  const { sess, calls } = makeSession({}, { apiKey: '' });
  sess.start();
  assert.deepEqual(calls.errors, [['stt_auth', 'GEMINI_API_KEY is not set']]);
  assert.equal(calls.stopped, 1);
  assert.equal(sess.state, 'stopped');
});

test('API key travels in x-goog-api-key header, never the URL', () => {
  const { sess, captured } = makeSession({}, { apiKey: 'k-123' });
  sess.start();
  const c = captured();
  assert.equal(c.url, LIVE_WS_URL);
  assert.equal(c.url.includes('k-123'), false);
  assert.equal(c.opts.headers['x-goog-api-key'], 'k-123');
  assert.equal('key' in c.opts.headers, false);
});

test('setup is the first frame; audio waits for setupComplete and is then replayed', async () => {
  const { sess, ws, calls } = makeSession();
  sess.start();
  assert.equal(ws.sent.length, 0);
  ws._open();
  assert.equal(calls.started, 0, 'not started until setupComplete');
  assert.deepEqual(JSON.parse(ws.sent[0]), buildSetupMessage());
  assert.equal(JSON.parse(ws.sent[0]).setup.model, 'models/gemini-transcribe-live-1');

  sess.feedAudio(Buffer.alloc(128));
  assert.equal(ws.sent.length, 1, 'audio stays buffered during setup');
  ws._messageText(JSON.stringify({ setupComplete: {} }));
  assert.equal(calls.started, 1);
  // Arrives before the deferred replay: it must stay behind the earlier chunk.
  sess.feedAudio(Buffer.from([1, 2, 3]));
  assert.equal(ws.sent.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ws.sent.length, 3);
  assert.deepEqual(JSON.parse(ws.sent[1]), {
    realtimeInput: {
      mediaChunks: [{ data: Buffer.alloc(128).toString('base64'), mimeType: 'audio/pcm;rate=16000' }],
    },
  });
  assert.deepEqual(JSON.parse(ws.sent[2]), {
    realtimeInput: { mediaChunks: [{ data: 'AQID', mimeType: 'audio/pcm;rate=16000' }] },
  });
});

test('interimInputTranscription → onPartial; inputTranscription → onCommitted', () => {
  const { sess, ws, calls } = makeSession();
  openWithSetup({ sess, ws, calls });
  ws._messageText(JSON.stringify({ serverContent: { interimInputTranscription: { text: 'Провер' } } }));
  ws._messageText(JSON.stringify({ serverContent: { interimInputTranscription: { text: 'Проверка связи' } } }));
  ws._messageText(JSON.stringify({ serverContent: { inputTranscription: { text: 'Проверка связи.' } } }));
  ws._messageText(JSON.stringify({ serverContent: { generationComplete: true } }));
  assert.deepEqual(calls.partials, ['Провер', 'Проверка связи']);
  assert.deepEqual(calls.committed, ['Проверка связи.']);
  assert.equal(calls.errors.length, 0);
  assert.equal(sess.state, 'open');
});

test('manual commit() sends audioStreamEnd', () => {
  const { sess, ws } = makeSession();
  openWithSetup({ sess, ws });
  sess.commit();
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { realtimeInput: { audioStreamEnd: true } });
});

test('server error with invalid key message → stt_auth, session stops', () => {
  const { sess, ws, calls } = makeSession();
  openWithSetup({ sess, ws, calls });
  ws._messageText(
    JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.' } })
  );
  assert.equal(calls.errors.length, 1);
  assert.equal(calls.errors[0][0], 'stt_auth');
  assert.match(calls.errors[0][1], /Gemini Live error/);
  assert.equal(sess.state, 'stopped');
  assert.equal(calls.stopped, 1);
});

test('quota/protocol server errors classify as stt_proto and stop', () => {
  const { sess, ws, calls } = makeSession();
  openWithSetup({ sess, ws, calls });
  ws._messageText(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota exceeded' } }));
  assert.equal(calls.errors[0][0], 'stt_proto');
  assert.equal(sess.state, 'stopped');
});

test('non-JSON server message is dropped, not fatal', () => {
  const { sess, ws, calls } = makeSession();
  openWithSetup({ sess, ws, calls });
  ws._messageText('not json at all');
  assert.equal(calls.errors.length, 0);
  assert.equal(sess.state, 'open');
});

test('binary JSON frame is accepted (Gemini frames may arrive as ArrayBuffer)', () => {
  const { sess, ws, calls } = makeSession();
  openWithSetup({ sess, ws, calls });
  const buf = Buffer.from(JSON.stringify({ serverContent: { inputTranscription: { text: 'binary ok' } } }));
  ws._messageBinary(buf);
  assert.deepEqual(calls.committed, ['binary ok']);
});

test('HTTP 403 upgrade rejection → stt_auth, no retry', () => {
  const { sess, ws, calls } = makeSession();
  openWithSetup({ sess, ws, calls });
  ws._closeServer(403, 'PERMISSION_DENIED');
  assert.equal(calls.errors.length, 1);
  assert.equal(calls.errors[0][0], 'stt_auth');
  assert.equal(sess.state, 'stopped');
});

test('close 1008 with auth reason → stt_auth; 1007 → stt_proto', () => {
  for (const [code, reason, expected] of [
    [1008, 'UNAUTHENTICATED: invalid API key', 'stt_auth'],
    [1007, 'INVALID_ARGUMENT: unsupported setup parameter', 'stt_proto'],
  ]) {
    const { sess, ws, calls } = makeSession();
    openWithSetup({ sess, ws, calls });
    ws._closeServer(code, reason);
    assert.equal(calls.errors.length, 1);
    assert.equal(calls.errors[0][0], expected);
    assert.equal(sess.state, 'stopped');
  }
});

test('unexpected close (1006) → one stt_net error + reconnect with backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    resetFakes();
    const connect = () => new FakeWebSocket('url');
    const calls = { errors: [], started: 0 };
    const sess = new SttSession({
      apiKey: 'k',
      connect,
      handlers: {
        onStarted: () => calls.started++,
        onError: (c, m) => calls.errors.push([c, m]),
        log: () => {},
      },
      opts: {},
    });
    sess.start();
    const first = FakeWebSocket.instances[0];
    first._open();
    first._messageText(JSON.stringify({ setupComplete: {} }));
    assert.equal(calls.started, 1);
    first._closeServer(1006, '');
    assert.equal(calls.errors.length, 1);
    assert.equal(calls.errors[0][0], 'stt_net');
    assert.equal(FakeWebSocket.instances.length, 1);
    t.mock.timers.tick(500);
    assert.equal(FakeWebSocket.instances.length, 2, 'reconnect attempted after backoff');
    const second = FakeWebSocket.instances[1];
    second._open();
    second._messageText(JSON.stringify({ setupComplete: {} }));
    assert.equal(calls.started, 2);
    sess.stop();
    t.mock.timers.tick(60000);
    assert.equal(FakeWebSocket.instances.length, 2);
  } finally {
    t.mock.timers.reset();
    resetFakes();
  }
});

test('listen.stop sends audioStreamEnd, waits briefly for the final transcript, then closes; never reconnects', async () => {
  const { sess, ws, calls } = makeSession();
  openWithSetup({ sess, ws, calls });
  sess.feedAudio(Buffer.alloc(64));
  sess.stop();
  const msgs = ws.sent.map((s) => JSON.parse(s));
  assert.deepEqual(msgs.at(-1), { realtimeInput: { audioStreamEnd: true } });
  assert.equal(calls.stopped, 1);
  assert.equal(ws.closedWith, null, 'socket stays alive during the stop grace window');
  ws._messageText(JSON.stringify({ serverContent: { inputTranscription: { text: 'final' } } }));
  assert.deepEqual(calls.committed, ['final']);
  assert.equal(ws.closedWith.code, 1000);
  assert.equal(sess.state, 'stopped');
  ws._closeServer(1006, 'late');
  assert.equal(calls.errors.length, 0);
});

test('listen.stop tears down via the grace window when no final transcript arrives', async () => {
  const { sess, ws, calls } = makeSession();
  openWithSetup({ sess, ws, calls });
  sess.stop();
  assert.equal(calls.stopped, 1);
  assert.equal(ws.closedWith, null);
  await new Promise((resolve) => setTimeout(resolve, 1650));
  assert.equal(ws.closedWith.code, 1000);
  assert.equal(sess.state, 'stopped');
  assert.equal(calls.errors.length, 0);
});

test('abort() tears down without error events', () => {
  const { sess, ws, calls } = makeSession();
  openWithSetup({ sess, ws, calls });
  sess.abort();
  assert.equal(calls.errors.length, 0);
  assert.equal(sess.state, 'stopped');
});

test('audio fed while connecting is buffered and replayed after setupComplete', async () => {
  const { sess, ws } = makeSession();
  sess.start();
  sess.feedAudio(Buffer.alloc(128));
  assert.equal(ws.sent.length, 0);
  ws._open();
  assert.equal(ws.sent.length, 1, 'only setup before setupComplete');
  ws._messageText(JSON.stringify({ setupComplete: {} }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ws.sent.length, 2);
  assert.equal(JSON.parse(ws.sent[1]).realtimeInput.mediaChunks[0].data, Buffer.alloc(128).toString('base64'));
});
