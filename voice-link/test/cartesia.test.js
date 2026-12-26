'use strict';

/** Cartesia branch in tts.js — offline with injected fetch. */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TtsUtterance,
  DEFAULT_CARTESIA_MODEL,
  normalizeCartesiaModelId,
} = require('../providers/tts/registry.js');

const flush = () => new Promise((resolve) => setImmediate(resolve));

function binaryResponse(bytes, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => Uint8Array.from(bytes).buffer,
    text: async () => Buffer.from(bytes).toString('utf8'),
  };
}

function makeCartesia(text, opts = {}) {
  const calls = { starts: 0, audio: [], canceleds: 0, errors: [], logs: [] };
  const requests = [];
  const fetchFn = opts.fetchFn || (async (url, init) => {
    requests.push({ url, init });
    return binaryResponse(opts.bytes || Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary'), opts.status || 200);
  });
  const utter = new TtsUtterance({
    id: 'c1',
    apiKey: '',
    text,
    fetch: fetchFn,
    handlers: {
      onStart: () => calls.starts++,
      onAudio: (b64, done) => calls.audio.push([b64, done]),
      onCanceled: () => calls.canceleds++,
      onError: (code, message) => calls.errors.push([code, message]),
      log: (level, msg) => calls.logs.push([level, msg]),
    },
    opts: {
      modelId: opts.modelId || 'cartesia:sonic-3.6',
      voiceName: opts.voiceName || '7a62541e-5492-410e-95ff-3abd096fce87',
      cartesiaApiKey: opts.apiKey === undefined ? 'cartesia-test-key' : opts.apiKey,
      language: opts.language,
    },
  });
  return { utter, calls, requests };
}

test('Cartesia retired aliases normalize to the current sonic-3.6 model', () => {
  assert.equal(DEFAULT_CARTESIA_MODEL, 'sonic-3.6');
  assert.equal(normalizeCartesiaModelId(''), 'sonic-3.6');
  assert.equal(normalizeCartesiaModelId('sonic-2'), 'sonic-3.6');
  assert.equal(normalizeCartesiaModelId('sonic-latest'), 'sonic-3.6');
  assert.equal(normalizeCartesiaModelId('sonic-turbo'), 'sonic-3.6');
  assert.equal(normalizeCartesiaModelId('sonic-3.6'), 'sonic-3.6');
  assert.equal(normalizeCartesiaModelId('sonic-3.5'), 'sonic-3.5');
  assert.equal(normalizeCartesiaModelId('sonic-3'), 'sonic-3');
});

test('Cartesia Sonic 3.6 sends the documented REST request and emits one WAV utterance', async () => {
  const bytes = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt data', 'binary');
  const { utter, calls, requests } = makeCartesia('Привет, это проверка.', { bytes });
  utter.speak();
  await flush();
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.cartesia.ai/tts/bytes');
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers['X-API-Key'], 'cartesia-test-key');
  assert.equal(requests[0].init.headers['Cartesia-Version'], '2024-06-10');
  assert.equal(requests[0].init.headers['content-type'], 'application/json');
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.model_id, 'sonic-3.6');
  assert.equal(body.transcript, 'Привет, это проверка.');
  assert.deepEqual(body.voice, { mode: 'id', id: '7a62541e-5492-410e-95ff-3abd096fce87' });
  assert.deepEqual(body.output_format, { container: 'wav', encoding: 'pcm_s16le', sample_rate: 24000 });
  assert.equal(body.language, 'ru');
  assert.equal(calls.starts, 1);
  assert.equal(calls.audio.length, 2);
  assert.equal(Buffer.from(calls.audio[0][0], 'base64').toString('binary'), bytes.toString('binary'));
  assert.equal(calls.audio[0][1], false);
  assert.equal(calls.audio[1][1], true);
  assert.deepEqual(calls.errors, []);
});

test('a stored sonic-2 selection is migrated to sonic-3.6 instead of hitting the sunset error', async () => {
  const { utter, calls, requests } = makeCartesia('Привет.', { modelId: 'cartesia:sonic-2' });
  utter.speak();
  await flush();
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(JSON.parse(requests[0].init.body).model_id, 'sonic-3.6');
  assert.ok(calls.logs.some(([level, msg]) => level === 'warn' && /sonic-2.*retired.*sonic-3\.6/.test(msg)));
  assert.deepEqual(calls.errors, []);
});

test('Cartesia HTTP error is surfaced as a tts_proto error with the provider message', async () => {
  const body = '{"error":"Model sunsetted: use sonic-latest instead."}';
  const { utter, calls } = makeCartesia('Привет.', {
    fetchFn: async () => ({
      ok: false, status: 400,
      text: async () => body,
      arrayBuffer: async () => new ArrayBuffer(0),
    }),
  });
  utter.speak();
  await flush();
  await flush();
  assert.equal(calls.errors.length, 1);
  assert.equal(calls.errors[0][0], 'tts_proto');
  assert.match(calls.errors[0][1], /Cartesia HTTP 400/);
  assert.match(calls.errors[0][1], /Model sunsetted/);
});

test('Cartesia missing API key is a local tts_auth error without network', async () => {
  let called = 0;
  const { utter, calls } = makeCartesia('Привет.', {
    apiKey: '',
    fetchFn: async () => { called++; return binaryResponse([]); },
  });
  const previous = process.env.CARTESIA_API_KEY;
  delete process.env.CARTESIA_API_KEY;
  try {
    utter.speak();
    await flush();
    assert.equal(called, 0);
    assert.equal(calls.errors.length, 1);
    assert.equal(calls.errors[0][0], 'tts_auth');
  } finally {
    if (previous !== undefined) process.env.CARTESIA_API_KEY = previous;
  }
});
