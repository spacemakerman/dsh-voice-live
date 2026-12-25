'use strict';

/**
 * audio/wav.js — PCM16 -> RIFF/WAV framing, inline audio extraction, and text chunking.
 */

const { DEFAULT_SAMPLE_RATE } = require('../../packages/shared/catalog.js');

const MAX_CHUNK = 200;
const SENTENCE_BREAK = /(?<=[.!?…])(?=\s)|(?<=[。！？])/;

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
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * blockAlign, 28);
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

function audioToWav(bytes, { mimeType = '' } = {}) {
  const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (input.length >= 4 && input.subarray(0, 4).toString('ascii') === 'RIFF') return input;
  return pcmToWav(input, { sampleRate: parseSampleRate(mimeType) });
}

module.exports = {
  DEFAULT_SAMPLE_RATE,
  MAX_CHUNK,
  chunkText,
  pcmToWav,
  parseSampleRate,
  extractAudioPayload,
  audioToWav,
};
