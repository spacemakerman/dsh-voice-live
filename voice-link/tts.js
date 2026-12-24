'use strict';

/**
 * tts.js — Google Gemini REST TTS (one generateContent request per utterance).
 *
 * Request:
 *   POST https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent
 *   Header: x-goog-api-key: <GEMINI_API_KEY>
 *   Body:   contents + generationConfig.responseModalities=["AUDIO"] +
 *           speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName
 *
 * Response:
 *   candidates[].content.parts[].inlineData = { mimeType, data }
 *   The default gemini-3.8-flash-tts returns a complete 24 kHz mono RIFF/WAV;
 *   older PCM-only models (for example gemini-2.5-flash-preview-tts) are also
 *   converted by prepending the 44-byte header. The browser receives one
 *   complete WAV per utterance, then a done terminal, so decodeAudioData() accepts it.
 *
 * The host's utterance/queue protocol is unchanged:
 *   onStart() -> onAudio(wavBase64, false) -> onAudio('', true)
 *   or exactly one of onCanceled() / onError(code, message).
 *
 * Zero npm dependencies. Node >= 22 (global fetch + AbortController).
 */

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_MODEL = 'gemini-3.8-flash-lite-tts';
const DEFAULT_VOICE_NAME = 'Kore';
const SUPPORTED_VOICES = Object.freeze(['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Zephyr']);
const DEFAULT_SAMPLE_RATE = 24000;
const DEFAULT_CARTESIA_MODEL = 'sonic-3.6';
const RETIRED_CARTESIA_MODELS = new Set(['sonic', 'sonic-2', 'sonic-turbo', 'sonic-latest']);
const MAX_CHUNK = 200;

// Kept as a pure text utility for callers that prepare short TTS segments.
// Sentence break: ASCII terminal punctuation followed by whitespace (so
// "e.g." / "3.14" stay intact), or CJK terminal punctuation which always ends
// a sentence. Newlines collapse to a single space.
const SENTENCE_BREAK = /(?<=[.!?…])(?=\s)|(?<=[。！？])/;

/**
 * Split text into sentence-bounded chunks of at most maxChars characters.
 * The Gemini request can synthesize the whole utterance, but this helper is
 * retained for compatibility with integrations that supply shorter segments.
 */
function chunkText(text, { maxChars = MAX_CHUNK } = {}) {
  if (!text) return [];
  const normalized = String(text)
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return [];
  const sentences = normalized.split(SENTENCE_BREAK).filter((s) => s.length > 0);
  const chunks = [];
  let acc = '';
  const push = (s) => {
    const t = s.trim();
    if (t.length) chunks.push(t);
  };
  for (const raw of sentences) {
    let sent = raw.trim();
    if (sent.length > maxChars) {
      push(acc);
      acc = '';
      while (sent.length > maxChars) {
        const slice = sent.slice(0, maxChars);
        const ws = slice.lastIndexOf(' ');
        const cut = ws > 0 ? ws : maxChars;
        push(sent.slice(0, cut));
        sent = sent.slice(cut).trimStart();
      }
      acc = sent;
      continue;
    }
    if (acc && acc.length + sent.length + 1 > maxChars) {
      push(acc);
      acc = sent;
    } else {
      acc = acc ? `${acc} ${sent}` : sent;
    }
  }
  push(acc);
  return chunks;
}

/** Strip an optional models/ prefix; encodeURIComponent in the URL handles slashes. */
function normalizeModelId(modelId) {
  let id = String(modelId || DEFAULT_MODEL).trim();
  if (id.startsWith('models/')) id = id.slice('models/'.length);
  return id || DEFAULT_MODEL;
}

// Cartesia periodically retires Sonic aliases. The callable catalog as of
// 2026-12 contains sonic-3.6 / sonic-3.5 / sonic-3 (sonic-2 and the old
// sonic-latest alias are sunset). Keep stored/typed old values usable by
// migrating them to the current stable model instead of failing with HTTP 400.
function normalizeCartesiaModelId(modelId) {
  const id = String(modelId || '').trim();
  if (!id || RETIRED_CARTESIA_MODELS.has(id)) return DEFAULT_CARTESIA_MODEL;
  return id;
}

/** Build the Gemini generateContent URL (the API key is sent in a header, never the URL). */
function buildTtsUrl({ modelId = DEFAULT_MODEL } = {}) {
  return `${GEMINI_API_BASE}/models/${encodeURIComponent(normalizeModelId(modelId))}:generateContent`;
}

/** Build the REST request body for Gemini TTS models (pass spoken text verbatim — TTS reads prompt prefixes aloud!). */
function buildTtsRequest({ text, voiceName = DEFAULT_VOICE_NAME }) {
  return {
    contents: [
      {
        parts: [
          {
            text: String(text),
          },
        ],
      },
    ],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName },
        },
      },
    },
  };
}

/**
 * Wrap raw PCM in a standard 44-byte RIFF/WAV header.
 * Default output: PCM signed 16-bit little-endian, mono, 24 kHz.
 */
function pcmToWav(pcmBytes, { sampleRate = DEFAULT_SAMPLE_RATE, channels = 1, bitsPerSample = 16 } = {}) {
  const input = Buffer.isBuffer(pcmBytes) ? pcmBytes : Buffer.from(pcmBytes);
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  const dataSize = input.length - (input.length % blockAlign);
  const out = Buffer.allocUnsafe(44 + dataSize);

  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataSize, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16); // PCM fmt chunk size
  out.writeUInt16LE(1, 20); // audio format: PCM
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * blockAlign, 28); // byte rate
  out.writeUInt16LE(blockAlign, 32);
  out.writeUInt16LE(bitsPerSample, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataSize, 40);
  input.copy(out, 44, 0, dataSize);
  return out;
}

function parseSampleRate(mimeType) {
  const m = /(?:rate|sample_rate)\s*=\s*(\d+)/i.exec(String(mimeType || ''));
  const rate = m ? Number(m[1]) : DEFAULT_SAMPLE_RATE;
  return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_SAMPLE_RATE;
}

/** Extract and concatenate all inline audio parts from a generateContent response. */
function extractAudioPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Gemini TTS returned an empty response');
  }
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const buffers = [];
  let mimeType = '';
  for (const candidate of candidates) {
    const parts = candidate && candidate.content && Array.isArray(candidate.content.parts)
      ? candidate.content.parts
      : [];
    for (const part of parts) {
      const inline = part && (part.inlineData || part.inline_data);
      if (inline && typeof inline.data === 'string' && inline.data.length > 0) {
        buffers.push(Buffer.from(inline.data, 'base64'));
        if (!mimeType) mimeType = inline.mimeType || inline.mime_type || '';
      }
    }
  }
  if (buffers.length === 0) {
    const detail = payload.error && payload.error.message
      ? payload.error.message
      : payload.promptFeedback && payload.promptFeedback.blockReason
        ? `prompt blocked: ${payload.promptFeedback.blockReason}`
        : 'Gemini TTS response contained no audio';
    throw new Error(detail);
  }
  return { pcm: Buffer.concat(buffers), mimeType };
}

/** Return a browser-decodable WAV. A model that already returns WAV is passed through. */
function audioToWav(bytes, { mimeType = '' } = {}) {
  const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (input.length >= 4 && input.subarray(0, 4).toString('ascii') === 'RIFF') return input;
  return pcmToWav(input, { sampleRate: parseSampleRate(mimeType) });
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

/**
 * One utterance = one REST request.
 *
 * handlers (all optional):
 *   onStart()             request is starting (drives the existing FSM)
 *   onAudio(b64, done)    one complete WAV chunk, then done=true terminal
 *   onCanceled()          utterance aborted by tts.cancel
 *   onError(code, msg)    tts_auth | tts_net | tts_proto (exact codes)
 *   log(level, msg)
 *
 * opts: voiceName, modelId, fetch (injectable fetch for tests).
 */
class TtsUtterance {
  constructor({ id, apiKey, text, fetch: fetchFn, handlers = {}, opts = {} }) {
    this.id = id;
    this.apiKey = apiKey;
    this.text = text;
    this.fetchFn = opts.fetch || fetchFn || globalThis.fetch;
    this.h = handlers;
    this.o = opts;
    this.state = 'idle'; // idle|connecting|done|canceled|failed
    this.canceled = false;
    this.finalized = false;
    this._abort = null;
    this._log = (level, msg) => {
      try {
        this.h.log?.(level, msg);
      } catch (_) {
        /* ignore */
      }
    };
  }

  _emit(event, ...args) {
    try {
      this.h[event]?.(...args);
    } catch (_) {
      /* handler failures must not break terminal delivery */
    }
  }

  _emitError(code, message) {
    if (this.canceled || this.finalized || this.state === 'failed') return;
    this.state = 'failed';
    this._log('error', `TTS '${code}': ${message}`);
    this._emit('onError', code, message);
  }

  /** Start synthesis for this utterance. */
  speak() {
    const modelId = String(this.o.modelId || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
    if (modelId.startsWith('cartesia:')) {
      this._speakCartesia(modelId);
      return;
    }
    if (!this.apiKey) {
      this._emitError('tts_auth', 'GEMINI_API_KEY is not set');
      return;
    }
    const voiceName = String(this.o.voiceName || DEFAULT_VOICE_NAME).trim() || DEFAULT_VOICE_NAME;
    if (!SUPPORTED_VOICES.includes(voiceName)) {
      this._emitError(
        'tts_proto',
        `unsupported Gemini voice '${voiceName}' (expected one of ${SUPPORTED_VOICES.join(', ')})`
      );
      return;
    }
    if (typeof this.fetchFn !== 'function') {
      this._emitError('tts_net', 'fetch is not available in this runtime');
      return;
    }
    if (!this.text || !String(this.text).trim()) {
      this.state = 'done';
      this.finalized = true;
      this._emit('onStart');
      this._emit('onAudio', '', true);
      return;
    }

    const url = buildTtsUrl({ modelId });
    const request = buildTtsRequest({ text: String(this.text), voiceName });
    this.state = 'connecting';
    this._abort = typeof AbortController === 'function' ? new AbortController() : null;
    this._log('debug', `TTS ${this.id}: POST model=${normalizeModelId(modelId)} voice=${voiceName} hasKey=${!!this.apiKey}`);
    this._emit('onStart');
    if (this.canceled) return;
    this._send(url, request).catch((err) => {
      if (this.canceled) return;
      this._emitError('tts_net', `Gemini TTS request failed: ${err && err.message ? err.message : String(err)}`);
    });
  }

  _speakCartesia(modelId) {
    const cartesiaKey = this.o.cartesiaApiKey || process.env.CARTESIA_API_KEY || '';
    if (!cartesiaKey) {
      this._emitError('tts_auth', 'CARTESIA_API_KEY is not set');
      return;
    }
    if (typeof this.fetchFn !== 'function') {
      this._emitError('tts_net', 'fetch is not available in this runtime');
      return;
    }
    if (!this.text || !String(this.text).trim()) {
      this.state = 'done';
      this.finalized = true;
      this._emit('onStart');
      this._emit('onAudio', '', true);
      return;
    }
    const requestedCartesiaModel = modelId.slice('cartesia:'.length).trim() || DEFAULT_CARTESIA_MODEL;
    const cartesiaModel = normalizeCartesiaModelId(requestedCartesiaModel);
    if (cartesiaModel !== requestedCartesiaModel) {
      this._log('warn', `Cartesia model '${requestedCartesiaModel}' is retired; using ${cartesiaModel}`);
    }
    const voiceId = String(this.o.voiceName || '').trim();
    const body = {
      model_id: cartesiaModel,
      transcript: String(this.text),
      voice: { mode: 'id', id: voiceId },
      output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: DEFAULT_SAMPLE_RATE },
    };
    const lang = String(this.o.language || 'ru').trim();
    if (lang && lang !== 'auto') body.language = lang;

    this.state = 'connecting';
    this._abort = typeof AbortController === 'function' ? new AbortController() : null;
    this._log('debug', `TTS ${this.id}: POST Cartesia model=${cartesiaModel} voice=${voiceId} lang=${lang}`);
    this._emit('onStart');
    if (this.canceled) return;
    this._sendCartesia(cartesiaKey, body).catch((err) => {
      if (this.canceled) return;
      this._emitError('tts_net', `Cartesia TTS request failed: ${err && err.message ? err.message : String(err)}`);
    });
  }

  async _sendCartesia(apiKey, body) {
    const init = {
      method: 'POST',
      headers: {
        'X-API-Key': apiKey,
        'Cartesia-Version': '2024-06-10',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    };
    if (this._abort) init.signal = this._abort.signal;
    let res;
    try {
      res = await this.fetchFn('https://api.cartesia.ai/tts/bytes', init);
    } catch (err) {
      if (this.canceled) return;
      this._emitError('tts_net', `Cartesia TTS request failed: ${err && err.message ? err.message : String(err)}`);
      return;
    }
    if (this.canceled) return;
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const code = res.status === 401 || res.status === 403 ? 'tts_auth' : 'tts_proto';
      this._emitError(code, `Cartesia HTTP ${res.status}: ${errText.slice(0, 300)}`);
      return;
    }
    const ab = await res.arrayBuffer();
    if (this.canceled) return;
    const b64 = Buffer.from(ab).toString('base64');
    this.state = 'done';
    this.finalized = true;
    this._emit('onAudio', b64, false);
    this._emit('onAudio', '', true);
  }

  async _send(url, request) {
    const init = {
      method: 'POST',
      headers: {
        'x-goog-api-key': this.apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify(request),
    };
    if (this._abort) init.signal = this._abort.signal;
    let res;
    try {
      res = await this.fetchFn(url, init);
    } catch (err) {
      if (this.canceled) return;
      this._emitError('tts_net', `Gemini TTS request failed: ${err && err.message ? err.message : String(err)}`);
      return;
    }
    if (this.canceled) return;

    let rawBody;
    try {
      rawBody = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
    } catch (err) {
      if (this.canceled) return;
      this._emitError('tts_net', `Gemini TTS response read failed: ${err && err.message ? err.message : String(err)}`);
      return;
    }
    if (this.canceled) return;

    if (!res.ok) {
      const message = responseErrorMessage(res.status, rawBody);
      this._emitError(httpErrorCode(res.status, rawBody), message);
      return;
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch (err) {
      this._emitError('tts_proto', `Gemini TTS returned non-JSON data: ${err.message}`);
      return;
    }
    if (this.canceled) return;

    let wav;
    try {
      const { pcm, mimeType } = extractAudioPayload(payload);
      if (pcm.length === 0) throw new Error('Gemini TTS returned empty PCM audio');
      wav = audioToWav(pcm, { mimeType });
    } catch (err) {
      this._emitError('tts_proto', err && err.message ? err.message : String(err));
      return;
    }
    if (this.canceled) return;

    this.state = 'done';
    this.finalized = true;
    this._log('debug', `TTS ${this.id}: synthesised ${wav.length} WAV bytes`);
    this._emit('onAudio', wav.toString('base64'), false);
    this._emit('onAudio', '', true);
  }

  /** Abort this utterance (tts.cancel). Emits onCanceled exactly once. */
  cancel() {
    if (this.canceled || this.finalized || this.state === 'failed' || this.state === 'done') {
      return; // Unknown id or already terminal: nothing to abort.
    }
    this.canceled = true;
    this.state = 'canceled';
    this._log('debug', `TTS ${this.id} canceled`);
    try {
      this._abort?.abort();
    } catch (_) {
      /* ignore */
    }
    this._emit('onCanceled');
  }

  /** Silent teardown for browser closed / helper stop. */
  abort() {
    this.canceled = true;
    this.finalized = true;
    this.state = 'done';
    try {
      this._abort?.abort();
    } catch (_) {
      /* ignore */
    }
  }
}

module.exports = {
  GEMINI_API_BASE,
  DEFAULT_MODEL,
  DEFAULT_VOICE_NAME,
  DEFAULT_CARTESIA_MODEL,
  SUPPORTED_VOICES,
  DEFAULT_SAMPLE_RATE,
  MAX_CHUNK,
  chunkText,
  normalizeModelId,
  normalizeCartesiaModelId,
  buildTtsUrl,
  buildTtsRequest,
  pcmToWav,
  extractAudioPayload,
  audioToWav,
  isAuthFailure,
  httpErrorCode,
  TtsUtterance,
};
