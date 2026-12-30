'use strict';

/**
 * tinyasr.js — Local tinyasr (INT4 Zipformer WASM) STT session wrapper.
 * Implements the same interface as SttSession / WhisperSttSession:
 *   start(), feedAudio(pcmBuffer), commit(), stop(), abort().
 *
 * Runs WebAssembly inside a dedicated Node worker_threads Worker so audio
 * decoding never blocks the voice-link WebSocket event loop.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const { DEFAULT_TINYASR_MODEL, parseTinyAsrModel } = require('../../../packages/shared/catalog.js');
const { ENV_KEYS } = require('../../../packages/shared/defaults.js');

function defaultTinyAsrDir(override) {
  if (override && String(override).trim()) return String(override).trim();
  if (process.env[ENV_KEYS.TINYASR_DIR] && process.env[ENV_KEYS.TINYASR_DIR].trim()) {
    return process.env[ENV_KEYS.TINYASR_DIR].trim();
  }
  return path.join(os.homedir(), '.dsh', 'tinyasr');
}

function firstExisting(dir, names) {
  for (const name of names) {
    const p = path.join(dir, name);
    try {
      if (fs.existsSync(p)) return p;
    } catch (_) { /* ignore */ }
  }
  return '';
}

function findTinyAsrAssets(dirOverride, modelNameOverride) {
  const dir = defaultTinyAsrDir(dirOverride);
  const modelName = parseTinyAsrModel(modelNameOverride, DEFAULT_TINYASR_MODEL);
  const relaxedPath = path.join(dir, 'tinyasr-relaxed.wasm');
  const plainPath = path.join(dir, 'tinyasr.wasm');
  let wasmPath = '';
  let wasmVariant = '';
  try {
    if (fs.existsSync(relaxedPath)) {
      const buf = fs.readFileSync(relaxedPath);
      if (WebAssembly.validate(buf)) {
        wasmPath = relaxedPath;
        wasmVariant = 'relaxed';
      }
    }
  } catch (_) { /* ignore */ }
  if (!wasmPath) {
    try {
      if (fs.existsSync(plainPath)) {
        wasmPath = plainPath;
        wasmVariant = 'plain';
      }
    } catch (_) { /* ignore */ }
  }
  const vadPath = firstExisting(dir, ['silero_vad.onnx', 'silero_vad.onnx.gz']);
  const modelPath = firstExisting(dir, [`${modelName}.tzf`, `${modelName}.tzf.gz`]);
  const missing = [];
  if (!wasmPath) missing.push('tinyasr-relaxed.wasm / tinyasr.wasm');
  if (!vadPath) missing.push('silero_vad.onnx.gz');
  if (!modelPath) missing.push(`${modelName}.tzf.gz`);
  return {
    ok: missing.length === 0,
    dir,
    modelName,
    wasmPath,
    wasmVariant,
    vadPath,
    modelPath,
    missing,
  };
}

class TinyAsrSttSession {
  constructor({ handlers = {}, opts = {}, workerFactory } = {}) {
    this.h = handlers;
    this.o = opts;
    this.workerFactory = workerFactory || ((workerPath, options) => new Worker(workerPath, options));
    this.modelName = parseTinyAsrModel(opts.tinyAsrModel || opts.modelId, DEFAULT_TINYASR_MODEL);
    this.modelDir = defaultTinyAsrDir(opts.tinyAsrDir);
    this.workerPath = opts.workerPath || path.join(__dirname, 'tinyasr-worker.js');
    this.language = opts.languageCode || opts.language || 'ru';
    this.beam = (typeof opts.beam === 'number' && opts.beam >= 0) ? Math.floor(opts.beam) : 1;
    this.worker = null;
    this.state = 'idle'; // idle|loading|ready|stopped
    this.stopped = false;
    this.ready = false;
    this._pending = [];
    this._pendingBytes = 0;
    this._maxPendingBytes = 4 * 1024 * 1024;
    this._stopTimer = null;
    this._stoppedEmitted = false;
    this._stopAfterReady = false;
  }

  _log(level, msg) {
    try { this.h.log?.(level, msg); } catch (_) { /* ignore */ }
  }

  _emit(name, ...args) {
    try { this.h[name]?.(...args); } catch (_) { /* ignore */ }
  }

  _emitStoppedOnce() {
    if (this._stoppedEmitted) return;
    this._stoppedEmitted = true;
    this._emit('onStopped');
  }

  _clearStopTimer() {
    if (this._stopTimer) {
      clearTimeout(this._stopTimer);
      this._stopTimer = null;
    }
  }

  start() {
    if (this.stopped || this.worker) return;
    if (!fs.existsSync(this.workerPath)) {
      this.stopped = true;
      this.state = 'stopped';
      this._emit('onError', 'stt_proto', `tinyasr worker not found: ${this.workerPath}`);
      this._emitStoppedOnce();
      return;
    }
    const assets = this.o.assets || findTinyAsrAssets(this.modelDir, this.modelName);
    if (!assets || !assets.ok) {
      const missing = (assets && Array.isArray(assets.missing) && assets.missing.length)
        ? assets.missing.join(', ')
        : `${this.modelName}.tzf.gz`;
      this.stopped = true;
      this.state = 'stopped';
      this._emit('onError', 'stt_proto', `tinyasr files missing in ${this.modelDir}: ${missing}`);
      this._emitStoppedOnce();
      return;
    }

    this.state = 'loading';
    let worker;
    try {
      worker = this.workerFactory(this.workerPath, {
        workerData: {
          modelName: this.modelName,
          language: this.language,
          beam: this.beam,
          wasmPath: assets.wasmPath,
          wasmVariant: assets.wasmVariant,
          modelPath: assets.modelPath,
          vadPath: assets.vadPath,
        },
      });
    } catch (err) {
      this.stopped = true;
      this.state = 'stopped';
      this._emit('onError', 'stt_proto', `Failed to start tinyasr worker: ${err && err.message ? err.message : String(err)}`);
      this._emitStoppedOnce();
      return;
    }

    this.worker = worker;
    this._log('info', `tinyasr STT starting (model=${this.modelName}, wasm=${assets.wasmVariant}, lang=${this.language})`);

    worker.on('message', (msg) => this._onMessage(msg));
    worker.on('error', (err) => {
      if (this.worker !== worker) return;
      this._clearStopTimer();
      const wasStopped = this.stopped;
      this.worker = null;
      this.stopped = true;
      this.ready = false;
      this.state = 'stopped';
      if (!wasStopped) {
        this._emit('onError', 'stt_proto', `tinyasr error: ${err && err.message ? err.message : String(err)}`);
      }
      this._emitStoppedOnce();
    });
    worker.on('exit', (code) => {
      if (this.worker !== worker) return;
      this._clearStopTimer();
      const wasStopped = this.stopped;
      this.worker = null;
      this.stopped = true;
      this.ready = false;
      this.state = 'stopped';
      if (!wasStopped && code !== 0) {
        this._emit('onError', 'stt_net', `tinyasr exited unexpectedly (code ${code})`);
      }
      this._emitStoppedOnce();
    });
  }

  _onMessage(msg) {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'ready') {
      if (!this.worker) return;
      this.ready = true;
      this.state = 'ready';
      this._log('info', `tinyasr STT ready (model=${msg.model}, lang=${msg.language}, wasm=${msg.wasmVariant})`);
      if (!this._stopAfterReady) {
        this._emit('onStarted', {
          backend: 'tinyasr',
          model: msg.model || `tinyasr:${this.modelName}`,
          language: msg.language,
          wasmVariant: msg.wasmVariant,
        });
      }
      this._flushPending();
      if (this._stopAfterReady) {
        this._sendStopToWorker();
      }
    } else if (msg.type === 'committed' && typeof msg.text === 'string' && msg.text.trim()) {
      this._emit('onCommitted', msg.text.trim());
    } else if (msg.type === 'partial' && typeof msg.text === 'string' && msg.text.trim()) {
      this._emit('onPartial', msg.text.trim());
    } else if (msg.type === 'error') {
      this._emit('onError', msg.code || 'stt_proto', msg.message || 'tinyasr STT error');
    } else if (msg.type === 'stopped') {
      this._clearStopTimer();
      this.stopped = true;
      this.ready = false;
      this.state = 'stopped';
      this._emitStoppedOnce();
    }
  }

  _postAudio(buf, allowStopping) {
    if (!this.worker || (this.stopped && !allowStopping)) return;
    try {
      this.worker.postMessage({ type: 'audio', data: buf });
    } catch (_) { /* ignore */ }
  }

  _flushPending() {
    if (!this.ready || !this._pending.length) return;
    const chunks = this._pending;
    this._pending = [];
    this._pendingBytes = 0;
    for (const buf of chunks) {
      this._postAudio(buf, this._stopAfterReady);
    }
  }

  _sendStopToWorker() {
    const worker = this.worker;
    if (!worker) {
      this._emitStoppedOnce();
      return;
    }
    try {
      worker.postMessage({ type: 'stop' });
    } catch (_) {
      this._emitStoppedOnce();
    }
    this._clearStopTimer();
    this._stopTimer = setTimeout(() => {
      try { worker.terminate(); } catch (_) { /* ignore */ }
      this._emitStoppedOnce();
    }, 10000);
    this._stopTimer.unref?.();
  }

  feedAudio(pcmBuffer) {
    if (this.stopped || !pcmBuffer || !pcmBuffer.length) return;
    const buf = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
    if (!this.ready) {
      this._pending.push(buf);
      this._pendingBytes += buf.length;
      while (this._pendingBytes > this._maxPendingBytes && this._pending.length > 1) {
        this._pendingBytes -= this._pending.shift().length;
      }
      return;
    }
    this._postAudio(buf);
  }

  commit() {
    if (this.stopped || !this.worker) return;
    try { this.worker.postMessage({ type: 'commit' }); } catch (_) { /* ignore */ }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.state = 'stopped';
    const worker = this.worker;
    if (!worker) {
      this._emitStoppedOnce();
      return;
    }
    if (!this.ready) {
      this._stopAfterReady = true;
      this._clearStopTimer();
      this._stopTimer = setTimeout(() => {
        try { worker.terminate(); } catch (_) { /* ignore */ }
        this._emitStoppedOnce();
      }, 10000);
      this._stopTimer.unref?.();
      return;
    }
    this._sendStopToWorker();
  }

  abort() {
    if (this.stopped) return;
    this.stopped = true;
    this.ready = false;
    this.state = 'stopped';
    this._pending = [];
    this._pendingBytes = 0;
    this._clearStopTimer();
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      try { worker.terminate(); } catch (_) { /* ignore */ }
    }
    this._emitStoppedOnce();
  }
}

module.exports = {
  DEFAULT_TINYASR_MODEL,
  parseTinyAsrModel,
  defaultTinyAsrDir,
  findTinyAsrAssets,
  TinyAsrSttSession,
};
