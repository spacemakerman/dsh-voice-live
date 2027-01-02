'use strict';

/**
 * openai-realtime.js — OpenAI Realtime API live transcription client
 * (one WebSocket per listen session).
 *
 * Endpoint:
 *   wss://api.openai.com/v1/realtime?intent=transcription
 * Auth: Authorization: Bearer <OPENAI_API_KEY> (never in URL or logs).
 *
 * Protocol (GA Realtime transcription session):
 *   -> { type: "session.update", session: { type: "transcription", audio: { input: {
 *        format: { type: "audio/pcm", rate: 16000 },
 *        transcription: { model: "gpt-live-transcribe", language? },
 *        turn_detection: null
 *      } } } }
 *   <- { type: "session.updated" }
 *   -> { type: "input_audio_buffer.append", audio: <b64 PCM16 16kHz> }
 *   -> { type: "input_audio_buffer.commit" }
 *   <- { type: "conversation.item.input_audio_transcription.delta", item_id, delta }     => onPartial
 *   <- { type: "conversation.item.input_audio_transcription.completed", item_id, transcript } => onCommitted
 *
 * Because `gpt-live-transcribe` requires `turn_detection: null`, this adapter
 * commits buffered audio explicitly on commit()/stop() and also after a brief
 * quiet window following detected voice energy.
 *
 * Zero npm dependencies. Node >= 22.
 */

const { DEFAULT_OPENAI_STT_MODEL, parseOpenAiSttModel } = require('../../../packages/shared/catalog.js');

const REALTIME_TRANSCRIBE_URL = 'wss://api.openai.com/v1/realtime?intent=transcription';
const SAMPLE_RATE = 16000;
const RETRY_DELAYS = [500, 1000, 2000, 4000, 8000];
const STOP_GRACE_MS = 1800;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const AUTO_COMMIT_QUIET_MS = 700;
const SPEECH_RMS_THRESHOLD = 0.015;
const MIN_SPEECH_CHUNKS = 2;

function buildTranscribeUrl() {
  return REALTIME_TRANSCRIBE_URL;
}

function buildSessionUpdateMessage({ modelId = DEFAULT_OPENAI_STT_MODEL, languageCode, sampleRate = SAMPLE_RATE } = {}) {
  const model = parseOpenAiSttModel(modelId, DEFAULT_OPENAI_STT_MODEL);
  const transcription = { model };
  const lang = typeof languageCode === 'string' ? languageCode.trim().toLowerCase().split(/[-_]/)[0] : '';
  if (lang && lang !== 'auto') {
    transcription.language = lang;
  }
  return {
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: sampleRate },
          transcription,
          turn_detection: null,
        },
      },
    },
  };
}

function chunkHasSpeech(buf) {
  const samples = Math.floor(buf.length / 2);
  if (samples <= 0) return false;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < samples; i += 8) {
    const v = buf.readInt16LE(i * 2) / 32768;
    sum += v * v;
    count++;
  }
  return count > 0 && Math.sqrt(sum / count) >= SPEECH_RMS_THRESHOLD;
}

function looksLikeAuthError(code, status, message) {
  const s = `${String(code || '')} ${String(status || '')} ${String(message || '')}`;
  return (
    code === 401 ||
    code === 403 ||
    /invalid_api_key|incorrect api key|authentication|unauthori[sz]ed|permission|invalid_request_error.*api.?key|insufficient_quota/i.test(s)
  );
}

function looksLikeProtocolError(code, type, message) {
  if (code === 1002 || code === 1007) return true;
  const s = `${String(type || '')} ${String(message || '')}`;
  return /invalid_request_error|unsupported|model_not_found|not found|malformed|invalid value/i.test(s);
}

class OpenAiRealtimeSttSession {
  constructor({ apiKey, connect, handlers = {}, opts = {} } = {}) {
    this.apiKey = apiKey || '';
    this.connect = connect;
    this.h = handlers;
    this.o = opts;
    this.modelName = parseOpenAiSttModel(opts.openAiModel || opts.modelId, DEFAULT_OPENAI_STT_MODEL);
    this.sampleRate = opts.sampleRate || SAMPLE_RATE;
    this.autoCommitQuietMs = (typeof opts.autoCommitQuietMs === 'number' && opts.autoCommitQuietMs > 0)
      ? opts.autoCommitQuietMs
      : AUTO_COMMIT_QUIET_MS;

    this.state = 'idle'; // idle|connecting|open|reconnecting|stopped
    this.ws = null;
    this.handshakeDone = false;
    this.pending = [];
    this.pendingBytes = 0;
    this.retryAttempt = 0;
    this.retryTimer = null;
    this._stopTimer = null;
    this._autoCommitTimer = null;
    this._emitErrorOnce = null;
    this._stopPending = false;
    this.stopped = false;
    this._partials = new Map();
    this._uncommittedBytes = 0;
    this._speechChunks = 0;
  }

  _log(level, msg) {
    try { this.h.log?.(level, msg); } catch (_) { /* ignore */ }
  }

  _emit(name, ...args) {
    try { this.h[name]?.(...args); } catch (_) { /* ignore */ }
  }

  _clearTimers() {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this._stopTimer) { clearTimeout(this._stopTimer); this._stopTimer = null; }
    if (this._autoCommitTimer) { clearTimeout(this._autoCommitTimer); this._autoCommitTimer = null; }
  }

  start() {
    if (this.stopped) return;
    if (!this.apiKey) {
      this._log('warn', 'OPENAI_API_KEY not set; refusing OpenAI STT session');
      this.state = 'stopped';
      this.stopped = true;
      this._emit('onError', 'stt_auth', 'OPENAI_API_KEY is not set');
      this._emit('onStopped');
      return;
    }
    this._connectNow();
  }

  _connectNow() {
    if (this.stopped || this.state === 'stopped') return;
    this.state = 'connecting';
    this.handshakeDone = false;
    let ws;
    try {
      ws = this.connect(buildTranscribeUrl(), {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
    } catch (err) {
      this._log('error', `OpenAI STT connect threw synchronously: ${err.message}`);
      this._scheduleRetry(err.message);
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => this._onOpen();
    ws.onmessage = (ev) => this._onMessage(ev.data);
    ws.onclose = (ev) => this._onClose(ev);
    ws.onerror = (ev) => {
      const detail = ev && ev.error ? ev.error.message : ev && ev.message ? ev.message : 'unknown';
      this._log('debug', `OpenAI STT socket error event: ${detail}`);
    };
  }

  _onOpen() {
    if (this.stopped) return;
    try {
      const payload = buildSessionUpdateMessage({
        modelId: this.modelName,
        languageCode: this.o.languageCode,
        sampleRate: this.sampleRate,
      });
      this.ws.send(JSON.stringify(payload));
      this._log('debug', `OpenAI STT session.update sent model=${this.modelName}`);
    } catch (err) {
      this._log('error', `OpenAI STT session.update failed: ${err.message}`);
      this._onClose({ code: 1006, reason: `session.update failed: ${err.message}` });
    }
  }

  _markReady() {
    if (this.stopped || this.handshakeDone) return;
    this.state = 'open';
    this.handshakeDone = true;
    this.retryAttempt = 0;
    this._emitErrorOnce = null;
    const lang = typeof this.o.languageCode === 'string' && this.o.languageCode.trim()
      ? this.o.languageCode.trim().toLowerCase().split(/[-_]/)[0]
      : '';
    this._emit('onStarted', {
      backend: 'openai',
      model: `openai:${this.modelName}`,
      language: lang === 'auto' ? '' : lang,
    });
    this._flushPending();
    if (this._stopPending) {
      this.commit();
    }
  }

  _flushPending() {
    if (!this.handshakeDone || !this.ws || this.ws.readyState !== 1) return;
    const chunks = this.pending;
    this.pending = [];
    this.pendingBytes = 0;
    for (const buf of chunks) {
      this._sendAudioChunk(buf);
    }
  }

  _sendAudioChunk(buf) {
    if (!this.ws || this.ws.readyState !== 1) return;
    try {
      this.ws.send(JSON.stringify({
        type: 'input_audio_buffer.append',
        audio: buf.toString('base64'),
      }));
      this._uncommittedBytes += buf.length;
      if (chunkHasSpeech(buf)) {
        this._speechChunks += 1;
        this._scheduleAutoCommit();
      }
    } catch (err) {
      this._log('debug', `OpenAI STT append failed: ${err.message}`);
    }
  }

  _scheduleAutoCommit() {
    if (this._autoCommitTimer) clearTimeout(this._autoCommitTimer);
    this._autoCommitTimer = setTimeout(() => {
      this._autoCommitTimer = null;
      if (this.stopped || !this.handshakeDone) return;
      if (this._speechChunks >= MIN_SPEECH_CHUNKS && this._uncommittedBytes > 0) {
        this.commit();
      }
    }, this.autoCommitQuietMs);
    this._autoCommitTimer.unref?.();
  }

  _onMessage(raw) {
    if (this.stopped) return;
    let msg;
    try {
      msg = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(Buffer.from(raw).toString('utf8'));
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'session.updated' || msg.type === 'session.created') {
      if (msg.type === 'session.updated') {
        this._markReady();
      }
      return;
    }
    if (msg.type === 'conversation.item.input_audio_transcription.delta') {
      const id = String(msg.item_id || 'default');
      const delta = typeof msg.delta === 'string' ? msg.delta : '';
      if (!delta) return;
      const next = (this._partials.get(id) || '') + delta;
      this._partials.set(id, next);
      const trimmed = next.trim();
      if (trimmed) this._emit('onPartial', trimmed);
      return;
    }
    if (msg.type === 'conversation.item.input_audio_transcription.completed') {
      const id = String(msg.item_id || 'default');
      this._partials.delete(id);
      const transcript = typeof msg.transcript === 'string' ? msg.transcript.trim() : '';
      if (transcript) this._emit('onCommitted', transcript);
      return;
    }
    if (msg.type === 'conversation.item.input_audio_transcription.failed') {
      const errObj = msg.error || {};
      const errMsg = String(errObj.message || errObj.code || 'transcription failed');
      this._log('warn', `OpenAI STT item failed: ${errMsg}`);
      if (looksLikeAuthError(errObj.code, errObj.type, errMsg)) {
        this._fatalError('stt_auth', errMsg);
      }
      return;
    }
    if (msg.type === 'error') {
      const errObj = msg.error || {};
      const errMsg = String(errObj.message || errObj.code || 'OpenAI Realtime error');
      if (looksLikeAuthError(errObj.code, errObj.type, errMsg)) {
        this._fatalError('stt_auth', errMsg);
        return;
      }
      // Empty buffer commit errors are harmless when committing during silence.
      if (/commit_empty|buffer too small|input_audio_buffer_commit_empty/i.test(`${errObj.code || ''} ${errMsg}`)) {
        return;
      }
      if (!this.handshakeDone && looksLikeProtocolError(null, errObj.type, errMsg)) {
        this._fatalError('stt_proto', errMsg);
        return;
      }
      this._log('warn', `OpenAI STT error: ${errMsg}`);
    }
  }

  _fatalError(code, message) {
    if (this.stopped) return;
    this.stopped = true;
    this.state = 'stopped';
    this._clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) { try { ws.close(1000, 'fatal'); } catch (_) { /* ignore */ } }
    this._emit('onError', code, message);
    this._emit('onStopped');
  }

  _onClose(ev) {
    const code = (ev && typeof ev.code === 'number') ? ev.code : 1006;
    const reason = (ev && typeof ev.reason === 'string') ? ev.reason : '';
    this.ws = null;
    this.handshakeDone = false;
    if (this.stopped) return;
    if (this._stopPending) {
      this.stopped = true;
      this.state = 'stopped';
      this._clearTimers();
      this._emit('onStopped');
      return;
    }
    if (looksLikeAuthError(code, '', reason)) {
      this._fatalError('stt_auth', reason || `OpenAI Realtime auth failed (${code})`);
      return;
    }
    if (looksLikeProtocolError(code, '', reason)) {
      this._fatalError('stt_proto', reason || `OpenAI Realtime protocol error (${code})`);
      return;
    }
    this._scheduleRetry(reason || `socket closed (${code})`);
  }

  _scheduleRetry(reason) {
    if (this.stopped || this._stopPending) return;
    this.state = 'reconnecting';
    if (!this._emitErrorOnce) {
      this._emitErrorOnce = true;
      this._emit('onError', 'stt_net', `OpenAI Realtime STT disconnected: ${reason}`);
    }
    const delay = RETRY_DELAYS[Math.min(this.retryAttempt, RETRY_DELAYS.length - 1)];
    this.retryAttempt += 1;
    this._log('warn', `OpenAI STT reconnecting in ${delay}ms (${reason})`);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) this._connectNow();
    }, delay);
    this.retryTimer.unref?.();
  }

  feedAudio(pcmBuffer) {
    if (this.stopped || !pcmBuffer || !pcmBuffer.length) return;
    const buf = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
    if (!this.handshakeDone || !this.ws || this.ws.readyState !== 1) {
      this.pending.push(buf);
      this.pendingBytes += buf.length;
      while (this.pendingBytes > MAX_PENDING_BYTES && this.pending.length > 1) {
        this.pendingBytes -= this.pending.shift().length;
      }
      return;
    }
    this._sendAudioChunk(buf);
  }

  commit() {
    if (this._autoCommitTimer) {
      clearTimeout(this._autoCommitTimer);
      this._autoCommitTimer = null;
    }
    if (this.stopped || !this.handshakeDone || !this.ws || this.ws.readyState !== 1) return;
    if (this._uncommittedBytes <= 0) return;
    this._uncommittedBytes = 0;
    this._speechChunks = 0;
    try {
      this.ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    } catch (_) { /* ignore */ }
  }

  stop() {
    if (this.stopped || this._stopPending) return;
    this._stopPending = true;
    this.commit();
    if (!this.ws) {
      this.stopped = true;
      this.state = 'stopped';
      this._clearTimers();
      this._emit('onStopped');
      return;
    }
    if (this._stopTimer) clearTimeout(this._stopTimer);
    this._stopTimer = setTimeout(() => {
      this._stopTimer = null;
      this.abort();
    }, STOP_GRACE_MS);
    this._stopTimer.unref?.();
  }

  abort() {
    if (this.stopped) return;
    this.stopped = true;
    this.state = 'stopped';
    this.handshakeDone = false;
    this.pending = [];
    this.pendingBytes = 0;
    this._partials.clear();
    this._clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) { try { ws.close(1000, 'abort'); } catch (_) { /* ignore */ } }
    this._emit('onStopped');
  }
}

module.exports = {
  REALTIME_TRANSCRIBE_URL,
  buildTranscribeUrl,
  buildSessionUpdateMessage,
  OpenAiRealtimeSttSession,
};
