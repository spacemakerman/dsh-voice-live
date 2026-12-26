'use strict';

/**
 * auto-stt.js — Seamless Gemini Live -> Faster-Whisper failover wrapper.
 * Starts on Gemini Live STT; on auth/protocol/startup timeout or repeated net
 * failures, smoothly switches to local Faster-Whisper and replays recent audio.
 */

const { SttSession } = require('./gemini-live.js');
const { WhisperSttSession, DEFAULT_WHISPER_MODEL } = require('./faster-whisper.js');

const DEFAULT_START_TIMEOUT_MS = 7000;
const DEFAULT_NET_ERROR_THRESHOLD = 2;
const MAX_REPLAY_BYTES = 16000 * 2 * 4; // last ~4s of 16 kHz mono s16le

const COOLDOWN_AUTH_MS = 10 * 60 * 1000;
const COOLDOWN_OVERLOAD_MS = 2 * 60 * 1000;
const COOLDOWN_TIMEOUT_MS = 60 * 1000;
const COOLDOWN_NET_MS = 60 * 1000;

const INSTANT_FALLBACK_RE = /\b(1011|429|503|504)\b|high demand|overloaded|resource.?exhausted|quota|rate.?limit|unavailable|try again later|internal error/i;

let geminiCooldownUntil = 0;
let geminiCooldownReason = '';

function isInstantFallbackError(code, message) {
  if (code === 'stt_auth' || code === 'stt_proto') return true;
  return INSTANT_FALLBACK_RE.test(String(message || ''));
}

function cooldownMsFor(code, message) {
  if (code === 'stt_auth') return COOLDOWN_AUTH_MS;
  if (INSTANT_FALLBACK_RE.test(String(message || '')) || code === 'stt_proto') return COOLDOWN_OVERLOAD_MS;
  return COOLDOWN_NET_MS;
}

function markGeminiCooldown(ms, reason, nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const until = now + Math.max(0, ms || COOLDOWN_OVERLOAD_MS);
  if (until > geminiCooldownUntil) {
    geminiCooldownUntil = until;
    geminiCooldownReason = String(reason || 'Gemini temporarily unavailable');
  }
}

function getGeminiCooldown(nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  if (geminiCooldownUntil <= now) return null;
  return {
    until: geminiCooldownUntil,
    remainingMs: geminiCooldownUntil - now,
    reason: geminiCooldownReason,
  };
}

function resetGeminiCooldown() {
  geminiCooldownUntil = 0;
  geminiCooldownReason = '';
}

class AutoSttSession {
  constructor({
    apiKey,
    connect,
    handlers = {},
    opts = {},
    primaryFactory,
    fallbackFactory,
  } = {}) {
    this.apiKey = apiKey;
    this.connect = connect;
    this.h = handlers;
    this.o = opts;
    this.primaryFactory = primaryFactory || ((args) => new SttSession(args));
    this.fallbackFactory = fallbackFactory || ((args) => new WhisperSttSession(args));
    this.active = null;
    this.backend = 'gemini';
    this.stopped = false;
    this.started = false;
    this.netErrorCount = 0;
    this.startTimer = null;
    this.recentAudio = [];
    this.recentBytes = 0;
    this.fallbackModel = opts.whisperModel || DEFAULT_WHISPER_MODEL;
    this.startTimeoutMs = typeof opts.startTimeoutMs === 'number' ? opts.startTimeoutMs : DEFAULT_START_TIMEOUT_MS;
    this.netErrorThreshold = typeof opts.netErrorThreshold === 'number' ? opts.netErrorThreshold : DEFAULT_NET_ERROR_THRESHOLD;
  }

  _log(level, msg) {
    try { this.h.log?.(level, msg); } catch (_) { /* ignore */ }
  }

  _emit(name, ...args) {
    try { this.h[name]?.(...args); } catch (_) { /* ignore */ }
  }

  _clearStartTimer() {
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
  }

  start() {
    if (this.stopped || this.active) return;

    if (!this.apiKey) {
      this._switchToFallback('Gemini API key missing');
      return;
    }

    // Pre-check: skip connecting to Gemini entirely while it is in overload/error cooldown.
    const cooldown = this.o.ignoreCooldown ? null : getGeminiCooldown();
    if (cooldown) {
      this._switchToFallback(cooldown.reason || 'Gemini temporarily unavailable');
      return;
    }

    this.backend = 'gemini';
    this._emit('onBackend', 'gemini', this.o.primaryModelId || 'gemini-transcribe-live-1', false);

    const primary = this.primaryFactory({
      apiKey: this.apiKey,
      connect: this.connect,
      handlers: {
        onStarted: (info) => {
          if (this.stopped || this.active !== primary) return;
          this._clearStartTimer();
          this.started = true;
          this.netErrorCount = 0;
          resetGeminiCooldown();
          this._emit('onStarted', { backend: 'gemini', ...(info || {}) });
        },
        onPartial: (text) => {
          if (this.stopped || this.active !== primary) return;
          this.netErrorCount = 0;
          resetGeminiCooldown();
          this._emit('onPartial', text);
        },
        onCommitted: (text) => {
          if (this.stopped || this.active !== primary) return;
          this.netErrorCount = 0;
          resetGeminiCooldown();
          this._emit('onCommitted', text);
        },
        onError: (code, message) => {
          if (this.stopped || this.active !== primary) return;
          if (isInstantFallbackError(code, message)) {
            markGeminiCooldown(cooldownMsFor(code, message), message || code);
            this._switchToFallback(message || code);
            return;
          }
          this.netErrorCount += 1;
          if (this.netErrorCount >= this.netErrorThreshold) {
            markGeminiCooldown(COOLDOWN_NET_MS, message || 'Gemini Live connection unstable');
            this._switchToFallback(message || 'Gemini Live connection unstable');
            return;
          }
          // Let Gemini attempt its first reconnect silently as a transient error.
          this._emit('onError', code, message);
        },
        onStopped: () => {
          if (this.stopped || this.active !== primary) return;
          this._emit('onStopped');
        },
        log: (level, msg) => this._log(level, msg),
      },
      opts: {
        ...this.o,
        modelId: this.o.primaryModelId || 'gemini-transcribe-live-1',
      },
    });
    this.active = primary;
    this.startTimer = setTimeout(() => {
      if (this.stopped || this.active !== primary || this.started) return;
      markGeminiCooldown(COOLDOWN_TIMEOUT_MS, 'Gemini Live startup timed out');
      this._switchToFallback('Gemini Live startup timed out');
    }, this.startTimeoutMs);
    this.startTimer.unref?.();
    primary.start();
  }

  _switchToFallback(reason) {
    if (this.stopped || this.backend === 'whisper') return;
    this._clearStartTimer();
    const old = this.active;
    this.active = null;
    if (old) {
      try { old.abort(); } catch (_) { /* ignore */ }
    }
    this.backend = 'whisper';
    this._log('warn', `Auto STT failover to Faster-Whisper (${this.fallbackModel}): ${reason}`);
    this._emit('onFallback', 'gemini', 'faster-whisper', this.fallbackModel, reason);
    this._emit('onBackend', 'whisper', `faster-whisper:${this.fallbackModel}`, true);

    const fb = this.fallbackFactory({
      handlers: {
        onStarted: (info) => {
          if (this.stopped || this.active !== fb) return;
          this.started = true;
          this._emit('onStarted', { backend: 'whisper', fallback: true, ...(info || {}) });
        },
        onPartial: (text) => {
          if (this.stopped || this.active !== fb) return;
          this._emit('onPartial', text);
        },
        onCommitted: (text) => {
          if (this.stopped || this.active !== fb) return;
          this._emit('onCommitted', text);
        },
        onError: (code, message) => {
          if (this.stopped || this.active !== fb) return;
          this._emit('onError', code, message);
        },
        onStopped: () => {
          if (this.stopped || this.active !== fb) return;
          this._emit('onStopped');
        },
        log: (level, msg) => this._log(level, msg),
      },
      opts: {
        ...this.o,
        whisperModel: this.fallbackModel,
      },
    });
    this.active = fb;
    fb.start();
    // Replay the last few seconds so an in-progress utterance isn't lost.
    for (const chunk of this.recentAudio) {
      fb.feedAudio(chunk);
    }
  }

  feedAudio(pcmBuffer) {
    if (this.stopped || !pcmBuffer || !pcmBuffer.length) return;
    const buf = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
    if (this.backend === 'gemini') {
      this.recentAudio.push(buf);
      this.recentBytes += buf.length;
      while (this.recentBytes > MAX_REPLAY_BYTES && this.recentAudio.length > 1) {
        this.recentBytes -= this.recentAudio.shift().length;
      }
    }
    this.active?.feedAudio(buf);
  }

  commit() {
    if (this.stopped) return;
    this.active?.commit();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this._clearStartTimer();
    const cur = this.active;
    this.active = null;
    cur?.stop();
  }

  abort() {
    if (this.stopped) return;
    this.stopped = true;
    this._clearStartTimer();
    this.recentAudio = [];
    this.recentBytes = 0;
    const cur = this.active;
    this.active = null;
    cur?.abort();
  }
}

module.exports = {
  AutoSttSession,
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_NET_ERROR_THRESHOLD,
  isInstantFallbackError,
  markGeminiCooldown,
  getGeminiCooldown,
  resetGeminiCooldown,
};
