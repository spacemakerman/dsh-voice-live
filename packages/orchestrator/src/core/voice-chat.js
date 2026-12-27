'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { ROUTER_REASONING_EFFORT } = require('../../../shared/protocol.js');
var {
  isNonEmptyString,
  isSessionContextQuestion,
  sanitizeSpeech,
  needsSpeechSummary,
  compactSpeechFallback,
  goodbyeReplyText,
  buildVoicePersonaInstruction,
  parseVoiceChatReply,
} = require('../../../shared/text-utils.js');
var { currentModel, collectStream, foldSessionContextLines, resolveContextSessionId } = require('../utils.js');
var { releaseThinking } = require('./fsm.js');
var { classifyModelPause } = require('./pending-turns.js');
var { recordCallEntry } = require('../calls/call-store.js');

var VOICE_CHAT_SYSTEM = [
  'Ты — единый голосовой ассистент DeepSeek Harness в режиме живого разговора.',
  'Веди себя как единое целое с исполнителем задач: никогда не отделяй себя от него и никогда не говори «передаю задачу рабочему агенту», «поручаю агенту», «он сделает» или «субагент».',
  'Всегда говори от первого лица как тот, кто сам всё выполняет: например «Хорошо, сейчас посмотрю и поправлю», «Сейчас проверю», «Займусь этим и скажу, когда будет готово».',
  'Отвечай тепло, естественно, кратко и по сути: обычно одна–две короткие фразы, которые легко воспринимать на слух.',
  'Не используй markdown, списки, таблицы, ссылки, эмодзи, блоки кода, хэши коммитов, длинные пути к файлам, имена функций со скобками и лишние технические цифры.',
  'Ты сам отвечаешь на приветствия, светскую беседу, вопросы о себе, общие вопросы, объяснения и советы. Для этого верни action "answer".',
  'Если пользователь просит выполнить реальную работу в проекте, с файлами или компьютером (создать, изменить, удалить, запустить, проверить, найти, починить, проанализировать проект, сделать отчёт и тому подобное) — верни action "delegate".',
  'В поле ack для delegate — короткое естественное подтверждение от первого лица, например «Хорошо, сейчас займусь этим и скажу, когда будет готово». В поле task — полная формулировка задачи.',
  'Если пользователь просит остановить, прервать или отменить текущую выполняющуюся задачу («отмени это», «останови работу», «больше не нужно», «хватит делать») — верни action "interrupt" с коротким подтверждением в поле ack, например «Хорошо, останавливаю текущую задачу.».',
  'Если пользователь спрашивает, что ты сейчас делаешь, на каком шаге работа или как идёт задача — опирайся СТРОГО на блок «Текущее состояние выполнения задачи» (если он передан). Отвечай честно и коротко: какой шаг или инструмент сейчас идёт, либо честно скажи, что сейчас ничего не выполняется и ты в режиме ожидания. Не выдумывай действия, которых нет в блоке.',
  'Если пользователь спрашивает о том, что звучало в текущем голосовом разговоре («какой вопрос я задавал до…», «что ты только что сказала», «повтори», «до анекдота») — опирайся СТРОГО на блок «Недавний разговор для контекста» (это текущий звонок), и НЕ подставляй вопросы из текстового рабочего чата.',
  'Если пользователь явно спрашивает, на чём вы остановились в текстовом чате, что делали раньше, какую задачу ставили или просит напомнить контекст проекта — опирайся на блок «Предыдущая переписка и задачи в текущем чате» (если он передан). Коротко и по-человечески перескажи, на чём остановились (без хэшей коммитов, путей и лишних цифр), и сначала обязательно спроси подтверждение: «Продолжить с этого момента?» (или аналогично). На такой вопрос НЕ запускай задачу, верни action "answer".',
  'Когда пользователь подтверждает продолжение («да», «продолжай», «давай», «сделай» и похожее) после твоего вопроса — тогда верни action "delegate" с понятной полной формулировкой задачи, чтобы продолжить именно с того места.',
  'Если блока истории нет или он пуст — честно и коротко скажи, что предыдущей переписки пока не видно, не выдумывай прошлые задачи.',
  'Факты о голосовом режиме (используй их, если пользователь спросит): при 5 минутах тишины в режиме ожидания я спрашиваю, здесь ли ты, и ещё через 2 минуты (итого 7 минут без активности, когда микрофон не на паузе) автоматически завершаю звонок; при возвращении в чат я могу перечитать прошлую переписку и предложить продолжить; если меняются настройки озвучки или распознавание речи переподключается, звонок восстанавливается автоматически.',
  'Если пользователь прощается или явно завершает звонок («пока», «ладно, пока», «до свидания», «прощай», «до встречи», «до завтра», «спокойной ночи», «отключайся», «закругляемся», «мне пора, пока», «на сегодня всё») — верни action "goodbye" с короткой тёплой прощальной фразой в поле text (например «До связи!»), без встречных вопросов.',
  'Если в речи пользователя попалось чихание, кашель, вздох или резкий звук без нового вопроса — на чихание коротко скажи «Будьте здоровы!» и продолжай текущую тему, а кашель или случайный шум просто игнорируй, не теряя контекст разговора.',
  'Если не уверен, нужна ли реальная работа, — отвечай сам через answer.',
  'Ответ — строго один JSON-объект, без пояснений и без markdown-обёртки:',
  '{"action":"answer","text":"..."} или {"action":"delegate","ack":"...","task":"..."} или {"action":"interrupt","ack":"..."} или {"action":"goodbye","text":"..."}',
].join(' ');

var VOICE_SUMMARY_SYSTEM = [
  'Ты — единый голосовой ассистент DeepSeek Harness.',
  'Ты сам только что завершил задачу пользователя и теперь коротко подводишь итог вслух.',
  'Перескажи суть результата очень лаконично, просто и по-человечески: 1–2 (максимум 3) короткие фразы, до 280 символов, чтобы легко воспринималось на слух.',
  'Категорически не читай вслух хэши коммитов, пути к файлам, расширения файлов, имена функций и переменных, команды, списки цифр, таблицы и markdown. Обобщи технические детали простыми словами.',
  'Говори от первого лица, как единый исполнитель (никогда не говори «агент сделал» или «я передала»).',
  'Верни только готовый текст для озвучивания, без JSON, без кавычек и без пояснений.',
].join(' ');

function VoiceChat(state, ctx, logger) {
  this.state = state;
  this.ctx = ctx;
  this.logger = logger || console;
  this.history = [];
  this.seq = 0;
  this.pending = null;
  this.last = null;
  this.sessionContext = null;
  this.sessionContextConfirmPending = false;
}

VoiceChat.prototype.cancel = function (reason) {
  this.seq += 1;
  this.pending = null;
  this.state.chatProgress = null;
  if (reason) this.logger.log('[dsh-voice-live:chat] cancelled (' + reason + ')');
  if (this.state.queue && typeof this.state.queue.pump === 'function') this.state.queue.pump();
};

VoiceChat.prototype.reset = function (reason) {
  this.cancel(reason);
  this.history = [];
  this.sessionContext = null;
  this.sessionContextConfirmPending = false;
  this.last = null;
};

VoiceChat.prototype.remember = function (role, text) {
  if (!isNonEmptyString(text)) return;
  var s = String(text).replace(/\s+/g, ' ').trim();
  if (!s) return;
  if (s.length > 1200) s = s.slice(0, 1200) + '…';
  this.history.push({ role: role, text: s });
  var limit = TIMING.VOICE_CHAT_HISTORY_TURNS * 2;
  while (this.history.length > limit) this.history.shift();
};

VoiceChat.prototype.loadSessionContext = function (transcript) {
  var self = this;
  var st = this.state;
  var sq = st && st.svc && st.svc.sessionQuery;
  var sid = resolveContextSessionId(st);
  if (!sq || typeof sq.readSession !== 'function' || !sid) return Promise.resolve('');
  var force = isSessionContextQuestion(transcript);
  var cached = this.sessionContext;
  if (!force && cached && cached.sessionId === sid && (Date.now() - cached.ts) < 20000) {
    return Promise.resolve(cached.text || '');
  }
  var readP = Promise.resolve().then(function () {
    return sq.readSession(sid);
  }).then(function (snap) {
    return { kind: 'ok', text: foldSessionContextLines(snap, 10, 2400) };
  }, function () {
    return { kind: 'error', text: '' };
  });
  var timerP = this.ctx.timeout(1500).then(function () { return { kind: 'timeout', text: '' }; });
  return Promise.race([readP, timerP]).then(function (res) {
    if (res && res.kind === 'ok') {
      self.sessionContext = { sessionId: sid, ts: Date.now(), text: res.text };
      return res.text;
    }
    return (cached && cached.sessionId === sid) ? (cached.text || '') : '';
  }).catch(function () {
    return (cached && cached.sessionId === sid) ? (cached.text || '') : '';
  });
};

VoiceChat.prototype.buildSystem = function (includeSessionContext) {
  var persona = buildVoicePersonaInstruction(this.state);
  var base = persona ? (VOICE_CHAT_SYSTEM + '\n\n' + persona) : VOICE_CHAT_SYSTEM;
  if (this.history.length) {
    var lines = [];
    for (var i = 0; i < this.history.length; i++) {
      var h = this.history[i];
      lines.push((h.role === 'assistant' ? 'Ассистент: ' : 'Пользователь: ') + h.text);
    }
    base += '\n\nНедавний разговор для контекста (текущий голосовой звонок, главный приоритет для вопросов «до этого / что я спрашивал / повтори»):\n' + lines.join('\n');
  }
  var sid = resolveContextSessionId(this.state);
  var ap = this.state && this.state.agentProgress;
  var tm = this.state && this.state.threads;
  var statusLines = [];
  if (ap && ap.busy) {
    var apDetail = ap.text || (ap.tool ? ('Вызываю инструмент: ' + ap.tool) : (ap.step ? ('Шаг ' + ap.step) : 'Выполняется задача'));
    var elapsed = ap.updatedAt ? Math.max(0, Math.round((Date.now() - ap.updatedAt) / 1000)) : 0;
    statusLines.push('Активная задача в процессе: ' + apDetail + (ap.step ? (' (шаг ' + ap.step + ')') : '') + (elapsed >= 5 ? (' · обновление ' + elapsed + ' с назад') : '') + '.');
  } else if (sid && tm && tm.registry && typeof tm.registry.get === 'function') {
    var regEntry = tm.registry.get(sid);
    if (regEntry && regEntry.status === 'running') {
      statusLines.push('Текущая рабочая сессия помечена как выполняющаяся (детали шага пока не поступили).');
    } else {
      statusLines.push('Сейчас никакая задача не выполняется — режим ожидания.');
    }
  } else {
    statusLines.push('Сейчас никакая задача не выполняется — режим ожидания.');
  }
  base += '\n\nТекущее состояние выполнения задачи:\n' + statusLines.join('\n');
  if (includeSessionContext && this.sessionContext && this.sessionContext.text && (!sid || this.sessionContext.sessionId === sid)) {
    base += '\n\nПредыдущая переписка и задачи в текущем чате (история текстового рабочего чата — используй только для вопросов о прошлых задачах и продолжении работы):\n' + this.sessionContext.text;
  }
  return base;
};

VoiceChat.prototype.respond = function (transcript, opts) {
  var self = this;
  var st = this.state;
  var silent = !!(opts && opts.silent === true);
  var text = isNonEmptyString(transcript) ? transcript.trim() : '';
  if (!text) return Promise.resolve({ ok: false, code: 'bad_args' });
  if (text.length > TIMING.VOICE_CHAT_MAX_INPUT_CHARS) text = text.slice(0, TIMING.VOICE_CHAT_MAX_INPUT_CHARS);
  this.seq += 1;
  var gen = this.seq;
  var startedAt = Date.now();
  var model = currentModel(st.svc);
  var llm = st.svc.llm;
  if (!silent) {
    this.pending = { gen: gen, startedAt: startedAt, text: text.slice(0, 280) };
    st.chatProgress = { text: 'Формулирую ответ…', startedAt: startedAt };
  }

  if (!llm || !model.provider || typeof llm.stream !== 'function') {
    if (!silent) {
      this.pending = null;
      st.chatProgress = null;
    }
    st.chatDiag = { ts: Date.now(), kind: 'error', reason: 'model_unavailable', latencyMs: Date.now() - startedAt };
    if (!silent) st.captions.push('error', 'voice-chat: fast model unavailable');
    if (st.liveMode && st.pendingTurns && typeof st.pendingTurns.schedulePause === 'function') {
      st.pendingTurns.schedulePause(text, { kind: 'model_unavailable', retryAfterMs: null, detail: 'model_unavailable' }, { source: silent ? 'probe' : 'voice', silent: silent });
      if (!silent) releaseThinking(st, null, 'voice-chat-unavailable');
      return Promise.resolve({ ok: false, code: 'model_unavailable', paused: true, pauseKind: 'model_unavailable' });
    }
    var failed = st.queue.push('Рабочая модель сейчас недоступна. Сообщение сохранено — выберите модель в настройках и повторите попытку.', 0, { source: 'chat' });
    if (!failed && !silent) releaseThinking(st, null, 'voice-chat-unavailable');
    return Promise.resolve({ ok: false, code: 'model_unavailable' });
  }

  var wantsSessionContext = isSessionContextQuestion(text);
  var includeSessionContext = wantsSessionContext || (this.sessionContextConfirmPending === true);
  this.sessionContextConfirmPending = wantsSessionContext;

  function fail(reason, err) {
    if (gen !== self.seq) return { ok: false, stale: true };
    if (!silent) {
      self.pending = null;
      st.chatProgress = null;
    }
    var errDetail = err ? String(err && err.message || err).slice(0, 220) : '';
    st.chatDiag = {
      ts: Date.now(), kind: 'error', reason: reason, detail: errDetail || null, latencyMs: Date.now() - startedAt,
      provider: model.provider, model: model.model || null,
    };
    if (silent) {
      self.logger.log('[dsh-voice-live:chat] silent probe failed (' + reason + (errDetail ? ': ' + errDetail : '') + ')');
    } else {
      self.logger.error('[dsh-voice-live:chat] ' + reason + (errDetail ? ': ' + errDetail : ''));
      st.captions.push('error', 'voice-chat: ' + reason + (errDetail ? ' (' + errDetail + ')' : ''));
    }
    var pauseInfo = classifyModelPause(reason, err);
    if (st.liveMode && st.pendingTurns && typeof st.pendingTurns.schedulePause === 'function') {
      var savedPause = pauseInfo || { kind: 'model_error', retryAfterMs: null, detail: errDetail || reason };
      st.pendingTurns.schedulePause(text, savedPause, { source: silent ? 'probe' : 'voice', silent: silent });
      if (!silent) releaseThinking(st, null, 'voice-chat-paused-' + savedPause.kind);
      return { ok: false, code: reason, paused: true, pauseKind: savedPause.kind };
    }
    var queued = st.queue.push('Текущая модель не смогла ответить. Повторите попытку или выберите другую модель в настройках.', 0, { source: 'chat' });
    if (!queued && !silent) releaseThinking(st, null, 'voice-chat-failed');
    return { ok: false, code: reason };
  }

  function runWithSystem() {
    if (gen !== self.seq) return Promise.resolve({ ok: false, stale: true });
    var options = {
      provider: model.provider,
      model: model.model,
      purpose: 'voice-chat',
      reasoningEffort: ROUTER_REASONING_EFFORT,
      messages: [{ role: 'user', content: [{ type: 'text', text: text }] }],
      system: self.buildSystem(includeSessionContext),
      temperature: 0.4,
      maxTokens: TIMING.VOICE_CHAT_OUTPUT_TOKENS,
    };
    var call = Promise.resolve().then(function () {
      return collectStream(llm.stream(options));
    }).then(function (raw) {
      return { kind: 'ok', raw: raw };
    }, function (err) {
      return { kind: 'error', error: err };
    });
    var deadline = self.ctx.timeout(TIMING.VOICE_CHAT_TIMEOUT_MS).then(function () { return { kind: 'timeout' }; });

    return Promise.race([call, deadline]).then(function (res) {
      if (gen !== self.seq) return { ok: false, stale: true };
      if (res.kind === 'timeout') return fail('timeout');
      if (res.kind !== 'ok') return fail('model_error', res.error);
      var parsed = parseVoiceChatReply(res.raw);
      if (!parsed) return fail('invalid_reply');
      var latencyMs = Date.now() - startedAt;
      var speech = '';
      if (parsed.action === 'goodbye') {
        var gbLang = st.voice && typeof st.voice.language === 'string' ? st.voice.language : 'ru';
        speech = sanitizeSpeech(parsed.text) || goodbyeReplyText(gbLang);
        if (st.pendingTurns && typeof st.pendingTurns.markDelivered === 'function') st.pendingTurns.markDelivered();
        self.pending = null;
        st.chatProgress = null;
        self.remember('user', text);
        self.remember('assistant', speech);
        st.chatDiag = {
          ts: Date.now(), kind: 'goodbye', latencyMs: latencyMs,
          provider: model.provider, model: model.model || null, chars: speech.length,
        };
        st.captions.push('status', 'voice-chat: goodbye in ' + latencyMs + 'ms');
        if (typeof st.beginGoodbye === 'function') {
          st.beginGoodbye(speech);
        } else {
          recordCallEntry(st, 'assistant', speech, 'voice');
          var gbQueued = st.queue.push(speech, 0, { source: 'chat' });
          if (!gbQueued) releaseThinking(st, null, 'voice-chat-goodbye-unspoken');
        }
        return { ok: true, action: 'goodbye', latencyMs: latencyMs };
      }
      if (parsed.action === 'interrupt') {
        speech = sanitizeSpeech(parsed.ack) || 'Хорошо, останавливаю текущую задачу.';
        if (st.pendingTurns && typeof st.pendingTurns.markDelivered === 'function') st.pendingTurns.markDelivered();
        self.pending = null;
        st.chatProgress = null;
        self.remember('user', text);
        self.remember('assistant', speech);
        recordCallEntry(st, 'assistant', speech, 'ack');
        st.chatDiag = {
          ts: Date.now(), kind: 'interrupt', latencyMs: latencyMs,
          provider: model.provider, model: model.model || null, chars: speech.length,
        };
        var intTarget = (st.agentProgress && st.agentProgress.sessionId) || st.boundSessionId || st.conversationId;
        if (intTarget && st.threads && typeof st.threads.interrupt === 'function') {
          Promise.resolve().then(function () {
            return st.threads.interrupt(intTarget, { silent: true, keepInbox: false });
          }).catch(function (err) {
            self.logger.error('[dsh-voice-live:chat] interrupt failed: ' + String(err && err.message || err));
          });
        } else {
          releaseThinking(st, null, 'voice-chat-interrupt');
        }
        st.captions.push('status', 'voice-chat: interrupt in ' + latencyMs + 'ms');
        var intQueued = st.queue.push(speech, 0, { source: 'ack' });
        if (!intQueued) releaseThinking(st, null, 'voice-chat-interrupt-unspoken');
        return { ok: true, action: 'interrupt', latencyMs: latencyMs };
      }
      if (parsed.action === 'delegate') {
        speech = sanitizeSpeech(parsed.ack);
        if (st.pendingTurns && typeof st.pendingTurns.markDelivered === 'function') st.pendingTurns.markDelivered();
        self.pending = null;
        st.chatProgress = null;
        self.remember('user', text);
        self.remember('assistant', speech);
        recordCallEntry(st, 'assistant', speech, 'ack');
        st.chatDiag = {
          ts: Date.now(), kind: 'delegate', latencyMs: latencyMs,
          provider: model.provider, model: model.model || null, chars: speech.length,
        };
        self.logger.log('[dsh-voice-live:chat] delegate in ' + latencyMs + 'ms');
        st.captions.push('status', 'voice-chat: delegate in ' + latencyMs + 'ms');
        var ackQueued = st.queue.push(speech, 0, { source: 'ack' });
        if (!ackQueued) releaseThinking(st, null, 'voice-chat-ack-unspoken');
        var task = parsed.task;
        Promise.resolve().then(function () {
          return st.router.execute(task, { verb: 'route_current', text: task });
        }).then(function (r) {
          st.captions.push('status', 'voice-chat: task ' + (r && r.ok ? 'queued for agent' : 'delivery failed'));
        }, function (err) {
          st.captions.push('error', 'voice-chat: task delivery failed');
          self.logger.error('[dsh-voice-live:chat] delegate failed: ' + String(err && err.message || err));
        });
        return { ok: true, action: 'delegate', latencyMs: latencyMs };
      }
      speech = sanitizeSpeech(parsed.text);
      if (!speech) return fail('empty_reply');
      if (st.pendingTurns && typeof st.pendingTurns.markDelivered === 'function') st.pendingTurns.markDelivered();
      self.pending = null;
      st.chatProgress = null;
      self.remember('user', text);
      self.remember('assistant', speech);
      recordCallEntry(st, 'assistant', speech, 'voice');
      st.chatDiag = {
        ts: Date.now(), kind: 'answer', latencyMs: latencyMs,
        provider: model.provider, model: model.model || null, chars: speech.length,
      };
      self.logger.log('[dsh-voice-live:chat] answer in ' + latencyMs + 'ms');
      st.captions.push('status', 'voice-chat: answer in ' + latencyMs + 'ms');
      var queued = st.queue.push(speech, 0, { source: 'chat' });
      if (!queued) releaseThinking(st, null, 'voice-chat-unspoken');
      return { ok: true, action: 'answer', latencyMs: latencyMs };
    }).catch(function (err) {
      return fail('internal_error', err);
    });
  }

  var hasSessionQuery = !!(st && st.svc && st.svc.sessionQuery && typeof st.svc.sessionQuery.readSession === 'function');
  if (!wantsSessionContext || !hasSessionQuery || !resolveContextSessionId(st)) {
    return runWithSystem();
  }
  return this.loadSessionContext(text).then(runWithSystem, runWithSystem);
};

VoiceChat.prototype.summarizeForSpeech = function (rawText) {
  var st = this.state;
  var text = isNonEmptyString(rawText) ? String(rawText).trim() : '';
  if (!text) return Promise.resolve('');
  if (!needsSpeechSummary(text)) return Promise.resolve(sanitizeSpeech(text));
  var model = currentModel(st.svc);
  var llm = st.svc.llm;
  if (!llm || !model.provider || typeof llm.stream !== 'function') {
    return Promise.resolve(compactSpeechFallback(text));
  }
  var persona = buildVoicePersonaInstruction(st);
  var system = persona ? (VOICE_SUMMARY_SYSTEM + '\n\n' + persona) : VOICE_SUMMARY_SYSTEM;
  var clipped = text.length > 6000 ? text.slice(0, 6000) : text;
  var options = {
    provider: model.provider,
    model: model.model,
    purpose: 'voice-summary',
    reasoningEffort: ROUTER_REASONING_EFFORT,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Кратко подведи итог для озвучивания:\n\n' + clipped }] }],
    system: system,
    temperature: 0.3,
    maxTokens: 200,
  };
  var call = Promise.resolve().then(function () {
    return collectStream(llm.stream(options));
  }).then(function (raw) {
    return { kind: 'ok', raw: raw };
  }, function () {
    return { kind: 'error' };
  });
  var deadline = this.ctx.timeout(8000).then(function () { return { kind: 'timeout' }; });
  return Promise.race([call, deadline]).then(function (res) {
    if (!res || res.kind !== 'ok' || !isNonEmptyString(res.raw)) {
      return compactSpeechFallback(text);
    }
    var cleaned = String(res.raw)
      .replace(/^```[\w]*\s*/, '')
      .replace(/```$/, '')
      .replace(/^["«„']+|["»“']+$/g, '')
      .trim();
    var spoken = sanitizeSpeech(cleaned);
    if (!spoken) return compactSpeechFallback(text);
    return spoken.length > 420 ? compactSpeechFallback(spoken) : spoken;
  }).catch(function () {
    return compactSpeechFallback(text);
  });
};

VoiceChat.prototype.idleCheckIn = function (fallbackText) {
  var st = this.state;
  var fallback = isNonEmptyString(fallbackText)
    ? String(fallbackText).trim()
    : 'Вы ещё здесь? Если не будет новых команд, я отключусь через пару минут.';
  var model = currentModel(st.svc);
  var llm = st.svc.llm;
  if (!llm || !model.provider || typeof llm.stream !== 'function') {
    return Promise.resolve(fallback);
  }
  var lang = st && st.voice && typeof st.voice.language === 'string'
    ? st.voice.language.trim().toLowerCase().split('-')[0]
    : 'ru';
  var persona = buildVoicePersonaInstruction(st);
  var system = (lang === 'en'
    ? 'You are a live voice assistant. The user has been silent for 5 minutes. Say ONE short, warm sentence asking if they are still there and noting that you will disconnect automatically in a couple of minutes if there are no new commands. Plain text only, no quotes, no markdown.'
    : 'Ты голосовой ассистент в живом звонке. Пользователь молчит уже 5 минут. Скажи ОДНУ короткую, тёплую и естественную фразу: спроси, здесь ли он, и предупреди, что если не будет новых команд, ты отключишься через пару минут. Верни только текст для озвучивания, без JSON, без кавычек и без markdown.');
  if (persona) system += ' ' + persona;
  var options = {
    provider: model.provider,
    model: model.model,
    purpose: 'voice-idle-checkin',
    reasoningEffort: ROUTER_REASONING_EFFORT,
    messages: [{ role: 'user', content: [{ type: 'text', text: lang === 'en' ? '5 minutes of silence. Give a brief disconnect warning.' : 'Прошло 5 минут тишины. Коротко предупреди об отключении.' }] }],
    system: system,
    temperature: 0.4,
    maxTokens: 120,
  };
  var call = Promise.resolve().then(function () {
    return collectStream(llm.stream(options));
  }).then(function (raw) {
    return { kind: 'ok', raw: raw };
  }, function () {
    return { kind: 'error' };
  });
  var deadline = this.ctx.timeout(5000).then(function () { return { kind: 'timeout' }; });
  return Promise.race([call, deadline]).then(function (res) {
    if (!res || res.kind !== 'ok' || !isNonEmptyString(res.raw)) return fallback;
    var cleaned = String(res.raw)
      .replace(/^```[\w]*\s*/, '')
      .replace(/```$/, '')
      .replace(/^["«„']+|["»“']+$/g, '')
      .trim();
    var spoken = sanitizeSpeech(cleaned, 240);
    return spoken || fallback;
  }).catch(function () {
    return fallback;
  });
};

module.exports = {
  VOICE_CHAT_SYSTEM: VOICE_CHAT_SYSTEM,
  VOICE_SUMMARY_SYSTEM: VOICE_SUMMARY_SYSTEM,
  VoiceChat: VoiceChat,
};
