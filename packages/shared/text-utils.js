'use strict';

var { GEMINI_VOICE_GENDERS } = require('./catalog.js');
var { TIMING } = require('./defaults.js');
var { VERBS } = require('./protocol.js');

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function clampInt(v, lo, hi, fallback) {
  if (typeof v !== 'number' || !isFinite(v)) return fallback === undefined ? lo : fallback;
  var n = Math.floor(v);
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}

var COMMIT_HASH_RE = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*[0-9])[0-9a-f]+\b/i;
var TECH_NOISE_RE = /(?:[A-Za-z]:\\|\/[\w.-]+\/|\b[\w-]+\.(?:js|cjs|mjs|ts|tsx|jsx|json|md|yml|yaml|ps1|py|css|html|log)\b|\b[A-Za-z_][A-Za-z0-9_]*\(\)|```|^\s*[-*+]\s+|^\s*\d+\.\s+)/m;
var SESSION_CONTEXT_QUESTION_RE = /(?:на\s+ч[её]м\s+(?:мы\s+)?остановил|где\s+(?:мы\s+)?остановил|что\s+(?:мы\s+)?делал|какая\s+(?:была\s+)?(?:последн[а-яё]*\s+)?задач|продолжим|продолжить|напомни.*(?:задач|делал|говор|останов)|о\s+ч[её]м\s+(?:мы\s+)?говор|предыдущ[а-яё]*\s+(?:задач|переписк|разговор|сообщен)|истори[юяей]\s+(?:чата|разговора|переписки)|what\s+were\s+we\s+doing|where\s+did\s+we\s+leave\s+off|last\s+task|previous\s+(?:task|chat|conversation)|continue\s+where)/i;
var STT_RESET_RE = /the operation was aborted|\b1008\b|\b1011\b|high demand|overloaded|service unavailable|try again later/i;

function isTransientSttReset(text) {
  return STT_RESET_RE.test(String(text || ''));
}

function isSessionContextQuestion(text) {
  return isNonEmptyString(text) && SESSION_CONTEXT_QUESTION_RE.test(String(text));
}

function sanitizeSpeech(text, maxChars) {
  if (!isNonEmptyString(text)) return '';
  var limit = typeof maxChars === 'number' && maxChars > 0 ? maxChars : TIMING.REPLY_MAX_CHARS;
  var t = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~>|#]/g, ' ')
    .replace(/^\s*[-+]\s+/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > limit) t = t.slice(0, limit) + ' …';
  return t;
}

function needsSpeechSummary(rawText) {
  if (!isNonEmptyString(rawText)) return false;
  var s = String(rawText).trim();
  if (s.length > 220) return true;
  if (COMMIT_HASH_RE.test(s)) return true;
  if (TECH_NOISE_RE.test(s)) return true;
  return false;
}

function compactSpeechFallback(rawText) {
  if (!isNonEmptyString(rawText)) return '';
  var t = String(rawText)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[A-Za-z]:\\[^\s,;)]+/g, ' ')
    .replace(/(?:\/[\w.-]+){2,}/g, ' ')
    .replace(/\b[\w-]+\.(?:js|cjs|mjs|ts|tsx|jsx|json|md|yml|yaml|ps1|py|css|html|log)\b/gi, ' ')
    .replace(new RegExp(COMMIT_HASH_RE.source, 'gi'), ' ')
    .replace(/\b[A-Za-z_][A-Za-z0-9_]*\(\)/g, ' ')
    .replace(/[*_~>|#]/g, ' ')
    .replace(/^\s*[-+*]\s+/gm, ' ')
    .replace(/\s*,\s*(?:,\s*)+/g, ', ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/[,—–:-]\s*([.!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.:;—–-]+|[\s,:;—–-]+$/g, '')
    .trim();
  if (!t) return 'Готово, задача выполнена.';
  var sentences = t.split(/(?<=[.!?])\s+/).filter(Boolean);
  var picked = '';
  for (var i = 0; i < sentences.length && i < 2; i++) {
    var next = (picked ? (picked + ' ') : '') + sentences[i].trim();
    if (picked && next.length > 260) break;
    picked = next;
  }
  if (picked.length > 260) {
    var cut = picked.slice(0, 260);
    var sp = cut.lastIndexOf(' ');
    picked = (sp > 120 ? cut.slice(0, sp) : cut).trim() + '…';
  }
  return picked || 'Готово, задача выполнена.';
}

function isGoodbyePhrase(transcript) {
  if (!isNonEmptyString(transcript)) return false;
  var t = transcript.trim().toLowerCase().replace(/[.!?,…;:—–-]+$/g, '').trim();
  t = t.replace(/^(?:(?:ну|ладно|окей|ок|хорошо|вс[её]|давай|так|понятно|ясно|отлично|супер|спасибо(?:\s+большое)?|большое\s+спасибо|благодарю|извини|прости|ok|okay|alright|well|thanks|thank\s+you)[,.\s]+)+/i, '').trim();
  t = t.replace(/(?:[,.\s]+(?:спасибо(?:\s+большое)?|большое\s+спасибо|благодарю|пока[\s-]+пока|пока|хорошего\s+(?:дня|вечера)|удачи|всего\s+доброго|всего\s+хорошего|спокойной\s+ночи|доброй\s+ночи|до\s+связи|до\s+встречи|до\s+скорого|до\s+завтра|счастливо|давай|ага|угу|thanks|thank\s+you|bye[\s-]+bye|bye))+$/i, '').trim();
  return /^(?:пока|пока[\s-]+пока|до\s+связи|до\s+свидания|до\s+завтра|до\s+встречи|до\s+скорого|прощай(?:те)?|всего\s+доброго|всего\s+хорошего|хорошего\s+(?:дня|вечера)|увидимся|услышимся|созвонимся|спишемся|счастливо|спокойной\s+ночи|доброй\s+ночи|бывай|отбой|конец\s+связи|закругляемся|хватит\s+на\s+сегодня|на\s+сегодня\s+вс[её]|отключайся|отключись|выключайся|выключись|можешь\s+отключаться|можешь\s+выключаться|ложись\s+спать|заверши(?:ть|м)?\s+(?:разговор|лайв(?:\s+чат)?|звонок|вызов|сессию|диалог)|выключи(?:ть|м)?\s+(?:лайв(?:\s+чат)?|звонок|вызов|голос)|положи(?:ть)?\s+трубку|сбрось\s+(?:звонок|вызов)|bye|bye[\s-]+bye|goodbye|good\s+bye|see\s+you(?:\s+(?:later|soon|tomorrow))?|talk\s+to\s+you\s+later|good\s+night|have\s+a\s+(?:good|nice)\s+(?:day|night|evening)|hang\s+up|end\s+(?:the\s+)?(?:voice|call|live|chat))$/.test(t);
}

function goodbyeReplyText(language) {
  var lang = typeof language === 'string' ? language.trim().toLowerCase().split('-')[0] : 'ru';
  if (lang === 'en') return 'Bye! Let me know whenever you need me.';
  return 'До связи! Если понадоблюсь — зови.';
}

function classifyNonSpeech(text) {
  if (!isNonEmptyString(text)) return 'noise';
  var s = String(text).trim().toLowerCase();
  if (!s) return 'noise';
  if (!/[a-zа-яё0-9]/i.test(s)) return 'noise';
  var compact = s.replace(/[\[\](){}*.,!?…—–-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!compact) return 'noise';
  if (/^(?:апчхи+|апчи+|пчхи+|чхи+|achoo+|bless me|sneeze|чих|чихнул|чихнула)$/i.test(compact)) {
    return 'sneeze';
  }
  if (/^(?:cough|coughing|throat ?clear|clear(?:ing)? throat|noise|static|silence|music|applause|laughter|laugh|gasp|sigh|snort|snore|burp|hiccup|grunt|groan|кашель|кашлянул|кашлянула|покашливани[ея]|шум|тишина|музыка|смех|вздох|кхм+|кхе+|кха+|пфф+|фью+|хм+)$/i.test(compact)) {
    return 'noise';
  }
  return null;
}

function isNonSpeechText(text) {
  return classifyNonSpeech(text) === 'noise';
}

function blessYouText(language) {
  var lang = typeof language === 'string' ? language.trim().toLowerCase().split('-')[0] : 'ru';
  return lang === 'en' ? 'Bless you!' : 'Будьте здоровы!';
}

function resolveVoiceGender(state) {
  var v = (state && state.voice) || {};
  var filter = typeof v.ttsGenderFilter === 'string' ? v.ttsGenderFilter.trim().toLowerCase() : 'all';
  if (filter === 'female' || filter === 'male') return filter;
  var voiceName = typeof v.voiceName === 'string' ? v.voiceName.trim() : '';
  if (!voiceName) return '';
  if (GEMINI_VOICE_GENDERS[voiceName]) return GEMINI_VOICE_GENDERS[voiceName];
  var catalog = state && state.voiceCatalog && Array.isArray(state.voiceCatalog.voices)
    ? state.voiceCatalog.voices : null;
  if (catalog) {
    for (var i = 0; i < catalog.length; i++) {
      var item = catalog[i];
      if (item && item.id === voiceName && (item.gender === 'female' || item.gender === 'male')) {
        return item.gender;
      }
    }
  }
  return '';
}

function buildVoicePersonaInstruction(state) {
  var v = (state && state.voice) || {};
  var lang = typeof v.language === 'string' ? v.language.trim().toLowerCase() : 'ru';
  var baseLang = lang ? lang.split('-')[0] : '';
  var gender = resolveVoiceGender(state);
  var parts = [];
  if (lang && lang !== 'auto') {
    parts.push(baseLang === 'ru'
      ? 'Язык ответа: русский (ru).'
      : ('Язык ответа: ' + lang + '.'));
  }
  if (gender === 'female') {
    if (baseLang === 'ru') {
      parts.push('Говори от первого лица строго в женском роде для всех глаголов (включая прошедшее время), причастий и кратких прилагательных: например «я сделала», «я запомнила», «я проверила», «я нашла», «я поняла», «я готова». Не используй мужской род от первого лица («сделал», «запомнил», «понял», «готов»).');
    } else if (!lang || lang === 'auto') {
      parts.push('Если отвечаешь на языке с грамматическим родом (например, русском), говори от первого лица строго в женском роде (например: «я сделала», «я запомнила», «я поняла», «я готова»).');
    } else {
      parts.push('Если в выбранном языке есть грамматический род, говори от первого лица в женском роде (feminine).');
    }
  } else if (gender === 'male') {
    if (baseLang === 'ru') {
      parts.push('Говори от первого лица строго в мужском роде для всех глаголов (включая прошедшее время), причастий и кратких прилагательных: например «я сделал», «я запомнил», «я проверил», «я нашёл», «я понял», «я готов». Не используй женский род от первого лица («сделала», «запомнила», «поняла», «готова»).');
    } else if (!lang || lang === 'auto') {
      parts.push('Если отвечаешь на языке с грамматическим родом (например, русском), говори от первого лица строго в мужском роде (например: «я сделал», «я запомнил», «я понял», «я готов»).');
    } else {
      parts.push('Если в выбранном языке есть грамматический род, говори от первого лица в мужском роде (masculine).');
    }
  }
  return parts.join(' ');
}

function parseVoiceChatReply(raw) {
  if (!isNonEmptyString(raw)) return null;
  var cleaned = String(raw).trim();
  var fence = cleaned.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fence) cleaned = fence[1].trim();
  if (cleaned.charAt(0) !== '{') {
    var start = cleaned.indexOf('{');
    var end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) cleaned = cleaned.slice(start, end + 1);
  }
  var obj = null;
  try { obj = JSON.parse(cleaned); } catch (e) { obj = null; }
  if (obj && typeof obj === 'object' && typeof obj.action === 'string') {
    var action = obj.action.toLowerCase();
    if (action === 'delegate') {
      var task = typeof obj.task === 'string' ? obj.task.trim() : '';
      var ack = typeof obj.ack === 'string' ? obj.ack.trim() : '';
      if (task) {
        return {
          action: 'delegate',
          ack: ack || 'Хорошо, сейчас займусь этим и скажу, когда будет готово.',
          task: task,
        };
      }
    } else if (action === 'interrupt') {
      var intAck = typeof obj.ack === 'string' ? obj.ack.trim() : '';
      return {
        action: 'interrupt',
        ack: intAck || 'Хорошо, останавливаю текущую задачу.',
      };
    } else if (action === 'goodbye') {
      var gbText = typeof obj.text === 'string' ? obj.text.trim() : '';
      return {
        action: 'goodbye',
        text: gbText,
      };
    } else if (action === 'answer' && typeof obj.text === 'string' && obj.text.trim()) {
      return { action: 'answer', text: obj.text.trim() };
    }
  }
  var plain = cleaned.replace(/^```(?:json|JSON)?\s*/, '').replace(/```$/, '').trim();
  if (plain && plain.charAt(0) !== '{') return { action: 'answer', text: plain };
  return null;
}

function parseRouterJson(raw) {
  if (!isNonEmptyString(raw)) return null;
  var cleaned = raw.trim();
  var m = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (m) cleaned = m[1].trim();
  var start = cleaned.indexOf('{');
  var end = cleaned.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  var obj = null;
  try { obj = JSON.parse(cleaned.slice(start, end + 1)); } catch (e) { return null; }
  if (!obj || typeof obj !== 'object' || VERBS.indexOf(obj.verb) < 0) return null;
  return {
    verb: obj.verb,
    threadTitle: isNonEmptyString(obj.threadTitle) ? obj.threadTitle : undefined,
    text: isNonEmptyString(obj.text) ? obj.text : undefined,
  };
}

function deterministicRoute(transcript) {
  if (!isNonEmptyString(transcript)) return null;
  var text = transcript.trim();
  var polite = '(?:(?:please|can you|could you|would you)\\s+)';

  var createRe = new RegExp('^' + polite + '?(?:start|create|open|launch|spawn|make)\\s+(?:(?:a|an|another|new)\\s+)?(?:thread|task|chat|session)\\b', 'i');
  if (createRe.test(text) || /^(?:new|another)\s+(?:thread|task|chat|session)\b/i.test(text)) {
    var named = text.match(/\b(?:called|named)\s+(.+?)(?=\s+(?:to|for|that|which)\s+|[,.!?]|$)/i);
    return {
      verb: 'create_thread',
      threadTitle: named && isNonEmptyString(named[1]) ? named[1].trim() : undefined,
      text: text,
    };
  }

  var stopRe = new RegExp('^' + polite + '?(?:stop|cancel|interrupt|halt|pause)(?:\\s+(?:the|this))?(?:\\s+(?:current|active))?(?:\\s+(?:thread|task|agent|work|session))?(?:\\s+(?:called|named|about))?(?:\\s+(.+?))?[.!?]*$', 'i');
  var stop = text.match(stopRe);
  if (stop && (/^(?:please\s+)?(?:stop|cancel|interrupt|halt|pause)[.!?]*$/i.test(text) || /\b(?:thread|task|agent|work|session)\b/i.test(text))) {
    return { verb: 'interrupt', threadTitle: isNonEmptyString(stop[1]) ? stop[1].trim() : undefined };
  }

  var statusRe = new RegExp('^' + polite + '?(?:' +
    'status|(?:any\\s+)?progress|progress update|status update|any updates?|' +
    '(?:check|show|tell|give|report)(?:\\s+me)?(?:\\s+the)?\\s+(?:status|progress)|' +
    'what(?:[\\x27’]s| is)\\s+(?:the\\s+)?(?:status|progress)|' +
    'what(?:[\\x27’]s| is)\\s+(?:running|happening)|' +
    'how\\s+(?:is|are)\\b.+\\bgoing|' +
    'when\\s+there(?:[\\x27’]s| is)\\s+progress' +
    ')[.!?]*$', 'i');
  if (statusRe.test(text)) return { verb: 'status' };
  if (/^(?:(?:please|can you|could you|would you)\s+)?(?:tell|notify|update)(?:\s+me)?(?:,\s*(?:um|uh),?)?\s+when\s+there(?:['’]s| is)\s+progress[.!?]*$/i.test(text)) {
    return { verb: 'status' };
  }
  if (/^(?:пожалуйста[,\s]+)?(?:стоп|хватит|прерви(?:те)?|останови(?:те|ть)?|отмени(?:те|ть)?|прекрати(?:те|ть)?|перестань(?:те)?|не\s+делай(?:те)?)(?:\s+(?:уже|всё|все|выполнять|работать))?(?:\s+(?:текущую|активную|эту|последнюю))?(?:\s+(?:задачу|тред|агента|сессию|работу|действие|выполнение))?(?:[,\s]+пожалуйста)?[.!?]*$/i.test(text)) {
    return { verb: 'interrupt' };
  }
  if (/^(?:пожалуйста[,\s]+)?(?:статус|какой\s+статус|что\s+(?:сейчас\s+)?(?:происходит|запущено|работает|идёт|идет)|есть\s+прогресс|как\s+дела\s+с\s+(?:задачей|тредом))(?:[,\s]+пожалуйста)?[.!?]*$/i.test(text)) {
    return { verb: 'status' };
  }
  return null;
}

module.exports = {
  hasOwn: hasOwn,
  isNonEmptyString: isNonEmptyString,
  clampInt: clampInt,
  COMMIT_HASH_RE: COMMIT_HASH_RE,
  TECH_NOISE_RE: TECH_NOISE_RE,
  STT_RESET_RE: STT_RESET_RE,
  isTransientSttReset: isTransientSttReset,
  isSessionContextQuestion: isSessionContextQuestion,
  sanitizeSpeech: sanitizeSpeech,
  needsSpeechSummary: needsSpeechSummary,
  compactSpeechFallback: compactSpeechFallback,
  isGoodbyePhrase: isGoodbyePhrase,
  goodbyeReplyText: goodbyeReplyText,
  classifyNonSpeech: classifyNonSpeech,
  isNonSpeechText: isNonSpeechText,
  blessYouText: blessYouText,
  resolveVoiceGender: resolveVoiceGender,
  buildVoicePersonaInstruction: buildVoicePersonaInstruction,
  parseVoiceChatReply: parseVoiceChatReply,
  parseRouterJson: parseRouterJson,
  deterministicRoute: deterministicRoute,
};
