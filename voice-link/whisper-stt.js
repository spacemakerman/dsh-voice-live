'use strict';

/**
 * whisper-stt.js — Local Faster-Whisper STT session wrapper.
 * Implements the same interface as SttSession (start, feedAudio, commit, stop, abort).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DEFAULT_WHISPER_MODEL = 'large-v3';
const ANACONDA_PYTHON = 'C:\\ProgramData\\anaconda3\\python.exe';

function parseWhisperModel(modelId, fallback = DEFAULT_WHISPER_MODEL) {
  const s = String(modelId || '').trim();
  if (s.toLowerCase().startsWith('faster-whisper:')) {
    return s.slice('faster-whisper:'.length).trim() || fallback;
  }
  return s && s.toLowerCase() !== 'auto' ? s : fallback;
}

function defaultPythonPath(override) {
  if (override && String(override).trim()) return String(override).trim();
  if (process.env.DSH_WHISPER_PYTHON && process.env.DSH_WHISPER_PYTHON.trim()) {
    return process.env.DSH_WHISPER_PYTHON.trim();
  }
  const venvWin = path.join(os.homedir(), '.dsh', 'whisper-venv', 'Scripts', 'python.exe');
  const venvPosix = path.join(os.homedir(), '.dsh', 'whisper-venv', 'bin', 'python');
  if (fs.existsSync(venvWin)) return venvWin;
  if (fs.existsSync(venvPosix)) return venvPosix;
  if (process.platform === 'win32' && fs.existsSync(ANACONDA_PYTHON)) return ANACONDA_PYTHON;
  return process.platform === 'win32' ? 'python' : 'python3';
}

class WhisperSttSession {
  constructor({ handlers = {}, opts = {}, spawnFn = spawn } = {}) {
    this.h = handlers;
    this.o = opts;
    this.spawnFn = spawnFn;
    this.modelName = parseWhisperModel(opts.whisperModel || opts.modelId, DEFAULT_WHISPER_MODEL);
    this.pythonPath = defaultPythonPath(opts.pythonPath);
    this.workerPath = opts.workerPath || path.join(__dirname, 'whisper_stt.py');
    this.language = opts.languageCode || opts.language || 'ru';
    this.proc = null;
    this.state = 'idle'; // idle|loading|ready|stopped
    this.stopped = false;
    this.ready = false;
    this._stdoutBuf = '';
    this._pending = [];
    this._pendingBytes = 0;
    this._maxPendingBytes = 4 * 1024 * 1024;
  }

  _log(level, msg) {
    try {
      this.h.log?.(level, msg);
    } catch (_) { /* ignore */ }
  }

  _emit(name, ...args) {
    try {
      this.h[name]?.(...args);
    } catch (_) { /* ignore */ }
  }

  _writeJson(obj) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return false;
    try {
      this.proc.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch (_) {
      return false;
    }
  }

  start() {
    if (this.stopped || this.proc) return;
    if (!fs.existsSync(this.workerPath)) {
      this.stopped = true;
      this.state = 'stopped';
      this._emit('onError', 'stt_proto', `Whisper worker not found: ${this.workerPath}`);
      this._emit('onStopped');
      return;
    }
    this.state = 'loading';
    const args = [
      '-u',
      this.workerPath,
      '--model', this.modelName,
      '--language', String(this.language || 'ru'),
    ];
    if (this.o.device) args.push('--device', String(this.o.device));
    if (this.o.computeType) args.push('--compute-type', String(this.o.computeType));

    let proc;
    try {
      proc = this.spawnFn(this.pythonPath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
        },
      });
    } catch (err) {
      this.stopped = true;
      this.state = 'stopped';
      this._emit('onError', 'stt_proto', `Failed to launch Faster-Whisper: ${err && err.message ? err.message : String(err)}`);
      this._emit('onStopped');
      return;
    }
    this.proc = proc;
    this._log('info', `Whisper STT starting (model=${this.modelName}, python=${this.pythonPath})`);

    if (proc.stdout) {
      proc.stdout.setEncoding?.('utf8');
      proc.stdout.on('data', (chunk) => this._onStdout(chunk));
    }
    if (proc.stderr) {
      proc.stderr.setEncoding?.('utf8');
      proc.stderr.on('data', (chunk) => {
        const line = String(chunk || '').trim();
        if (line) this._log('debug', `[whisper-py] ${line.slice(0, 240)}`);
      });
    }
    if (proc.stdin && proc.stdin.on) {
      proc.stdin.on('error', () => { /* ignore EPIPE during teardown */ });
    }
    proc.on('error', (err) => {
      if (this.stopped || this.proc !== proc) return;
      this._log('error', `Whisper process error: ${err && err.message ? err.message : err}`);
      this.stopped = true;
      this.state = 'stopped';
      this.proc = null;
      this._emit('onError', 'stt_proto', `Faster-Whisper error: ${err && err.message ? err.message : String(err)}`);
      this._emit('onStopped');
    });
    proc.on('close', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      const wasStopped = this.stopped;
      this.stopped = true;
      this.state = 'stopped';
      this.ready = false;
      if (!wasStopped && code !== 0) {
        this._emit('onError', 'stt_net', `Faster-Whisper exited unexpectedly (code ${code})`);
      }
      this._emit('onStopped');
    });
  }

  _onStdout(chunk) {
    this._stdoutBuf += String(chunk || '');
    for (;;) {
      const nl = this._stdoutBuf.indexOf('\n');
      if (nl < 0) return;
      const line = this._stdoutBuf.slice(0, nl).trim();
      this._stdoutBuf = this._stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (!msg || typeof msg.type !== 'string') continue;
      if (msg.type === 'ready') {
        this.ready = true;
        this.state = 'ready';
        this._log('info', `Whisper STT ready (model=${msg.model}, device=${msg.device}, compute=${msg.compute_type})`);
        this._emit('onStarted', { backend: 'whisper', model: msg.model, device: msg.device });
        this._flushPending();
      } else if (msg.type === 'committed' && typeof msg.text === 'string' && msg.text.trim()) {
        this._emit('onCommitted', msg.text.trim());
      } else if (msg.type === 'partial' && typeof msg.text === 'string' && msg.text.trim()) {
        this._emit('onPartial', msg.text.trim());
      } else if (msg.type === 'error') {
        this._emit('onError', msg.code || 'stt_proto', msg.message || 'Whisper STT error');
      }
    }
  }

  _flushPending() {
    if (!this.ready || !this._pending.length) return;
    const chunks = this._pending;
    this._pending = [];
    this._pendingBytes = 0;
    for (const buf of chunks) {
      this._writeJson({ type: 'audio', b64: buf.toString('base64') });
    }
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
    this._writeJson({ type: 'audio', b64: buf.toString('base64') });
  }

  commit() {
    if (this.stopped) return;
    this._writeJson({ type: 'commit' });
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.state = 'stopped';
    this._writeJson({ type: 'stop' });
    const proc = this.proc;
    if (proc) {
      const timer = setTimeout(() => {
        try { proc.kill('SIGTERM'); } catch (_) { /* ignore */ }
      }, 1500);
      timer.unref?.();
    }
  }

  abort() {
    if (this.stopped) return;
    this.stopped = true;
    this.state = 'stopped';
    this._pending = [];
    this._pendingBytes = 0;
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      try { proc.kill('SIGKILL'); } catch (_) {
        try { proc.kill(); } catch (__) { /* ignore */ }
      }
    }
  }
}

module.exports = {
  DEFAULT_WHISPER_MODEL,
  parseWhisperModel,
  defaultPythonPath,
  WhisperSttSession,
};
