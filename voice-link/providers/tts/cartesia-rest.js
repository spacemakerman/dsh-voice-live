'use strict';

/**
 * providers/tts/cartesia-rest.js — Cartesia Sonic REST TTS adapter.
 */

const {
  DEFAULT_CARTESIA_MODEL,
  CARTESIA_TTS_VERSION,
  DEFAULT_SAMPLE_RATE,
  normalizeCartesiaModelId,
} = require('../../../packages/shared/catalog.js');

const CARTESIA_TTS_URL = 'https://api.cartesia.ai/tts/bytes';

async function synthesizeCartesia(ctx, modelId) {
  const cartesiaKey = ctx.opts.cartesiaApiKey || process.env.CARTESIA_API_KEY || '';
  if (!cartesiaKey) {
    ctx.emitError('tts_auth', 'CARTESIA_API_KEY is not set');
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

  const requested = modelId.slice('cartesia:'.length).trim() || DEFAULT_CARTESIA_MODEL;
  const cartesiaModel = normalizeCartesiaModelId(requested);
  if (cartesiaModel !== requested) {
    ctx.log('warn', `Cartesia model '${requested}' is retired; using ${cartesiaModel}`);
  }
  const voiceId = String(ctx.opts.voiceName || '').trim();
  const body = {
    model_id: cartesiaModel,
    transcript: String(ctx.text),
    voice: { mode: 'id', id: voiceId },
    output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: DEFAULT_SAMPLE_RATE },
  };
  const lang = String(ctx.opts.language || 'ru').trim();
  if (lang && lang !== 'auto') body.language = lang;

  const abort = ctx.beginRequest(`POST Cartesia model=${cartesiaModel} voice=${voiceId} lang=${lang}`);
  if (ctx.isCanceled()) return;

  const init = {
    method: 'POST',
    headers: {
      'X-API-Key': cartesiaKey,
      'Cartesia-Version': CARTESIA_TTS_VERSION,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  };
  if (abort) init.signal = abort.signal;

  let res;
  try {
    res = await ctx.fetchFn(CARTESIA_TTS_URL, init);
  } catch (err) {
    if (ctx.isCanceled()) return;
    ctx.emitError('tts_net', `Cartesia TTS request failed: ${err && err.message ? err.message : String(err)}`);
    return;
  }
  if (ctx.isCanceled()) return;

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const code = res.status === 401 || res.status === 403
      ? 'tts_auth'
      : (res.status === 408 || res.status >= 500 ? 'tts_net' : 'tts_proto');
    ctx.emitError(code, `Cartesia HTTP ${res.status}: ${errText.slice(0, 300)}`);
    return;
  }

  const ab = await res.arrayBuffer();
  if (ctx.isCanceled()) return;
  if (!ab || ab.byteLength === 0) {
    ctx.emitError('tts_net', 'Cartesia returned empty audio');
    return;
  }
  ctx.emitWavDone(Buffer.from(ab).toString('base64'), `Cartesia synthesised ${ab.byteLength} WAV bytes`);
}

module.exports = {
  CARTESIA_TTS_URL,
  DEFAULT_CARTESIA_MODEL,
  normalizeCartesiaModelId,
  synthesizeCartesia,
};
