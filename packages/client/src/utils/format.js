'use strict';

var { SPEECH_RATES } = require('../../../shared/defaults.js');
var { FALLBACK_LANGUAGES, normalizeSpeechRate } = require('../../../shared/catalog.js');
var { isTransientSttReset } = require('../../../shared/text-utils.js');

var STT_RECONNECT_NOTICE = 'Переподключаю распознавание речи (Gemini Live)…';

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function formatDuration(sec) {
  var s = Math.max(0, Math.floor(sec || 0));
  return pad2(Math.floor(s / 60)) + ':' + pad2(s % 60);
}

function formatCallClock(ts) {
  var d = new Date(ts || Date.now());
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function formatCallDateTime(ts) {
  var d = new Date(ts || Date.now());
  return pad2(d.getDate()) + '.' + pad2(d.getMonth() + 1) + '.' + d.getFullYear() + ', ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function formatCallDurationLabel(startedAt, endedAt) {
  return formatDuration(Math.max(0, Math.round(((endedAt || 0) - (startedAt || 0)) / 1000)));
}

function formatCallReasonLabel(reason) {
  if (reason === 'goodbye') return 'по прощанию';
  if (reason === 'stop') return 'вручную';
  return reason ? String(reason) : 'завершён';
}

function formatSpeechRate(rate) {
  return String(normalizeSpeechRate(rate)) + '×';
}

function speechRateIndex(rate) {
  var r = normalizeSpeechRate(rate);
  var best = 0;
  var bestDiff = Infinity;
  for (var i = 0; i < SPEECH_RATES.length; i++) {
    var diff = Math.abs(SPEECH_RATES[i] - r);
    if (diff < bestDiff) { bestDiff = diff; best = i; }
  }
  return best;
}

function isTransientSttResetMessage(code, rawMessage) {
  return isTransientSttReset(String(code || '') + ' ' + String(rawMessage || ''));
}

function formatVoiceError(code, rawMessage) {
  var msg = String(rawMessage || code || '').trim();
  var lower = (String(code || '') + ' ' + msg).toLowerCase();
  if (/429|resource_exhausted|quota|rate.?limit|too many requests|per.?day|per.?minute|exceeded.*limit/.test(lower)) {
    return 'Достигнут лимит запросов или квоты модели Gemini. Подождите немного или смените TTS-модель в настройках.';
  }
  if (/token|credit|balance|billing|insufficient|payment|fund|depleted/.test(lower)) {
    return 'Закончились токены или квота аккаунта модели. Проверьте баланс/тариф API или выберите другую модель.';
  }
  if (/tts_auth|stt_auth|api[ _-]?key|unauthenticated|permission_denied|401|403/.test(lower)) {
    return 'Ошибка доступа к API (проверьте GEMINI_API_KEY / GOOGLE_API_KEY / CARTESIA_API_KEY).';
  }
  if (isTransientSttReset(lower)) return STT_RECONNECT_NOTICE;
  return msg || 'Неизвестная ошибка голосового модуля';
}

var langDisplayNames = null;
try {
  if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
    langDisplayNames = new Intl.DisplayNames(['ru'], { type: 'language' });
  }
} catch (e) { langDisplayNames = null; }

function languageLabel(code) {
  var c = String(code || '').trim().toLowerCase();
  if (!c || c === 'auto') return 'Авто (все голоса)';
  var name = '';
  if (langDisplayNames) {
    try { name = langDisplayNames.of(c) || ''; } catch (e) { name = ''; }
  }
  if (name && name.toLowerCase() !== c) {
    return name.charAt(0).toUpperCase() + name.slice(1) + ' (' + c + ')';
  }
  return c.toUpperCase();
}

function collectAvailableLanguages(catalogVoices, currentLang) {
  var seen = {};
  var list = [];
  function add(code) {
    var c = String(code || '').trim().toLowerCase();
    if (!c || c === 'auto' || seen[c]) return;
    seen[c] = true;
    list.push(c);
  }
  add('ru');
  add('en');
  if (Array.isArray(catalogVoices) && catalogVoices.length) {
    for (var i = 0; i < catalogVoices.length; i++) add(catalogVoices[i] && catalogVoices[i].language);
  } else {
    for (var j = 0; j < FALLBACK_LANGUAGES.length; j++) add(FALLBACK_LANGUAGES[j]);
  }
  if (currentLang && currentLang !== 'auto') add(currentLang);
  var pinned = [];
  var rest = [];
  for (var k = 0; k < list.length; k++) {
    if (list[k] === 'ru' || list[k] === 'en') pinned.push(list[k]);
    else rest.push(list[k]);
  }
  rest.sort(function (a, b) {
    var la = languageLabel(a);
    var lb = languageLabel(b);
    if (typeof la.localeCompare === 'function') return la.localeCompare(lb, 'ru');
    return la < lb ? -1 : (la > lb ? 1 : 0);
  });
  return pinned.concat(rest);
}

module.exports = {
  STT_RECONNECT_NOTICE: STT_RECONNECT_NOTICE,
  formatDuration: formatDuration,
  formatCallClock: formatCallClock,
  formatCallDateTime: formatCallDateTime,
  formatCallDurationLabel: formatCallDurationLabel,
  formatCallReasonLabel: formatCallReasonLabel,
  normalizeSpeechRate: normalizeSpeechRate,
  formatSpeechRate: formatSpeechRate,
  speechRateIndex: speechRateIndex,
  isTransientSttResetMessage: isTransientSttResetMessage,
  formatVoiceError: formatVoiceError,
  languageLabel: languageLabel,
  collectAvailableLanguages: collectAvailableLanguages,
};
