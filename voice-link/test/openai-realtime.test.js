'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isOpenAiTtsModel,
  isOpenAiSttModel,
  parseOpenAiTtsModel,
  parseOpenAiSttModel,
  ttsProviderOf,
  normalizeTtsModel,
  OPENAI_TTS_MODELS,
  OPENAI_STT_MODELS,
  OPENAI_VOICES,
} = require('../../packages/shared/catalog.js');
const {
  REALTIME_TRANSCRIBE_URL,
  buildSessionUpdateMessage,
  OpenAiRealtimeSttSession,
} = require('../providers/stt/openai-realtime.js');
const {
  buildRealtimeTtsUrl,
  resolveOpenAiVoice,
  synthesizeOpenAI,
} = require('../providers/tts/openai-realtime.js');
const { buildFallbackChain, TtsUtterance } = require('../providers/tts/registry.js');
const { BrowserSession } = require('../core/bridge.js');

class FakeWs {
  constructor(url, opts) {
    this.url = url;
    this.opts = opts;
    this.readyState = 0;
    this.sent = [];
    this.closed = null;
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close(code, reason) {
    this.closed = { code, reason };
    this.readyState = 3;
    this.onclose?.({ code: code || 1000, reason: reason || '' });
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  serverMsg(obj) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

test('OpenAI catalog helpers classify models and keep OpenAI standalone (no fallback chain)', () => {
  assert.equal(OPENAI_TTS_MODELS[0].id, 'openai:gpt-realtime-2.1-mini');
  assert.equal(OPENAI_STT_MODELS[0].id, 'openai:gpt-live-transcribe');
  assert.ok(OPENAI_VOICES.some((v) => v.value === 'marin' && v.gender === 'female'));
  assert.ok(OPENAI_VOICES.some((v) => v.value === 'cedar' && v.gender === 'male'));

  assert.equal(isOpenAiTtsModel('openai:gpt-realtime-2.1-mini'), true);
  assert.equal(isOpenAiTtsModel('gemini-3.8-flash-lite-tts'), false);
  assert.equal(isOpenAiSttModel('openai:gpt-live-transcribe'), true);
  assert.equal(isOpenAiSttModel('tinyasr:en-ru-uk'), false);
  assert.equal(parseOpenAiTtsModel('openai:gpt-realtime-2.1-mini'), 'gpt-realtime-2.1-mini');
  assert.equal(parseOpenAiSttModel('openai:gpt-live-transcribe'), 'gpt-live-transcribe');
  assert.equal(normalizeTtsModel('openai:'), 'openai:gpt-realtime-2.1-mini');
  assert.equal(ttsProviderOf('openai:gpt-realtime-2.1-mini'), 'openai');

  // OpenAI must NOT fall back to Gemini/Edge/Silero, and other providers must NOT fall back to OpenAI.
  assert.deepEqual(buildFallbackChain('openai:gpt-realtime-2.1-mini', { enableFallback: true, language: 'ru' }), ['openai:gpt-realtime-2.1-mini']);
  const cartesiaChain = buildFallbackChain('cartesia:sonic-3.6', { enableFallback: true, language: 'ru' });
  assert.equal(cartesiaChain.some((m) => isOpenAiTtsModel(m)), false);
  const geminiChain = buildFallbackChain('gemini-3.8-flash-lite-tts', { enableFallback: true, language: 'ru' });
  assert.equal(geminiChain.some((m) => isOpenAiTtsModel(m)), false);
});

test('OpenAiRealtimeSttSession fails immediately with stt_auth when OPENAI_API_KEY is missing', () => {
  const events = [];
  const s = new OpenAiRealtimeSttSession({
    apiKey: '',
    connect: () => { throw new Error('must not connect'); },
    handlers: {
      onError: (code, msg) => events.push(['error', code, msg]),
      onStopped: () => events.push(['stopped']),
    },
  });
  s.start();
  assert.equal(events[0][0], 'error');
  assert.equal(events[0][1], 'stt_auth');
  assert.deepEqual(events[1], ['stopped']);
});

test('OpenAiRealtimeSttSession sends GA transcription session.update, buffers audio, emits partial/committed, and commits', () => {
  const req = buildSessionUpdateMessage({ modelId: 'gpt-live-transcribe', languageCode: 'ru-RU', sampleRate: 16000 });
  assert.equal(req.session.type, 'transcription');
  assert.equal(req.session.audio.input.transcription.model, 'gpt-live-transcribe');
  assert.equal(req.session.audio.input.transcription.language, 'ru');
  assert.equal(req.session.audio.input.turn_detection, null);

  let fakeWs = null;
  const events = [];
  const s = new OpenAiRealtimeSttSession({
    apiKey: 'sk-test-key',
    connect: (url, opts) => {
      fakeWs = new FakeWs(url, opts);
      return fakeWs;
    },
    opts: { openAiModel: 'gpt-live-transcribe', languageCode: 'ru' },
    handlers: {
      onStarted: (info) => events.push(['started', info]),
      onPartial: (t) => events.push(['partial', t]),
      onCommitted: (t) => events.push(['committed', t]),
      onError: (c, m) => events.push(['error', c, m]),
      onStopped: () => events.push(['stopped']),
    },
  });

  s.start();
  assert.equal(fakeWs.url, REALTIME_TRANSCRIBE_URL);
  assert.equal(fakeWs.opts.headers.Authorization, 'Bearer sk-test-key');

  // Feed audio while connecting -> replayed after session.updated
  s.feedAudio(Buffer.from([1, 2, 3, 4]));
  assert.equal(fakeWs.sent.length, 0);

  fakeWs.open();
  assert.equal(fakeWs.sent[0].type, 'session.update');
  fakeWs.serverMsg({ type: 'session.updated' });

  assert.equal(events[0][0], 'started');
  assert.equal(events[0][1].backend, 'openai');
  assert.equal(fakeWs.sent[1].type, 'input_audio_buffer.append');

  s.commit();
  assert.equal(fakeWs.sent[2].type, 'input_audio_buffer.commit');

  fakeWs.serverMsg({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'i1', delta: 'При' });
  fakeWs.serverMsg({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'i1', delta: 'вет' });
  fakeWs.serverMsg({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'i1', transcript: 'Привет!' });

  assert.deepEqual(events[1], ['partial', 'При']);
  assert.deepEqual(events[2], ['partial', 'Привет']);
  assert.deepEqual(events[3], ['committed', 'Привет!']);

  s.abort();
  assert.deepEqual(events[4], ['stopped']);
});

test('OpenAI Realtime TTS streams PCM16 into WAV, respects cancel, and never falls back on error', async () => {
  assert.equal(buildRealtimeTtsUrl('openai:gpt-realtime-2.1-mini'), 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
  assert.equal(resolveOpenAiVoice('marin'), 'marin');
  assert.equal(resolveOpenAiVoice('unknown-voice'), 'marin');

  // 1. Missing key -> immediate tts_auth, no fallback to Gemini
  const missingEvents = [];
  const uMissing = new TtsUtterance({
    id: 'oa-miss',
    apiKey: 'gem-key-unused',
    text: 'Привет',
    opts: { modelId: 'openai:gpt-realtime-2.1-mini', openaiApiKey: '', enableFallback: true },
    handlers: {
      onError: (code, msg, provider) => missingEvents.push({ code, msg, provider }),
      onFallback: () => missingEvents.push({ fallback: true }),
    },
  });
  uMissing.speak();
  await new Promise((r) => setImmediate(r));
  assert.equal(missingEvents.length, 1);
  assert.equal(missingEvents[0].code, 'tts_auth');
  assert.equal(missingEvents[0].provider, 'openai');

  // 2. Normal synthesis -> RIFF/WAV output
  let fakeWs = null;
  const out = [];
  const pcmSample = Buffer.alloc(4800, 1); // 100 ms @ 24kHz PCM16
  const uOk = new TtsUtterance({
    id: 'oa-ok',
    apiKey: '',
    text: 'Тестовая фраза.',
    opts: {
      modelId: 'openai:gpt-realtime-2.1-mini',
      voiceName: 'cedar',
      openaiApiKey: 'sk-test',
      enableFallback: true,
      connectWs: (url, headersObj) => {
        fakeWs = new FakeWs(url, headersObj);
        return fakeWs;
      },
    },
    handlers: {
      onStart: () => out.push(['start']),
      onBackend: (backend, model, fb) => out.push(['backend', backend, model, fb]),
      onAudio: (b64, done, mime) => out.push(['audio', b64.length, done, mime]),
      onError: (c, m) => out.push(['error', c, m]),
    },
  });
  uOk.speak();
  assert.equal(fakeWs.opts.headers.Authorization, 'Bearer sk-test');
  fakeWs.open();
  assert.equal(fakeWs.sent[0].type, 'session.update');
  assert.equal(fakeWs.sent[0].session.audio.output.voice, 'cedar');

  fakeWs.serverMsg({ type: 'session.updated' });
  assert.equal(fakeWs.sent[1].type, 'conversation.item.create');
  assert.equal(fakeWs.sent[1].item.content[0].text, 'Тестовая фраза.');
  assert.equal(fakeWs.sent[2].type, 'response.create');

  fakeWs.serverMsg({ type: 'response.output_audio.delta', delta: pcmSample.toString('base64') });
  fakeWs.serverMsg({ type: 'response.done', response: { status: 'completed' } });

  assert.equal(out[0][0], 'start');
  assert.deepEqual(out[1], ['backend', 'openai', 'openai:gpt-realtime-2.1-mini', false]);
  assert.equal(out[2][2], false);
  assert.equal(out[2][3], 'audio/wav');
  assert.equal(out[3][2], true);

  // 3. Cancel sends response.cancel
  let cancelWs = null;
  let canceled = false;
  const ctxMock = {
    text: 'Длинная фраза',
    opts: {
      modelId: 'openai:gpt-realtime-2.1-mini',
      openaiApiKey: 'sk-test',
      connectWs: (url, headersObj) => { cancelWs = new FakeWs(url, headersObj); return cancelWs; },
    },
    beginRequest() {},
    isCanceled: () => canceled,
    onAbort(fn) { this._abortFn = fn; },
    emitError() { throw new Error('must not error on cancel'); },
    emitWavDone() { throw new Error('must not emit on cancel'); },
    log() {},
  };
  synthesizeOpenAI(ctxMock);
  cancelWs.open();
  canceled = true;
  ctxMock._abortFn();
  assert.ok(cancelWs.sent.some((m) => m.type === 'response.cancel'));

  // 4. Bridge routes openai:* STT model cleanly
  let bridgeWs = null;
  const sess = new BrowserSession({
    connId: 'c1',
    url: '/__dsh-voice-live/ws?t=tok',
    voiceConfig: { sttModel: 'openai:gpt-live-transcribe', openaiApiKey: 'sk-bridge', language: 'ru' },
    connectStt: (url, opts) => { bridgeWs = new FakeWs(url, opts); return bridgeWs; },
    emitControl() {},
    emitBytes() {},
    onClosed() {},
  });
  sess.helloOk = true;
  sess._handleListenStart({ mode: 'live' });
  assert.ok(bridgeWs);
  assert.equal(bridgeWs.url, REALTIME_TRANSCRIBE_URL);
  assert.equal(bridgeWs.opts.headers.Authorization, 'Bearer sk-bridge');
  sess.stt.abort();
});
