'use strict';

var { DEFAULT_GEMINI_TTS_MODEL, DEFAULT_GEMINI_STT_MODEL, DEFAULT_GEMINI_VOICE, DEFAULT_VAD_SENSITIVITY, DEFAULT_UTTERANCE_PAUSE_MS } = require('../../shared/catalog.js');
var { resolveUiLocale } = require('../../shared/text-utils.js');

function detectBrowserLocale() {
  try {
    if (typeof document !== 'undefined' && document.documentElement && typeof document.documentElement.lang === 'string' && document.documentElement.lang.trim()) {
      return resolveUiLocale(document.documentElement.lang);
    }
    if (typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language.trim()) {
      return resolveUiLocale(navigator.language);
    }
  } catch (_) { /* ignore */ }
  return 'en';
}

var PHASE_LABEL = Object.freeze({
  disconnected: 'Выключено',
  ready: 'Готово',
  connecting: 'Подключение…',
  listening: 'Слушаю…',
  thinking: 'Думаю…',
  speaking: 'Говорю…',
});

var GLOW_MODES = Object.freeze(['off', 'aurora', 'grid', 'hybrid']);

var GLOW_MODE_LABELS = Object.freeze({
  off: 'Выключено',
  aurora: 'Только свечение',
  grid: 'Только сетка',
  hybrid: 'Комбинированный',
});

var ONBOARD_HINT_KEYS = Object.freeze(['settings_open', 'settings_close', 'glow', 'hint_reset', 'summary', 'stop_long_press']);

function getActiveHintStep(s) {
  var seen = (s && s.seenHints && typeof s.seenHints === 'object') ? s.seenHints : {};
  if (s && s.liveActive) {
    if (!seen.settings_close) {
      return s.drawerOpen ? 'settings_close' : 'settings_open';
    }
    if (!seen.glow) return 'glow';
    if (!seen.hint_reset) return 'hint_reset';
    return null;
  }
  if (!seen.summary) return 'summary';
  return null;
}

function areHintsActive(s) {
  var seen = (s && s.seenHints && typeof s.seenHints === 'object') ? s.seenHints : {};
  if (s && s.liveActive) {
    return !(seen.settings_close && seen.glow && seen.hint_reset);
  }
  return !(seen.settings_close && seen.glow && seen.hint_reset && seen.summary);
}

function readSeenHints() {
  try {
    if (globalThis.localStorage) {
      var raw = globalThis.localStorage.getItem('dvl.seenHints');
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    }
  } catch (_) { /* ignore */ }
  return {};
}

function saveSeenHints(map) {
  try {
    if (globalThis.localStorage) globalThis.localStorage.setItem('dvl.seenHints', JSON.stringify(map || {}));
  } catch (_) { /* ignore */ }
}

function normalizeGlowStyle(val) {
  if (val === 'off' || val === 'aurora' || val === 'grid' || val === 'hybrid') return val;
  return 'grid';
}

function normalizeGlowBrightness(val) {
  var n = typeof val === 'number' ? val : parseFloat(val);
  if (!isFinite(n)) return 0.6;
  return Math.max(0, Math.min(1, n));
}

function readInitialGlowStyle() {
  try {
    if (globalThis.localStorage) {
      var saved = globalThis.localStorage.getItem('dvl.glowStyle') || globalThis.localStorage.getItem('dsvm.glowStyle');
      return normalizeGlowStyle(saved);
    }
  } catch (_) { /* ignore */ }
  return 'grid';
}

function readInitialGlowBrightness() {
  try {
    if (globalThis.localStorage) {
      var saved = globalThis.localStorage.getItem('dvl.glowBrightness');
      if (saved !== null && saved !== undefined && saved !== '') return normalizeGlowBrightness(saved);
    }
  } catch (_) { /* ignore */ }
  return 0.6;
}

function createInitialClientState() {
  return {
    phase: 'disconnected',
    liveActive: false,
    callStartedAt: 0,
    callElapsedSec: 0,
    powered: null,
    helperReady: false,
    muted: false,
    userMuted: false,
    speakerMuted: false,
    bargeInEnabled: true,
    vadSensitivity: DEFAULT_VAD_SENSITIVITY,
    utterancePauseMs: DEFAULT_UTTERANCE_PAUSE_MS,
    vadEngine: 'energy',
    speechRate: 1,
    partial: '',
    lastCommitted: '',
    captions: [],
    threads: [],
    speakingText: '',
    speakProgress: 0,
    level: 0,
    hotkey: '',
    models: {
      stt: DEFAULT_GEMINI_STT_MODEL,
      tts: DEFAULT_GEMINI_TTS_MODEL,
      voice: DEFAULT_GEMINI_VOICE,
      language: 'ru',
    },
    ttsVoices: null,
    ttsVoicesLoading: false,
    ttsVoicesError: '',
    agentProgress: null,
    chatProgress: null,
    pendingTurn: null,
    tasks: [],
    taskActionBusy: {},
    activeSessionId: '',
    callSessionId: '',
    errorText: '',
    switchStatus: '',
    drawerOpen: false,
    speedOpen: false,
    glowPopOpen: false,
    glowSuspended: false,
    quickComposeOpen: false,
    quickComposeText: '',
    quickComposeSending: false,
    quickComposeError: '',
    secTtsOpen: true,
    secSttOpen: true,
    sttBackend: null,
    ttsBackend: null,
    sttStatus: null,
    sttStatusLoading: false,
    sttCopyHint: '',
    ttsGenderFilter: 'all',
    lastCallSummary: null,
    callSummariesById: {},
    callsBySession: {},
    callsVersion: 0,
    sidebarRightReady: false,
    glowStyle: readInitialGlowStyle(),
    glowBrightness: readInitialGlowBrightness(),
    seenHints: readSeenHints(),
    uiLocale: detectBrowserLocale(),
    providers: { gemini: false, cartesia: false, openai: false },
    dockCount: 0,
  };
}

function createStore(init) {
  var listeners = [];
  var v = init || createInitialClientState();
  var lastLocalTransitionAt = 0;
  return {
    get: function () { return v; },
    set: function (patch) {
      var changed = false;
      for (var k in patch) {
        if (Object.prototype.hasOwnProperty.call(patch, k) && v[k] !== patch[k]) {
          v[k] = patch[k];
          changed = true;
        }
      }
      if (!changed) return;
      for (var i = 0; i < listeners.length; i++) {
        try { listeners[i](v); } catch (e) { /* ignore */ }
      }
    },
    markLocal: function (patch) {
      lastLocalTransitionAt = Date.now();
      this.set(patch);
    },
    lastLocalTransitionAt: function () { return lastLocalTransitionAt; },
    subscribe: function (fn) {
      listeners.push(fn);
      return function () {
        var i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };
}

function phaseKeyOf(s) {
  if (s.errorText && !s.liveActive) return 'error';
  if (s.liveActive && s.pendingTurn && s.phase !== 'speaking' && s.phase !== 'thinking') {
    return s.pendingTurn.status === 'reconnecting' ? 'connecting' : 'muted';
  }
  if (s.liveActive && s.userMuted && s.phase !== 'speaking') return 'muted';
  return s.phase || 'disconnected';
}

function phaseLabelOf(s) {
  if (s.errorText && !s.liveActive) return 'Ошибка';
  if (s.liveActive && s.pendingTurn && s.phase !== 'speaking' && s.phase !== 'thinking') {
    return s.pendingTurn.status === 'reconnecting' ? 'Переподключаюсь…' : 'Ввод на паузе';
  }
  if (s.liveActive && s.userMuted && s.phase !== 'speaking') return 'Микрофон выкл.';
  return PHASE_LABEL[s.phase] || s.phase;
}

module.exports = {
  PHASE_LABEL: PHASE_LABEL,
  GLOW_MODES: GLOW_MODES,
  GLOW_MODE_LABELS: GLOW_MODE_LABELS,
  ONBOARD_HINT_KEYS: ONBOARD_HINT_KEYS,
  getActiveHintStep: getActiveHintStep,
  areHintsActive: areHintsActive,
  readSeenHints: readSeenHints,
  saveSeenHints: saveSeenHints,
  normalizeGlowStyle: normalizeGlowStyle,
  normalizeGlowBrightness: normalizeGlowBrightness,
  createInitialClientState: createInitialClientState,
  detectBrowserLocale: detectBrowserLocale,
  createStore: createStore,
  phaseKeyOf: phaseKeyOf,
  phaseLabelOf: phaseLabelOf,
};
