'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { clampInt, isNonEmptyString } = require('../../../shared/text-utils.js');

function taskLeadIn(state) {
  var lang = (state && state.voice && typeof state.voice.language === 'string')
    ? state.voice.language.trim().toLowerCase().split('-')[0]
    : 'ru';
  if (lang === 'en') return 'By the way, the task is finished — here is the summary. ';
  return 'Кстати, задача уже выполнена — сейчас расскажу. ';
}

function normalizeQueueKey(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function SpeakQueue(state, opts) {
  this.state = state;
  this.pending = [];
  this.active = null;
  this.seq = 0;
  this.lastPeerAck = null;
  this.taskGapMs = (opts && typeof opts.taskGapMs === 'number' && opts.taskGapMs > 0) ? Math.floor(opts.taskGapMs) : 0;
  this.taskCooldownUntil = 0;
  this.deferTimer = null;
  this.recentSpoken = [];
}

var DUPLICATE_SPEECH_MS = 3500;

SpeakQueue.prototype.isDuplicateRecent = function (text, now) {
  var key = normalizeQueueKey(text);
  if (!key) return false;
  if (this.active && normalizeQueueKey(this.active.rawText || this.active.text) === key) return true;
  for (var i = 0; i < this.pending.length; i++) {
    if (normalizeQueueKey(this.pending[i].rawText || this.pending[i].text) === key) return true;
  }
  this.recentSpoken = this.recentSpoken.filter(function (e) { return (now - e.ts) < DUPLICATE_SPEECH_MS; });
  for (var j = 0; j < this.recentSpoken.length; j++) {
    if (this.recentSpoken[j].key === key) return true;
  }
  return false;
};

SpeakQueue.prototype._clearDeferTimer = function () {
  if (this.deferTimer) {
    try { clearTimeout(this.deferTimer); } catch (_) { /* ignore */ }
    this.deferTimer = null;
  }
};

SpeakQueue.prototype._schedulePump = function (delayMs) {
  if (this.deferTimer) return;
  var self = this;
  this.deferTimer = setTimeout(function () {
    self.deferTimer = null;
    self.pump();
  }, Math.max(50, Math.round(delayMs || 100)));
  if (this.deferTimer && typeof this.deferTimer.unref === 'function') this.deferTimer.unref();
};

SpeakQueue.prototype.count = function () {
  return this.pending.length + (this.active ? 1 : 0);
};

SpeakQueue.prototype.isUserSpeaking = function () {
  var st = this.state;
  return !!(st && typeof st.lastPartial === 'string' && st.lastPartial.trim().length > 0);
};

SpeakQueue.prototype.isDialogActive = function () {
  var st = this.state;
  if (this.active && (this.active.source === 'chat' || this.active.source === 'ack')) return true;
  if (st && st.voiceChat && st.voiceChat.pending) return true;
  if (this.isUserSpeaking()) return true;
  return false;
};

SpeakQueue.prototype.hasDuplicateTask = function (taskId, text) {
  var key = normalizeQueueKey(text);
  if (!key) return false;
  function matches(entry) {
    if (!entry || entry.source !== 'task') return false;
    if (taskId && entry.taskId && entry.taskId !== taskId) return false;
    return normalizeQueueKey(entry.rawText || entry.text) === key;
  }
  if (matches(this.active)) return true;
  for (var i = 0; i < this.pending.length; i++) {
    if (matches(this.pending[i])) return true;
  }
  return false;
};

SpeakQueue.prototype.push = function (text, priority, meta) {
  var st = this.state;
  if (!isNonEmptyString(text)) return false;
  var p = clampInt(priority, 0, 3, 1);
  var info = (meta && typeof meta === 'object') ? meta : {};
  var source = (info.source === 'chat' || info.source === 'ack' || info.source === 'task' || info.source === 'system')
    ? info.source
    : (p === 0 ? 'chat' : (p >= 2 ? 'system' : 'system'));
  var taskId = typeof info.taskId === 'string' ? info.taskId : '';

  if (source === 'task' && this.hasDuplicateTask(taskId, text)) {
    st.captions.push('status', 'duplicate task summary suppressed');
    return false;
  }

  var now = Date.now();
  if (source !== 'task' && this.isDuplicateRecent(text, now)) {
    st.captions.push('status', 'duplicate speech suppressed');
    return false;
  }

  st.captions.push('tts', text);
  if (!st.voice.enabled) return false;
  if (st.muted) return false;
  if (source === 'system' && p >= 2 && this.count() > TIMING.SPEAK_CAP) {
    st.captions.push('status', 'announcement dropped (queue full)');
    return false;
  }
  if (this.count() >= TIMING.QUEUE_ABS_CAP) return false;

  var deferred = source === 'task' && (
    this.isUserSpeaking() ||
    (this.active && this.active.source === 'chat') ||
    !!(st.voiceChat && st.voiceChat.pending) ||
    this.pending.some(function (e) { return e && e.source === 'chat'; })
  );

  // Never interrupt an active conversational reply (chat/ack) with a task or system announcement.
  var activeIsDialog = this.active && (this.active.source === 'chat' || this.active.source === 'ack');
  var canPreempt = this.active && p < this.active.priority && !(activeIsDialog && (source === 'task' || source === 'system'));
  if (canPreempt) {
    st.tunnel.sendJson({ type: 'tts.cancel', id: this.active.id });
    this.active = null;
    this.pending.unshift({
      id: this.mint(),
      text: text,
      rawText: text,
      priority: p,
      source: source,
      taskId: taskId,
      deferred: false,
      ts: now,
    });
    this.pump();
    return true;
  }

  // Only coalesce repeated low-priority system announcements inside the queue; never overwrite active speech.
  if (
    source === 'system' &&
    this.pending.length &&
    this.pending[0].source === 'system' &&
    this.pending[0].priority === p &&
    now - this.pending[0].ts < TIMING.COALESCE_WINDOW_MS
  ) {
    this.pending[0].text = text;
    this.pending[0].rawText = text;
    this.pending[0].ts = now;
    this.pump();
    return true;
  }

  var entry = {
    id: this.mint(),
    text: text,
    rawText: text,
    priority: p,
    source: source,
    taskId: taskId,
    deferred: deferred,
    ts: now,
  };
  var idx = this.pending.length;
  for (var i = 0; i < this.pending.length; i++) {
    if (this.pending[i].priority > p) { idx = i; break; }
  }
  this.pending.splice(idx, 0, entry);
  this.pump();
  return true;
};

SpeakQueue.prototype.mint = function () {
  this.seq += 1;
  return 'q' + this.seq;
};

SpeakQueue.prototype.pump = function () {
  var st = this.state;
  if (!st.conn || !st.helper.ready) return;
  if (this.active) return;
  if (this.pending.length === 0) return;

  // Hold task/system announcements while VoiceChat is composing, user is speaking, or breathing gap after dialog is active.
  var nextIdx = 0;
  var chatThinking = !!(st.voiceChat && st.voiceChat.pending);
  var userSpeaking = this.isUserSpeaking();
  var now = Date.now();
  var inTaskGap = this.taskCooldownUntil > now;
  if (chatThinking || userSpeaking || inTaskGap) {
    nextIdx = -1;
    for (var i = 0; i < this.pending.length; i++) {
      var cand = this.pending[i];
      if (!cand) continue;
      if (cand.source === 'chat' || cand.source === 'ack') {
        nextIdx = i;
        break;
      }
      if (cand.source === 'task' && (userSpeaking || inTaskGap || (this.active && this.active.source === 'chat'))) cand.deferred = true;
    }
    if (nextIdx < 0) {
      if (!chatThinking && !userSpeaking && inTaskGap) {
        this._schedulePump(this.taskCooldownUntil - now);
      }
      return;
    }
  }

  this._clearDeferTimer();
  var entry = this.pending.splice(nextIdx, 1)[0];
  if (entry.source === 'task' && entry.deferred && !/^кстати,|^by the way,/i.test(entry.text.trim())) {
    entry.text = taskLeadIn(st) + entry.text;
    entry.deferred = false;
  }
  this.active = entry;
  this.recentSpoken.push({ key: normalizeQueueKey(entry.rawText || entry.text), ts: now });
  st.fsm.transition('speaking', 'queue');
  st.tunnel.sendJson({ type: 'tts.speak', id: entry.id, text: entry.text, priority: entry.priority });
};

SpeakQueue.prototype.finish = function (id) {
  if (this.active && this.active.id === id) {
    var wasChat = this.active.source === 'chat';
    this.active = null;
    if (wasChat && this.taskGapMs > 0) {
      this.taskCooldownUntil = Date.now() + this.taskGapMs;
    }
    var paused = !!(this.state.pendingTurns && typeof this.state.pendingTurns.hasActivePause === 'function' && this.state.pendingTurns.hasActivePause());
    this.state.fsm.transition((!paused && (this.state.listening || this.state.liveMode)) ? 'listening' : 'ready', 'tts-end');
    this.pump();
  }
};

SpeakQueue.prototype.cancelAll = function () {
  this._clearDeferTimer();
  this.taskCooldownUntil = 0;
  this.pending.length = 0;
  if (this.active) {
    var activeId = this.active.id;
    this.active = null;
    this.state.tunnel.sendJson({ type: 'tts.cancel', id: activeId });
  }
};

module.exports = { SpeakQueue: SpeakQueue };
