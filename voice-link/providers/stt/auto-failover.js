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
    this.backend = 'gemini';
    this._emit('onBackend', 'gemini', this.o.primaryModelId || 'gemini-transcribe-live-1', false);

    if (!this.apiKey) {
      this._switchToFallback('Gemini API key missing');
      return;
    }

    const primary = this.primaryFactory({
      apiKey: this.apiKey,
      connect: this.connect,
      handlers: {
        onStarted: (info) => {
          if (this.stopped || this.active !== primary) return;
          this._clearStartTimer();
          this.started = true;
          this.netErrorCount = 0;
          this._emit('onStarted', { backend: 'gemini', ...(info || {}) });
        },
        onPartial: (text) => {
          if (this.stopped || this.active !== primary) return;
          this.netErrorCount = 0;
          this._emit('onPartial', text);
        },
        onCommitted: (text) => {
          if (this.stopped || this.active !== primary) return;
          this.netErrorCount = 0;
          this._emit('onCommitted', text);
        },
        onError: (code, message) => {
          if (this.stopped || this.active !== primary) return;
          if (code === 'stt_auth' || code === 'stt_proto') {
            this._switchToFallback(message || code);
            return;
          }
          this.netErrorCount += 1;
          if (this.netErrorCount >= this.netErrorThreshold) {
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
};
