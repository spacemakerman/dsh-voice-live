'use strict';

/**
 * providers/tts/gemini-rest.js — Google Gemini REST TTS adapter.
 */

const {
  DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_VOICE,
  SUPPORTED_GEMINI_VOICE_NAMES,
} = require('../../../packages/shared/catalog.js');
const { extractAudioPayload, audioToWav } = require('../../audio/wav.js');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

function normalizeModelId(modelId) {
  let id = String(modelId || DEFAULT_GEMINI_TTS_MODEL).trim();
  if (id.startsWith('models/')) id = id.slice('models/'.length);
  return id || DEFAULT_GEMINI_TTS_MODEL;
}

function buildTtsUrl({ modelId = DEFAULT_GEMINI_TTS_MODEL } = {}) {
  return `${GEMINI_API_BASE}/models/${encodeURIComponent(normalizeModelId(modelId))}:generateContent`;
}

function buildTtsRequest({ text, voiceName = DEFAULT_GEMINI_VOICE }) {
  return {
    contents: [{ parts: [{ text: String(text) }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName } },
      },
    },
  };
}

function isAuthFailure(status, message) {
  const s = String(status || '').toUpperCase();
  return (
    status === 401 ||
    status === 403 ||
    s === 'UNAUTHENTICATED' ||
    s === 'PERMISSION_DENIED' ||
    s === 'API_KEY_INVALID' ||
    /api[ _-]?key.*(?:not valid|invalid|expired)|invalid.*api[ _-]?key|unauthenticated|permission[_ -]?denied|unauthori[sz]ed/i.test(
      String(message || '')
    )
  );
}

function httpErrorCode(status, message) {
  if (isAuthFailure(status, message)) return 'tts_auth';
  if (status === 429) return 'tts_proto';
  if (status === 0 || status >= 500 || status === 408) return 'tts_net';
  return 'tts_proto';
}

function responseErrorMessage(status, rawBody) {
  let detail = '';
  try {
    const parsed = JSON.parse(rawBody);
    if (parsed && parsed.error) {
      detail = [parsed.error.status, parsed.error.message].filter(Boolean).join(': ');
    }
  } catch (_) {
    detail = String(rawBody || '').slice(0, 500);
  }
  return `Gemini TTS HTTP ${status}${detail ? `: ${detail}` : ''}`;
}

async function synthesizeGemini(ctx, modelId) {
  if (!ctx.apiKey) {
    ctx.emitError('tts_auth', 'GEMINI_API_KEY is not set');
    return;
  }
  const voiceName = String(ctx.opts.voiceName || DEFAULT_GEMINI_VOICE).trim() || DEFAULT_GEMINI_VOICE;
  if (!SUPPORTED_GEMINI_VOICE_NAMES.includes(voiceName)) {
    ctx.emitError(
      'tts_proto',
      `unsupported Gemini voice '${voiceName}' (expected one of ${SUPPORTED_GEMINI_VOICE_NAMES.join(', ')})`
    );
    return;
  }
  if (typeof ctx.fetchFn !== 'function') {
    ctx.emitError('tts_net', 'fetch is not available in this runtime');
    return;
  }
  if (!ctx.text || !String(ctx.text).trim()) {
    ctx.emitEmptyDone();
    return;
  }

  const url = buildTtsUrl({ modelId });
  const request = buildTtsRequest({ text: String(ctx.text), voiceName });
  const abort = ctx.beginRequest(`POST model=${normalizeModelId(modelId)} voice=${voiceName} hasKey=${!!ctx.apiKey}`);
  if (ctx.isCanceled()) return;

  const init = {
    method: 'POST',
    headers: { 'x-goog-api-key': ctx.apiKey, 'content-type': 'application/json' },
    body: JSON.stringify(request),
  };
  if (abort) init.signal = abort.signal;

  let res;
  try {
    res = await ctx.fetchFn(url, init);
  } catch (err) {
    if (ctx.isCanceled()) return;
    ctx.emitError('tts_net', `Gemini TTS request failed: ${err && err.message ? err.message : String(err)}`);
    return;
  }
  if (ctx.isCanceled()) return;

  let rawBody;
  try {
    rawBody = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
  } catch (err) {
    if (ctx.isCanceled()) return;
    ctx.emitError('tts_net', `Gemini TTS response read failed: ${err && err.message ? err.message : String(err)}`);
    return;
  }
  if (ctx.isCanceled()) return;

  if (!res.ok) {
    ctx.emitError(httpErrorCode(res.status, rawBody), responseErrorMessage(res.status, rawBody));
    return;
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (err) {
    ctx.emitError('tts_proto', `Gemini TTS returned non-JSON data: ${err.message}`);
    return;
  }
  if (ctx.isCanceled()) return;

  let wav;
  try {
    const { pcm, mimeType } = extractAudioPayload(payload);
    if (pcm.length === 0) throw new Error('Gemini TTS returned empty PCM audio');
    wav = audioToWav(pcm, { mimeType });
  } catch (err) {
    ctx.emitError('tts_proto', err && err.message ? err.message : String(err));
    return;
  }
  if (ctx.isCanceled()) return;

  ctx.emitWavDone(wav.toString('base64'), `synthesised ${wav.length} WAV bytes`);
}

module.exports = {
  GEMINI_API_BASE,
  normalizeModelId,
  buildTtsUrl,
  buildTtsRequest,
  isAuthFailure,
  httpErrorCode,
  synthesizeGemini,
};
