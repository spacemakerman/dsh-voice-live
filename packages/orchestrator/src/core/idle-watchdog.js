'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { isNonEmptyString, buildVoicePersonaInstruction } = require('../../../shared/text-utils.js');
var { recordCallEntry, finalizeCallSession } = require('../calls/call-store.js');
var { sendBrowserEvent } = require('../tunnel/framing.js');

function langBase(state) {
  var lang = state && state.voice && typeof state.voice.language === 'string'
    ? state.voice.language.trim().toLowerCase().split('-')[0]
    : 'ru';
  return lang || 'ru';
}

function defaultIdleWarnText(state) {
  if (langBase(state) === 'en') {
    return 'Are you still there? If I do not hear from you, I will disconnect in a couple of minutes.';
  }
  return 'Вы ещё здесь? Если не будет новых команд, я отключусь через пару минут.';
}

function defaultIdleDropText(state) {
  if (langBase(state) === 'en') {
    return 'Voice call ended automatically due to inactivity.';
  }
  return 'Связь автоматически завершена из-за отсутствия активности.';
}

function buildIdleCheckInPrompt(state) {
  var lang = langBase(state);
  var persona = buildVoicePersonaInstruction(state);
  var base = lang === 'en'
    ? 'You are a live voice assistant. The user has been silent for 10 minutes. Say ONE short, warm, natural sentence asking if they are still there and letting them know you will disconnect automatically in a couple of minutes if there are no new commands. Plain text only, no markdown, no quotes.'
    : 'Ты голосовой ассистент в живом звонке. Пользователь молчит уже 10 минут. Скажи ОДНУ короткую, тёплую и естественную фразу: спроси, здесь ли он, и предупреди, что если не будет новых команд, ты отключишься через пару минут. Верни только текст для озвучивания, без JSON, без кавычек и без markdown.';
  return persona ? (base + ' ' + persona) : base;
}

function IdleWatchdog(state, ctx, logger, opts) {
  var o = opts || {};
  this.state = state;
  this.ctx = ctx;
  this.logger = logger || console;
  this.warnMs = (typeof o.warnMs === 'number' && o.warnMs > 0) ? o.warnMs : TIMING.IDLE_WARN_MS;
  this.dropMs = (typeof o.dropMs === 'number' && o.dropMs > 0) ? o.dropMs : TIMING.IDLE_DROP_MS;
  this.tickMs = (typeof o.tickMs === 'number' && o.tickMs > 0) ? o.tickMs : 1000;
  this.nowFn = typeof o.nowFn === 'function' ? o.nowFn : function () { return Date.now(); };
  this.setIntervalFn = typeof o.setIntervalFn === 'function' ? o.setIntervalFn : setInterval;
  this.clearIntervalFn = typeof o.clearIntervalFn === 'function' ? o.clearIntervalFn : clearInterval;
  this.timer = null;
  this.active = false;
  this.lastActivityAt = 0;
  this.warnedAt = 0;
  this.warnInFlight = false;
  this.gen = 0;
}

IdleWatchdog.prototype._clearTimer = function () {
  if (this.timer) {
    try { this.clearIntervalFn(this.timer); } catch (_) { /* ignore */ }
    this.timer = null;
  }
};

IdleWatchdog.prototype.start = function () {
  var now = this.nowFn();
  this.gen += 1;
  this.active = true;
  this.lastActivityAt = now;
  this.warnedAt = 0;
  this.warnInFlight = false;
  if (this.state) {
    this.state.idleWarning = null;
    this.state.lastIdleNotice = '';
  }
  this._clearTimer();
  var self = this;
  this.timer = this.setIntervalFn(function () {
    self.tick();
  }, this.tickMs);
  if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
};

IdleWatchdog.prototype.stop = function () {
  this.gen += 1;
  this.active = false;
  this.lastActivityAt = 0;
  this.warnedAt = 0;
  this.warnInFlight = false;
  this._clearTimer();
  if (this.state) {
    this.state.idleWarning = null;
  }
};

IdleWatchdog.prototype.touchActivity = function () {
  if (!this.active) return;
  this.gen += 1;
  this.lastActivityAt = this.nowFn();
  this.warnedAt = 0;
  this.warnInFlight = false;
  if (this.state) {
    this.state.idleWarning = null;
    if (this.state.lastIdleNotice) this.state.lastIdleNotice = '';
  }
};

IdleWatchdog.prototype._deliverWarning = function (text, warnedAt) {
  var st = this.state;
  if (!st || !st.liveMode) return;
  var msg = isNonEmptyString(text) ? text.trim() : defaultIdleWarnText(st);
  st.idleWarning = { text: msg, warnedAt: warnedAt, dropAt: warnedAt + this.dropMs };
  st.lastIdleNotice = msg;
  recordCallEntry(st, 'assistant', msg, 'idle-warn');
  if (st.captions) st.captions.push('status', msg);
  this.logger.log('[dsh-voice-live:idle] warning sent: ' + msg);
  sendBrowserEvent(st, { type: 'call.idle.warning', text: msg, warnedAt: warnedAt, dropInMs: this.dropMs });
  if (st.queue && typeof st.queue.push === 'function') {
    st.queue.push(msg, 1, { source: 'system' });
  }
};

IdleWatchdog.prototype._triggerWarning = function (now) {
  var self = this;
  var st = this.state;
  this.warnedAt = now;
  this.warnInFlight = true;
  var myGen = ++this.gen;
  var fallback = defaultIdleWarnText(st);
  var paused = !!(st.pendingTurns && typeof st.pendingTurns.hasActivePause === 'function' && st.pendingTurns.hasActivePause());
  var canAskAgent = !paused && st.voiceChat && typeof st.voiceChat.idleCheckIn === 'function' && (!st.voice || st.voice.fastChat !== false);

  if (!canAskAgent) {
    this.warnInFlight = false;
    this._deliverWarning(fallback, now);
    return Promise.resolve(fallback);
  }

  return Promise.resolve().then(function () {
    return st.voiceChat.idleCheckIn(fallback);
  }).then(function (reply) {
    if (!self.active || !st.liveMode || self.gen !== myGen) return '';
    self.warnInFlight = false;
    var text = isNonEmptyString(reply) ? reply.trim() : fallback;
    self._deliverWarning(text, now);
    return text;
  }, function () {
    if (!self.active || !st.liveMode || self.gen !== myGen) return '';
    self.warnInFlight = false;
    self._deliverWarning(fallback, now);
    return fallback;
  });
};

IdleWatchdog.prototype._triggerDrop = function () {
  var st = this.state;
  this.stop();
  if (!st || !st.liveMode) return '';
  var dropText = defaultIdleDropText(st);
  this.logger.log('[dsh-voice-live:idle] disconnecting call due to inactivity');
  st.callGen = (st.callGen || 0) + 1;
  if (st.voiceChat && typeof st.voiceChat.cancel === 'function') st.voiceChat.cancel('idle-timeout');
  if (st.pendingTurns && typeof st.pendingTurns.clear === 'function') st.pendingTurns.clear('idle-timeout');
  st.pendingGoodbye = false;
  st.goodbyeGen = (st.goodbyeGen || 0) + 1;
  st.liveMode = false;
  st.listening = false;
  st.lastPartial = '';
  st.lastIdleNotice = dropText;
  st.idleWarning = null;
  recordCallEntry(st, 'assistant', dropText, 'idle-drop');
  if (st.captions) st.captions.push('status', dropText);
  sendBrowserEvent(st, { type: 'call.ended', reason: 'idle', message: dropText });
  finalizeCallSession(st, this.ctx, 'idle', this.logger);
  if (st.conn && !st.conn.closed) {
    if (st.tunnel && typeof st.tunnel.sendJson === 'function') {
      st.tunnel.sendJson({ type: 'listen.stop' });
    }
    if (st.queue && typeof st.queue.cancelAll === 'function') st.queue.cancelAll();
    if (st.fsm && typeof st.fsm.transition === 'function') st.fsm.transition('ready', 'idle-timeout');
  } else if (st.queue) {
    if (Array.isArray(st.queue.pending)) st.queue.pending.length = 0;
    st.queue.active = null;
    if (st.fsm && typeof st.fsm.transition === 'function') st.fsm.transition('disconnected', 'idle-timeout');
  }
  return dropText;
};

IdleWatchdog.prototype.tick = function () {
  var st = this.state;
  if (!this.active) return;
  if (!st || !st.liveMode) {
    this.stop();
    return;
  }
  var now = this.nowFn();
  if (!this.warnedAt && now - this.lastActivityAt >= this.warnMs) {
    this._triggerWarning(now);
    return;
  }
  if (this.warnedAt && now - this.warnedAt >= this.dropMs) {
    this._triggerDrop();
  }
};

module.exports = {
  defaultIdleWarnText: defaultIdleWarnText,
  defaultIdleDropText: defaultIdleDropText,
  buildIdleCheckInPrompt: buildIdleCheckInPrompt,
  IdleWatchdog: IdleWatchdog,
};
