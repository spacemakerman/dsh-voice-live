'use strict';

/**
 * stt.js — Gemini Live API transcription client (one WebSocket per listen session).
 *
 * Endpoint:
 *   wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent
 * Auth: x-goog-api-key header (the key is never placed in the URL or logged).
 *
 * Protocol:
 *   -> { setup: { model, generationConfig: { responseModalities: ["TEXT"] },
 *                 inputAudioTranscription: {} } }
 *   <- { setupComplete: {} }                  (wait before sending audio)
 *   -> { realtimeInput: { mediaChunks: [{ data: <b64>, mimeType: "audio/pcm;rate=16000" }] } }
 *   <- { serverContent: { interimInputTranscription: { text } } }  => onPartial
 *      { serverContent: { inputTranscription: { text } } }         => onCommitted
 *   -> { realtimeInput: { audioStreamEnd: true } }                 (on listen.stop)
 *
 * The browser/inner plugin contracts stay the same: onStarted, onPartial,
 * onCommitted, onError(stt_auth|stt_net|stt_proto), onStopped. Audio arriving
 * while connecting/reconnecting is buffered (bounded) and replayed after setup.
 *
 * Zero npm dependencies. Node >= 22.
 */

const DEFAULT_MODEL = 'gemini-transcribe-live-1';
const LIVE_WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const SAMPLE_RATE = 16000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2; // 32000
const RETRY_DELAYS = [500, 1000, 2000, 4000, 8000];
/** Grace window after audioStreamEnd before the socket is torn down (ms). */
const STOP_GRACE_MS = 1500;
const MAX_PENDING_BYTES = 4 * 1024 * 1024; // replay buffer cap while connecting/reconnecting
const AUTH_CLOSE_CODES = new Set([4001, 4002, 4003, 4004, 4401, 4403, 4404]);

/** Model names in BidiGenerateContentSetup use the resource form models/<id>. */
function modelResource(modelId) {
  const id = String(modelId || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  return id.startsWith('models/') ? id : `models/${id}`;
}

/** Build the Gemini Live WebSocket URL. Authentication travels in a header. */
function buildLiveUrl() {
  return LIVE_WS_URL;
}

/**
 * First client message for a Live transcription session.
 * inputAudioTranscription stays {} unless a BCP-47 language hint is supplied.
 */
function buildSetupMessage({ modelId = DEFAULT_MODEL, languageCode } = {}) {
  const transcription = {};
  if (typeof languageCode === 'string' && languageCode.trim()) {
    transcription.languageCodes = [languageCode.trim()];
  }
  return {
    setup: {
      model: modelResource(modelId),
      generationConfig: { responseModalities: ['TEXT'] },
      inputAudioTranscription: transcription,
    },
  };
}

/**
 * One realtime audio chunk. The task contract uses realtimeInput.mediaChunks
 * with exactly one Blob per message (the Live API accepts and deprecates the
 * plural field in favor of realtimeInput.audio; keeping one item is required).
 */
function audioChunkMessage(b64, sampleRate = SAMPLE_RATE) {
  return JSON.stringify({
    realtimeInput: {
      mediaChunks: [
        {
          data: b64,
          mimeType: `audio/pcm;rate=${sampleRate}`,
        },
      ],
    },
  });
}

/** Tell the server the microphone stream ended so it can finalize transcription. */
function audioStreamEndMessage() {
  return JSON.stringify({ realtimeInput: { audioStreamEnd: true } });
}

function looksLikeAuthFailure(code, status, message) {
  const s = String(status || '').toUpperCase();
  return (
    AUTH_CLOSE_CODES.has(code) ||
    code === 401 ||
    code === 403 ||
    s === 'UNAUTHENTICATED' ||
    s === 'PERMISSION_DENIED' ||
    s === 'API_KEY_INVALID' ||
    /api[ _-]?key.*(?:not valid|invalid|expired)|invalid.*api[ _-]?key|unauthenticated|permission[_ -]?denied|unauthori[sz]ed/i.test(
      String(message || '')
    )
  );
}

function looksLikeProtocolFailure(code, reason) {
  return (
    code === 1002 ||
    code === 1007 ||
    /protocol|invalid argument|malformed|unsupported (?:model|parameter|setup)|not found|failed precondition/i.test(
      String(reason || '')
    )
  );
}

/**
 * One Gemini Live listen session.
 *
 * handlers (all optional):
 *   onStarted(info)          setupComplete (server accepted the session)
 *   onPartial(text)          interimInputTranscription (live caption)
 *   onCommitted(text)        inputTranscription (finalized transcript)
 *   onError(code, message)   stt_auth | stt_net | stt_proto
 *   onStopped()              session fully stopped (normal or after abort)
 *   log(level, msg)          diagnostics (never contains the key)
 *
 * opts: modelId, languageCode, sampleRate.
 */
class SttSession {
  constructor({ apiKey, voice, connect, handlers = {}, opts = {} }) {
    this.apiKey = apiKey;
    this.voice = voice; // VoiceSession context, unused directly
    this.connect = connect;
    this.h = handlers;
    this.o = opts;
    this.sampleRate = opts.sampleRate || SAMPLE_RATE;

    this.state = 'idle'; // idle|connecting|open|reconnecting|stopped
    this.ws = null;
    this.handshakeDone = false;
    this.pending = []; // audio buffered while connecting/reconnecting/setup
    this.pendingBytes = 0;
    this._replaying = false;
    this.retryAttempt = 0;
    this.retryTimer = null;
    this._emitErrorOnce = null; // net-error dedupe per disconnect episode
    this.stopped = false;
    this._stopPending = false;
    this._stopTimer = null;
    this._log = (level, msg) => {
      try {
        this.h.log?.(level, msg);
      } catch (_) {
        /* ignore logging failures */
      }
    };
  }

  _emit(event, ...args) {
    try {
      this.h[event]?.(...args);
    } catch (_) {
      /* handler failures must not kill the session */
    }
  }

  /** Begin (or resume for reconnect) the listen session. */
  start() {
    if (this.stopped) return;
    if (!this.apiKey) {
      // Short-circuit: never touch the network without a key (also the
      // offline "mocked STT failure" path used by acceptance tests).
      this._log('warn', 'GEMINI_API_KEY not set; refusing STT session');
      this.state = 'stopped';
      this.stopped = true;
      this._emit('onError', 'stt_auth', 'GEMINI_API_KEY is not set');
      this._emit('onStopped');
      return;
    }
    this._connectNow();
  }

  _connectNow() {
    if (this.stopped || this.state === 'stopped') return;
    this.state = 'connecting';
    this.handshakeDone = false;
    const url = buildLiveUrl();
    let ws;
    try {
      ws = this.connect(url, { headers: { 'x-goog-api-key': this.apiKey } });
    } catch (err) {
      this._log('error', `STT connect threw synchronously: ${err.message}`);
      this._scheduleRetry(err);
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => this._onOpen();
    ws.onmessage = (ev) => this._onMessage(ev.data);
    ws.onclose = (ev) => this._onClose(ev);
    ws.onerror = (ev) => {
      /* Node fires error then close; classification happens in _onClose */
      const detail = ev && ev.error ? ev.error.message : ev && ev.message ? ev.message : 'unknown';
      this._log('debug', `STT socket error event: ${detail}`);
    };
  }

  _onOpen() {
    if (this.stopped) return;
    // The server expects setup first and setupComplete before any realtimeInput.
    try {
      this.ws.send(JSON.stringify(buildSetupMessage({ modelId: this.o.modelId, languageCode: this.o.languageCode })));
      this._log('debug', `STT setup sent model=${modelResource(this.o.modelId)}`);
    } catch (err) {
      this._log('error', `STT setup send failed: ${err.message}`);
      this._onClose({ code: 1006, reason: `setup send failed: ${err.message}` });
    }
  }

  _onSetupComplete(msg) {
    if (this.stopped) return;
    this.state = 'open';
    this.handshakeDone = true;
    this.retryAttempt = 0;
    this._emitErrorOnce = null;
    this._emit('onStarted', { sessionId: msg && (msg.sessionId || msg.session_id) });
    if (this.pending.length) this._scheduleReplay();
  }

  _scheduleReplay() {
    if (this._replaying) return;
    this._replaying = true;
    // Replay anything buffered while connecting. Deferred off the open tick:
    // the upstream socket may still be completing its upgrade/TLS handshake.
    // While deferred, feedAudio keeps buffering so every chunk stays ordered.
    setImmediate(() => {
      if (this.stopped || this.state !== 'open' || !this.handshakeDone) {
        this._replaying = false;
        return;
      }
      const replay = this.pending;
      const replayedBytes = this.pendingBytes;
      this.pending = [];
      this.pendingBytes = 0;
      try {
        for (const chunk of replay) this._sendAudioChunk(chunk);
      } catch (err) {
        this._log('warn', `STT replay failed: ${err && err.message}`);
      } finally {
        this._replaying = false;
      }
      if (replayedBytes > 0) {
        this._log('debug', `STT replayed ${replayedBytes} buffered bytes`);
      }
    });
  }

  /** Feed raw PCM16 bytes (from a browser binary WS frame). */
  feedAudio(pcmBytes) {
    if (this.stopped || this.state === 'stopped') return;
    const buf = Buffer.isBuffer(pcmBytes) ? pcmBytes : Buffer.from(pcmBytes);
    if (this.state !== 'open' || !this.handshakeDone || this._replaying) {
      // Connecting/reconnecting/setup in progress: buffer for replay (bounded).
      if (this.pendingBytes + buf.length > MAX_PENDING_BYTES) {
        this._log('warn', `STT replay buffer full; dropping ${buf.length} bytes of audio`);
        return;
      }
      this.pending.push(buf);
      this.pendingBytes += buf.length;
      return;
    }
    this._sendAudioChunk(buf);
  }

  _sendAudioChunk(pcm) {
    if (this.state !== 'open' || !this.ws) return;
    this.ws.send(audioChunkMessage(Buffer.from(pcm).toString('base64'), this.sampleRate));
  }

  /** End the microphone stream so the server emits the final transcript. */
  commit() {
    if (this.state !== 'open' || !this.ws || !this.handshakeDone) return;
    this.ws.send(audioStreamEndMessage());
  }

  /**
   * End the listen session: send audioStreamEnd, keep the socket briefly for
   * the server's final inputTranscription, then close. No reconnect.
   * Safe to call from any state.
   */
  stop() {
    if (this.stopped || this._stopPending) return;
    this._clearRetry();
    if (this.state === 'open' && this.ws) {
      this._stopPending = true;
      try {
        this.commit();
      } catch (_) {
        /* ignore */
      }
      this.state = 'stopped';
      this._emit('onStopped');
      this._stopTimer = setTimeout(() => this._finishStop(), STOP_GRACE_MS);
      this._stopTimer.unref?.();
    } else if ((this.state === 'connecting' || this.state === 'reconnecting') && this.ws) {
      this.stopped = true;
      try {
        this.ws.abort?.();
        this.ws.close?.(1000, 'listen.stop');
      } catch (_) {
        /* ignore */
      }
      this.state = 'stopped';
      this.ws = null;
      this._emit('onStopped');
    } else {
      this.stopped = true;
      this.state = 'stopped';
      this.ws = null;
      this._emit('onStopped');
    }
  }

  /** Teardown after the stop grace window (or early, on the final transcript). */
  _finishStop() {
    if (this._stopTimer) {
      clearTimeout(this._stopTimer);
      this._stopTimer = null;
    }
    this._stopPending = false;
    this.stopped = true;
    this.state = 'stopped';
    if (this.ws) {
      try {
        this.ws.close(1000, 'listen.stop');
      } catch (_) {
        /* ignore */
      }
      this.ws = null;
    }
  }

  /** Abrupt teardown (socket died / browser closed): no commit, no errors. */
  abort() {
    const wasActive =
      this.state === 'open' || this.state === 'connecting' || this.state === 'reconnecting';
    this.stopped = true;
    this._clearRetry();
    if (this.ws) {
      try {
        this.ws.abort?.();
      } catch (_) {
        /* ignore */
      }
    }
    this.state = 'stopped';
    this.ws = null;
    if (wasActive) this._emit('onStopped');
  }

  _clearRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this._stopTimer) {
      clearTimeout(this._stopTimer);
      this._stopTimer = null;
    }
  }

  _decodeData(data) {
    if (typeof data === 'string') return data;
    if (Buffer.isBuffer(data)) return data.toString('utf8');
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
    return null;
  }

  _onMessage(data) {
    if (this.stopped) {
      // late frames from a dying socket; drop and close
      if (this.ws) {
        try {
          this.ws.abort?.();
        } catch (_) {
          /* ignore */
        }
      }
      return;
    }
    const text = this._decodeData(data);
    if (text === null) {
      this._log('warn', 'STT received an unsupported binary frame');
      return;
    }
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (err) {
      this._log('warn', `STT non-JSON message dropped: ${err.message}`);
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.error) {
      const err = msg.error;
      const detail = [err.status, err.message].filter(Boolean).join(': ') || JSON.stringify(err);
      const code = looksLikeAuthFailure(err.code, err.status, detail) ? 'stt_auth' : 'stt_proto';
      this._log('warn', `STT server error: ${detail}`);
      this._fatal(code, `Gemini Live error: ${detail}`);
      return;
    }
    if (msg.setupComplete) {
      this._onSetupComplete(msg);
      return;
    }
    const sc = msg.serverContent;
    if (!sc || typeof sc !== 'object') return;

    if (sc.interimInputTranscription && typeof sc.interimInputTranscription.text === 'string') {
      const interim = sc.interimInputTranscription.text;
      if (interim.length) this._emit('onPartial', interim);
    }
    if (sc.inputTranscription && typeof sc.inputTranscription.text === 'string') {
      const finalText = sc.inputTranscription.text;
      if (finalText.length) {
        this._emit('onCommitted', finalText);
        // Final transcript of an audioStreamEnd flush: teardown can proceed now.
        if (this._stopPending) this._finishStop();
      }
    }
  }

  _onClose(ev = {}) {
    if (this.stopped || this._stopPending || this.state === 'stopped') return; // stop()/abort() already handled
    const code = typeof ev.code === 'number' ? ev.code : 1006;
    const reason = String(ev.reason || '');
    this.ws = null;
    this.handshakeDone = false;
    this._replaying = false;

    if (looksLikeAuthFailure(code, '', reason)) {
      this._fatal('stt_auth', `STT socket closed with auth code ${code}${reason ? `: ${reason}` : ''}`);
      return;
    }
    if (looksLikeProtocolFailure(code, reason)) {
      this._fatal('stt_proto', `STT protocol close (${code}): ${reason}`);
      return;
    }
    // Unplanned close → net error (reported once per episode) + reconnect.
    if (!this._emitErrorOnce) {
      this._emitErrorOnce = true;
      this._emit('onError', 'stt_net', `STT socket closed unexpectedly (${code}${reason ? `: ${reason}` : ''})`);
    }
    this._scheduleRetry(null);
  }

  _fatal(code, message) {
    this._clearRetry();
    this.stopped = true;
    this.state = 'stopped';
    if (this.ws) {
      try {
        this.ws.abort?.();
      } catch (_) {
        /* ignore */
      }
      this.ws = null;
    }
    this._log('error', `STT fatal: ${message}`);
    this._emit('onError', code, message);
    this._emit('onStopped');
  }

  _scheduleRetry(err) {
    if (this.stopped || this.state === 'stopped') return;
    const delay = RETRY_DELAYS[Math.min(this.retryAttempt, RETRY_DELAYS.length - 1)];
    this.retryAttempt += 1;
    this.state = 'reconnecting';
    this._log('debug', `STT reconnect in ${delay}ms (attempt ${this.retryAttempt})${err ? `: ${err.message}` : ''}`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) this._connectNow();
    }, delay);
  }
}

module.exports = {
  DEFAULT_MODEL,
  LIVE_WS_URL,
  SAMPLE_RATE,
  BYTES_PER_SECOND,
  RETRY_DELAYS,
  STOP_GRACE_MS,
  MAX_PENDING_BYTES,
  AUTH_CLOSE_CODES,
  modelResource,
  buildLiveUrl,
  buildSetupMessage,
  audioChunkMessage,
  audioStreamEndMessage,
  looksLikeAuthFailure,
  looksLikeProtocolFailure,
  SttSession,
};
