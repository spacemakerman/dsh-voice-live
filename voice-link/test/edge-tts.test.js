'use strict';

/** Edge TTS bridge adapter + Cartesia -> Gemini -> Edge TTS fallback chain tests (offline). */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  TtsUtterance,
  isFallbackEligible,
  buildFallbackChain,
  markEdgeCooldown,
  isEdgeInCooldown,
  resetEdgeCooldown,
} = require('../providers/tts/registry.js');
const { shutdownSileroDaemons } = require('../providers/tts/silero-tts.js');
const {
  resolveEdgeVoice,
  isTransientEdgeError,
  splitSpeechSegments,
  shutdownEdgeDaemons,
  synthesizeEdge,
} = require('../providers/tts/edge-tts.js');
const { pickFallbackVoice, normalizeTtsModel } = require('../../packages/shared/catalog.js');

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeFakeSpawn({ stdoutChunks = [], stderrText = '', exitCode = 0 } = {}) {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    let stdinData = '';
    proc.stdin = {
      end(chunk) {
        if (chunk) stdinData += String(chunk);
        calls.push({ cmd, args, opts, stdinData });
        setImmediate(() => {
          if (stderrText) proc.stderr.emit('data', Buffer.from(stderrText, 'utf8'));
          for (const c of stdoutChunks) proc.stdout.emit('data', Buffer.from(c));
          proc.emit('close', exitCode);
        });
      },
    };
    proc.kill = () => { proc.killed = true; };
    return proc;
  };
  return { spawnFn, calls };
}

test('catalog helpers support edge:* models and gender/language fallback voice picking', () => {
  assert.equal(normalizeTtsModel('edge:default'), 'edge:default');
  assert.equal(pickFallbackVoice('gemini', 'ru', 'male'), 'Puck');
  assert.equal(pickFallbackVoice('gemini', 'ru', 'female'), 'Aoede');
  assert.equal(pickFallbackVoice('edge', 'ru', 'female'), 'ru-RU-SvetlanaNeural');
  assert.equal(pickFallbackVoice('edge', 'ru', 'male'), 'ru-RU-DmitryNeural');
  assert.equal(pickFallbackVoice('edge', 'en-US', 'male'), 'en-US-GuyNeural');
  assert.equal(resolveEdgeVoice('bad-uuid-from-cartesia', 'ru', 'male'), 'ru-RU-DmitryNeural');
  assert.equal(resolveEdgeVoice('ru-RU-SvetlanaNeural', 'en', 'male'), 'ru-RU-SvetlanaNeural');
});

test('buildFallbackChain orders Cartesia -> Gemini -> Edge TTS -> Silero only when enabled', () => {
  resetEdgeCooldown();
  assert.deepEqual(buildFallbackChain('cartesia:sonic-3.6', {}), ['cartesia:sonic-3.6']);
  assert.deepEqual(
    buildFallbackChain('cartesia:sonic-3.6', { enableFallback: true }),
    ['cartesia:sonic-3.6', 'gemini-3.8-flash-lite-tts', 'edge:default', 'silero:v4_ru']
  );
  assert.deepEqual(
    buildFallbackChain('gemini-3.8-flash-tts', { enableFallback: true }),
    ['gemini-3.8-flash-tts', 'edge:default', 'silero:v4_ru']
  );
  assert.deepEqual(
    buildFallbackChain('edge:default', { enableFallback: true }),
    ['edge:default', 'silero:v4_ru']
  );
  assert.deepEqual(
    buildFallbackChain('silero:v4_ru', { enableFallback: true }),
    ['silero:v4_ru']
  );
  assert.deepEqual(
    buildFallbackChain('gemini-3.8-flash-tts', { enableFallback: true, language: 'en' }),
    ['gemini-3.8-flash-tts', 'edge:default']
  );
  markEdgeCooldown(60000);
  assert.equal(isEdgeInCooldown(), true);
  assert.deepEqual(
    buildFallbackChain('gemini-3.8-flash-tts', { enableFallback: true, language: 'ru' }),
    ['gemini-3.8-flash-tts', 'silero:v4_ru']
  );
  resetEdgeCooldown();
  assert.equal(isFallbackEligible('tts_auth', '401'), true);
  assert.equal(isFallbackEligible('tts_net', 'timeout'), true);
  assert.equal(isFallbackEligible('tts_proto', '429 RESOURCE_EXHAUSTED quota'), true);
  assert.equal(isFallbackEligible('tts_proto', 'HTTP 400 malformed text'), false);
});

test('synthesizeEdge emits audio/mpeg MP3 payload from python bridge', async () => {
  const mp3 = Buffer.from('ID3fake-mp3-bytes');
  const { spawnFn, calls } = makeFakeSpawn({ stdoutChunks: [mp3], exitCode: 0 });
  const events = [];
  await synthesizeEdge({
    text: 'Привет мир',
    opts: { language: 'ru', genderFilter: 'female', spawnFn, edgeScriptPath: 'bridge.py', pythonPath: 'python' },
    log: () => {},
    isCanceled: () => false,
    beginRequest: () => null,
    emitEmptyDone: () => events.push(['empty']),
    emitAudioDone: (b64, mime, summary) => events.push(['audio', b64, mime, summary]),
    emitError: (code, msg) => events.push(['err', code, msg]),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'python');
  const payload = JSON.parse(calls[0].stdinData);
  assert.equal(payload.text, 'Привет мир');
  assert.equal(payload.voice, 'ru-RU-SvetlanaNeural');
  assert.equal(events.length, 1);
  assert.equal(events[0][0], 'audio');
  assert.equal(events[0][2], 'audio/mpeg');
  assert.equal(Buffer.from(events[0][1], 'base64').toString('utf8'), 'ID3fake-mp3-bytes');
});

test('synthesizeEdge reports missing edge-tts package clearly as tts_auth', async () => {
  const { spawnFn } = makeFakeSpawn({ stderrText: 'MISSING_EDGE_TTS: pip install edge-tts>=7.3.0', exitCode: 3 });
  const errors = [];
  await synthesizeEdge({
    text: 'Тест',
    opts: { language: 'ru', spawnFn, edgeScriptPath: 'bridge.py', pythonPath: 'python' },
    log: () => {},
    isCanceled: () => false,
    beginRequest: () => null,
    emitEmptyDone: () => {},
    emitAudioDone: () => {},
    emitError: (code, msg) => errors.push([code, msg]),
  });
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], 'tts_auth');
  assert.match(errors[0][1], /edge-tts>=7\.3\.0/);
});

test('TtsUtterance falls back Cartesia -> Gemini -> Edge TTS seamlessly on quota errors', async () => {
  resetEdgeCooldown();
  const mp3 = Buffer.from('ID3edge-fallback-audio');
  const { spawnFn } = makeFakeSpawn({ stdoutChunks: [mp3], exitCode: 0 });
  const fetchUrls = [];
  const fetchFn = async (url) => {
    fetchUrls.push(String(url));
    return {
      ok: false,
      status: 429,
      text: async () => 'quota exceeded',
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  const calls = { starts: 0, audio: [], backends: [], fallbacks: [], errors: [] };
  const utter = new TtsUtterance({
    id: 'fb1',
    apiKey: 'fake-gemini-key',
    text: 'Проверка цепочки отката.',
    fetch: fetchFn,
    handlers: {
      onStart: () => calls.starts++,
      onAudio: (b64, done, mime) => calls.audio.push([b64, done, mime]),
      onBackend: (backend, model, fallback) => calls.backends.push([backend, model, fallback]),
      onFallback: (from, to, model) => calls.fallbacks.push([from, to, model]),
      onError: (code, msg) => calls.errors.push([code, msg]),
    },
    opts: {
      modelId: 'cartesia:sonic-3.6',
      voiceName: '7a62541e-5492-410e-95ff-3abd096fce87',
      cartesiaApiKey: 'fake-cartesia-key',
      language: 'ru',
      genderFilter: 'male',
      enableFallback: true,
      spawnFn,
      edgeScriptPath: 'bridge.py',
      pythonPath: 'python',
    },
  });
  utter.speak();
  for (let i = 0; i < 12; i++) await flush();

  assert.equal(fetchUrls.length, 2, 'tried Cartesia then Gemini');
  assert.match(fetchUrls[0], /cartesia\.ai/);
  assert.match(fetchUrls[1], /generativelanguage\.googleapis\.com/);
  assert.equal(calls.starts, 1, 'onStart emitted strictly once');
  assert.deepEqual(calls.fallbacks.map((f) => [f[0], f[1]]), [
    ['cartesia', 'gemini'],
    ['gemini', 'edge'],
  ]);
  assert.deepEqual(calls.backends, [['edge', 'edge:default', true]]);
  assert.equal(calls.audio.length, 2);
  assert.equal(calls.audio[0][2], 'audio/mpeg');
  assert.equal(calls.audio[1][1], true);
  assert.deepEqual(calls.errors, []);
});

function makeFakeDaemonSpawn(responder) {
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
          if (msg.type === 'cancel') continue;
          requests.push(msg);
          setImmediate(() => {
            const reply = responder(msg, requests.length);
            if (reply.firstAudio !== false) {
              proc.stdout.emit('data', Buffer.from(JSON.stringify({ id: msg.id, type: 'first_audio' }) + '\n'));
            }
            if (reply.error) {
              proc.stdout.emit('data', Buffer.from(JSON.stringify({
                id: msg.id,
                type: 'error',
                code: reply.code || 'tts_net',
                error: reply.error,
              }) + '\n'));
            } else {
              const data = Buffer.from(reply.mp3 || `MP3:${msg.text}`);
              proc.stdout.emit('data', Buffer.from(JSON.stringify({
                id: msg.id,
                type: 'done',
                b64: data.toString('base64'),
                bytes: data.length,
              }) + '\n'));
            }
          });
        }
      },
      end() { this.destroyed = true; },
    };
    proc.kill = () => { proc.killed = true; };
    setImmediate(() => {
      proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'ready' }) + '\n'));
    });
    return proc;
  };
  return { spawnFn, requests, getSpawnCount: () => spawnCount };
}

test('splitSpeechSegments and isTransientEdgeError handle real-world Russian text and Microsoft 1006 drops', () => {
  assert.deepEqual(splitSpeechSegments('Короткая фраза.'), ['Короткая фраза.']);
  const longText = 'Первое предложение достаточно длинное, чтобы включить потоковую разбивку речи. Второе предложение должно прийти сразу следом. Значение 1.5 и т.д. не должно ломаться.';
  const segs = splitSpeechSegments(longText, { splitThreshold: 60, maxChars: 140 });
  assert.ok(segs.length >= 2, `expected >= 2 segments, got ${segs.length}`);
  assert.ok(segs.some((s) => s.includes('1.5') && s.includes('т.д.')), 'decimal/abbreviation kept intact');

  assert.equal(isTransientEdgeError('tts_net', 'ConnectionClosedBeforeAudio: close code 1006 rate limiting'), true);
  assert.equal(isTransientEdgeError('tts_net', 'edge-tts returned no audio chunks'), true);
  assert.equal(isTransientEdgeError('tts_auth', 'MISSING_EDGE_TTS: pip install edge-tts>=7.3.0'), false);
});

test('EdgeDaemon reuses a single Python process, retries transient 1006 once, and streams sentence segments', async () => {
  let reqIdx = 0;
  const fake = makeFakeDaemonSpawn((msg) => {
    reqIdx += 1;
    if (reqIdx === 2) {
      return {
        firstAudio: false,
        error: 'ConnectionClosedBeforeAudio: close code 1006 rate limiting',
      };
    }
    return { mp3: `AUDIO(${msg.text})` };
  });

  try {
    const events1 = [];
    await synthesizeEdge({
      text: 'Первая короткая фраза.',
      opts: {
        useDaemon: true,
        spawnFn: fake.spawnFn,
        pythonPath: 'fake-py',
        edgeScriptPath: 'daemon-test-1.py',
        edgeRetryDelayMs: 0,
      },
      log: () => {},
      isCanceled: () => false,
      beginRequest: () => null,
      emitEmptyDone: () => events1.push(['empty']),
      emitAudioDone: (b64, mime) => events1.push(['done', Buffer.from(b64, 'base64').toString('utf8'), mime]),
      emitAudioChunk: (b64, mime, _s, stream) => events1.push(['chunk', Buffer.from(b64, 'base64').toString('utf8'), mime, stream]),
      finishAudioStream: (mime) => events1.push(['finish', mime]),
      emitError: (code, msg) => events1.push(['err', code, msg]),
    });

    assert.equal(fake.getSpawnCount(), 1);
    assert.deepEqual(events1, [['done', 'AUDIO(Первая короткая фраза.)', 'audio/mpeg']]);

    const events2 = [];
    const longText = 'Это первое предложение достаточно длинное для запуска потоковой озвучки. А это второе предложение идёт сразу следом за первым.';
    await synthesizeEdge({
      text: longText,
      opts: {
        useDaemon: true,
        spawnFn: fake.spawnFn,
        pythonPath: 'fake-py',
        edgeScriptPath: 'daemon-test-1.py',
        edgeRetryDelayMs: 0,
        edgeSplitThreshold: 50,
      },
      log: () => {},
      isCanceled: () => false,
      beginRequest: () => null,
      emitEmptyDone: () => events2.push(['empty']),
      emitAudioDone: (b64, mime) => events2.push(['done', Buffer.from(b64, 'base64').toString('utf8'), mime]),
      emitAudioChunk: (b64, mime, _s, stream) => events2.push(['chunk', Buffer.from(b64, 'base64').toString('utf8'), mime, stream]),
      finishAudioStream: (mime) => events2.push(['finish', mime]),
      emitError: (code, msg) => events2.push(['err', code, msg]),
    });

    assert.equal(fake.getSpawnCount(), 1, 'same warm daemon reused across utterances');
    assert.equal(events2.filter((e) => e[0] === 'err').length, 0, 'transient 1006 recovered silently via retry');
    assert.equal(events2.filter((e) => e[0] === 'chunk' && e[3] === true).length, 2);
    assert.equal(events2.at(-1)[0], 'finish');
  } finally {
    shutdownEdgeDaemons();
  }
});

test('TtsUtterance tags persistent Edge TTS failure with provider=edge', async () => {
  const fake = makeFakeDaemonSpawn(() => ({
    firstAudio: false,
    error: 'ConnectionClosedBeforeAudio: close code 1006 rate limiting',
  }));
  const errors = [];
  try {
    const utter = new TtsUtterance({
      id: 'edge-fail',
      apiKey: '',
      text: 'Тест ошибки Edge.',
      handlers: {
        onError: (code, msg, provider) => errors.push([code, msg, provider]),
      },
      opts: {
        modelId: 'edge:default',
        useDaemon: true,
        spawnFn: fake.spawnFn,
        pythonPath: 'fake-py',
        edgeScriptPath: 'daemon-test-fail.py',
        edgeRetryDelayMs: 0,
      },
    });
    utter.speak();
    for (let i = 0; i < 12; i++) await flush();

    assert.equal(fake.requests.length, 2, '1 initial attempt + 1 retry');
    assert.equal(errors.length, 1);
    assert.equal(errors[0][2], 'edge');
    assert.match(errors[0][1], /ConnectionClosedBeforeAudio/);
  } finally {
    resetEdgeCooldown();
    shutdownEdgeDaemons();
  }
});

test('TtsUtterance falls back Gemini -> Edge TTS (1006) -> Silero and puts Edge in cooldown', async () => {
  resetEdgeCooldown();
  const spawnFn = (_cmd, args) => {
    const isSilero = args.some((a) => String(a).includes('silero'));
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
          if (msg.type === 'stop') { setImmediate(() => proc.emit('close', 0)); continue; }
          if (msg.type === 'cancel') continue;
          setImmediate(() => {
            if (!isSilero) {
              proc.stdout.emit('data', Buffer.from(JSON.stringify({
                id: msg.id,
                type: 'error',
                code: 'tts_net',
                error: 'ConnectionClosedBeforeAudio: close code 1006',
              }) + '\n'));
            } else {
              const wav = Buffer.from('RIFFsilero-fallback');
              proc.stdout.emit('data', Buffer.from(JSON.stringify({
                id: msg.id,
                type: 'done',
                b64: wav.toString('base64'),
                bytes: wav.length,
                synthMs: 42,
              }) + '\n'));
            }
          });
        }
      },
      end() { this.destroyed = true; },
    };
    proc.kill = () => {};
    setImmediate(() => {
      proc.stdout.emit('data', Buffer.from(JSON.stringify(
        isSilero ? { type: 'ready', device: 'cpu', model: 'v4_ru', speakers: ['xenia', 'baya'] } : { type: 'ready' }
      ) + '\n'));
    });
    return proc;
  };
  const fetchFn = async () => ({
    ok: false,
    status: 429,
    text: async () => 'RESOURCE_EXHAUSTED quota',
    arrayBuffer: async () => new ArrayBuffer(0),
  });
  const calls = { backends: [], fallbacks: [], audio: [], errors: [] };
  try {
    const utter = new TtsUtterance({
      id: 'fb-silero',
      apiKey: 'fake-key',
      text: 'Проверка полного отката до Silero.',
      fetch: fetchFn,
      handlers: {
        onBackend: (b, m, fb) => calls.backends.push([b, m, fb]),
        onFallback: (from, to, m) => calls.fallbacks.push([from, to, m]),
        onAudio: (b64, done, mime) => calls.audio.push([b64, done, mime]),
        onError: (c, m, p) => calls.errors.push([c, m, p]),
      },
      opts: {
        modelId: 'gemini-3.8-flash-lite-tts',
        voiceName: 'Aoede',
        language: 'ru',
        genderFilter: 'female',
        enableFallback: true,
        useDaemon: true,
        spawnFn,
        pythonPath: 'fake-py',
        edgeScriptPath: 'fb-edge.py',
        sileroScriptPath: 'fb-silero.py',
        edgeRetryDelayMs: 0,
      },
    });
    utter.speak();
    for (let i = 0; i < 20; i++) await flush();

    assert.deepEqual(calls.fallbacks.map((f) => [f[0], f[1]]), [
      ['gemini', 'edge'],
      ['edge', 'silero'],
    ]);
    assert.deepEqual(calls.backends, [['silero', 'silero:v4_ru', true]]);
    assert.equal(Buffer.from(calls.audio[0][0], 'base64').toString('utf8'), 'RIFFsilero-fallback');
    assert.equal(calls.audio[0][2], 'audio/wav');
    assert.deepEqual(calls.errors, []);
    assert.equal(isEdgeInCooldown(), true);
  } finally {
    resetEdgeCooldown();
    shutdownEdgeDaemons();
    shutdownSileroDaemons();
  }
});

test('TtsUtterance falls back Cartesia (402 billing) -> Gemini (429) -> Edge (1006) -> Silero', async () => {
  resetEdgeCooldown();
  const spawnFn = (_cmd, args) => {
    const isSilero = args.some((a) => String(a).includes('silero'));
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
          if (msg.type === 'stop') { setImmediate(() => proc.emit('close', 0)); continue; }
          if (msg.type === 'cancel') continue;
          setImmediate(() => {
            if (!isSilero) {
              proc.stdout.emit('data', Buffer.from(JSON.stringify({
                id: msg.id,
                type: 'error',
                code: 'tts_net',
                error: 'ConnectionClosedBeforeAudio: close code 1006',
              }) + '\n'));
            } else {
              const wav = Buffer.from('RIFFcartesia-chain-silero');
              proc.stdout.emit('data', Buffer.from(JSON.stringify({
                id: msg.id,
                type: 'done',
                b64: wav.toString('base64'),
                bytes: wav.length,
                synthMs: 38,
              }) + '\n'));
            }
          });
        }
      },
      end() { this.destroyed = true; },
    };
    proc.kill = () => {};
    setImmediate(() => {
      proc.stdout.emit('data', Buffer.from(JSON.stringify(
        isSilero ? { type: 'ready', device: 'cpu', model: 'v4_ru', speakers: ['xenia', 'baya'] } : { type: 'ready' }
      ) + '\n'));
    });
    return proc;
  };
  const seen = [];
  const fetchFn = async (url) => {
    const u = String(url);
    seen.push(u);
    if (u.includes('cartesia.ai')) {
      return { ok: false, status: 402, text: async () => 'payment required', arrayBuffer: async () => new ArrayBuffer(0) };
    }
    return { ok: false, status: 429, text: async () => 'quota exceeded', arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const calls = { backends: [], fallbacks: [], audio: [], errors: [] };
  try {
    const utter = new TtsUtterance({
      id: 'fb-full-4',
      apiKey: 'fake-gemini-key',
      text: 'Проверка полной четырёхступенчатой цепочки.',
      fetch: fetchFn,
      handlers: {
        onBackend: (b, m, fb) => calls.backends.push([b, m, fb]),
        onFallback: (from, to, m) => calls.fallbacks.push([from, to, m]),
        onAudio: (b64, done, mime) => calls.audio.push([b64, done, mime]),
        onError: (c, m, p) => calls.errors.push([c, m, p]),
      },
      opts: {
        modelId: 'cartesia:sonic-3.6',
        voiceName: '7a62541e-5492-410e-95ff-3abd096fce87',
        cartesiaApiKey: 'fake-cartesia-key',
        language: 'ru',
        genderFilter: 'female',
        enableFallback: true,
        useDaemon: true,
        spawnFn,
        pythonPath: 'fake-py',
        edgeScriptPath: 'fb4-edge.py',
        sileroScriptPath: 'fb4-silero.py',
        edgeRetryDelayMs: 0,
      },
    });
    utter.speak();
    for (let i = 0; i < 24; i++) await flush();

    assert.equal(seen.length, 2);
    assert.match(seen[0], /cartesia\.ai/);
    assert.match(seen[1], /generativelanguage\.googleapis\.com/);
    assert.deepEqual(calls.fallbacks.map((f) => [f[0], f[1]]), [
      ['cartesia', 'gemini'],
      ['gemini', 'edge'],
      ['edge', 'silero'],
    ]);
    assert.deepEqual(calls.backends, [['silero', 'silero:v4_ru', true]]);
    assert.equal(Buffer.from(calls.audio[0][0], 'base64').toString('utf8'), 'RIFFcartesia-chain-silero');
    assert.deepEqual(calls.errors, []);
  } finally {
    resetEdgeCooldown();
    shutdownEdgeDaemons();
    shutdownSileroDaemons();
  }
});

test('cleanPythonEnv strips Gemini, Cartesia, and OpenAI API keys', () => {
  const { cleanPythonEnv } = require('../providers/tts/edge-tts.js');
  const keys = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CARTESIA_API_KEY', 'OPENAI_API_KEY'];
  const prev = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    process.env[k] = `secret-${k}`;
  }
  try {
    const cleaned = cleanPythonEnv({ PYTHONIOENCODING: 'utf-8' });
    assert.equal(cleaned.PYTHONIOENCODING, 'utf-8');
    for (const k of keys) assert.equal(cleaned[k], undefined, `${k} must be stripped`);
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
});
