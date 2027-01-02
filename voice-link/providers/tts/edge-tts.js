'use strict';

/**
 * providers/tts/edge-tts.js — Cross-platform Edge TTS adapter via Python `edge-tts>=7.3.0`.
 *
 * Performance & reliability improvements:
 *  - Uses a warm persistent Python daemon (`--daemon`, NDJSON over stdin/stdout)
 *    so Python startup & `import edge_tts` (~400ms) happen only once.
 *  - Splits longer replies into sentence-sized segments so the first valid MP3
 *    segment streams to the browser immediately while later segments synthesize.
 *  - Applies a shorter first-audio timeout (8s) + 1 silent auto-retry on transient
 *    Microsoft/network failures (`ConnectionClosedBeforeAudio`, close code 1006,
 *    timeouts, empty audio, 429/5xx).
 *  - Preserves single-shot spawn compatibility when tests inject a custom `spawnFn`
 *    without `useDaemon: true`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { DEFAULT_EDGE_VOICE, EDGE_VOICES, pickFallbackVoice } = require('../../../packages/shared/catalog.js');
const { ENV_KEYS } = require('../../../packages/shared/defaults.js');

const DEFAULT_EDGE_SCRIPT = path.join(__dirname, 'edge_tts_bridge.py');
const EDGE_TIMEOUT_MS = 25000;
const EDGE_FIRST_AUDIO_TIMEOUT_MS = 8000;
const EDGE_RETRY_DELAY_MS = 300;
const EDGE_DEFAULT_MAX_RETRIES = 1;
const EDGE_SEGMENT_MIN_CHARS = 24;
const EDGE_SEGMENT_MAX_CHARS = 220;
const EDGE_SEGMENT_SPLIT_THRESHOLD = 110;
const VALID_EDGE_VOICE_SET = new Set(EDGE_VOICES.map((v) => v.value));

const TRANSIENT_EDGE_ERR_RE = /ConnectionClosedBeforeAudio|close code 1006|\b1006\b|no audio chunks|rate.?limit|temporar|timed out|stalled|WSServerHandshakeError|\b(429|502|503|504)\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|daemon (?:closed|exited)/i;
const ABBREV_END_RE = /(?:^|\s)(?:т\.е|т\.д|т\.п|и\s+др|др|пр|см|ср|г|ул|д|кв|рис|стр|руб|коп|e\.g|i\.e|mr|mrs|ms|dr|prof|vs|etc)\.\s*$/i;

let daemonSeq = 0;
const daemonPool = new Map();

function cleanPythonEnv(extra) {
  const env = Object.assign({}, process.env, extra);
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_API_KEY;
  delete env.CARTESIA_API_KEY;
  delete env.OPENAI_API_KEY;
  return env;
}

function defaultEdgePythonPath(override) {
  if (override && String(override).trim()) return String(override).trim();
  if (process.env[ENV_KEYS.WHISPER_PYTHON] && process.env[ENV_KEYS.WHISPER_PYTHON].trim()) {
    return process.env[ENV_KEYS.WHISPER_PYTHON].trim();
  }
  const venvWin = path.join(os.homedir(), '.dsh', 'whisper-venv', 'Scripts', 'python.exe');
  const venvPosix = path.join(os.homedir(), '.dsh', 'whisper-venv', 'bin', 'python');
  if (fs.existsSync(venvWin)) return venvWin;
  if (fs.existsSync(venvPosix)) return venvPosix;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function resolveEdgeVoice(voiceName, language, genderFilter) {
  const raw = String(voiceName || '').trim();
  if (raw && (VALID_EDGE_VOICE_SET.has(raw) || /^[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural$/.test(raw))) {
    return raw;
  }
  return pickFallbackVoice('edge', language, genderFilter) || DEFAULT_EDGE_VOICE;
}

function isTransientEdgeError(code, message) {
  if (code === 'tts_auth') return false;
  const msg = String(message || '');
  if (/MISSING_EDGE_TTS|not installed|No module named/i.test(msg)) return false;
  return TRANSIENT_EDGE_ERR_RE.test(msg);
}

function splitLongPiece(piece, maxChars) {
  const out = [];
  let rest = piece.trim();
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    let cut = -1;
    for (const sep of ['; ', ': ', ', ', ' ']) {
      const idx = window.lastIndexOf(sep);
      if (idx >= Math.floor(maxChars * 0.4)) {
        cut = idx + sep.trimEnd().length;
        break;
      }
    }
    if (cut <= 0) cut = maxChars;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

function splitSpeechSegments(text, opts = {}) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const threshold = (typeof opts.splitThreshold === 'number' && opts.splitThreshold > 0)
    ? opts.splitThreshold
    : EDGE_SEGMENT_SPLIT_THRESHOLD;
  const maxChars = (typeof opts.maxChars === 'number' && opts.maxChars > 20)
    ? opts.maxChars
    : EDGE_SEGMENT_MAX_CHARS;
  const minChars = (typeof opts.minChars === 'number' && opts.minChars >= 1)
    ? opts.minChars
    : EDGE_SEGMENT_MIN_CHARS;
  if (cleaned.length <= threshold) return [cleaned];

  // Collect sentence candidates without splitting decimals (1.5) or common abbreviations.
  const rawSentences = [];
  let start = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== '…') continue;
    let end = i;
    while (end + 1 < cleaned.length && (cleaned[end + 1] === '.' || cleaned[end + 1] === '!' || cleaned[end + 1] === '?' || cleaned[end + 1] === '…')) {
      end += 1;
    }
    const nextChar = end + 1 < cleaned.length ? cleaned[end + 1] : '';
    if (ch === '.' && end === i && /\d/.test(cleaned[i - 1] || '') && /\d/.test(nextChar)) {
      continue;
    }
    if (nextChar && nextChar !== ' ' && nextChar !== '"' && nextChar !== '»' && nextChar !== ')') {
      continue;
    }
    const candidate = cleaned.slice(start, end + 1).trim();
    if (ch === '.' && end === i && ABBREV_END_RE.test(candidate)) {
      continue;
    }
    let sliceEnd = end + 1;
    while (sliceEnd < cleaned.length && (cleaned[sliceEnd] === '"' || cleaned[sliceEnd] === '»' || cleaned[sliceEnd] === ')')) {
      sliceEnd += 1;
    }
    const part = cleaned.slice(start, sliceEnd).trim();
    if (part) rawSentences.push(part);
    start = sliceEnd;
    i = sliceEnd - 1;
  }
  const tail = cleaned.slice(start).trim();
  if (tail) rawSentences.push(tail);

  if (rawSentences.length <= 1) return splitLongPiece(cleaned, maxChars);

  const expanded = [];
  for (const s of rawSentences) {
    if (s.length > maxChars) expanded.push(...splitLongPiece(s, maxChars));
    else expanded.push(s);
  }

  // Merge tiny leading/middle fragments so prosody stays natural while keeping segment 1 fast.
  const merged = [];
  for (let i = 0; i < expanded.length; i += 1) {
    const piece = expanded[i];
    if (merged.length > 0 && piece.length < minChars && (merged[merged.length - 1].length + 1 + piece.length) <= maxChars) {
      merged[merged.length - 1] += ' ' + piece;
    } else if (merged.length === 1 && merged[0].length < minChars && (merged[0].length + 1 + piece.length) <= maxChars) {
      merged[0] += ' ' + piece;
    } else {
      merged.push(piece);
    }
  }
  return merged.length ? merged : [cleaned];
}

function sleepMs(ms, isCanceled) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
    if (typeof isCanceled === 'function' && isCanceled()) {
      clearTimeout(t);
      resolve();
    }
  });
}

class EdgeDaemon {
  constructor(pythonPath, scriptPath, spawnFn) {
    this.key = `${pythonPath}\0${scriptPath}`;
    this.pythonPath = pythonPath;
    this.scriptPath = scriptPath;
    this.spawnFn = spawnFn || spawn;
    this.proc = null;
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
    this.fatalError = null;
    this.stdoutBuf = '';
    this.stderrText = '';
    const proc = this.spawnFn(this.pythonPath, ['-u', this.scriptPath, '--daemon'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: cleanPythonEnv({ PYTHONIOENCODING: 'utf-8' }),
    });
    this.proc = proc;
    this._syncRef();
    if (proc.stdout) {
      proc.stdout.on('data', (chunk) => this._onStdout(chunk));
    }
    if (proc.stderr) {
      proc.stderr.on('data', (chunk) => {
        if (this.stderrText.length < 1000) this.stderrText += String(chunk);
      });
    }
    proc.on('error', (err) => {
      this._handleDeath('tts_net', `Edge TTS daemon error (${this.pythonPath}): ${err && err.message ? err.message : String(err)}`);
    });
    proc.on('close', (code) => {
      const detail = this.stderrText.trim().slice(0, 300);
      if (this.fatalError) {
        this._handleDeath(this.fatalError.code, this.fatalError.message);
        return;
      }
      if (code === 3 || /MISSING_EDGE_TTS|No module named ['"]?edge_tts/i.test(detail)) {
        this._handleDeath('tts_auth', 'edge-tts not installed (run: pip install "edge-tts>=7.3.0")');
        return;
      }
      this._handleDeath('tts_net', detail || `Edge TTS daemon exited with code ${code}`);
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
    if (msg.type === 'ready') return;
    if (!msg.id && msg.type === 'error') {
      const code = msg.code === 'tts_auth' ? 'tts_auth' : (msg.code === 'tts_proto' ? 'tts_proto' : 'tts_net');
      const message = String(msg.error || 'Edge TTS daemon error');
      if (msg.fatal) this.fatalError = { code, message };
      this._failAll(code, message);
      return;
    }
    const entry = this.pending.get(String(msg.id || ''));
    if (!entry) return;
    if (msg.type === 'first_audio') {
      entry.markFirstAudio();
      return;
    }
    if (msg.type === 'done') {
      this.pending.delete(entry.id);
      this._syncRef();
      entry.resolve({ b64: String(msg.b64 || ''), bytes: Number(msg.bytes || 0) });
      return;
    }
    if (msg.type === 'error') {
      this.pending.delete(entry.id);
      this._syncRef();
      const code = msg.code === 'tts_auth' ? 'tts_auth' : (msg.code === 'tts_proto' ? 'tts_proto' : 'tts_net');
      entry.reject({ code, message: String(msg.error || 'Edge TTS synthesis failed') });
    }
  }

  _failAll(code, message) {
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    this._syncRef();
    for (const entry of entries) {
      entry.reject({ code, message });
    }
  }

  _handleDeath(code, message) {
    if (this.dead) return;
    this.dead = true;
    this.proc = null;
    if (daemonPool.get(this.key) === this) daemonPool.delete(this.key);
    this._failAll(code, message);
  }

  cancel(reqId) {
    const entry = this.pending.get(reqId);
    if (entry) {
      this.pending.delete(reqId);
      entry.cleanupTimers();
      this._syncRef();
    }
    if (this.proc && !this.dead && this.proc.stdin && !this.proc.stdin.destroyed) {
      try {
        this.proc.stdin.write(JSON.stringify({ type: 'cancel', id: reqId }) + '\n');
      } catch (_) { /* ignore */ }
    }
  }

  synthesize({ text, voice, rate, firstAudioTimeoutMs, totalTimeoutMs, onAbort }) {
    this.ensureStarted();
    daemonSeq += 1;
    const reqId = `e${daemonSeq}`;

    return new Promise((resolve, reject) => {
      let settled = false;
      let firstTimer = null;
      let totalTimer = null;

      const cleanupTimers = () => {
        if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
        if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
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
        markFirstAudio: () => {
          if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
        },
        resolve: finishResolve,
        reject: finishReject,
      };
      this.pending.set(reqId, entry);
      this._syncRef();

      firstTimer = setTimeout(() => {
        if (settled) return;
        this.cancel(reqId);
        finishReject({
          code: 'tts_net',
          message: `Edge TTS stalled (no first audio for ${Math.round(firstAudioTimeoutMs / 1000)}s)`,
        });
      }, firstAudioTimeoutMs);
      if (typeof firstTimer.unref === 'function') firstTimer.unref();

      totalTimer = setTimeout(() => {
        if (settled) return;
        this.cancel(reqId);
        finishReject({
          code: 'tts_net',
          message: `Edge TTS timed out after ${totalTimeoutMs}ms`,
        });
      }, totalTimeoutMs);
      if (typeof totalTimer.unref === 'function') totalTimer.unref();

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
          finishReject({ code: 'tts_net', message: 'Edge TTS daemon stdin unavailable' });
          return;
        }
        this.proc.stdin.write(JSON.stringify({ id: reqId, text, voice, rate }) + '\n', 'utf8');
      } catch (err) {
        this.pending.delete(reqId);
        this._syncRef();
        finishReject({ code: 'tts_net', message: `Edge TTS daemon write failed: ${err && err.message ? err.message : String(err)}` });
      }
    });
  }

  shutdown() {
    if (this.dead) return;
    this.dead = true;
    const proc = this.proc;
    this.proc = null;
    if (daemonPool.get(this.key) === this) daemonPool.delete(this.key);
    this._failAll('tts_net', 'Edge TTS daemon stopped');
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

function getEdgeDaemon(pythonPath, scriptPath, spawnFn) {
  const key = `${pythonPath}\0${scriptPath}`;
  let daemon = daemonPool.get(key);
  if (!daemon || daemon.dead) {
    daemon = new EdgeDaemon(pythonPath, scriptPath, spawnFn);
    daemonPool.set(key, daemon);
  }
  return daemon;
}

function shutdownEdgeDaemons() {
  for (const daemon of Array.from(daemonPool.values())) {
    try { daemon.shutdown(); } catch (_) { /* ignore */ }
  }
  daemonPool.clear();
}

function runSingleShot({ pythonPath, scriptPath, spawnFn, text, voice, rate, firstAudioTimeoutMs, totalTimeoutMs, onAbort }) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let stderrText = '';
    let settled = false;
    let proc = null;
    let timer = null;
    let idleTimer = null;

    function cleanup() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (proc) {
        try { proc.kill(); } catch (_) { /* ignore */ }
        proc = null;
      }
    }

    function armIdleTimer() {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        finishReject('tts_net', `Edge TTS stalled (no audio for ${Math.round(firstAudioTimeoutMs / 1000)}s)`);
      }, firstAudioTimeoutMs);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    }

    function finishReject(code, message) {
      if (settled) return;
      settled = true;
      cleanup();
      reject({ code, message });
    }

    function finishResolve() {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      proc = null;
      const total = Buffer.concat(chunks);
      if (total.length === 0) {
        reject({ code: 'tts_proto', message: stderrText.trim() || 'Edge TTS returned empty audio' });
        return;
      }
      resolve({ b64: total.toString('base64'), bytes: total.length });
    }

    if (typeof onAbort === 'function') {
      onAbort(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject({ code: 'canceled', message: 'canceled' });
      });
    }

    timer = setTimeout(() => {
      finishReject('tts_net', `Edge TTS timed out after ${totalTimeoutMs}ms`);
    }, totalTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    armIdleTimer();

    try {
      proc = spawnFn(pythonPath, ['-u', scriptPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: cleanPythonEnv({ PYTHONIOENCODING: 'utf-8' }),
      });
    } catch (err) {
      finishReject('tts_net', `Edge TTS Python spawn failed: ${err && err.message ? err.message : String(err)}`);
      return;
    }

    if (proc.stdout) {
      proc.stdout.on('data', (chunk) => {
        if (settled) return;
        armIdleTimer();
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
    }
    if (proc.stderr) {
      proc.stderr.on('data', (chunk) => {
        if (stderrText.length < 1000) stderrText += String(chunk);
      });
    }
    proc.on('error', (err) => {
      finishReject('tts_net', `Edge TTS process error (${pythonPath}): ${err && err.message ? err.message : String(err)}`);
    });
    proc.on('close', (code) => {
      if (settled) return;
      if (code === 0 && chunks.length > 0) {
        finishResolve();
        return;
      }
      const detail = stderrText.trim().slice(0, 300);
      if (code === 3 || /MISSING_EDGE_TTS|No module named ['"]?edge_tts/i.test(detail)) {
        finishReject('tts_auth', 'edge-tts not installed (run: pip install "edge-tts>=7.3.0")');
        return;
      }
      finishReject('tts_net', detail || `Edge TTS exited with code ${code}`);
    });

    try {
      if (proc.stdin) {
        proc.stdin.end(JSON.stringify({ text, voice, rate }), 'utf8');
      }
    } catch (err) {
      finishReject('tts_net', `Edge TTS stdin write failed: ${err && err.message ? err.message : String(err)}`);
    }
  });
}

async function synthesizeEdge(ctx) {
  if (!ctx.text || !String(ctx.text).trim()) {
    ctx.emitEmptyDone();
    return;
  }

  const pythonPath = defaultEdgePythonPath(ctx.opts.pythonPath || ctx.opts.whisperPython);
  const scriptPath = ctx.opts.edgeScriptPath || DEFAULT_EDGE_SCRIPT;
  const hasCustomSpawn = typeof ctx.opts.spawnFn === 'function';
  const useDaemon = ctx.opts.useDaemon === true || (ctx.opts.useDaemon !== false && !hasCustomSpawn);
  const spawnFn = ctx.opts.spawnFn || spawn;
  const voice = resolveEdgeVoice(ctx.opts.voiceName, ctx.opts.language, ctx.opts.genderFilter);
  const totalTimeoutMs = (typeof ctx.opts.edgeTimeoutMs === 'number' && ctx.opts.edgeTimeoutMs > 0)
    ? ctx.opts.edgeTimeoutMs
    : EDGE_TIMEOUT_MS;
  const firstAudioTimeoutMs = (typeof ctx.opts.edgeIdleTimeoutMs === 'number' && ctx.opts.edgeIdleTimeoutMs > 0)
    ? ctx.opts.edgeIdleTimeoutMs
    : Math.min(totalTimeoutMs, EDGE_FIRST_AUDIO_TIMEOUT_MS);
  const maxRetries = (typeof ctx.opts.edgeMaxRetries === 'number' && ctx.opts.edgeMaxRetries >= 0)
    ? ctx.opts.edgeMaxRetries
    : (useDaemon ? EDGE_DEFAULT_MAX_RETRIES : 0);
  const retryDelayMs = (typeof ctx.opts.edgeRetryDelayMs === 'number' && ctx.opts.edgeRetryDelayMs >= 0)
    ? ctx.opts.edgeRetryDelayMs
    : EDGE_RETRY_DELAY_MS;

  if (!hasCustomSpawn && !fs.existsSync(scriptPath)) {
    ctx.emitError('tts_proto', `Edge TTS bridge script missing: ${scriptPath}`);
    return;
  }

  const segments = useDaemon || ctx.opts.splitSentences === true
    ? splitSpeechSegments(ctx.text, {
      splitThreshold: ctx.opts.edgeSplitThreshold,
      maxChars: ctx.opts.edgeSegmentMaxChars,
    })
    : [String(ctx.text)];
  const isStreaming = segments.length > 1 && typeof ctx.emitAudioChunk === 'function' && typeof ctx.finishAudioStream === 'function';

  ctx.beginRequest(`Python Edge TTS voice=${voice} mode=${useDaemon ? 'daemon' : 'single'} segments=${segments.length}`);
  if (ctx.isCanceled()) return;

  const daemon = useDaemon ? getEdgeDaemon(pythonPath, scriptPath, hasCustomSpawn ? spawnFn : undefined) : null;
  let emittedAny = false;
  let totalBytes = 0;

  for (let i = 0; i < segments.length; i += 1) {
    if (ctx.isCanceled()) return;
    const segText = segments[i];
    let result = null;
    let lastErr = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (ctx.isCanceled()) return;
      try {
        if (daemon) {
          result = await daemon.synthesize({
            text: segText,
            voice,
            rate: '+0%',
            firstAudioTimeoutMs,
            totalTimeoutMs,
            onAbort: ctx.onAbort,
          });
        } else {
          result = await runSingleShot({
            pythonPath,
            scriptPath,
            spawnFn,
            text: segText,
            voice,
            rate: '+0%',
            firstAudioTimeoutMs,
            totalTimeoutMs,
            onAbort: ctx.onAbort,
          });
        }
        break;
      } catch (err) {
        if (ctx.isCanceled() || (err && err.code === 'canceled')) return;
        lastErr = {
          code: (err && err.code) || 'tts_net',
          message: (err && err.message) || String(err),
        };
        const canRetry = attempt < maxRetries && isTransientEdgeError(lastErr.code, lastErr.message);
        if (canRetry) {
          ctx.log?.('warn', `Edge TTS segment ${i + 1}/${segments.length} attempt ${attempt + 1} failed (${lastErr.message}); retrying`);
          await sleepMs(retryDelayMs, ctx.isCanceled);
          continue;
        }
        break;
      }
    }

    if (ctx.isCanceled()) return;
    if (!result || !result.b64) {
      if (emittedAny && isStreaming) {
        ctx.log?.('warn', `Edge TTS stopped after segment ${i}/${segments.length}: ${lastErr ? lastErr.message : 'empty audio'}`);
        ctx.finishAudioStream('audio/mpeg', `Edge TTS partial stream ${totalBytes} MP3 bytes (${voice})`);
        return;
      }
      ctx.emitError(
        (lastErr && lastErr.code) || 'tts_net',
        (lastErr && lastErr.message) || 'Edge TTS returned empty audio'
      );
      return;
    }

    totalBytes += result.bytes || Buffer.from(result.b64, 'base64').length;
    if (!isStreaming) {
      emittedAny = true;
      ctx.emitAudioDone(result.b64, 'audio/mpeg', `Edge TTS synthesised ${totalBytes} MP3 bytes (${voice})`);
      return;
    }
    emittedAny = true;
    ctx.emitAudioChunk(
      result.b64,
      'audio/mpeg',
      `Edge TTS streamed segment ${i + 1}/${segments.length} (${voice})`,
      true
    );
  }

  if (isStreaming) {
    if (!emittedAny) {
      ctx.emitError('tts_proto', 'Edge TTS returned empty audio');
      return;
    }
    ctx.finishAudioStream('audio/mpeg', `Edge TTS stream done ${totalBytes} MP3 bytes (${voice}, ${segments.length} segments)`);
  }
}

module.exports = {
  DEFAULT_EDGE_SCRIPT,
  EDGE_TIMEOUT_MS,
  EDGE_FIRST_AUDIO_TIMEOUT_MS,
  cleanPythonEnv,
  defaultEdgePythonPath,
  resolveEdgeVoice,
  isTransientEdgeError,
  splitSpeechSegments,
  EdgeDaemon,
  shutdownEdgeDaemons,
  synthesizeEdge,
};
