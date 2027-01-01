'use strict';

/**
 * tinyasr-worker.js — Worker thread running tinyasr WebAssembly off the
 * voice-link event loop.
 *
 * Accepts PCM16LE 16 kHz mono audio chunks, emits JSON-like control objects:
 *   { type: 'ready', backend: 'tinyasr', model, wasmVariant, language }
 *   { type: 'partial', text }
 *   { type: 'committed', text }
 *   { type: 'error', code, message }
 *   { type: 'stopped' }
 */

const fs = require('node:fs');
const zlib = require('node:zlib');
const { performance } = require('node:perf_hooks');
const { parentPort, workerData } = require('node:worker_threads');

const dec = new TextDecoder();
const enc = new TextEncoder();

function readMaybeGunzip(filePath) {
  const raw = fs.readFileSync(filePath);
  if (filePath.toLowerCase().endsWith('.gz')) {
    return zlib.gunzipSync(raw);
  }
  return raw;
}

function joinWords(words) {
  if (!Array.isArray(words) || words.length === 0) return '';
  let out = '';
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!w) continue;
    const text = typeof w === 'string' ? w : String(w.text || '');
    if (!text) continue;
    const join = typeof w === 'object' && w.join === true;
    if (!out || join || out.endsWith('\n') || text === '\n' || text === '\n\n') {
      out += text;
    } else {
      out += ' ' + text;
    }
  }
  return out.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
}

function resolveSessionLanguage(available, hint) {
  const langs = Array.isArray(available) ? available.filter(Boolean) : [];
  if (!langs.length) return 'ru';
  const raw = String(hint || '').trim().toLowerCase();
  const base = raw.split(/[-_]/)[0];
  if (raw && raw !== 'auto') {
    for (const l of langs) {
      if (l.toLowerCase() === raw) return l;
    }
    for (const l of langs) {
      if (l.toLowerCase() === base || l.toLowerCase().split(/[-_]/)[0] === base) return l;
    }
  }
  for (const l of langs) {
    if (l.toLowerCase() === 'ru') return l;
  }
  return langs[0];
}

function createWasmRuntime(exports) {
  const mem = () => new Uint8Array(exports.memory.buffer);
  const str = (p) => {
    if (!p) return '';
    const m = mem();
    let e = p;
    while (m[e] !== 0) e++;
    return dec.decode(m.subarray(p, e));
  };
  const put = (bytes) => {
    const p = exports.tinyasr_alloc(bytes.length);
    mem().set(bytes, p);
    return [p, bytes.length];
  };
  const cstr = (s) => put(enc.encode(String(s || '') + '\0'));
  const free = ([p, n]) => exports.tinyasr_dealloc(p, n);
  const withPcm = (floats, fn) => {
    const p = exports.tinyasr_alloc(floats.length * 4);
    new Float32Array(exports.memory.buffer, p, floats.length).set(floats);
    try {
      return fn(p);
    } finally {
      exports.tinyasr_dealloc(p, floats.length * 4);
    }
  };
  return { x: exports, mem, str, put, cstr, free, withPcm };
}

function pcm16ToFloat32(bytes, carry) {
  let buf = bytes;
  if (carry && carry.length) {
    buf = Buffer.concat([carry, bytes]);
  }
  const usable = buf.length - (buf.length % 2);
  const nextCarry = usable < buf.length ? Buffer.from(buf.subarray(usable)) : null;
  const samples = usable / 2;
  const floats = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const v = buf.readInt16LE(i * 2);
    floats[i] = v < 0 ? v / 32768 : v / 32767;
  }
  return { floats, nextCarry };
}

async function runWorker() {
  const cfg = workerData || {};
  const modelName = String(cfg.modelName || 'en-ru-uk');
  const beam = (typeof cfg.beam === 'number' && cfg.beam >= 0) ? Math.floor(cfg.beam) : 1;
  const wasmPath = String(cfg.wasmPath || '');
  const wasmVariant = String(cfg.wasmVariant || 'plain');
  const modelPath = String(cfg.modelPath || '');
  const vadPath = String(cfg.vadPath || '');

  let rt = null;
  let modelPtr = 0;
  let sessionPtr = 0;
  let sessionLang = 'ru';
  let carry = null;
  let lastPartial = '';
  let hadAudio = false;
  let stopped = false;
  const LEAD_SILENCE = new Float32Array(6400); // 400 ms @ 16 kHz — primes silero_vad/Zipformer before short barge-in words
  const TAIL_SILENCE = new Float32Array(9600); // 600 ms @ 16 kHz — lets short words flush cleanly before finish()

  const post = (msg) => {
    try { parentPort.postMessage(msg); } catch (_) { /* ignore */ }
  };

  function emitEvents(jsonText) {
    if (!jsonText) return;
    let events;
    try { events = JSON.parse(jsonText); } catch (_) { return; }
    if (!Array.isArray(events)) return;
    for (const ev of events) {
      if (!ev || typeof ev.type !== 'string') continue;
      if (ev.type === 'commit') {
        const text = joinWords(ev.words);
        if (text) {
          lastPartial = '';
          post({ type: 'committed', text });
        }
      } else if (ev.type === 'partial') {
        const openWords = Array.isArray(ev.open) ? ev.open : [];
        const tailWords = Array.isArray(ev.tail) ? ev.tail : [];
        const text = joinWords(openWords.concat(tailWords));
        if (text && text !== lastPartial) {
          lastPartial = text;
          post({ type: 'partial', text });
        }
      }
    }
  }

  function createSession() {
    const l = rt.cstr(sessionLang);
    const err = rt.x.tinyasr_alloc(512);
    rt.mem()[err] = 0;
    const ptr = rt.x.tinyasr_session_new(modelPtr, l[0], rt.x.tinyasr_clock(), beam, 0, err, 512);
    rt.free(l);
    const msg = rt.str(err);
    rt.x.tinyasr_dealloc(err, 512);
    if (!ptr) {
      throw new Error(msg || `Failed to create tinyasr session for '${sessionLang}'`);
    }
    return ptr;
  }

  function flushSession(reopen) {
    if (!rt || !sessionPtr) return;
    try {
      if (hadAudio) {
        const tailJson = rt.withPcm(TAIL_SILENCE, (ptr) => rt.str(rt.x.tinyasr_session_push(sessionPtr, ptr, TAIL_SILENCE.length)));
        emitEvents(tailJson);
      }
      const jsonText = rt.str(rt.x.tinyasr_session_finish(sessionPtr));
      emitEvents(jsonText);
    } finally {
      rt.x.tinyasr_session_free(sessionPtr);
      sessionPtr = 0;
      lastPartial = '';
      carry = null;
      hadAudio = false;
    }
    if (reopen && modelPtr && !stopped) {
      sessionPtr = createSession();
    }
  }

  function cleanup() {
    if (rt && sessionPtr) {
      try { rt.x.tinyasr_session_free(sessionPtr); } catch (_) { /* ignore */ }
      sessionPtr = 0;
    }
    if (rt && modelPtr) {
      try { rt.x.tinyasr_free(modelPtr); } catch (_) { /* ignore */ }
      modelPtr = 0;
    }
  }

  try {
    const wasmBytes = fs.readFileSync(wasmPath);
    if (!WebAssembly.validate(wasmBytes)) {
      throw new Error(`WASM module is invalid on this Node runtime: ${wasmPath}`);
    }
    const { instance } = await WebAssembly.instantiate(wasmBytes, {
      env: { now: () => performance.now() / 1000 },
    });
    rt = createWasmRuntime(instance.exports);

    const asrBytes = readMaybeGunzip(modelPath);
    const vadBytes = readMaybeGunzip(vadPath);
    const a = rt.put(asrBytes);
    const v = rt.put(vadBytes);
    const err = rt.x.tinyasr_alloc(256);
    rt.mem()[err] = 0;
    modelPtr = rt.x.tinyasr_load(a[0], a[1], v[0], v[1], err, 256);
    rt.free(a);
    rt.free(v);
    const loadErr = rt.str(err);
    rt.x.tinyasr_dealloc(err, 256);
    if (!modelPtr) {
      throw new Error(loadErr || `Failed to load tinyasr model: ${modelPath}`);
    }

    const langCount = rt.x.tinyasr_lang_count(modelPtr);
    const langs = [];
    for (let i = 0; i < langCount; i++) {
      langs.push(rt.str(rt.x.tinyasr_lang(modelPtr, i)));
    }
    sessionLang = resolveSessionLanguage(langs, cfg.language);
    sessionPtr = createSession();

    post({
      type: 'ready',
      backend: 'tinyasr',
      model: `tinyasr:${modelName}`,
      wasmVariant,
      language: sessionLang,
      languages: langs,
    });
  } catch (err) {
    cleanup();
    post({
      type: 'error',
      code: 'stt_proto',
      message: err && err.message ? err.message : String(err),
    });
    post({ type: 'stopped' });
    return;
  }

  parentPort.on('message', (msg) => {
    if (stopped || !msg || typeof msg.type !== 'string') return;
    try {
      if (msg.type === 'audio' && msg.data) {
        if (!sessionPtr) return;
        const raw = Buffer.isBuffer(msg.data) ? msg.data : Buffer.from(msg.data);
        if (!raw.length) return;
        const conv = pcm16ToFloat32(raw, carry);
        carry = conv.nextCarry;
        if (!conv.floats.length) return;
        if (!hadAudio) {
          const leadJson = rt.withPcm(LEAD_SILENCE, (ptr) => rt.str(rt.x.tinyasr_session_push(sessionPtr, ptr, LEAD_SILENCE.length)));
          emitEvents(leadJson);
          hadAudio = true;
        }
        const jsonText = rt.withPcm(conv.floats, (ptr) => rt.str(rt.x.tinyasr_session_push(sessionPtr, ptr, conv.floats.length)));
        emitEvents(jsonText);
      } else if (msg.type === 'commit') {
        flushSession(true);
      } else if (msg.type === 'stop') {
        stopped = true;
        flushSession(false);
        cleanup();
        post({ type: 'stopped' });
        parentPort.close();
      }
    } catch (err) {
      stopped = true;
      cleanup();
      post({
        type: 'error',
        code: 'stt_proto',
        message: err && err.message ? err.message : String(err),
      });
      post({ type: 'stopped' });
      parentPort.close();
    }
  });
}

if (parentPort) {
  runWorker();
}

module.exports = {
  joinWords,
  resolveSessionLanguage,
  pcm16ToFloat32,
};
