'use strict';

/**
 * openai-realtime.js — OpenAI Realtime API TTS adapter (gpt-realtime-2.1-mini).
 *
 * Uses the GA Realtime WebSocket endpoint instead of legacy /v1/audio/speech
 * (which OpenAI shuts down on 2027-01-06).
 *
 * Endpoint:
 *   wss://api.openai.com/v1/realtime?model=<model>
 * Auth: Authorization: Bearer <OPENAI_API_KEY> (never in URL or logs).
 *
 * Zero npm dependencies. Node >= 22.
 */

const { DEFAULT_OPENAI_TTS_MODEL, DEFAULT_OPENAI_VOICE, parseOpenAiTtsModel, DEFAULT_SAMPLE_RATE } = require('../../../packages/shared/catalog.js');
const { pcmToWav } = require('../../audio/wav.js');
const { connectOutbound } = require('../../core/wsio.js');

const REALTIME_BASE_URL = 'wss://api.openai.com/v1/realtime';
const TTS_TIMEOUT_MS = 18000;
const SUPPORTED_OPENAI_VOICES = new Set([
  'marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse',
]);

function buildRealtimeTtsUrl(modelId) {
  const model = parseOpenAiTtsModel(modelId, DEFAULT_OPENAI_TTS_MODEL);
  return `${REALTIME_BASE_URL}?model=${encodeURIComponent(model)}`;
}

function resolveOpenAiVoice(voiceName) {
  const v = typeof voiceName === 'string' ? voiceName.trim().toLowerCase() : '';
  return SUPPORTED_OPENAI_VOICES.has(v) ? v : DEFAULT_OPENAI_VOICE;
}

function buildCleanTtsSessionUpdate({ voiceName, sampleRate = DEFAULT_SAMPLE_RATE } = {}) {
  const voice = resolveOpenAiVoice(voiceName);
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      output_modalities: ['audio'],
      instructions:
        'You are a strict text-to-speech engine. Read the user message verbatim, word for word, in its original language. Do not add, remove, translate, answer, or comment on anything.',
      audio: {
        output: {
          voice,
          format: { type: 'audio/pcm', rate: sampleRate },
        },
      },
    },
  };
}

function classifyOpenAiTtsError(code, type, message) {
  const s = `${String(code || '')} ${String(type || '')} ${String(message || '')}`;
  if (code === 401 || code === 403 || /invalid_api_key|incorrect api key|unauthori[sz]ed|authentication|permission/i.test(s)) {
    return 'tts_auth';
  }
  if (/insufficient_quota|rate_limit|429|model_not_found|invalid_request_error|unsupported/i.test(s)) {
    return 'tts_proto';
  }
  return 'tts_net';
}

function synthesizeOpenAI(ctx) {
  const opts = ctx.opts || {};
  const apiKey = opts.openaiApiKey || '';
  if (!apiKey) {
    ctx.emitError('tts_auth', 'OPENAI_API_KEY is not set');
    return;
  }
  const text = String(ctx.text || '').trim();
  if (!text) {
    ctx.emitEmptyDone();
    return;
  }
  const model = parseOpenAiTtsModel(opts.modelId, DEFAULT_OPENAI_TTS_MODEL);
  const voice = resolveOpenAiVoice(opts.voiceName);
  const sampleRate = opts.sampleRate || DEFAULT_SAMPLE_RATE;
  const connectWs = opts.connectWs || ((url, headersObj) => connectOutbound({ url, headers: headersObj.headers || {}, timeoutMs: 10000 }));
  const url = buildRealtimeTtsUrl(model);

  ctx.beginRequest(`OpenAI Realtime TTS model=${model} voice=${voice} chars=${text.length}`);

  let ws = null;
  let done = false;
  let timer = null;
  let started = false;
  const pcmChunks = [];

  function cleanup() {
    if (timer) { clearTimeout(timer); timer = null; }
    const s = ws;
    ws = null;
    if (s) {
      try { s.close(1000, 'done'); } catch (_) { /* ignore */ }
    }
  }

  function finishError(code, msg) {
    if (done) return;
    done = true;
    cleanup();
    ctx.emitError(code, msg);
  }

  function finishOk() {
    if (done) return;
    done = true;
    cleanup();
    if (ctx.isCanceled()) return;
    if (!pcmChunks.length) {
      ctx.emitError('tts_proto', 'OpenAI Realtime returned empty audio');
      return;
    }
    const wav = pcmToWav(Buffer.concat(pcmChunks), sampleRate);
    ctx.emitWavDone(wav.toString('base64'), `OpenAI Realtime WAV ${wav.length}B`);
  }

  ctx.onAbort(() => {
    if (done) return;
    done = true;
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'response.cancel' })); } catch (_) { /* ignore */ }
    }
    cleanup();
  });

  timer = setTimeout(() => {
    finishError('tts_net', 'OpenAI Realtime TTS timed out');
  }, typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : TTS_TIMEOUT_MS);
  timer.unref?.();

  try {
    ws = connectWs(url, { headers: { Authorization: `Bearer ${apiKey}` } });
  } catch (err) {
    finishError('tts_net', `OpenAI Realtime connect failed: ${err && err.message ? err.message : String(err)}`);
    return;
  }

  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    if (done || ctx.isCanceled()) return;
    try {
      ws.send(JSON.stringify(buildCleanTtsSessionUpdate({ voiceName: voice, sampleRate })));
    } catch (err) {
      finishError('tts_net', `OpenAI Realtime session.update failed: ${err.message}`);
    }
  };
  ws.onmessage = (ev) => {
    if (done || ctx.isCanceled()) return;
    let msg;
    try {
      msg = typeof ev.data === 'string' ? JSON.parse(ev.data) : JSON.parse(Buffer.from(ev.data).toString('utf8'));
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'session.updated' && !started) {
      started = true;
      try {
        ws.send(JSON.stringify({
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text }],
          },
        }));
        ws.send(JSON.stringify({
          type: 'response.create',
          response: { output_modalities: ['audio'] },
        }));
      } catch (err) {
        finishError('tts_net', `OpenAI Realtime send failed: ${err.message}`);
      }
      return;
    }
    if ((msg.type === 'response.output_audio.delta' || msg.type === 'response.audio.delta') && typeof msg.delta === 'string' && msg.delta) {
      pcmChunks.push(Buffer.from(msg.delta, 'base64'));
      return;
    }
    if (msg.type === 'response.output_audio.done' || msg.type === 'response.audio.done' || msg.type === 'response.done') {
      if (msg.type === 'response.done' && msg.response && msg.response.status === 'failed') {
        const err = (msg.response.status_details && msg.response.status_details.error) || {};
        finishError(classifyOpenAiTtsError(err.code, err.type, err.message), String(err.message || 'OpenAI Realtime response failed'));
        return;
      }
      if (pcmChunks.length || msg.type === 'response.done') {
        finishOk();
      }
      return;
    }
    if (msg.type === 'error') {
      const err = msg.error || {};
      finishError(classifyOpenAiTtsError(err.code, err.type, err.message), String(err.message || err.code || 'OpenAI Realtime error'));
    }
  };
  ws.onerror = (ev) => {
    if (done || ctx.isCanceled()) return;
    const detail = ev && ev.error ? ev.error.message : ev && ev.message ? ev.message : 'socket error';
    ctx.log('debug', `OpenAI TTS socket error: ${detail}`);
  };
  ws.onclose = (ev) => {
    if (done || ctx.isCanceled()) return;
    if (pcmChunks.length) {
      finishOk();
      return;
    }
    const code = (ev && typeof ev.code === 'number') ? ev.code : 1006;
    const reason = (ev && typeof ev.reason === 'string') ? ev.reason : `socket closed (${code})`;
    finishError(classifyOpenAiTtsError(code, '', reason), reason);
  };
}

module.exports = {
  REALTIME_BASE_URL,
  SUPPORTED_OPENAI_VOICES,
  buildRealtimeTtsUrl,
  resolveOpenAiVoice,
  buildCleanTtsSessionUpdate,
  classifyOpenAiTtsError,
  synthesizeOpenAI,
};
