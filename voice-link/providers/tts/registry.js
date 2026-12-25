'use strict';

/**
 * providers/tts/registry.js — Pluggable TTS utterance dispatcher.
 * Routes cartesia:* -> cartesia-rest.js, default -> gemini-rest.js.
 */

const {
  DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_VOICE,
  DEFAULT_CARTESIA_MODEL,
  SUPPORTED_GEMINI_VOICE_NAMES,
  DEFAULT_SAMPLE_RATE,
  isCartesiaModel,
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
  }

  _log(level, msg) {
    try { this.h.log?.(level, msg); } catch (_) { /* ignore */ }
  }

  _emit(event, ...args) {
    try { this.h[event]?.(...args); } catch (_) { /* ignore */ }
  }

  _emitError(code, message) {
    if (this.canceled || this.finalized || this.state === 'failed') return;
    this.state = 'failed';
    this._log('error', `TTS '${code}': ${message}`);
    this._emit('onError', code, message);
  }

  speak() {
    const modelId = String(this.o.modelId || DEFAULT_GEMINI_TTS_MODEL).trim() || DEFAULT_GEMINI_TTS_MODEL;
    const self = this;
    const adapterCtx = {
      apiKey: this.apiKey,
      text: this.text,
      opts: this.o,
      fetchFn: this.fetchFn,
      log: (level, msg) => self._log(level, msg),
      isCanceled: () => self.canceled,
      beginRequest: (summary) => {
        self.state = 'connecting';
        self._abort = typeof AbortController === 'function' ? new AbortController() : null;
        self._log('debug', `TTS ${self.id}: ${summary}`);
        self._emit('onStart');
        return self._abort;
      },
      emitEmptyDone: () => {
        self.state = 'done';
        self.finalized = true;
        self._emit('onStart');
        self._emit('onAudio', '', true);
      },
      emitWavDone: (b64, summary) => {
        self.state = 'done';
        self.finalized = true;
        self._log('debug', `TTS ${self.id}: ${summary}`);
        self._emit('onAudio', b64, false);
        self._emit('onAudio', '', true);
      },
      emitError: (code, msg) => self._emitError(code, msg),
    };

    const run = isCartesiaModel(modelId)
      ? synthesizeCartesia(adapterCtx, modelId)
      : synthesizeGemini(adapterCtx, modelId);

    Promise.resolve(run).catch((err) => {
      if (this.canceled) return;
      this._emitError('tts_net', `TTS request failed: ${err && err.message ? err.message : String(err)}`);
    });
  }

  cancel() {
    if (this.canceled || this.finalized || this.state === 'failed' || this.state === 'done') return;
    this.canceled = true;
    this.state = 'canceled';
    this._log('debug', `TTS ${this.id} canceled`);
    try { this._abort?.abort(); } catch (_) { /* ignore */ }
    this._emit('onCanceled');
  }

  abort() {
    this.canceled = true;
    this.finalized = true;
    this.state = 'done';
    try { this._abort?.abort(); } catch (_) { /* ignore */ }
  }
}

module.exports = {
  GEMINI_API_BASE,
  DEFAULT_MODEL: DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_VOICE_NAME: DEFAULT_GEMINI_VOICE,
  DEFAULT_CARTESIA_MODEL,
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
  TtsUtterance,
};
