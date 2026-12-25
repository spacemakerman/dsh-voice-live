'use strict';

var DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
var DEFAULT_GEMINI_STT_MODEL = 'gemini-transcribe-live-1';
var DEFAULT_GEMINI_VOICE = 'Kore';
var DEFAULT_CARTESIA_MODEL = 'sonic-3.6';
var DEFAULT_WHISPER_MODEL = 'large-v3';
var CARTESIA_VOICES_VERSION = '2026-08-14';
var CARTESIA_TTS_VERSION = '2024-06-10';
var DEFAULT_SAMPLE_RATE = 24000;

var GEMINI_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'gemini-3.8-flash-lite-tts', label: 'Gemini 3.8 Flash Lite (быстрая)' }),
  Object.freeze({ id: 'gemini-3.8-flash-tts', label: 'Gemini 3.8 Flash (качество)' }),
  Object.freeze({ id: 'gemini-3.1-flash-tts-preview', label: 'Gemini 3.1 Flash Preview' }),
  Object.freeze({ id: 'gemini-2.5-flash-preview-tts', label: 'Gemini 2.5 Flash Preview (ранняя)' }),
  Object.freeze({ id: 'gemini-2.5-pro-preview-tts', label: 'Gemini 2.5 Pro Preview (ранняя)' }),
]);

var CARTESIA_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'cartesia:sonic-3.6', label: 'Cartesia Sonic 3.6 (новая)' }),
  Object.freeze({ id: 'cartesia:sonic-3.5', label: 'Cartesia Sonic 3.5' }),
  Object.freeze({ id: 'cartesia:sonic-3', label: 'Cartesia Sonic 3 (стабильная)' }),
]);

var RETIRED_CARTESIA_MODELS = new Set(['sonic', 'sonic-2', 'sonic-turbo', 'sonic-latest']);

var GEMINI_VOICES = Object.freeze([
  Object.freeze({ value: 'Kore', label: 'Kore (женский)', gender: 'female' }),
  Object.freeze({ value: 'Aoede', label: 'Aoede (женский)', gender: 'female' }),
  Object.freeze({ value: 'Zephyr', label: 'Zephyr (женский)', gender: 'female' }),
  Object.freeze({ value: 'Puck', label: 'Puck (мужской)', gender: 'male' }),
  Object.freeze({ value: 'Charon', label: 'Charon (мужской)', gender: 'male' }),
  Object.freeze({ value: 'Fenrir', label: 'Fenrir (мужской)', gender: 'male' }),
]);

var SUPPORTED_GEMINI_VOICE_NAMES = Object.freeze(['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Zephyr']);

var GEMINI_VOICE_GENDERS = Object.freeze({
  Kore: 'female',
  Aoede: 'female',
  Zephyr: 'female',
  Puck: 'male',
  Charon: 'male',
  Fenrir: 'male',
});

var CARTESIA_FALLBACK_VOICES = Object.freeze([
  Object.freeze({ value: '7a62541e-5492-410e-95ff-3abd096fce87', label: 'Natalia (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: '25b7aaa6-1670-42dc-b791-419322400803', label: 'Daria (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: '064b17af-d36b-4bfb-b003-be07dba1b649', label: 'Tatiana (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: '1e4176b1-3db9-44d6-a601-4fe68b041942', label: 'Sergei (RU, мужской)', gender: 'male', language: 'ru' }),
  Object.freeze({ value: '069ff31a-5524-4945-a403-f746ee617507', label: 'Alexei (RU, мужской)', gender: 'male', language: 'ru' }),
]);

var FALLBACK_LANGUAGES = Object.freeze([
  'ru', 'en', 'de', 'fr', 'es', 'it', 'pt', 'pl', 'uk', 'tr',
  'ar', 'hi', 'ja', 'ko', 'zh', 'nl', 'sv', 'cs', 'he', 'vi',
  'th', 'id', 'ro', 'hu', 'el', 'da', 'fi', 'no', 'sk', 'bg',
  'hr', 'ms', 'ta', 'bn', 'tl', 'ka', 'kn', 'ml', 'mr', 'pa',
  'gu', 'te', 'ur',
]);

function isCartesiaModel(modelId) {
  return typeof modelId === 'string' && modelId.indexOf('cartesia:') === 0;
}

function normalizeCartesiaModelId(modelId) {
  var raw = typeof modelId === 'string' ? modelId.trim() : '';
  if (!raw || RETIRED_CARTESIA_MODELS.has(raw)) return DEFAULT_CARTESIA_MODEL;
  return raw;
}

function normalizeTtsModel(modelId) {
  if (typeof modelId !== 'string') return DEFAULT_GEMINI_TTS_MODEL;
  var trimmed = modelId.trim();
  if (!trimmed) return DEFAULT_GEMINI_TTS_MODEL;
  if (trimmed.indexOf('cartesia:') === 0) {
    var inner = trimmed.slice('cartesia:'.length);
    return 'cartesia:' + normalizeCartesiaModelId(inner);
  }
  return trimmed;
}

function normalizeSpeechRate(raw) {
  var n = typeof raw === 'number' ? raw : parseFloat(raw);
  if (!isFinite(n)) return 1;
  return Math.max(0.5, Math.min(2.5, Math.round(n * 100) / 100));
}

function parseWhisperModel(modelId, fallback) {
  var fb = fallback || DEFAULT_WHISPER_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('faster-whisper:') === 0) {
    return s.slice('faster-whisper:'.length).trim() || fb;
  }
  return s && s.toLowerCase() !== 'auto' ? s : fb;
}

module.exports = {
  DEFAULT_GEMINI_TTS_MODEL: DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_STT_MODEL: DEFAULT_GEMINI_STT_MODEL,
  DEFAULT_GEMINI_VOICE: DEFAULT_GEMINI_VOICE,
  DEFAULT_CARTESIA_MODEL: DEFAULT_CARTESIA_MODEL,
  DEFAULT_WHISPER_MODEL: DEFAULT_WHISPER_MODEL,
  CARTESIA_VOICES_VERSION: CARTESIA_VOICES_VERSION,
  CARTESIA_TTS_VERSION: CARTESIA_TTS_VERSION,
  DEFAULT_SAMPLE_RATE: DEFAULT_SAMPLE_RATE,
  GEMINI_TTS_MODELS: GEMINI_TTS_MODELS,
  CARTESIA_TTS_MODELS: CARTESIA_TTS_MODELS,
  RETIRED_CARTESIA_MODELS: RETIRED_CARTESIA_MODELS,
  GEMINI_VOICES: GEMINI_VOICES,
  SUPPORTED_GEMINI_VOICE_NAMES: SUPPORTED_GEMINI_VOICE_NAMES,
  GEMINI_VOICE_GENDERS: GEMINI_VOICE_GENDERS,
  CARTESIA_FALLBACK_VOICES: CARTESIA_FALLBACK_VOICES,
  FALLBACK_LANGUAGES: FALLBACK_LANGUAGES,
  isCartesiaModel: isCartesiaModel,
  normalizeCartesiaModelId: normalizeCartesiaModelId,
  normalizeTtsModel: normalizeTtsModel,
  normalizeSpeechRate: normalizeSpeechRate,
  parseWhisperModel: parseWhisperModel,
};
