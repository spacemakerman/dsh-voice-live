'use strict';

/**
 * entry.js — voice-link helper process entry point.
 *
 * Boot sequence (PROTOCOL.md §3):
 *   1. read the first stdin control line: {"type":"init","proto":1,"logLevel":"info"}
 *   2. emit {"type":"ready","proto":1,"pid":<pid>} on stdout
 *   3. serve socket.attach / socket.detach + byte-tunnel records
 *   4. clean shutdown on {"type":"stop"} or stdin close: emit {"type":"stopped"}
 *
 * Environment:
 *   GEMINI_API_KEY      — preferred STT/TTS key; GOOGLE_API_KEY is accepted
 *                         as a fallback. Missing both ⇒ immediate auth error.
 *   GEMINI_VOICE_NAME   — Gemini prebuilt voice (default Kore)
 *   GEMINI_TTS_MODEL    — default gemini-3.8-flash-tts
 *   GEMINI_STT_MODEL    — default gemini-transcribe-live-1
 *
 * stdout carries control JSON lines + byte-tunnel records (tunnel.js).
 * stderr carries free-form diagnostics. The API key is never logged or
 * persisted.
 *
 * Run: node entry.js   (stdio pipes provided by the host)
 * Tests: node --test test/
 *
 * Zero npm dependencies. Node >= 22.
 */

const { TunnelParser, TunnelWriter, TunnelError } = require('./core/tunnel.js');
const { Bridge } = require('./core/bridge.js');
const { connectOutbound } = require('./core/wsio.js');
const { DEFAULT_GEMINI_VOICE } = require('../packages/shared/catalog.js');
const { ENV_KEYS } = require('../packages/shared/defaults.js');

const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

// ---------------------------------------------------------------- defaults

/** Real outbound WS factory (node:https upgrade, header-capable). */
function defaultConnectStt(url, opts) {
  return connectOutbound({ url, headers: opts?.headers || {}, timeoutMs: 10000 });
}

/** Standard fetch-compatible REST client for Gemini TTS. */
function defaultFetchTts(url, init) {
  return globalThis.fetch(url, init);
}

function defaultEnv(env) {
  return {
    apiKey: env.GEMINI_API_KEY || env.GOOGLE_API_KEY || '',
    cartesiaApiKey: env.CARTESIA_API_KEY || '',
    openaiApiKey: env.OPENAI_API_KEY || '',
    voiceName: env[ENV_KEYS.VOICE_NAME] || env[ENV_KEYS.LEGACY_VOICE_NAME] || DEFAULT_GEMINI_VOICE,
    ttsModel: env[ENV_KEYS.TTS_MODEL] || env[ENV_KEYS.LEGACY_TTS_MODEL] || undefined,
    sttModel: env[ENV_KEYS.STT_MODEL] || env[ENV_KEYS.LEGACY_STT_MODEL] || undefined,
    language: env[ENV_KEYS.TTS_LANGUAGE] || env[ENV_KEYS.LEGACY_TTS_LANGUAGE] || 'ru',
    genderFilter: env[ENV_KEYS.TTS_GENDER_FILTER] || 'all',
    ttsFallback: env[ENV_KEYS.TTS_FALLBACK] !== '0' && env[ENV_KEYS.TTS_FALLBACK] !== 'false',
    whisperModel: env[ENV_KEYS.WHISPER_MODEL] || undefined,
    whisperPython: env[ENV_KEYS.WHISPER_PYTHON] || undefined,
    tinyAsrDir: env[ENV_KEYS.TINYASR_DIR] || undefined,
    vadEngine: env[ENV_KEYS.VAD_ENGINE] === 'silero' ? 'silero' : (env[ENV_KEYS.VAD_ENGINE] === 'off' ? 'off' : 'energy'),
  };
}

// -------------------------------------------------------------------- run

/**
 * Run the helper. Injectable streams/factories make the whole lifecycle
 * testable offline.
 *
 * @param {object} [io]
 * @param {AsyncIterable<Buffer>} [io.stdin]      default process.stdin
 * @param {WritableLike} [io.stdout]              .write(buf[, cb])
 * @param {WritableLike} [io.stderr]              diagnostics
 * @param {Function} [io.connectStt]              (url, opts) => WebSocketLike
 * @param {Function} [io.fetchTts]                fetch-compatible REST factory
 * @param {object} [io.env]                       env vars (default process.env)
 * @param {Function} [io.exit]                    (code) => void; default flushes
 *                                                stdout then process.exit
 * @returns {Promise<void>} resolves when the helper has stopped
 */
async function run({
  stdin = process.stdin,
  stdout = process.stdout,
  stderr,
  connectStt = defaultConnectStt,
  fetchTts = defaultFetchTts,
  env = process.env,
  exit,
} = {}) {
  const cfg = defaultEnv(env);
  const exitFn =
    exit ||
    ((code) => {
      try {
        stdout.write(Buffer.alloc(0), () => process.exit(code));
      } catch (_) {
        process.exit(code);
      }
    });

  const writer = new TunnelWriter((buf) => {
    stdout.write(buf);
  });

  let logLevel = 'info';
  const logFn = (level, msg) => {
    if ((LOG_LEVELS[level] || 0) < (LOG_LEVELS[logLevel] || 0)) return;
    try {
      stderr?.write(`[voice-link] ${level}: ${msg}\n`);
    } catch (_) {
      /* ignore */
    }
    if (level === 'warn' || level === 'error') {
      try {
        writer.json({ type: 'log', level, msg });
      } catch (_) {
        /* ignore */
      }
    }
  };

  const bridge = new Bridge({
    apiKey: cfg.apiKey,
    voiceConfig: {
      voiceName: cfg.voiceName,
      ttsModel: cfg.ttsModel,
      sttModel: cfg.sttModel,
      cartesiaApiKey: cfg.cartesiaApiKey,
      language: cfg.language,
      genderFilter: cfg.genderFilter,
      ttsFallback: cfg.ttsFallback,
      whisperModel: cfg.whisperModel,
      whisperPython: cfg.whisperPython,
      tinyAsrDir: cfg.tinyAsrDir,
      vadEngine: cfg.vadEngine,
    },
    connectStt,
    fetchTts,
    log: logFn,
  });

  bridge.onSocketBytes = (connId, bytes) => {
    const idx = bridge.connIndex(connId);
    if (idx === -1) {
      logFn('warn', `socket bytes for unknown conn '${connId}'`);
      return;
    }
    writer.record(idx, bytes);
  };
  bridge.onControl = (obj) => writer.json(obj);

  let stopping = false;
  const finalize = (reason) => {
    if (stopping) return;
    stopping = true;
    logFn('info', `stopping: ${reason}`);
    bridge.stop(); // tear down every socket/timer/session, silently
    try {
      writer.json({ type: 'stopped' });
    } catch (_) {
      /* ignore */
    }
    exitFn(0);
  };

  const parser = new TunnelParser();
  let gotInit = false;

  // Returns true when a stop was requested (caller must stop consuming stdin).
  const handleEvent = (ev) => {
    if (ev.kind === 'record') {
      bridge.feedRecord(ev.connIdx, ev.payload);
      return false;
    }
    const obj = ev.obj;
    if (!obj || typeof obj !== 'object' || typeof obj.type !== 'string') {
      throw new TunnelError('control line is not an object with a type');
    }
    if (!gotInit) {
      if (obj.type !== 'init') {
        throw new TunnelError(`first message must be init, got '${obj.type}'`);
      }
      if (obj.proto !== 1) {
        throw new TunnelError(`unsupported protocol ${obj.proto} (expected 1)`);
      }
      gotInit = true;
      if (typeof obj.logLevel === 'string' && LOG_LEVELS[obj.logLevel] !== undefined) {
        logLevel = obj.logLevel;
      }
      writer.json({ type: 'ready', proto: 1, pid: process.pid });
      return false;
    }
    switch (obj.type) {
      case 'socket.attach': {
        if (typeof obj.connId !== 'string' || !obj.connId || typeof obj.url !== 'string') {
          throw new TunnelError('malformed socket.attach');
        }
        bridge.attach(obj.connId, obj.url);
        return false;
      }
      case 'socket.detach':
        bridge.detach(obj.connId);
        return false;
      case 'stop':
        finalize('host requested stop');
        return true;
      default:
        logFn('debug', `unknown control type '${obj.type}' ignored`);
        return false;
    }
  };

  try {
    for await (const chunk of stdin) {
      let events;
      try {
        events = parser.feed(chunk);
      } catch (err) {
        if (err instanceof TunnelError) {
          logFn('error', `stdin framing error: ${err.message}`);
          finalize(`stdin framing error: ${err.message}`);
          return;
        }
        throw err;
      }
      for (const ev of events) {
        let stopNow = false;
        try {
          stopNow = handleEvent(ev);
        } catch (err) {
          logFn('error', `${err.name || 'error'}: ${err.message}`);
          finalize(`control error: ${err.message}`);
          return;
        }
        if (stopNow) return; // 'stop' processed; exit handled by finalize
      }
    }
  } catch (err) {
    logFn('error', `stdin stream error: ${err.message}`);
    finalize(`stdin stream error: ${err.message}`);
    return;
  }

  if (!gotInit) {
    logFn('error', 'stdin closed before init');
    finalize('stdin closed before init');
    return;
  }
  finalize('stdin closed');
}

// Defensive: the host normally sends 'stop', but a hard kill should still
// release sockets/timers rather than hang.
{
  let stopping = false;
  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    try {
      process.stdout.write('{"type":"stopped"}\n');
    } catch (_) {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
}

if (require.main === module) {
  run({ stdin: process.stdin, stdout: process.stdout, stderr: process.stderr })
    .then(() => {})
    .catch((err) => {
      console.error(`[voice-link] fatal: ${err && err.stack ? err.stack : err}`);
      try {
        process.stdout.write('{"type":"stopped"}\n');
      } catch (_) {
        /* ignore */
      }
      process.exit(1);
    });
}

module.exports = { run, defaultConnectStt, defaultFetchTts, defaultEnv };
