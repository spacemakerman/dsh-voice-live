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
  if (reason === 'idle') return 'по неактивности';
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

function inferVoiceErrorProvider(code, provider, lower) {
  var p = String(provider || '').trim().toLowerCase();
  if (p === 'edge' || p === 'silero' || p === 'cartesia' || p === 'openai' || p === 'gemini') return p;
  if (String(code || '').toLowerCase().indexOf('stt') === 0) return 'stt';
  if (/silero|missing_silero|silero_load_failed/.test(lower)) return 'silero';
  if (/edge[-_ ]?tts|connectionclosedbeforeaudio|no audio chunks|wsserverhandshakeerror/.test(lower)) {
    return 'edge';
  }
  if (/openai/.test(lower)) return 'openai';
  if (/cartesia/.test(lower)) return 'cartesia';
  return 'gemini';
}

function formatVoiceError(code, rawMessage, provider) {
  var msg = String(rawMessage || code || '').trim();
  var lower = (String(code || '') + ' ' + msg).toLowerCase();
  var resolvedProvider = inferVoiceErrorProvider(code, provider, lower);

  if (resolvedProvider === 'silero') {
    if (/missing_silero|no module named ['"]?torch|dependencies missing/.test(lower)) {
      return 'Для Silero TTS установите PyTorch CPU: pip install --index-url https://download.pytorch.org/whl/cpu torch omegaconf';
    }
    if (/silero_load_failed|download/.test(lower)) {
      return 'Не удалось загрузить локальную модель Silero (v4_ru.pt). Проверьте интернет при первом запуске.';
    }
    return msg || 'Ошибка локального Silero TTS';
  }

  if (resolvedProvider === 'edge') {
    if (/missing_edge_tts|edge-tts not installed|no module named ['"]?edge_tts/.test(lower)) {
      return 'Пакет edge-tts не установлен (выполните: pip install "edge-tts>=7.3.0").';
    }
    if (/connectionclosedbeforeaudio|close code 1006|no audio chunks|wsserverhandshakeerror|429|rate.?limit|too many requests|timed out|stalled|econnreset|etimedout/.test(lower)) {
      return 'Сервер Microsoft Edge TTS временно ограничил запросы или оборвал соединение. Повторите попытку или выберите другую TTS-модель в настройках.';
    }
    return msg || 'Ошибка Edge TTS';
  }

  if (/429|resource_exhausted|quota|rate.?limit|too many requests|per.?day|per.?minute|exceeded.*limit/.test(lower)) {
    if (resolvedProvider === 'openai') {
      return 'Достигнут лимит запросов или квоты OpenAI. Подождите немного или смените модель в настройках.';
    }
    if (resolvedProvider === 'cartesia') {
      return 'Достигнут лимит запросов или квоты Cartesia. Подождите немного или смените TTS-модель в настройках.';
    }
    return 'Достигнут лимит запросов или квоты модели Gemini. Подождите немного или смените TTS-модель в настройках.';
  }
  if (/token|credit|balance|billing|insufficient|payment|fund|depleted/.test(lower)) {
    return 'Закончились токены или квота аккаунта модели. Проверьте баланс/тариф API или выберите другую модель.';
  }
  if (/tts_auth|stt_auth|api[ _-]?key|unauthenticated|permission_denied|401|403/.test(lower)) {
    if (resolvedProvider === 'openai') {
      return 'Ошибка доступа к OpenAI API (проверьте OPENAI_API_KEY).';
    }
    return 'Ошибка доступа к API (проверьте GEMINI_API_KEY / GOOGLE_API_KEY / CARTESIA_API_KEY / OPENAI_API_KEY).';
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

function formatPendingStatus(pending, nowMs) {
  if (!pending || typeof pending !== 'object') return '';
  var count = typeof pending.count === 'number' && pending.count > 1 ? ' (' + pending.count + ')' : '';
  if (pending.status === 'reconnecting') return 'Переподключаюсь к рабочей модели…';
  if (pending.status === 'retrying') return 'Повторно отправляю сохранённое сообщение' + count + '…';
  if (pending.status === 'exhausted') {
    return pending.kind === 'model_unavailable'
      ? 'Модель чата не выбрана · сообщение сохранено' + count
      : 'Лимит модели исчерпан · сообщение сохранено' + count;
  }
  if (pending.status === 'waiting_passive') {
    var passiveProbe = (typeof pending.failedProbes === 'number' && pending.failedProbes > 0)
      ? ' · проверка #' + pending.failedProbes + ' не пройдена'
      : '';
    return 'Жду ответа модели в фоне' + passiveProbe + ' · сохранено' + count;
  }
  var probeText = (typeof pending.failedProbes === 'number' && pending.failedProbes > 0)
    ? ' · проверка #' + pending.failedProbes + ' не пройдена'
    : ' · жду в фоне';
  var lead = pending.kind === 'timeout'
    ? 'Модель долго отвечает · сохранено' + count
    : (pending.kind === 'model_error'
      ? 'Модель не ответила · сохранено' + count
      : 'Модель на паузе (лимит) · сохранено' + count);
  return lead + probeText;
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
  formatPendingStatus: formatPendingStatus,
};
