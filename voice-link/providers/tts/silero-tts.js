'use strict';

/**
 * providers/tts/silero-tts.js — Local offline Russian TTS via Silero (`v4_ru` / `v5_ru`).
 *
 * Uses a warm persistent Python daemon (`silero_tts_bridge.py`) with zero
 * runtime Node dependencies. Audio is returned as native RIFF/WAV (24 kHz mono).
 * Long replies are split by sentence so the first WAV segment starts playing
 * almost immediately while remaining sentences synthesize locally in tens of ms.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { DEFAULT_SILERO_VOICE, SILERO_VOICES, pickFallbackVoice } = require('../../../packages/shared/catalog.js');
const { cleanPythonEnv, defaultEdgePythonPath, splitSpeechSegments } = require('./edge-tts.js');

const DEFAULT_SILERO_SCRIPT = path.join(__dirname, 'silero_tts_bridge.py');
const SILERO_LOAD_TIMEOUT_MS = 90000;
const SILERO_SYNTH_TIMEOUT_MS = 15000;
const VALID_SILERO_VOICE_SET = new Set(SILERO_VOICES.map((v) => v.value));

let sileroSeq = 0;
const sileroPool = new Map();

function resolveSileroSpeaker(voiceName, language, genderFilter) {
  const raw = String(voiceName || '').trim().toLowerCase();
  if (raw && VALID_SILERO_VOICE_SET.has(raw)) return raw;
  return pickFallbackVoice('silero', language, genderFilter) || DEFAULT_SILERO_VOICE;
}

function parseSileroModelId(modelId) {
  const raw = String(modelId || 'silero:v4_ru').trim();
  if (raw.indexOf('silero:') === 0) return raw.slice('silero:'.length).trim() || 'v4_ru';
  return 'v4_ru';
}

class SileroDaemon {
  constructor(pythonPath, scriptPath, spawnFn) {
    this.key = `${pythonPath}\0${scriptPath}`;
    this.pythonPath = pythonPath;
    this.scriptPath = scriptPath;
    this.spawnFn = spawnFn || spawn;
    this.proc = null;
    this.ready = false;
    this.stdoutBuf = '';
    this.stderrText = '';
    this.pending = new Map();
    this.dead = false;
    this.fatalError = null;
  }

  _syncRef() {
    const active = this.pending.size > 0;
    const targets = [this.proc, this.proc && this.proc.stdin, this.proc && this.proc.stdout, this.proc && this.proc.stderr];
    for (const t of targets) {
      if (!t) continue;
      try {
        if (active && typeof t.ref === 'function') t.ref();
        else if (!active && typeof t.unref === 'function') t.unref();
      } catch (_) { /* ignore */ }
    }
  }

  ensureStarted() {
    if (this.proc && !this.dead) return;
    this.dead = false;
    this.ready = false;
    this.fatalError = null;
    this.stdoutBuf = '';
    this.stderrText = '';
    const proc = this.spawnFn(this.pythonPath, ['-u', this.scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: cleanPythonEnv({ PYTHONIOENCODING: 'utf-8' }),
    });
    this.proc = proc;
    this._syncRef();

    if (proc.stdout) proc.stdout.on('data', (chunk) => this._onStdout(chunk));
    if (proc.stderr) {
      proc.stderr.on('data', (chunk) => {
        if (this.stderrText.length < 1000) this.stderrText += String(chunk);
      });
    }
    proc.on('error', (err) => {
      this._handleDeath('tts_net', `Silero daemon error (${this.pythonPath}): ${err && err.message ? err.message : String(err)}`);
    });
    proc.on('close', (code) => {
      if (this.fatalError) {
        this._handleDeath(this.fatalError.code, this.fatalError.message);
        return;
      }
      const detail = this.stderrText.trim().slice(0, 300);
      if (code === 3 || /MISSING_SILERO|No module named ['"]?torch/i.test(detail)) {
        this._handleDeath('tts_auth', 'Silero dependencies missing (run: pip install --index-url https://download.pytorch.org/whl/cpu torch omegaconf)');
        return;
      }
      this._handleDeath('tts_net', detail || `Silero daemon exited with code ${code}`);
    });
  }

  _onStdout(chunk) {
    this.stdoutBuf += String(chunk);
    let nl;
    while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (_) { continue; }
      this._handleMessage(msg);
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      this.ready = true;
      for (const entry of this.pending.values()) entry.onReady();
      return;
    }
    if (!msg.id && msg.type === 'error') {
      const code = msg.code === 'tts_auth' ? 'tts_auth' : (msg.code === 'tts_proto' ? 'tts_proto' : 'tts_net');
      const message = String(msg.error || 'Silero daemon error');
      if (msg.fatal) this.fatalError = { code, message };
      this._failAll(code, message);
      return;
    }
    const entry = this.pending.get(String(msg.id || ''));
    if (!entry) return;
    if (msg.type === 'done') {
      this.pending.delete(entry.id);
      this._syncRef();
      entry.resolve({
        b64: String(msg.b64 || ''),
        bytes: Number(msg.bytes || 0),
        synthMs: Number(msg.synthMs || 0),
      });
      return;
    }
    if (msg.type === 'error') {
      this.pending.delete(entry.id);
      this._syncRef();
      const code = msg.code === 'tts_auth' ? 'tts_auth' : (msg.code === 'tts_proto' ? 'tts_proto' : 'tts_net');
      entry.reject({ code, message: String(msg.error || 'Silero synthesis failed') });
    }
  }

  _failAll(code, message) {
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    this._syncRef();
    for (const entry of entries) entry.reject({ code, message });
  }

  _handleDeath(code, message) {
    if (this.dead) return;
    this.dead = true;
    this.ready = false;
    this.proc = null;
    if (sileroPool.get(this.key) === this) sileroPool.delete(this.key);
    this._failAll(code, message);
  }

  cancel(reqId) {
    const entry = this.pending.get(reqId);
    if (entry) {
      this.pending.delete(reqId);
      entry.cleanupTimers();
      this._syncRef();
    }
  }

  synthesize({ text, speaker, model, sampleRate, loadTimeoutMs, synthTimeoutMs, onAbort }) {
    this.ensureStarted();
    sileroSeq += 1;
    const reqId = `s${sileroSeq}`;

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;

      const cleanupTimers = () => {
        if (timer) { clearTimeout(timer); timer = null; }
      };

      const armTimer = (ms, label) => {
        cleanupTimers();
        timer = setTimeout(() => {
          if (settled) return;
          this.cancel(reqId);
          finishReject({ code: 'tts_net', message: `Silero ${label} timed out after ${ms}ms` });
        }, ms);
        if (typeof timer.unref === 'function') timer.unref();
      };

      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        resolve(val);
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        reject(err);
      };

      const entry = {
        id: reqId,
        cleanupTimers,
        onReady: () => armTimer(synthTimeoutMs, 'synthesis'),
        resolve: finishResolve,
        reject: finishReject,
      };
      this.pending.set(reqId, entry);
      this._syncRef();
      armTimer(this.ready ? synthTimeoutMs : loadTimeoutMs, this.ready ? 'synthesis' : 'model load');

      if (typeof onAbort === 'function') {
        onAbort(() => {
          if (settled) return;
          this.cancel(reqId);
          finishReject({ code: 'canceled', message: 'canceled' });
        });
      }

      try {
        if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
          this.pending.delete(reqId);
          this._syncRef();
          finishReject({ code: 'tts_net', message: 'Silero daemon stdin unavailable' });
          return;
        }
        this.proc.stdin.write(JSON.stringify({ id: reqId, text, speaker, model, sampleRate }) + '\n', 'utf8');
      } catch (err) {
        this.pending.delete(reqId);
        this._syncRef();
        finishReject({ code: 'tts_net', message: `Silero daemon write failed: ${err && err.message ? err.message : String(err)}` });
      }
    });
  }

  shutdown() {
    if (this.dead) return;
    this.dead = true;
    this.ready = false;
    const proc = this.proc;
    this.proc = null;
    if (sileroPool.get(this.key) === this) sileroPool.delete(this.key);
    this._failAll('tts_net', 'Silero daemon stopped');
    if (proc) {
      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.write('{"type":"stop"}\n');
          proc.stdin.end();
        }
      } catch (_) { /* ignore */ }
      try { proc.kill(); } catch (_) { /* ignore */ }
    }
  }
}

function getSileroDaemon(pythonPath, scriptPath, spawnFn) {
  const key = `${pythonPath}\0${scriptPath}`;
  let daemon = sileroPool.get(key);
  if (!daemon || daemon.dead) {
    daemon = new SileroDaemon(pythonPath, scriptPath, spawnFn);
    sileroPool.set(key, daemon);
  }
  return daemon;
}

function shutdownSileroDaemons() {
  for (const daemon of Array.from(sileroPool.values())) {
    try { daemon.shutdown(); } catch (_) { /* ignore */ }
  }
  sileroPool.clear();
}

async function synthesizeSilero(ctx, modelId) {
  if (!ctx.text || !String(ctx.text).trim()) {
    ctx.emitEmptyDone();
    return;
  }

  const pythonPath = defaultEdgePythonPath(ctx.opts.pythonPath || ctx.opts.whisperPython);
  const scriptPath = ctx.opts.sileroScriptPath || DEFAULT_SILERO_SCRIPT;
  const hasCustomSpawn = typeof ctx.opts.spawnFn === 'function';
  const model = parseSileroModelId(modelId || ctx.opts.modelId);
  const speaker = resolveSileroSpeaker(ctx.opts.voiceName, ctx.opts.language, ctx.opts.genderFilter);
  const sampleRate = (typeof ctx.opts.sampleRate === 'number' && [8000, 24000, 48000].includes(ctx.opts.sampleRate))
    ? ctx.opts.sampleRate
    : 24000;
  const loadTimeoutMs = (typeof ctx.opts.sileroLoadTimeoutMs === 'number' && ctx.opts.sileroLoadTimeoutMs > 0)
    ? ctx.opts.sileroLoadTimeoutMs
    : SILERO_LOAD_TIMEOUT_MS;
  const synthTimeoutMs = (typeof ctx.opts.sileroSynthTimeoutMs === 'number' && ctx.opts.sileroSynthTimeoutMs > 0)
    ? ctx.opts.sileroSynthTimeoutMs
    : SILERO_SYNTH_TIMEOUT_MS;

  if (!hasCustomSpawn && !fs.existsSync(scriptPath)) {
    ctx.emitError('tts_proto', `Silero TTS bridge script missing: ${scriptPath}`);
    return;
  }

  const segments = splitSpeechSegments(ctx.text, {
    splitThreshold: ctx.opts.sileroSplitThreshold || 180,
    maxChars: ctx.opts.sileroSegmentMaxChars || 320,
  });
  const isStreaming = segments.length > 1 && typeof ctx.emitAudioChunk === 'function' && typeof ctx.finishAudioStream === 'function';

  ctx.beginRequest(`Local Silero TTS model=${model} speaker=${speaker} segments=${segments.length}`);
  if (ctx.isCanceled()) return;

  const daemon = getSileroDaemon(pythonPath, scriptPath, hasCustomSpawn ? ctx.opts.spawnFn : undefined);
  let emittedAny = false;
  let totalBytes = 0;

  for (let i = 0; i < segments.length; i += 1) {
    if (ctx.isCanceled()) return;
    let res;
    try {
      res = await daemon.synthesize({
        text: segments[i],
        speaker,
        model,
        sampleRate,
        loadTimeoutMs,
        synthTimeoutMs,
        onAbort: ctx.onAbort,
      });
    } catch (err) {
      if (ctx.isCanceled() || (err && err.code === 'canceled')) return;
      if (emittedAny && isStreaming) {
        ctx.log?.('warn', `Silero stopped after segment ${i}/${segments.length}: ${err && err.message || err}`);
        ctx.finishAudioStream('audio/wav', `Silero partial stream ${totalBytes} WAV bytes (${speaker})`);
        return;
      }
      ctx.emitError((err && err.code) || 'tts_net', (err && err.message) || String(err));
      return;
    }

    if (ctx.isCanceled()) return;
    if (!res || !res.b64) {
      continue;
    }
    totalBytes += res.bytes || Buffer.from(res.b64, 'base64').length;
    if (!isStreaming) {
      emittedAny = true;
      ctx.emitAudioDone(res.b64, 'audio/wav', `Silero synthesised ${totalBytes} WAV bytes (${speaker}, ${res.synthMs || 0}ms)`);
      return;
    }
    emittedAny = true;
    ctx.emitAudioChunk(
      res.b64,
      'audio/wav',
      `Silero streamed segment ${i + 1}/${segments.length} (${speaker}, ${res.synthMs || 0}ms)`,
      true
    );
  }

  if (isStreaming) {
    if (!emittedAny) {
      ctx.emitEmptyDone();
      return;
    }
    ctx.finishAudioStream('audio/wav', `Silero stream done ${totalBytes} WAV bytes (${speaker}, ${segments.length} segments)`);
  } else if (!emittedAny) {
    ctx.emitEmptyDone();
  }
}

module.exports = {
  DEFAULT_SILERO_SCRIPT,
  SILERO_LOAD_TIMEOUT_MS,
  SILERO_SYNTH_TIMEOUT_MS,
  resolveSileroSpeaker,
  parseSileroModelId,
  SileroDaemon,
  shutdownSileroDaemons,
  synthesizeSilero,
};
