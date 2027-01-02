'use strict';

var DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
var DEFAULT_GEMINI_STT_MODEL = 'gemini-transcribe-live-1';
var DEFAULT_GEMINI_VOICE = 'Aoede';
var DEFAULT_CARTESIA_MODEL = 'sonic-3.6';
var DEFAULT_EDGE_TTS_MODEL = 'edge:default';
var DEFAULT_EDGE_VOICE = 'ru-RU-SvetlanaNeural';
var DEFAULT_SILERO_TTS_MODEL = 'silero:v4_ru';
var DEFAULT_SILERO_VOICE = 'xenia';
var DEFAULT_OPENAI_TTS_MODEL = 'gpt-realtime-2.1-mini';
var DEFAULT_OPENAI_STT_MODEL = 'gpt-live-transcribe';
var DEFAULT_OPENAI_VOICE = 'marin';
var DEFAULT_WHISPER_MODEL = 'large-v3';
var DEFAULT_TINYASR_MODEL = 'en-ru-uk';
var DEFAULT_VAD_SENSITIVITY = 0.85;
var DEFAULT_UTTERANCE_PAUSE_MS = 1800;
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

var EDGE_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'edge:default', label: 'Edge TTS (бесплатный, быстрый)' }),
]);

var SILERO_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'silero:v4_ru', label: 'Silero v4 RU (локально, офлайн)' }),
]);

var OPENAI_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'openai:gpt-realtime-2.1-mini', label: 'OpenAI Realtime 2.1 Mini (облако, отдельно)' }),
]);

var OPENAI_STT_MODELS = Object.freeze([
  Object.freeze({ id: 'openai:gpt-live-transcribe', label: 'OpenAI Live Transcribe (облако, Realtime WS)' }),
]);

var OPENAI_VOICES = Object.freeze([
  Object.freeze({ value: 'marin', label: 'Marin (женский, рекомендован)', gender: 'female' }),
  Object.freeze({ value: 'coral', label: 'Coral (женский)', gender: 'female' }),
  Object.freeze({ value: 'sage', label: 'Sage (женский)', gender: 'female' }),
  Object.freeze({ value: 'shimmer', label: 'Shimmer (женский)', gender: 'female' }),
  Object.freeze({ value: 'alloy', label: 'Alloy (нейтральный)', gender: 'female' }),
  Object.freeze({ value: 'cedar', label: 'Cedar (мужской, рекомендован)', gender: 'male' }),
  Object.freeze({ value: 'ash', label: 'Ash (мужской)', gender: 'male' }),
  Object.freeze({ value: 'ballad', label: 'Ballad (мужской)', gender: 'male' }),
  Object.freeze({ value: 'echo', label: 'Echo (мужской)', gender: 'male' }),
  Object.freeze({ value: 'verse', label: 'Verse (мужской)', gender: 'male' }),
]);

var SILERO_VOICES = Object.freeze([
  Object.freeze({ value: 'xenia', label: 'Xenia (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: 'baya', label: 'Baya (RU, женский, быстрая)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: 'kseniya', label: 'Kseniya (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: 'aidar', label: 'Aidar (RU, мужской)', gender: 'male', language: 'ru' }),
  Object.freeze({ value: 'eugene', label: 'Eugene (RU, мужской)', gender: 'male', language: 'ru' }),
]);

var EDGE_VOICES = Object.freeze([
  Object.freeze({ value: 'ru-RU-SvetlanaNeural', label: 'Svetlana (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: 'ru-RU-DmitryNeural', label: 'Dmitry (RU, мужской)', gender: 'male', language: 'ru' }),
  Object.freeze({ value: 'en-US-AriaNeural', label: 'Aria (EN-US, женский)', gender: 'female', language: 'en' }),
  Object.freeze({ value: 'en-US-GuyNeural', label: 'Guy (EN-US, мужской)', gender: 'male', language: 'en' }),
  Object.freeze({ value: 'en-GB-SoniaNeural', label: 'Sonia (EN-GB, женский)', gender: 'female', language: 'en' }),
  Object.freeze({ value: 'en-GB-RyanNeural', label: 'Ryan (EN-GB, мужской)', gender: 'male', language: 'en' }),
  Object.freeze({ value: 'de-DE-KatjaNeural', label: 'Katja (DE, женский)', gender: 'female', language: 'de' }),
  Object.freeze({ value: 'de-DE-ConradNeural', label: 'Conrad (DE, мужской)', gender: 'male', language: 'de' }),
  Object.freeze({ value: 'fr-FR-DeniseNeural', label: 'Denise (FR, женский)', gender: 'female', language: 'fr' }),
  Object.freeze({ value: 'fr-FR-HenriNeural', label: 'Henri (FR, мужской)', gender: 'male', language: 'fr' }),
  Object.freeze({ value: 'es-ES-ElviraNeural', label: 'Elvira (ES, женский)', gender: 'female', language: 'es' }),
  Object.freeze({ value: 'es-ES-AlvaroNeural', label: 'Alvaro (ES, мужской)', gender: 'male', language: 'es' }),
]);

var RETIRED_CARTESIA_MODELS = new Set(['sonic', 'sonic-2', 'sonic-turbo', 'sonic-latest']);

var GEMINI_VOICES = Object.freeze([
  Object.freeze({ value: 'Aoede', label: 'Aoede (женский)', gender: 'female' }),
  Object.freeze({ value: 'Kore', label: 'Kore (женский)', gender: 'female' }),
  Object.freeze({ value: 'Zephyr', label: 'Zephyr (женский)', gender: 'female' }),
  Object.freeze({ value: 'Puck', label: 'Puck (мужской)', gender: 'male' }),
  Object.freeze({ value: 'Charon', label: 'Charon (мужской)', gender: 'male' }),
  Object.freeze({ value: 'Fenrir', label: 'Fenrir (мужской)', gender: 'male' }),
]);

var SUPPORTED_GEMINI_VOICE_NAMES = Object.freeze(['Aoede', 'Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr']);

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

function isEdgeModel(modelId) {
  return typeof modelId === 'string' && modelId.indexOf('edge:') === 0;
}

function isSileroModel(modelId) {
  return typeof modelId === 'string' && modelId.indexOf('silero:') === 0;
}

function isOpenAiTtsModel(modelId) {
  return typeof modelId === 'string' && modelId.indexOf('openai:') === 0;
}

function parseOpenAiTtsModel(modelId, fallback) {
  var fb = fallback || DEFAULT_OPENAI_TTS_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('openai:') === 0) {
    return s.slice('openai:'.length).trim() || fb;
  }
  return s || fb;
}

function isOpenAiSttModel(modelId) {
  return typeof modelId === 'string' && modelId.trim().toLowerCase().indexOf('openai:') === 0;
}

function parseOpenAiSttModel(modelId, fallback) {
  var fb = fallback || DEFAULT_OPENAI_STT_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('openai:') === 0) {
    return s.slice('openai:'.length).trim() || fb;
  }
  return s || fb;
}

function ttsProviderOf(modelId) {
  if (isCartesiaModel(modelId)) return 'cartesia';
  if (isOpenAiTtsModel(modelId)) return 'openai';
  if (isSileroModel(modelId)) return 'silero';
  if (isEdgeModel(modelId)) return 'edge';
  return 'gemini';
}

function pickFallbackVoice(provider, language, genderFilter) {
  var lang = String(language || 'ru').trim().toLowerCase();
  if (lang.indexOf('-') > 0) lang = lang.split('-')[0];
  var g = (genderFilter === 'female' || genderFilter === 'male') ? genderFilter : '';
  if (provider === 'openai') {
    return g === 'male' ? 'cedar' : DEFAULT_OPENAI_VOICE;
  }
  if (provider === 'gemini') {
    if (g === 'male') return 'Puck';
    return DEFAULT_GEMINI_VOICE;
  }
  if (provider === 'silero') {
    if (g === 'male') return 'aidar';
    return DEFAULT_SILERO_VOICE;
  }
  if (provider === 'edge') {
    var byLang = lang && lang !== 'auto'
      ? EDGE_VOICES.filter(function (v) { return v.language === lang; })
      : EDGE_VOICES;
    var pool = byLang.length ? byLang : EDGE_VOICES;
    if (g) {
      var exact = pool.find(function (v) { return v.gender === g; });
      if (exact) return exact.value;
    }
    return pool[0] ? pool[0].value : DEFAULT_EDGE_VOICE;
  }
  return DEFAULT_GEMINI_VOICE;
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
  if (trimmed.indexOf('edge:') === 0) {
    return trimmed || DEFAULT_EDGE_TTS_MODEL;
  }
  if (trimmed.indexOf('silero:') === 0) {
    return trimmed || DEFAULT_SILERO_TTS_MODEL;
  }
  if (trimmed.indexOf('openai:') === 0) {
    var innerOa = trimmed.slice('openai:'.length).trim();
    return 'openai:' + (innerOa || DEFAULT_OPENAI_TTS_MODEL);
  }
  return trimmed;
}

function normalizeSpeechRate(raw) {
  var n = typeof raw === 'number' ? raw : parseFloat(raw);
  if (!isFinite(n)) return 1;
  return Math.max(0.5, Math.min(2.5, Math.round(n * 100) / 100));
}

var VOICE_PREVIEW_PHRASES_RU = Object.freeze([
  'Привет! Вот так звучит этот голос в обычном спокойном разговоре.',
  'Доброе утро! За окном прохладно, но день обещает быть солнечным и лёгким.',
  'Знаешь, иногда самое лучшее решение приходит, когда просто сделаешь паузу и выдохнешь.',
  'Проверка дикции и ударений: замки в старинном замке открываются ровно в полночь.',
  'У меня всё готово! Можем прямо сейчас разобраться с задачей или просто поболтать.',
  'Интересно, какую интонацию ты услышишь, когда я задам тебе короткий вопрос?',
  'На улице шёл мягкий вечерний дождь, а в комнате тепло пахло свежим кофе и корицей.',
  'Коротко по делу: три шага, пятнадцать минут, и результат будет аккуратно сохранён.',
  'Ого, вот это неожиданный поворот! Расскажи, пожалуйста, подробнее, что случилось.',
  'Не торопись, я внимательно тебя слушаю и запомню все важные детали.',
  'Лёгкий ветерок шевелил зелёные листья берёзы, и над озером плыло тихое эхо.',
  'Если понадобится помощь с кодом, заметками или планами на неделю — смело зови.',
  'Считаю вместе с тобой: раз, два, три, четыре, пять — слышно ли меня чётко и ровно?',
  'Хорошая новость: всё прошло без ошибок, и теперь можно спокойно двигаться дальше.',
  'Иногда тишина в начале фразы помогает почувствовать тембр, глубину и теплоту голоса.',
  'Надеюсь, тебе приятно меня слушать — давай вместе сделаем этот день продуктивным!',
]);

var VOICE_PREVIEW_PHRASES_EN = Object.freeze([
  'Hello! This is how this voice sounds in a calm, natural conversation.',
  'Good morning! It is cool outside, yet the day promises to be bright and clear.',
  'Sometimes the best idea arrives right after you pause, breathe, and look closer.',
  'Here is a quick question: does this tone feel warm, clear, and easy to follow?',
  'Everything is ready on my end — we can tackle your task or just chat for a minute.',
  'Rain tapped softly against the window while the room smelled faintly of fresh coffee.',
  'Quick summary: three small steps, fifteen minutes, and your work is safely saved.',
  'Oh, that is a surprising twist! Tell me a bit more about how it happened.',
  'Take your time, I am listening closely and will remember the details that matter.',
  'Counting clearly with you: one, two, three, four, five — how does the pacing feel?',
]);

function pickVoicePreviewPhrase(lastIndex, language, randomFn) {
  var lang = String(language || 'ru').trim().toLowerCase();
  var pool = lang.indexOf('en') === 0 ? VOICE_PREVIEW_PHRASES_EN : VOICE_PREVIEW_PHRASES_RU;
  var rng = typeof randomFn === 'function' ? randomFn : Math.random;
  if (!pool.length) return { index: 0, text: '' };
  if (pool.length === 1) return { index: 0, text: pool[0] };
  var idx = Math.floor(rng() * pool.length);
  if (idx < 0) idx = 0;
  if (idx >= pool.length) idx = pool.length - 1;
  if (idx === lastIndex) idx = (idx + 1) % pool.length;
  return { index: idx, text: pool[idx] };
}

function parseWhisperModel(modelId, fallback) {
  var fb = fallback || DEFAULT_WHISPER_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('faster-whisper:') === 0) {
    return s.slice('faster-whisper:'.length).trim() || fb;
  }
  return s && s.toLowerCase() !== 'auto' ? s : fb;
}

function isTinyAsrModel(modelId) {
  return typeof modelId === 'string' && modelId.trim().toLowerCase().indexOf('tinyasr:') === 0;
}

function parseTinyAsrModel(modelId, fallback) {
  var fb = fallback || DEFAULT_TINYASR_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('tinyasr:') === 0) {
    return s.slice('tinyasr:'.length).trim() || fb;
  }
  return s && s.toLowerCase() !== 'auto' ? s : fb;
}

function normalizeVadSensitivity(val) {
  var n = Number(val);
  if (!isFinite(n)) return DEFAULT_VAD_SENSITIVITY;
  return Math.max(0, Math.min(1, Math.round(n * 100) / 100));
}

function normalizeUtterancePauseMs(val) {
  var n = Number(val);
  if (!isFinite(n)) return DEFAULT_UTTERANCE_PAUSE_MS;
  return Math.max(1000, Math.min(5000, Math.round(n / 100) * 100));
}

function computeBargeInThreshold(playEnergy, speakerMuted, vadSensitivity) {
  var s = normalizeVadSensitivity(vadSensitivity);
  var pe = (typeof playEnergy === 'number' && isFinite(playEnergy) && playEnergy > 0) ? playEnergy : 0;
  var strict = 1 - s;
  if (speakerMuted) {
    return 0.012 + strict * 0.028;
  }
  var baseFloor = 0.016 + strict * 0.044;
  var base = 0.012 + strict * 0.036;
  var echoGain = 0.018 + strict * 0.08;
  return Math.max(baseFloor, base + pe * echoGain);
}

module.exports = {
  DEFAULT_GEMINI_TTS_MODEL: DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_STT_MODEL: DEFAULT_GEMINI_STT_MODEL,
  DEFAULT_GEMINI_VOICE: DEFAULT_GEMINI_VOICE,
  DEFAULT_CARTESIA_MODEL: DEFAULT_CARTESIA_MODEL,
  DEFAULT_EDGE_TTS_MODEL: DEFAULT_EDGE_TTS_MODEL,
  DEFAULT_EDGE_VOICE: DEFAULT_EDGE_VOICE,
  DEFAULT_SILERO_TTS_MODEL: DEFAULT_SILERO_TTS_MODEL,
  DEFAULT_SILERO_VOICE: DEFAULT_SILERO_VOICE,
  DEFAULT_OPENAI_TTS_MODEL: DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_STT_MODEL: DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_VOICE: DEFAULT_OPENAI_VOICE,
  DEFAULT_WHISPER_MODEL: DEFAULT_WHISPER_MODEL,
  DEFAULT_TINYASR_MODEL: DEFAULT_TINYASR_MODEL,
  DEFAULT_VAD_SENSITIVITY: DEFAULT_VAD_SENSITIVITY,
  DEFAULT_UTTERANCE_PAUSE_MS: DEFAULT_UTTERANCE_PAUSE_MS,
  CARTESIA_VOICES_VERSION: CARTESIA_VOICES_VERSION,
  CARTESIA_TTS_VERSION: CARTESIA_TTS_VERSION,
  DEFAULT_SAMPLE_RATE: DEFAULT_SAMPLE_RATE,
  GEMINI_TTS_MODELS: GEMINI_TTS_MODELS,
  CARTESIA_TTS_MODELS: CARTESIA_TTS_MODELS,
  EDGE_TTS_MODELS: EDGE_TTS_MODELS,
  EDGE_VOICES: EDGE_VOICES,
  SILERO_TTS_MODELS: SILERO_TTS_MODELS,
  OPENAI_TTS_MODELS: OPENAI_TTS_MODELS,
  OPENAI_STT_MODELS: OPENAI_STT_MODELS,
  OPENAI_VOICES: OPENAI_VOICES,
  SILERO_VOICES: SILERO_VOICES,
  RETIRED_CARTESIA_MODELS: RETIRED_CARTESIA_MODELS,
  GEMINI_VOICES: GEMINI_VOICES,
  SUPPORTED_GEMINI_VOICE_NAMES: SUPPORTED_GEMINI_VOICE_NAMES,
  GEMINI_VOICE_GENDERS: GEMINI_VOICE_GENDERS,
  VOICE_PREVIEW_PHRASES_RU: VOICE_PREVIEW_PHRASES_RU,
  VOICE_PREVIEW_PHRASES_EN: VOICE_PREVIEW_PHRASES_EN,
  pickVoicePreviewPhrase: pickVoicePreviewPhrase,
  CARTESIA_FALLBACK_VOICES: CARTESIA_FALLBACK_VOICES,
  FALLBACK_LANGUAGES: FALLBACK_LANGUAGES,
  isCartesiaModel: isCartesiaModel,
  isEdgeModel: isEdgeModel,
  isSileroModel: isSileroModel,
  isOpenAiTtsModel: isOpenAiTtsModel,
  parseOpenAiTtsModel: parseOpenAiTtsModel,
  isOpenAiSttModel: isOpenAiSttModel,
  parseOpenAiSttModel: parseOpenAiSttModel,
  ttsProviderOf: ttsProviderOf,
  pickFallbackVoice: pickFallbackVoice,
  normalizeCartesiaModelId: normalizeCartesiaModelId,
  normalizeTtsModel: normalizeTtsModel,
  normalizeSpeechRate: normalizeSpeechRate,
  parseWhisperModel: parseWhisperModel,
  isTinyAsrModel: isTinyAsrModel,
  parseTinyAsrModel: parseTinyAsrModel,
  normalizeVadSensitivity: normalizeVadSensitivity,
  normalizeUtterancePauseMs: normalizeUtterancePauseMs,
  computeBargeInThreshold: computeBargeInThreshold,
};
