'use strict';

var { DEFAULT_GEMINI_TTS_MODEL, DEFAULT_GEMINI_STT_MODEL, DEFAULT_GEMINI_VOICE } = require('../../shared/catalog.js');

var PHASE_LABEL = Object.freeze({
  disconnected: 'Выключено',
  ready: 'Готово',
  connecting: 'Подключение…',
  listening: 'Слушаю…',
  thinking: 'Думаю…',
  speaking: 'Говорю…',
});

function readInitialGlowStyle() {
  try {
    if (globalThis.localStorage) {
      var saved = globalThis.localStorage.getItem('dvl.glowStyle') || globalThis.localStorage.getItem('dsvm.glowStyle');
      return saved === 'aurora' ? 'aurora' : 'hybrid';
    }
  } catch (_) { /* ignore */ }
  return 'hybrid';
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
    activeSessionId: '',
    errorText: '',
    switchStatus: '',
    drawerOpen: false,
    speedOpen: false,
    secTtsOpen: true,
    secSttOpen: true,
    sttBackend: null,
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
    providers: { gemini: false, cartesia: false },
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
  if (s.liveActive && s.userMuted && s.phase !== 'speaking') return 'muted';
  return s.phase || 'disconnected';
}

function phaseLabelOf(s) {
  if (s.errorText && !s.liveActive) return 'Ошибка';
  if (s.liveActive && s.userMuted && s.phase !== 'speaking') return 'Микрофон выкл.';
  return PHASE_LABEL[s.phase] || s.phase;
}

module.exports = {
  PHASE_LABEL: PHASE_LABEL,
  createInitialClientState: createInitialClientState,
  createStore: createStore,
  phaseKeyOf: phaseKeyOf,
  phaseLabelOf: phaseLabelOf,
};
