'use strict';

/**
 * providers/tts/registry.js — Pluggable TTS utterance dispatcher with optional
 * automatic fallback chain: cartesia:* -> Gemini -> Edge TTS -> Silero (local).
 */

const {
  DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_VOICE,
  DEFAULT_CARTESIA_MODEL,
  DEFAULT_EDGE_TTS_MODEL,
  DEFAULT_SILERO_TTS_MODEL,
  SUPPORTED_GEMINI_VOICE_NAMES,
  DEFAULT_SAMPLE_RATE,
  isCartesiaModel,
  isEdgeModel,
  isSileroModel,
  isOpenAiTtsModel,
  ttsProviderOf,
  pickFallbackVoice,
  normalizeCartesiaModelId,
} = require('../../../packages/shared/catalog.js');
const { chunkText, pcmToWav, extractAudioPayload, audioToWav, MAX_CHUNK } = require('../../audio/wav.js');
const {
  GEMINI_API_BASE,
  normalizeModelId,
  buildTtsUrl,
  buildTtsRequest,
  isAuthFailure,
  httpErrorCode,
  synthesizeGemini,
} = require('./gemini-rest.js');
const { synthesizeCartesia } = require('./cartesia-rest.js');
const { synthesizeEdge, shutdownEdgeDaemons } = require('./edge-tts.js');
const { synthesizeSilero, shutdownSileroDaemons } = require('./silero-tts.js');
const { synthesizeOpenAI } = require('./openai-realtime.js');

const FALLBACK_PROTO_RE = /\b(402|404|408|429|500|502|503|504)\b|quota|rate.?limit|exhausted|balance|credits|insufficient|payment|billing|subscription|unavailable|overloaded|retired|deprecated|limit/i;
const EDGE_COOLDOWN_MS = 3 * 60 * 1000;
const EDGE_FALLBACK_TIMEOUT_MS = 5000;

let edgeCooldownUntil = 0;

function markEdgeCooldown(ms, nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const until = now + Math.max(0, typeof ms === 'number' ? ms : EDGE_COOLDOWN_MS);
  if (until > edgeCooldownUntil) edgeCooldownUntil = until;
}

function isEdgeInCooldown(nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  return edgeCooldownUntil > now;
}

function resetEdgeCooldown() {
  edgeCooldownUntil = 0;
}

function isFallbackEligible(code, message) {
  if (code === 'tts_auth' || code === 'tts_net') return true;
  if (code === 'tts_proto') return FALLBACK_PROTO_RE.test(String(message || ''));
  return false;
}

function supportsSileroFallback(opts) {
  const raw = opts && typeof opts.language === 'string' ? opts.language.trim().toLowerCase() : 'ru';
  if (!raw || raw === 'auto') return true;
  return raw === 'ru' || raw.indexOf('ru-') === 0;
}

function buildFallbackChain(modelId, opts) {
  const primary = String(modelId || DEFAULT_GEMINI_TTS_MODEL).trim() || DEFAULT_GEMINI_TTS_MODEL;
  if (opts && Array.isArray(opts.fallbackChain) && opts.fallbackChain.length) {
    return opts.fallbackChain.slice();
  }
  if (!(opts && opts.enableFallback === true)) return [primary];
  const provider = ttsProviderOf(primary);
  const tail = supportsSileroFallback(opts) ? [DEFAULT_SILERO_TTS_MODEL] : [];
  const skipEdge = !(opts && opts.ignoreCooldown) && isEdgeInCooldown() && provider !== 'edge' && tail.length > 0;
  if (provider === 'cartesia') {
    return skipEdge
      ? [primary, DEFAULT_GEMINI_TTS_MODEL, ...tail]
      : [primary, DEFAULT_GEMINI_TTS_MODEL, DEFAULT_EDGE_TTS_MODEL, ...tail];
  }
  if (provider === 'gemini') {
    return skipEdge
      ? [primary, ...tail]
      : [primary, DEFAULT_EDGE_TTS_MODEL, ...tail];
  }
  if (provider === 'edge') {
    return [primary, ...tail];
  }
  if (provider === 'openai') {
    // OpenAI is standalone/opt-in only: never falls through to another provider.
    return [primary];
  }
  if (provider === 'silero') {
    return [primary];
  }
  // Any other/custom/paid TTS provider falls through Gemini -> Edge TTS -> Silero.
  return skipEdge
    ? [primary, DEFAULT_GEMINI_TTS_MODEL, ...tail]
    : [primary, DEFAULT_GEMINI_TTS_MODEL, DEFAULT_EDGE_TTS_MODEL, ...tail];
}

function providerLabel(provider) {
  if (provider === 'cartesia') return 'Cartesia';
  if (provider === 'openai') return 'OpenAI';
  if (provider === 'silero') return 'Silero';
  if (provider === 'edge') return 'Edge TTS';
  return 'Gemini';
}

class TtsUtterance {
  constructor({ id, apiKey, text, fetch: fetchFn, handlers = {}, opts = {} }) {
    this.id = id;
    this.apiKey = apiKey;
    this.text = text;
    this.fetchFn = opts.fetch || fetchFn || globalThis.fetch;
    this.h = handlers;
    this.o = opts;
    this.state = 'idle';
    this.canceled = false;
    this.finalized = false;
    this._abort = null;
    this._abortListeners = [];
    this._emittedStart = false;
  }

  _log(level, msg) {
    try { this.h.log?.(level, msg); } catch (_) { /* ignore */ }
  }

  _emit(event, ...args) {
    try { this.h[event]?.(...args); } catch (_) { /* ignore */ }
  }

  _emitError(code, message, provider) {
    if (this.canceled || this.finalized || this.state === 'failed') return;
    this.state = 'failed';
    this._log('error', `TTS '${code}' (${provider || 'unknown'}): ${message}`);
    this._emit('onError', code, message, provider);
  }

  _runAbortListeners() {
    const list = this._abortListeners.slice();
    this._abortListeners.length = 0;
    for (const fn of list) {
      try { fn(); } catch (_) { /* ignore */ }
    }
  }

  speak() {
    const requestedModel = String(this.o.modelId || DEFAULT_GEMINI_TTS_MODEL).trim() || DEFAULT_GEMINI_TTS_MODEL;
    const chain = buildFallbackChain(requestedModel, this.o);
    this._runAttempt(chain, 0);
  }

  _runAttempt(chain, index) {
    if (this.canceled || this.finalized) return;
    const modelId = chain[index];
    const provider = ttsProviderOf(modelId);
    const isFallbackAttempt = index > 0;
    const baseOverride = isFallbackAttempt
      ? {
        modelId,
        voiceName: pickFallbackVoice(provider, this.o.language, this.o.genderFilter),
      }
      : {};
    if (provider === 'edge' && (isFallbackAttempt || index + 1 < chain.length)) {
      baseOverride.edgeMaxRetries = typeof this.o.edgeFallbackMaxRetries === 'number' ? this.o.edgeFallbackMaxRetries : 0;
      if (typeof this.o.edgeIdleTimeoutMs !== 'number') {
        baseOverride.edgeIdleTimeoutMs = EDGE_FALLBACK_TIMEOUT_MS;
      }
    }
    const attemptOpts = Object.keys(baseOverride).length
      ? Object.assign({}, this.o, baseOverride)
      : this.o;
    const self = this;
    let attemptFailed = false;
    let emittedBackend = false;
    let emittedAnyAudio = false;

    const adapterCtx = {
      apiKey: this.apiKey,
      text: this.text,
      opts: attemptOpts,
      fetchFn: this.fetchFn,
      log: (level, msg) => self._log(level, msg),
      isCanceled: () => self.canceled || attemptFailed,
      onAbort: (fn) => { if (typeof fn === 'function') self._abortListeners.push(fn); },
      beginRequest: (summary) => {
        self.state = 'connecting';
        self._abort = typeof AbortController === 'function' ? new AbortController() : null;
        self._log('debug', `TTS ${self.id}: ${summary}`);
        if (!self._emittedStart) {
          self._emittedStart = true;
          self._emit('onStart');
        }
        return self._abort;
      },
      emitEmptyDone: () => {
        self.state = 'done';
        self.finalized = true;
        if (!self._emittedStart) {
          self._emittedStart = true;
          self._emit('onStart');
        }
        if (!emittedBackend) {
          emittedBackend = true;
          self._emit('onBackend', provider, modelId, isFallbackAttempt);
        }
        self._emit('onAudio', '', true, 'audio/wav');
      },
      emitAudioChunk: (b64, mimeType, summary, stream) => {
        if (self.canceled || self.finalized) return;
        if (provider === 'edge') resetEdgeCooldown();
        emittedAnyAudio = true;
        self.state = 'streaming';
        if (summary) self._log('debug', `TTS ${self.id}: ${summary}`);
        if (!emittedBackend) {
          emittedBackend = true;
          self._emit('onBackend', provider, modelId, isFallbackAttempt);
        }
        self._emit('onAudio', b64, false, mimeType || 'audio/wav', stream === true);
      },
      finishAudioStream: (mimeType, summary) => {
        if (self.canceled || self.finalized) return;
        self.state = 'done';
        self.finalized = true;
        self._abortListeners.length = 0;
        if (summary) self._log('debug', `TTS ${self.id}: ${summary}`);
        if (!emittedBackend) {
          emittedBackend = true;
          self._emit('onBackend', provider, modelId, isFallbackAttempt);
        }
        self._emit('onAudio', '', true, mimeType || 'audio/wav', true);
      },
      emitAudioDone: (b64, mimeType, summary) => {
        if (provider === 'edge') resetEdgeCooldown();
        self.state = 'done';
        self.finalized = true;
        emittedAnyAudio = true;
        self._abortListeners.length = 0;
        self._log('debug', `TTS ${self.id}: ${summary}`);
        if (!emittedBackend) {
          emittedBackend = true;
          self._emit('onBackend', provider, modelId, isFallbackAttempt);
        }
        self._emit('onAudio', b64, false, mimeType || 'audio/wav', false);
        self._emit('onAudio', '', true, mimeType || 'audio/wav', false);
      },
      emitWavDone: (b64, summary) => {
        adapterCtx.emitAudioDone(b64, 'audio/wav', summary);
      },
      emitError: (code, msg) => {
        if (attemptFailed || self.canceled || self.finalized) return;
        attemptFailed = true;
        self._abortListeners.length = 0;
        if (provider === 'edge' && (code === 'tts_net' || code === 'tts_proto' || code === 'tts_auth')) {
          markEdgeCooldown(EDGE_COOLDOWN_MS);
        }
        const hasNext = index + 1 < chain.length;
        if (!emittedAnyAudio && hasNext && isFallbackEligible(code, msg)) {
          const nextModel = chain[index + 1];
          const nextProvider = ttsProviderOf(nextModel);
          self._log('warn', `TTS fallback ${provider}(${modelId}) -> ${nextProvider}(${nextModel}): ${code} ${msg}`);
          self._emit('onFallback', provider, nextProvider, nextModel, `${providerLabel(provider)} недоступен, перехожу на ${providerLabel(nextProvider)}.`, msg);
          self._runAttempt(chain, index + 1);
          return;
        }
        self._emitError(code, msg, provider);
      },
    };

    let run;
    if (isCartesiaModel(modelId)) run = synthesizeCartesia(adapterCtx, modelId);
    else if (isOpenAiTtsModel(modelId)) run = synthesizeOpenAI(adapterCtx);
    else if (isSileroModel(modelId)) run = synthesizeSilero(adapterCtx, modelId);
    else if (isEdgeModel(modelId)) run = synthesizeEdge(adapterCtx, modelId);
    else run = synthesizeGemini(adapterCtx, modelId);

    Promise.resolve(run).catch((err) => {
      if (self.canceled || attemptFailed) return;
      adapterCtx.emitError('tts_net', `TTS request failed: ${err && err.message ? err.message : String(err)}`);
    });
  }

  cancel() {
    if (this.canceled || this.finalized || this.state === 'failed' || this.state === 'done') return;
    this.canceled = true;
    this.state = 'canceled';
    this._log('debug', `TTS ${this.id} canceled`);
    try { this._abort?.abort(); } catch (_) { /* ignore */ }
    this._runAbortListeners();
    this._emit('onCanceled');
  }

  abort() {
    this.canceled = true;
    this.finalized = true;
    this.state = 'done';
    try { this._abort?.abort(); } catch (_) { /* ignore */ }
    this._runAbortListeners();
  }
}

module.exports = {
  GEMINI_API_BASE,
  DEFAULT_MODEL: DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_VOICE_NAME: DEFAULT_GEMINI_VOICE,
  DEFAULT_CARTESIA_MODEL,
  DEFAULT_EDGE_TTS_MODEL,
  DEFAULT_SILERO_TTS_MODEL,
  SUPPORTED_VOICES: SUPPORTED_GEMINI_VOICE_NAMES,
  DEFAULT_SAMPLE_RATE,
  MAX_CHUNK,
  chunkText,
  normalizeModelId,
  normalizeCartesiaModelId,
  buildTtsUrl,
  buildTtsRequest,
  pcmToWav,
  extractAudioPayload,
  audioToWav,
  isAuthFailure,
  httpErrorCode,
  isFallbackEligible,
  buildFallbackChain,
  markEdgeCooldown,
  isEdgeInCooldown,
  resetEdgeCooldown,
  shutdownEdgeDaemons,
  shutdownSileroDaemons,
  TtsUtterance,
};
