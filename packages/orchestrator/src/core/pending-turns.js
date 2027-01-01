'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { isNonEmptyString } = require('../../../shared/text-utils.js');
var { currentModel } = require('../utils.js');

var DAILY_QUOTA_RE = /per[ _-]?day|daily[ _-]?limit|daily[ _-]?quota|insufficient[ _-]?(?:quota|balance|credit|funds?)|billing|payment[ _-]?required|credits?[ _-]?depleted|exhausted.*day|дневн[а-яё]*\s+лимит|закончил(?:ись|ся)\s+(?:кредит|баланс|квот)/i;
var RATE_LIMIT_RE = /\b429\b|\b502\b|\b503\b|\b504\b|\b529\b|resource[ _-]?exhausted|rate[ _-]?limit|too many requests|quota|per[ _-]?minute|\brpm\b|\btpm\b|high demand|overloaded|temporarily unavailable|try again later|retry[ _-]?after|limit[ _-]?reached|usage[ _-]?limit|cool(?:ing)?[ _-]?down|throttl|all accounts|no available|fetch failed|econnreset|лимит|подожд|квот|перегруж|недоступ/i;
var TIMEOUT_RE = /timeout|timed out|etimedout|deadline[ _-]?exceeded|request aborted/i;
var AUTH_RE = /\b401\b|\b403\b|unauthenticated|invalid[ _-]?api[ _-]?key|permission[ _-]?denied/i;

function errorTextOf(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  var parts = [];
  function pushObj(obj, depth) {
    if (!obj || depth > 2) return;
    if (typeof obj === 'string') { parts.push(obj); return; }
    if (typeof obj !== 'object') return;
    if (typeof obj.status === 'number' || typeof obj.status === 'string') parts.push(String(obj.status));
    if (typeof obj.statusCode === 'number' || typeof obj.statusCode === 'string') parts.push(String(obj.statusCode));
    if (typeof obj.code === 'number' || typeof obj.code === 'string') parts.push(String(obj.code));
    if (typeof obj.message === 'string') parts.push(obj.message);
    if (obj.error) pushObj(obj.error, depth + 1);
    if (obj.cause) pushObj(obj.cause, depth + 1);
    if (obj.data) pushObj(obj.data, depth + 1);
    if (obj.response && typeof obj.response === 'object') pushObj(obj.response, depth + 1);
  }
  pushObj(err, 0);
  return parts.join(' ').trim();
}

function parseRetryAfterMs(err, rawText) {
  var rawVal = null;
  if (err && typeof err === 'object') {
    if (err.retryAfter !== undefined && err.retryAfter !== null) rawVal = err.retryAfter;
    else if (err.retryAfterMs !== undefined && err.retryAfterMs !== null) {
      var nMs = Number(err.retryAfterMs);
      if (isFinite(nMs) && nMs > 0) return Math.min(TIMING.MODEL_RETRY_MAX_DELAY_MS, Math.max(3000, Math.round(nMs)));
    } else if (err.headers) {
      if (typeof err.headers.get === 'function') rawVal = err.headers.get('retry-after');
      else if (err.headers['retry-after'] !== undefined) rawVal = err.headers['retry-after'];
      else if (err.headers['Retry-After'] !== undefined) rawVal = err.headers['Retry-After'];
    }
  }
  if (rawVal !== null && rawVal !== '') {
    var sec = Number(rawVal);
    if (isFinite(sec) && sec > 0) {
      return Math.min(TIMING.MODEL_RETRY_MAX_DELAY_MS, Math.max(3000, Math.round(sec * 1000)));
    }
  }
  var text = String(rawText || '');
  var m = text.match(/retry[ _-]?(?:after|in)\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?|m|min|minutes?)?/i);
  if (m) {
    var num = parseFloat(m[1]);
    var unit = (m[2] || 's').toLowerCase();
    if (isFinite(num) && num > 0) {
      var mult = unit.indexOf('ms') === 0 ? 1 : (unit.indexOf('m') === 0 ? 60000 : 1000);
      return Math.min(TIMING.MODEL_RETRY_MAX_DELAY_MS, Math.max(3000, Math.round(num * mult)));
    }
  }
  return null;
}

function classifyModelPause(reason, err) {
  var r = String(reason || '').trim().toLowerCase();
  var text = errorTextOf(err);
  var combined = (r + ' ' + text).trim();
  if (!combined) return null;
  if (AUTH_RE.test(combined)) return null;
  if (r === 'empty_reply' || r === 'model_unavailable') return null;

  var retryAfterMs = parseRetryAfterMs(err, combined);
  if (DAILY_QUOTA_RE.test(combined)) {
    return { kind: 'quota_daily', retryAfterMs: null, detail: text.slice(0, 220) || 'daily quota reached' };
  }
  if (RATE_LIMIT_RE.test(combined)) {
    return { kind: 'rate_limit', retryAfterMs: retryAfterMs, detail: text.slice(0, 220) || 'rate limited' };
  }
  if (r === 'timeout' || TIMEOUT_RE.test(combined)) {
    return { kind: 'timeout', retryAfterMs: retryAfterMs, detail: text.slice(0, 220) || 'request timed out' };
  }
  return null;
}

function speakerForms(state) {
  var gender = state && state.voice && state.voice.ttsGenderFilter;
  var lang = state && state.voice && typeof state.voice.language === 'string'
    ? state.voice.language.trim().toLowerCase().split('-')[0]
    : 'ru';
  if (lang === 'en') {
    return {
      lang: 'en',
      savedRate: function () {
        return 'The working model hit a temporary limit, so voice input is paused and I am not accepting new voice commands for now. Your last message is saved. You can switch models at the bottom of the chat to continue, or wait while I check quietly in the background.';
      },
      savedTimeout: function () {
        return 'The working model is taking too long, so voice input is paused and I am not accepting new voice commands for now. Your last message is saved. You can switch models at the bottom of the chat to continue, or wait while I check quietly in the background.';
      },
      savedModelError: function () {
        return 'The working model is unavailable, so voice input is paused and I am not accepting new voice commands for now. Your last message is saved. You can switch models at the bottom of the chat to continue, or wait while I check quietly in the background.';
      },
      added: 'Added to your saved message.',
      exhausted: 'The working model reached its daily limit, so voice input is paused. Your message is saved — select another model at the bottom of the chat to continue.',
      modelUnavailable: 'No working chat model is available, so voice input is paused. Your message is saved — select a model at the bottom of the chat to continue.',
    };
  }
  var male = gender === 'male';
  return {
    lang: 'ru',
    savedRate: function () {
      return 'Рабочая модель недоступна из-за лимита, поэтому я больше не принимаю голосовые команды. Ваше сообщение сохранено. Можно выбрать другую модель внизу чата, чтобы продолжить, либо просто подождать — я буду тихо проверять текущую модель в фоне.';
    },
    savedTimeout: function () {
      return 'Рабочая модель отвечает слишком долго, поэтому я больше не принимаю голосовые команды. Ваше сообщение сохранено. Можно выбрать другую модель внизу чата, чтобы продолжить, либо просто подождать — я буду тихо проверять текущую модель в фоне.';
    },
    savedModelError: function () {
      return 'Рабочая модель сейчас недоступна, поэтому я больше не принимаю голосовые команды. Ваше сообщение сохранено. Можно выбрать другую модель внизу чата, чтобы продолжить, либо просто подождать — я буду тихо проверять текущую модель в фоне.';
    },
    added: (male ? 'Добавил' : 'Добавила') + ' к сохранённому сообщению.',
    exhausted: 'У рабочей модели закончился дневной лимит, поэтому голосовые команды приостановлены. Сообщение сохранено — выберите другую модель внизу чата, чтобы продолжить.',
    modelUnavailable: 'Рабочая модель чата не выбрана или недоступна, поэтому голосовые команды приостановлены. Сообщение сохранено — выберите модель внизу чата, чтобы продолжить.',
  };
}

function buildAgentResumePrompt(item, lang) {
  var ac = (item && item.agentContext && typeof item.agentContext === 'object') ? item.agentContext : null;
  var step = (ac && typeof ac.step === 'number' && ac.step > 0) ? ac.step : 0;
  var tool = (ac && typeof ac.tool === 'string' && ac.tool) ? ac.tool : '';
  var orig = (ac && typeof ac.originalText === 'string' && ac.originalText.trim())
    ? ac.originalText.trim()
    : (item && typeof item.text === 'string' ? item.text.trim() : '');
  var isEn = String(lang || 'ru').trim().toLowerCase().indexOf('en') === 0;
  var whereParts = [];
  if (step > 0) whereParts.push((isEn ? 'step ' : 'шаг ') + step);
  if (tool) whereParts.push((isEn ? 'tool ' : 'инструмент ') + tool);
  var where = whereParts.length ? (' (' + whereParts.join(', ') + ')') : '';
  if (isEn) {
    return 'The model is available again. Continue the interrupted task from where it stopped' + where +
      ' without restarting or losing completed progress.' + (orig ? (' Original request: ' + orig) : '');
  }
  return 'Модель снова доступна. Продолжи выполнение прерванной задачи с места обрыва' + where +
    ', не начиная её заново и сохраняя уже выполненный прогресс.' + (orig ? (' Исходный запрос: ' + orig) : '');
}

function PendingTurns(state, ctx, logger) {
  this.state = state;
  this.ctx = ctx;
  this.logger = logger || console;
  this.items = [];
  this.timer = null;
  this.graceTimer = null;
  this.seq = 0;
  this.probeGen = 0;
  this.graceGen = 0;
  this.announcedCycle = false;
  this.announcedPassive = false;
  this.lastAnnouncedAt = 0;
  this.activeRetry = false;
}

PendingTurns.prototype._clearProbeTimer = function () {
  this.probeGen += 1;
  if (this.timer) {
    try { clearTimeout(this.timer); } catch (_) { /* ignore */ }
    this.timer = null;
  }
};

PendingTurns.prototype._clearGraceTimer = function () {
  this.graceGen += 1;
  if (this.graceTimer) {
    try { clearTimeout(this.graceTimer); } catch (_) { /* ignore */ }
    this.graceTimer = null;
  }
};

PendingTurns.prototype._clearTimer = function () {
  this._clearProbeTimer();
  this._clearGraceTimer();
};

PendingTurns.prototype._scheduleProbeTimer = function (delayMs) {
  this._clearProbeTimer();
  var self = this;
  var myGen = this.probeGen;
  this.timer = setTimeout(function () {
    if (myGen !== self.probeGen) return;
    self.timer = null;
    if (!self.state.liveMode) return;
    self.probeSilently();
  }, delayMs);
  if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
};

PendingTurns.prototype._speakPauseNotice = function (kind) {
  var st = this.state;
  if (!st || !st.liveMode || !st.queue || typeof st.queue.push !== 'function') return;
  var forms = speakerForms(st);
  this.announcedCycle = true;
  this.lastAnnouncedAt = Date.now();
  var say = kind === 'timeout'
    ? forms.savedTimeout()
    : (kind === 'model_error' ? forms.savedModelError() : forms.savedRate());
  st.queue.push(say, 1, { source: 'system' });
};

PendingTurns.prototype._escalateFromGrace = function () {
  if (!this.items.length) return null;
  var head = this.items[0];
  if (head.status !== 'reconnecting') return null;
  var st = this.state;
  var now = Date.now();
  this._clearGraceTimer();
  head.graceUntil = 0;

  var backoff = TIMING.MODEL_RETRY_BACKOFF_MS || [15000, 30000, 60000, 120000];
  var delayMs = head.pendingRetryAfterMs || backoff[0];
  delayMs = Math.min(TIMING.MODEL_RETRY_MAX_DELAY_MS, Math.max(3000, delayMs));
  var retryAt = now + delayMs;
  head.status = 'waiting';
  head.retryAt = retryAt;
  for (var wi = 1; wi < this.items.length; wi++) {
    this.items[wi].status = 'waiting';
    this.items[wi].retryAt = retryAt;
  }

  var waitSec = Math.max(1, Math.round(delayMs / 1000));
  st.captions.push('status', 'pending turn waiting ' + waitSec + 's (' + head.kind + ', after reconnect grace)');
  this.logger.log('[dsh-voice-live:pending] reconnect grace elapsed (' + head.kind + '); waiting ' + waitSec + 's');

  if (!this.announcedCycle && (now - this.lastAnnouncedAt > 5 * 60 * 1000)) {
    this._speakPauseNotice(head.kind);
  }
  this._scheduleProbeTimer(delayMs);
  return this.snapshot();
};

PendingTurns.prototype._combinedText = function () {
  var parts = [];
  for (var i = 0; i < this.items.length; i++) {
    if (this.items[i] && isNonEmptyString(this.items[i].text)) parts.push(this.items[i].text);
  }
  var joined = parts.join('\n');
  if (joined.length > TIMING.VOICE_CHAT_MAX_INPUT_CHARS) {
    return joined.slice(0, TIMING.VOICE_CHAT_MAX_INPUT_CHARS);
  }
  return joined;
};

PendingTurns.prototype._currentModelKey = function () {
  var m = currentModel(this.state && this.state.svc);
  if (!m || !m.provider) return '';
  return String(m.provider) + ':' + String(m.model || '');
};

PendingTurns.prototype._pauseListening = function () {
  var st = this.state;
  if (!st) return;
  st.listening = false;
  st.lastPartial = '';
  if (st.conn && !st.conn.closed && st.tunnel && typeof st.tunnel.sendJson === 'function') {
    try { st.tunnel.sendJson({ type: 'listen.stop' }); } catch (_) { /* ignore */ }
  }
  if (st.fsm && st.fsm.phase === 'listening' && typeof st.fsm.transition === 'function') {
    st.fsm.transition('ready', 'model-paused');
  }
};

PendingTurns.prototype.checkModelSwitch = function () {
  if (!this.hasActivePause()) return false;
  var curKey = this._currentModelKey();
  var head = this.items[0];
  if (!curKey || !head.modelKey || curKey === head.modelKey) return false;
  this.logger.log('[dsh-voice-live:pending] chat model switched ' + head.modelKey + ' -> ' + curKey + '; checking new model');
  head.modelKey = curKey;
  head.attempts = 0;
  head.failedProbes = 0;
  head.graceStartedAt = 0;
  head.graceUntil = 0;
  head.pendingRetryAfterMs = null;
  head.status = 'retrying';
  head.retryAt = 0;
  this.announcedCycle = false;
  this.lastAnnouncedAt = 0;
  this._clearTimer();
  this.probeSilently();
  return true;
};

PendingTurns.prototype.hasActivePause = function () {
  if (!this.items.length) return false;
  var head = this.items[0];
  return head.status === 'reconnecting' || head.status === 'waiting' || head.status === 'waiting_passive' || head.status === 'exhausted';
};

PendingTurns.prototype.enqueue = function (text, opts) {
  var s = isNonEmptyString(text) ? String(text).replace(/\s+/g, ' ').trim() : '';
  if (!s) return { ok: false };
  var source = (opts && opts.source) || 'voice';
  var speakAck = !(opts && opts.silent === true);
  var existing = this.items.find(function (it) { return it && it.text === s; });
  if (existing) {
    return { ok: true, appended: false, item: existing, count: this.items.length };
  }
  var item = {
    id: 'pt-' + (++this.seq),
    text: s,
    source: source,
    createdAt: Date.now(),
    attempts: 0,
    status: this.items.length ? this.items[0].status : 'waiting',
    kind: this.items.length ? this.items[0].kind : 'rate_limit',
    retryAt: this.items.length ? this.items[0].retryAt : 0,
    lastError: this.items.length ? this.items[0].lastError : '',
  };
  if (this.items.length >= 10) {
    var last = this.items[this.items.length - 1];
    last.text = (last.text + '\n' + s).slice(0, TIMING.VOICE_CHAT_MAX_INPUT_CHARS);
    item = last;
  } else {
    this.items.push(item);
  }
  if (speakAck && this.state.liveMode && this.state.queue && typeof this.state.queue.push === 'function') {
    this.state.queue.push(speakerForms(this.state).added, 1, { source: 'system' });
  }
  this.state.captions.push('status', 'pending turn queued (' + this.items.length + ')');
  return { ok: true, appended: true, item: item, count: this.items.length };
};

PendingTurns.prototype.schedulePause = function (text, info, opts) {
  var st = this.state;
  var now = Date.now();
  var source = (opts && opts.source) || 'voice';
  var clean = isNonEmptyString(text) ? String(text).replace(/\s+/g, ' ').trim() : '';
  var pause = info || { kind: 'rate_limit', retryAfterMs: null, detail: '' };
  var isSilentProbe = !!(opts && opts.silent === true);
  var graceMs = (opts && typeof opts.graceMs === 'number' && isFinite(opts.graceMs))
    ? Math.max(0, opts.graceMs)
    : (TIMING.MODEL_RECONNECT_GRACE_MS || 0);
  this.activeRetry = false;

  if (!this.items.length && clean) {
    this.items.push({
      id: 'pt-' + (++this.seq),
      taskId: (opts && typeof opts.taskId === 'string') ? opts.taskId : ((opts && opts.agentContext && typeof opts.agentContext.taskId === 'string') ? opts.agentContext.taskId : ''),
      text: clean,
      source: source,
      agentContext: (opts && opts.agentContext && typeof opts.agentContext === 'object') ? Object.assign({}, opts.agentContext) : null,
      createdAt: now,
      attempts: 0,
      status: 'waiting',
      kind: pause.kind,
      retryAt: 0,
      graceStartedAt: 0,
      graceUntil: 0,
      pendingRetryAfterMs: null,
      lastError: pause.detail || '',
      modelKey: this._currentModelKey(),
    });
  } else if (!this.items.length) {
    return null;
  }

  var head = this.items[0];
  if (opts && opts.source === 'agent') head.source = 'agent';
  if (opts && typeof opts.taskId === 'string' && opts.taskId) head.taskId = opts.taskId;
  if (opts && opts.agentContext && typeof opts.agentContext === 'object') {
    head.agentContext = Object.assign({}, head.agentContext || {}, opts.agentContext);
    if (opts.agentContext.taskId) head.taskId = opts.agentContext.taskId;
  }
  if (!head.modelKey) head.modelKey = this._currentModelKey();
  var escalatingFromGrace = head.status === 'reconnecting';
  this._pauseListening();
  head.kind = pause.kind;
  head.lastError = pause.detail || head.lastError || '';

  var forms = speakerForms(st);
  var hardStop = pause.kind === 'quota_daily' || pause.kind === 'model_unavailable';
  var waitedTooLong = (now - head.createdAt) >= TIMING.MODEL_RETRY_PASSIVE_MAX_MS;
  var canSpeakNotice = (!isSilentProbe || escalatingFromGrace) && !this.announcedCycle && (now - this.lastAnnouncedAt > 5 * 60 * 1000);

  if (hardStop || waitedTooLong) {
    this._clearTimer();
    head.graceUntil = 0;
    head.attempts += 1;
    if (isSilentProbe) {
      head.failedProbes = (head.failedProbes || 0) + 1;
      head.lastProbeAt = now;
    }
    head.status = 'exhausted';
    head.retryAt = 0;
    for (var ei = 1; ei < this.items.length; ei++) {
      this.items[ei].status = 'exhausted';
      this.items[ei].retryAt = 0;
    }
    st.captions.push('status', 'pending turn exhausted: ' + pause.kind);
    this.logger.log('[dsh-voice-live:pending] exhausted (' + pause.kind + ') after ' + head.attempts + ' attempt(s)');
    if (canSpeakNotice && st.liveMode && st.queue && typeof st.queue.push === 'function') {
      this.announcedCycle = true;
      this.lastAnnouncedAt = now;
      var exhaustedSay = pause.kind === 'model_unavailable' ? forms.modelUnavailable : forms.exhausted;
      st.queue.push(exhaustedSay, 1, { source: 'system' });
    }
    return this.snapshot();
  }

  // Stay silent inside an active 5-second reconnect grace window and keep retrying quietly.
  if (escalatingFromGrace && head.graceUntil > now) {
    this._clearProbeTimer();
    if (pause.retryAfterMs) head.pendingRetryAfterMs = pause.retryAfterMs;
    var remainingGrace = head.graceUntil - now;
    if (pause.retryAfterMs && pause.retryAfterMs > remainingGrace) {
      head.retryAt = head.graceUntil;
    } else if (remainingGrace >= 1200) {
      var nextRetryMs = Math.min(TIMING.MODEL_RECONNECT_RETRY_MS || 2000, Math.max(800, remainingGrace - 400));
      head.retryAt = now + nextRetryMs;
      this._scheduleProbeTimer(nextRetryMs);
    } else {
      head.retryAt = head.graceUntil;
    }
    for (var gi = 1; gi < this.items.length; gi++) {
      this.items[gi].status = 'reconnecting';
      this.items[gi].retryAt = head.retryAt;
    }
    this.logger.log('[dsh-voice-live:pending] reconnect grace retry failed (' + pause.kind + '), ' + Math.max(1, Math.ceil(remainingGrace / 1000)) + 's left');
    return this.snapshot();
  }

  // Start a fresh 5-second silent reconnect animation before speaking any unavailability alert.
  if (!isSilentProbe && !this.announcedCycle && graceMs > 0 && !head.graceStartedAt && !escalatingFromGrace) {
    this._clearTimer();
    head.attempts += 1;
    head.graceStartedAt = now;
    head.graceUntil = now + graceMs;
    head.pendingRetryAfterMs = pause.retryAfterMs || null;
    head.status = 'reconnecting';
    var skipEarlyProbe = !!(pause.retryAfterMs && pause.retryAfterMs > graceMs);
    var firstRetryMs = skipEarlyProbe
      ? graceMs
      : (pause.retryAfterMs
        ? Math.min(pause.retryAfterMs, Math.max(400, graceMs - 400))
        : Math.min(TIMING.MODEL_RECONNECT_RETRY_MS || 2000, Math.max(400, graceMs - 400)));
    head.retryAt = now + firstRetryMs;
    for (var ri = 1; ri < this.items.length; ri++) {
      this.items[ri].status = 'reconnecting';
      this.items[ri].retryAt = head.retryAt;
    }
    var graceSec = Math.max(1, Math.round(graceMs / 1000));
    st.captions.push('status', 'pending turn reconnecting ' + graceSec + 's (' + pause.kind + ')');
    this.logger.log('[dsh-voice-live:pending] pause ' + pause.kind + ' (reconnecting silently for ' + graceSec + 's)');

    var selfGrace = this;
    var myGraceGen = this.graceGen;
    this.graceTimer = setTimeout(function () {
      if (myGraceGen !== selfGrace.graceGen) return;
      selfGrace.graceTimer = null;
      if (!selfGrace.state.liveMode) return;
      selfGrace._escalateFromGrace();
    }, graceMs);
    if (this.graceTimer && typeof this.graceTimer.unref === 'function') this.graceTimer.unref();

    if (!skipEarlyProbe) {
      this._scheduleProbeTimer(firstRetryMs);
    }
    return this.snapshot();
  }

  this._clearTimer();
  head.graceUntil = 0;
  if (!escalatingFromGrace) head.attempts += 1;
  if (isSilentProbe && !escalatingFromGrace) {
    head.failedProbes = (head.failedProbes || 0) + 1;
    head.lastProbeAt = now;
  }

  var isPassive = head.attempts > TIMING.MODEL_RETRY_MAX_ATTEMPTS;
  var backoff = TIMING.MODEL_RETRY_BACKOFF_MS || [15000, 30000, 60000, 120000];
  var idx = Math.min(backoff.length - 1, Math.max(0, head.attempts - 1));
  var delayMs = isPassive
    ? (pause.retryAfterMs || head.pendingRetryAfterMs || TIMING.MODEL_RETRY_PASSIVE_INTERVAL_MS || 120000)
    : (pause.retryAfterMs || head.pendingRetryAfterMs || backoff[idx]);
  delayMs = Math.min(TIMING.MODEL_RETRY_MAX_DELAY_MS, Math.max(3000, delayMs));
  var retryAt = now + delayMs;
  var nextStatus = isPassive ? 'waiting_passive' : 'waiting';
  head.status = nextStatus;
  head.retryAt = retryAt;
  for (var wi = 1; wi < this.items.length; wi++) {
    this.items[wi].status = nextStatus;
    this.items[wi].retryAt = retryAt;
  }

  var waitSec = Math.max(1, Math.round(delayMs / 1000));
  if (!isSilentProbe || escalatingFromGrace) {
    st.captions.push('status', 'pending turn ' + nextStatus + ' ' + waitSec + 's (' + pause.kind + ', attempt ' + head.attempts + ')');
  }
  this.logger.log('[dsh-voice-live:pending] pause ' + pause.kind + ' (' + nextStatus + ') next silent check in ' + waitSec + 's (attempt ' + head.attempts + ', failedProbes=' + (head.failedProbes || 0) + ')');

  // Announce ONLY ONCE per pause cycle — never repeat voice alerts on background probes or quick retries.
  if (canSpeakNotice) {
    this._speakPauseNotice(pause.kind);
  }

  this._scheduleProbeTimer(delayMs);
  return this.snapshot();
};

PendingTurns.prototype._findTrackedTask = function (item) {
  var st = this.state;
  if (!item || !st || !st.taskTracker || !st.taskTracker.tasks) return null;
  var taskId = item.taskId || (item.agentContext && item.agentContext.taskId) || '';
  if (taskId) return st.taskTracker.tasks.get(taskId) || null;
  return null;
};

PendingTurns.prototype._isTaskCanceled = function (task) {
  if (!task) return false;
  return !!(
    task.stopRequested ||
    task.status === 'stopped' ||
    task.status === 'aborted_before_send' ||
    task.status === 'already_completed'
  );
};

PendingTurns.prototype.resumeAgentTask = function () {
  var st = this.state;
  if (!this.items.length) return Promise.resolve({ ok: false, code: 'no_pending' });
  var head = this.items[0];
  var tracked = this._findTrackedTask(head);
  if (this._isTaskCanceled(tracked)) {
    this.items.shift();
    if (!this.items.length) this._clearTimer();
    return Promise.resolve({ ok: false, code: 'task_canceled' });
  }
  var ac = head.agentContext;
  if (!ac || !isNonEmptyString(ac.sessionId) || !st.threads || typeof st.threads.message !== 'function') {
    return Promise.resolve({ ok: false, code: 'no_agent_context' });
  }
  var lang = st.voice && typeof st.voice.language === 'string' ? st.voice.language : 'ru';
  var resumePrompt = buildAgentResumePrompt(head, lang);
  this.activeRetry = true;
  st.agentProgress = {
    sessionId: ac.sessionId,
    step: typeof ac.step === 'number' ? ac.step : 0,
    tool: typeof ac.tool === 'string' ? ac.tool : '',
    text: (String(lang).trim().toLowerCase().indexOf('en') === 0 ? 'Resuming task…' : 'Продолжаю задачу с места обрыва…'),
    busy: true,
    paused: false,
    updatedAt: Date.now(),
  };
  st.captions.push('status', 'resuming paused agent task on ' + ac.sessionId);
  this.logger.log('[dsh-voice-live:pending] resuming agent task ' + ac.sessionId + ' (step=' + (ac.step || 0) + ', tool=' + (ac.tool || '') + ')');
  return Promise.resolve().then(function () {
    return st.threads.message(ac.sessionId, resumePrompt, tracked ? { task: tracked } : undefined);
  }).catch(function () {
    return { ok: false, code: 'resume_error' };
  });
};

PendingTurns.prototype.probeSilently = function () {
  var st = this.state;
  if (!this.items.length) return Promise.resolve({ ok: false, code: 'no_pending' });
  var head = this.items[0];
  if (head.source === 'agent' && head.agentContext && isNonEmptyString(head.agentContext.sessionId) && st.threads && typeof st.threads.message === 'function') {
    return this.resumeAgentTask();
  }
  var text = this._combinedText();
  if (!text) {
    this.clear('empty');
    return Promise.resolve({ ok: false, code: 'empty' });
  }
  if (st.voiceChat && typeof st.voiceChat.respond === 'function') {
    return Promise.resolve().then(function () {
      return st.voiceChat.respond(text, { silent: true });
    }).catch(function () {
      return { ok: false, code: 'probe_error' };
    });
  }
  return Promise.resolve({ ok: false, code: 'no_voice_chat' });
};

PendingTurns.prototype.retryNow = function () {
  var st = this.state;
  if (!this.items.length) return Promise.resolve({ ok: false, code: 'no_pending' });
  var head = this.items[0];
  if (head.source === 'agent' && head.agentContext && isNonEmptyString(head.agentContext.sessionId) && st.threads && typeof st.threads.message === 'function') {
    var tracked = this._findTrackedTask(head);
    if (this._isTaskCanceled(tracked)) {
      this.items.shift();
      if (!this.items.length) this._clearTimer();
      return Promise.resolve({ ok: false, code: 'task_canceled' });
    }
    this._clearTimer();
    for (var ri = 0; ri < this.items.length; ri++) {
      this.items[ri].status = 'retrying';
      this.items[ri].retryAt = 0;
    }
    st.lastError = '';
    if (st.fsm && typeof st.fsm.transition === 'function') st.fsm.transition('thinking', 'pending-agent-resume');
    return this.resumeAgentTask();
  }
  if (!st.router || typeof st.router.route !== 'function') return Promise.resolve({ ok: false, code: 'no_router' });
  this._clearTimer();
  var text = this._combinedText();
  if (!text) {
    this.clear('empty');
    return Promise.resolve({ ok: false, code: 'empty' });
  }
  this.activeRetry = true;
  for (var i = 0; i < this.items.length; i++) {
    this.items[i].status = 'retrying';
    this.items[i].retryAt = 0;
  }
  st.lastUserTurnText = text;
  st.lastPartial = '';
  st.lastError = '';
  if (st.fsm && typeof st.fsm.transition === 'function') st.fsm.transition('thinking', 'pending-retry');
  st.captions.push('status', 'pending turn retrying (' + this.items.length + ')');
  var self = this;
  return Promise.resolve().then(function () {
    return st.router.route(text);
  }).catch(function (err) {
    self.logger.error('[dsh-voice-live:pending] retry failed: ' + String(err && err.message || err));
    return { ok: false, code: 'retry_error' };
  });
};

PendingTurns.prototype.markDelivered = function () {
  if (!this.items.length) return;
  this._clearTimer();
  this.items.length = 0;
  this.announcedCycle = false;
  this.announcedPassive = false;
  this.lastAnnouncedAt = 0;
  this.activeRetry = false;
  this.state.captions.push('status', 'pending turn delivered');
};

PendingTurns.prototype.takeText = function () {
  var text = this._combinedText();
  this.clear('taken');
  return text;
};

PendingTurns.prototype.dismiss = function () {
  this.clear('dismissed');
};

PendingTurns.prototype.clear = function (reason) {
  this._clearTimer();
  if (this.items.length && reason) {
    this.state.captions.push('status', 'pending turn cleared (' + reason + ')');
  }
  this.items.length = 0;
  this.announcedCycle = false;
  this.announcedPassive = false;
  this.activeRetry = false;
  if (this.state.agentProgress && this.state.agentProgress.paused) {
    this.state.agentProgress = null;
  }
};

PendingTurns.prototype.snapshot = function () {
  if (!this.items.length) return null;
  var head = this.items[0];
  var combined = this._combinedText();
  var remainingSec = head.retryAt > 0 ? Math.max(0, Math.ceil((head.retryAt - Date.now()) / 1000)) : 0;
  return {
    id: head.id,
    source: head.source || 'voice',
    agentContext: head.agentContext ? Object.assign({}, head.agentContext) : null,
    status: head.status,
    kind: head.kind,
    count: this.items.length,
    preview: combined.length > 140 ? combined.slice(0, 140).trim() + '…' : combined,
    text: combined,
    attempts: head.attempts,
    failedProbes: head.failedProbes || 0,
    lastProbeAt: head.lastProbeAt || 0,
    maxAttempts: TIMING.MODEL_RETRY_MAX_ATTEMPTS,
    graceUntil: head.graceUntil || 0,
    retryAt: head.retryAt || 0,
    remainingSec: remainingSec,
    lastError: head.lastError || '',
  };
};

module.exports = {
  classifyModelPause: classifyModelPause,
  parseRetryAfterMs: parseRetryAfterMs,
  buildAgentResumePrompt: buildAgentResumePrompt,
  PendingTurns: PendingTurns,
};
