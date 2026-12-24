'use strict';

/** tts.js — Gemini REST TTS tests. Offline (injected fetch). */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TtsUtterance,
  chunkText,
  buildTtsUrl,
  buildTtsRequest,
  pcmToWav,
  extractAudioPayload,
  audioToWav,
  DEFAULT_MODEL,
  DEFAULT_VOICE_NAME,
  SUPPORTED_VOICES,
  MAX_CHUNK,
} = require('../tts.js');

const PCM = Buffer.from([0x01, 0x00, 0xff, 0x7f, 0x00, 0x80, 0x02, 0x00]);
const PCM_B64 = PCM.toString('base64');
const TTS_MIME = 'audio/L16;codec=pcm;rate=24000';
const flush = () => new Promise((resolve) => setImmediate(resolve));

function responseBody(audio = PCM, mimeType = TTS_MIME) {
  return {
    candidates: [
      {
        content: { parts: [{ inlineData: { mimeType, data: audio.toString('base64') } }] },
        finishReason: 'STOP',
      },
    ],
  };
}

function jsonResponse(body, status = 200) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => raw,
    json: async () => JSON.parse(raw),
  };
}

function makeUtterance(text = 'Привет, это тест.', opts = {}) {
  const calls = { starts: 0, audio: [], canceleds: 0, errors: [] };
  const requests = [];
  const fetchFn =
    opts.fetchFn ||
    (async (url, init) => {
      requests.push({ url, init });
      return jsonResponse(opts.body || responseBody(opts.audio || PCM, opts.mimeType || TTS_MIME), opts.status || 200);
    });
  const utter = new TtsUtterance({
    id: 'u1',
    apiKey: opts.apiKey === undefined ? 'test-key' : opts.apiKey,
    text,
    fetch: fetchFn,
    handlers: {
      onStart: () => calls.starts++,
      onAudio: (b64, done) => calls.audio.push([b64, done]),
      onCanceled: () => calls.canceleds++,
      onError: (code, message) => calls.errors.push([code, message]),
      log: () => {},
      ...(opts.handlers || {}),
    },
    opts: { voiceName: opts.voiceName || DEFAULT_VOICE_NAME, modelId: opts.modelId || DEFAULT_MODEL },
  });
  return { utter, calls, requests };
}

// ---------------------------------------------------------------- utilities

test('chunkText splits at sentence boundaries and handles CJK/oversized text', () => {
  const chunks = chunkText('First sentence. Second sentence! Third.');
  assert.deepEqual(chunks, ['First sentence. Second sentence! Third.']);
  assert.equal(chunkText('你好世界。这是第二句。').length, 1);
  const long = 'x'.repeat(500);
  assert.ok(chunkText(long).every((c) => c.length <= MAX_CHUNK));
});

test('buildTtsUrl targets Gemini generateContent and supports custom models', () => {
  assert.equal(
    buildTtsUrl(),
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent'
  );
  assert.equal(
    buildTtsUrl({ modelId: 'models/gemini-3.1-flash-tts-preview' }),
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-tts-preview:generateContent'
  );
});

test('buildTtsRequest carries the Russian prompt, AUDIO modality and chosen voice', () => {
  const req = buildTtsRequest({ text: 'Привет', voiceName: 'Puck' });
  assert.equal(req.contents[0].parts[0].text, 'Озвучь следующий текст естественно, без лишних комментариев: Привет');
  assert.deepEqual(req.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(req.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Puck');
  for (const voice of ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Zephyr']) {
    assert.ok(SUPPORTED_VOICES.includes(voice));
  }
});

test('pcmToWav adds a correct 44-byte RIFF/WAV header for 24 kHz mono PCM16', () => {
  const wav = pcmToWav(PCM);
  assert.equal(wav.length, 44 + PCM.length);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 36 + PCM.length);
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.subarray(12, 16).toString('ascii'), 'fmt ');
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1, 'PCM format');
  assert.equal(wav.readUInt16LE(22), 1, 'mono');
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(28), 48000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.subarray(36, 40).toString('ascii'), 'data');
  assert.equal(wav.readUInt32LE(40), PCM.length);
  assert.deepEqual(wav.subarray(44), PCM);
});

test('audioToWav honors the mime sample rate and passes through already-WAV data', () => {
  const at16k = audioToWav(PCM, { mimeType: 'audio/L16;codec=pcm;rate=16000' });
  assert.equal(at16k.readUInt32LE(24), 16000);
  const alreadyWav = pcmToWav(PCM);
  assert.equal(audioToWav(alreadyWav, { mimeType: 'audio/wav' }), alreadyWav);
});

test('extractAudioPayload concatenates inlineData parts and reports missing audio', () => {
  const payload = {
    candidates: [{ content: { parts: [{ text: 'ignored' }, { inlineData: { mimeType: TTS_MIME, data: PCM_B64 } }] } }],
  };
  const out = extractAudioPayload(payload);
  assert.equal(out.mimeType, TTS_MIME);
  assert.deepEqual(out.pcm, PCM);
  assert.throws(() => extractAudioPayload({ candidates: [{ content: { parts: [] } }] }), /contained no audio/);
});

// ---------------------------------------------------------------- lifecycle

test('speak(): POSTs the exact Gemini request with x-goog-api-key and emits a WAV utterance', async () => {
  const { utter, calls, requests } = makeUtterance();
  utter.speak();
  await flush();

  assert.equal(requests.length, 1);
  const { url, init } = requests[0];
  assert.equal(url, buildTtsUrl());
  assert.equal(url.includes('test-key'), false, 'the API key is never put in the URL');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['x-goog-api-key'], 'test-key');
  assert.match(init.headers['content-type'], /^application\/json/);
  const body = JSON.parse(init.body);
  assert.equal(body.contents[0].parts[0].text.includes('Привет, это тест.'), true);
  assert.deepEqual(body.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');

  assert.equal(calls.starts, 1);
  assert.equal(calls.audio.length, 2);
  assert.equal(calls.audio[1][0], '');
  assert.equal(calls.audio[1][1], true);
  const wav = Buffer.from(calls.audio[0][0], 'base64');
  assert.equal(calls.audio[0][1], false);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.deepEqual(wav.subarray(44), PCM);
  assert.equal(calls.errors.length, 0);
  assert.equal(utter.state, 'done');
  assert.equal(utter.finalized, true);
});

test('a configured GEMINI_VOICE_NAME value reaches the request; unsupported voices fail locally', async () => {
  for (const voiceName of SUPPORTED_VOICES) {
    const { utter, requests } = makeUtterance('voice test', { voiceName });
    utter.speak();
    await flush();
    assert.equal(
      JSON.parse(requests[0].init.body).generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,
      voiceName
    );
  }
  const { utter, calls, requests } = makeUtterance('bad voice', { voiceName: 'NotAVoice' });
  utter.speak();
  assert.equal(requests.length, 0);
  assert.equal(calls.errors[0][0], 'tts_proto');
  assert.match(calls.errors[0][1], /unsupported Gemini voice/);
});

test('missing API key → immediate tts_auth without fetch', () => {
  const { utter, calls, requests } = makeUtterance('hi', { apiKey: '' });
  utter.speak();
  assert.deepEqual(calls.errors, [['tts_auth', 'GEMINI_API_KEY is not set']]);
  assert.equal(requests.length, 0);
});

test('empty text is a silent done terminal (no API call)', () => {
  const { utter, calls, requests } = makeUtterance('   ');
  utter.speak();
  assert.equal(requests.length, 0);
  assert.equal(calls.starts, 1);
  assert.deepEqual(calls.audio, [['', true]]);
  assert.equal(utter.state, 'done');
});

test('REST failures map to tts_auth / tts_proto / tts_net with exactly one error', async () => {
  const cases = [
    [400, { error: { status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.' } }, 'tts_auth'],
    [403, { error: { status: 'PERMISSION_DENIED', message: 'permission denied' } }, 'tts_auth'],
    [429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'quota' } }, 'tts_proto'],
    [500, { error: { status: 'INTERNAL', message: 'boom' } }, 'tts_net'],
    [200, 'not json', 'tts_proto'],
    [200, { candidates: [{ content: { parts: [] } }] }, 'tts_proto'],
  ];
  for (const [status, body, expected] of cases) {
    const { utter, calls } = makeUtterance('fail', { status, body });
    utter.speak();
    await flush();
    assert.equal(calls.errors.length, 1, `${status}: exactly one error`);
    assert.equal(calls.errors[0][0], expected, `${status}: ${calls.errors[0][1]}`);
    assert.equal(calls.audio.length, 0);
  }
});

test('network rejection maps to tts_net', async () => {
  const { utter, calls } = makeUtterance('fail', {
    fetchFn: async () => {
      throw new Error('offline');
    },
  });
  utter.speak();
  await flush();
  assert.equal(calls.errors.length, 1);
  assert.equal(calls.errors[0][0], 'tts_net');
  assert.match(calls.errors[0][1], /offline/);
});

test('cancel() aborts the REST request and emits exactly one tts.canceled', async () => {
  let aborted = 0;
  const fetchFn = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted++;
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  const { utter, calls } = makeUtterance('slow', { fetchFn });
  utter.speak();
  assert.equal(calls.starts, 1);
  utter.cancel();
  await flush();
  assert.equal(aborted, 1);
  assert.equal(calls.canceleds, 1);
  assert.equal(calls.errors.length, 0);
  assert.equal(calls.audio.length, 0);
  utter.cancel();
  assert.equal(calls.canceleds, 1);
});

test('a canceled response resolving late is suppressed', async () => {
  let release;
  const fetchFn = (_url, init) =>
    new Promise((resolve) => {
      release = () => resolve(jsonResponse(responseBody()));
      init.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        release = () => resolve(jsonResponse(responseBody()));
      });
    });
  const { utter, calls } = makeUtterance('slow', { fetchFn });
  utter.speak();
  utter.cancel();
  release();
  await flush();
  assert.equal(calls.audio.length, 0);
  assert.equal(calls.errors.length, 0);
  assert.equal(calls.canceleds, 1);
});

test('abort() is silent and suppresses late audio', async () => {
  let resolveFetch;
  const fetchFn = () => new Promise((resolve) => { resolveFetch = resolve; });
  const { utter, calls } = makeUtterance('hi', { fetchFn });
  utter.speak();
  utter.abort();
  resolveFetch(jsonResponse(responseBody()));
  await flush();
  assert.equal(calls.errors.length, 0);
  assert.equal(calls.canceleds, 0);
  assert.equal(calls.audio.length, 0);
});
