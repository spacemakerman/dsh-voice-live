'use strict';

var PLUGIN_ID = 'dsh-voice-live';
var SETTINGS_FILE_NAME = 'voice-live-settings.json';
var LEGACY_SETTINGS_FILE_NAME = 'voice-mode-settings.json';
var CALLS_DIR_NAME = 'voice-calls';
var CALL_COMMAND_NAME = 'voice-call';
var SIDEBAR_TAB_ID = PLUGIN_ID + '/call-summary';
var SIDEBAR_TAB_KIND = 'voice-call-summary';
var SIDEBAR_CONTENT_PREFIX = 'sidebar://' + SIDEBAR_TAB_KIND + '/content/';

var SPEECH_RATES = Object.freeze([0.75, 1, 1.25, 1.5, 1.75, 2]);

var TIMING = Object.freeze({
  TOKEN_TTL_MS: 60000,
  COALESCE_WINDOW_MS: 1500,
  UTTERANCE_COMMIT_DELAY_MS: 1800,
  UTTERANCE_MAX_HOLD_MS: 60000,
  SPEAK_CAP: 3,
  QUEUE_ABS_CAP: 20,
  THROTTLE_MS: 8000,
  CAPTIONS_MAX: 50,
  ROUTER_TIMEOUT_MS: 8000,
  VOICE_CHAT_TIMEOUT_MS: 12000,
  VOICE_CHAT_OUTPUT_TOKENS: 360,
  VOICE_CHAT_HISTORY_TURNS: 8,
  VOICE_CHAT_MAX_INPUT_CHARS: 4000,
  MODEL_RECONNECT_GRACE_MS: 5000,
  MODEL_RECONNECT_RETRY_MS: 2000,
  MODEL_RETRY_BACKOFF_MS: Object.freeze([15000, 30000, 60000, 120000]),
  MODEL_RETRY_MAX_ATTEMPTS: 3,
  MODEL_RETRY_PASSIVE_INTERVAL_MS: 120000,
  MODEL_RETRY_PASSIVE_MAX_MS: 30 * 60 * 1000,
  MODEL_RETRY_MAX_DELAY_MS: 120000,
  CARTESIA_VOICES_TTL_MS: 5 * 60 * 1000,
  STT_STATUS_TTL_MS: 60 * 1000,
  HELPER_READY_TIMEOUT_MS: 5000,
  REPLY_WATCH_MAX_MS: 20 * 60 * 1000,
  REPLY_MAX_CHARS: 1100,
  CALL_SUMMARY_TIMEOUT_MS: 15000,
  IDLE_WARN_MS: 10 * 60 * 1000,
  IDLE_DROP_MS: 2 * 60 * 1000,
  BARGE_IN_GRACE_MS: 350,
  BARGE_IN_HOLD_MS: 128,
  BARGE_IN_PREROLL_MAX: 12,
  BARGE_IN_VERIFY_MS: 2600,
});

var WHISPER_MODEL_SIZES = Object.freeze({
  'large-v3': '~3 ГБ',
  small: '~460 МБ',
  base: '~145 МБ',
  tiny: '~75 МБ',
});

var TINYASR_MODEL_SIZES = Object.freeze({
  'en-ru-uk': '~34 МБ',
});

var VOICE_DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'ptt',
  voiceName: 'Aoede',
  ttsModel: 'gemini-3.8-flash-lite-tts',
  language: 'ru',
  ttsGenderFilter: 'all',
  speakerMuted: false,
  speechRate: 1,
  sttModel: 'gemini-transcribe-live-1',
  sttLanguage: undefined,
  vadSensitivity: 0.85,
  utterancePauseMs: 1800,
  vadEngine: 'energy',
  bargeInEnabled: true,
  dailyCreditCap: undefined,
  autoSpeakReports: false,
  fastChat: true,
  hotkey: '',
});

var VOICE_TYPES = Object.freeze({
  enabled: { type: 'boolean', description: 'Master switch for the voice layer' },
  mode: { type: 'string', description: 'push-to-talk or always-on (v1: ptt)' },
  voiceName: { type: 'string', description: 'TTS voice name or provider voice ID' },
  ttsModel: { type: 'string', description: 'TTS model: Gemini model id or cartesia:<callable model>' },
  language: { type: 'string', description: 'TTS language code (e.g. ru, en, de, fr, ...) or auto' },
  ttsGenderFilter: { type: 'string', description: 'Voice picker gender filter and grammatical gender: all, female or male' },
  speakerMuted: { type: 'boolean', description: 'Mute TTS speaker playback in client dock' },
  speechRate: { type: 'number', description: 'TTS playback speed multiplier (0.5..2.5, default 1)' },
  sttModel: { type: 'string', description: 'STT model: gemini-transcribe-live-1, auto, faster-whisper:<size>, or tinyasr:<model>' },
  sttLanguage: { type: 'string', description: 'Optional STT language hint' },
  vadSensitivity: { type: 'number', description: 'Voice activity detection sensitivity 0..1' },
  utterancePauseMs: { type: 'number', description: 'Silence wait (ms) after user speech before sending the combined utterance (1000..5000)' },
  vadEngine: { type: 'string', description: 'VAD engine for local STT and client barge-in: off, energy or silero' },
  bargeInEnabled: { type: 'boolean', description: 'Interrupt TTS playback automatically when the user starts speaking' },
  dailyCreditCap: { type: 'number', description: 'Optional daily credit cap in credits' },
  autoSpeakReports: { type: 'boolean', description: 'Speak thread/goal status announcements' },
  fastChat: { type: 'boolean', description: 'Live voice uses a fast conversational model call; explicit work is delegated to the agent' },
  hotkey: { type: 'string', description: 'Global push-to-talk / live-call hotkey' },
});

var ENV_KEYS = Object.freeze({
  SETTINGS_PATH: 'DSH_VOICE_LIVE_SETTINGS_PATH',
  LEGACY_SETTINGS_PATH: 'DSH_VOICE_SETTINGS_PATH',
  CALLS_DIR: 'DSH_VOICE_LIVE_CALLS_DIR',
  LEGACY_CALLS_DIR: 'DSH_VOICE_CALLS_DIR',
  VOICE_NAME: 'DSH_VOICE_LIVE_VOICE_NAME',
  LEGACY_VOICE_NAME: 'GEMINI_VOICE_NAME',
  TTS_MODEL: 'DSH_VOICE_LIVE_TTS_MODEL',
  LEGACY_TTS_MODEL: 'GEMINI_TTS_MODEL',
  STT_MODEL: 'DSH_VOICE_LIVE_STT_MODEL',
  LEGACY_STT_MODEL: 'GEMINI_STT_MODEL',
  TTS_LANGUAGE: 'DSH_VOICE_LIVE_TTS_LANGUAGE',
  LEGACY_TTS_LANGUAGE: 'GEMINI_TTS_LANGUAGE',
  TTS_GENDER_FILTER: 'DSH_VOICE_LIVE_TTS_GENDER_FILTER',
  TTS_FALLBACK: 'DSH_VOICE_LIVE_TTS_FALLBACK',
  WHISPER_MODEL: 'DSH_WHISPER_MODEL',
  WHISPER_PYTHON: 'DSH_WHISPER_PYTHON',
  TINYASR_DIR: 'DSH_TINYASR_DIR',
  VAD_ENGINE: 'DSH_VOICE_LIVE_VAD_ENGINE',
});

module.exports = {
  PLUGIN_ID: PLUGIN_ID,
  SETTINGS_FILE_NAME: SETTINGS_FILE_NAME,
  LEGACY_SETTINGS_FILE_NAME: LEGACY_SETTINGS_FILE_NAME,
  CALLS_DIR_NAME: CALLS_DIR_NAME,
  CALL_COMMAND_NAME: CALL_COMMAND_NAME,
  SIDEBAR_TAB_ID: SIDEBAR_TAB_ID,
  SIDEBAR_TAB_KIND: SIDEBAR_TAB_KIND,
  SIDEBAR_CONTENT_PREFIX: SIDEBAR_CONTENT_PREFIX,
  SPEECH_RATES: SPEECH_RATES,
  TIMING: TIMING,
  WHISPER_MODEL_SIZES: WHISPER_MODEL_SIZES,
  TINYASR_MODEL_SIZES: TINYASR_MODEL_SIZES,
  VOICE_DEFAULTS: VOICE_DEFAULTS,
  VOICE_TYPES: VOICE_TYPES,
  ENV_KEYS: ENV_KEYS,
};
