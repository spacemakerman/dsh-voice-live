'use strict';

var { isNonEmptyString } = require('../../../shared/text-utils.js');
var { liveAgent } = require('../utils.js');
var { sendBrowserEvent } = require('../tunnel/framing.js');

var STOP_CONFIRM_TIMEOUT_MS = 8000;
var SETTLED_RETENTION_MS = 30 * 60 * 1000;
var MAX_TRACKED_TASKS = 30;

var ACTIVE_STATUSES = {
  sending: true,
  queued: true,
  running: true,
  stopping: true,
};

var SETTLED_STATUSES = {
  stopped: true,
  already_completed: true,
  completed: true,
  error: true,
  aborted_before_send: true,
};

function isEn(state) {
  var lang = state && state.voice && typeof state.voice.language === 'string'
    ? state.voice.language.trim().toLowerCase()
    : 'ru';
  return lang.indexOf('en') === 0;
}

function tr(state, ru, en) {
  return isEn(state) ? en : ru;
}

function shortTitle(text, state) {
  var s = isNonEmptyString(text) ? String(text).replace(/\s+/g, ' ').trim() : '';
  if (!s) return tr(state, 'Поручение', 'Task');
  if (s.length <= 64) return s;
  var cut = s.slice(0, 64);
  var sp = cut.lastIndexOf(' ');
  return (sp > 24 ? cut.slice(0, sp) : cut).trim() + '…';
}

var SYNTHETIC_SOURCE_KINDS = {
  'runtime-context': true,
  'ptc-mode': true,
  'skill-catalog': true,
  'time-context': true,
  'agent-instructions': true,
  'model-selection': true,
  'system': true,
};

var SYNTHETIC_SOURCE_FORMS = {
  snapshot: true,
  catalog: true,
  instructions: true,
  notice: true,
};

function isSyntheticSystemMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  var src = msg.source;
  if (!src || typeof src !== 'object') return false;
  if (SYNTHETIC_SOURCE_KINDS[src.kind]) return true;
  if (SYNTHETIC_SOURCE_FORMS[src.form]) return true;
  if (src.kind === 'plugin' && src.plugin === '@deepseek-ai/dsh-system-prompt') return true;
  return false;
}

function extractMessageFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  var d = ev.data;
  if (!d || typeof d !== 'object') return null;
  if (d.message && typeof d.message === 'object') return d.message;
  return d;
}

function findInInbox(agent, wakeId) {
  if (!agent || !agent.inbox || !isNonEmptyString(wakeId)) return null;
  var inbox = agent.inbox;
  if (Array.isArray(inbox.nextTurn)) {
    for (var i = 0; i < inbox.nextTurn.length; i++) {
      if (inbox.nextTurn[i] && inbox.nextTurn[i].id === wakeId) return 'next-turn';
    }
  }
  if (Array.isArray(inbox.nextStep)) {
    for (var j = 0; j < inbox.nextStep.length; j++) {
      if (inbox.nextStep[j] && inbox.nextStep[j].id === wakeId) return 'next-step';
    }
  }
  return null;
}

function TaskTracker(state, ctx, logger, opts) {
  var o = opts || {};
  this.state = state;
  this.ctx = ctx;
  this.logger = logger || console;
  this.stopTimeoutMs = (typeof o.stopTimeoutMs === 'number' && o.stopTimeoutMs > 0)
    ? o.stopTimeoutMs
    : STOP_CONFIRM_TIMEOUT_MS;
  this.retentionMs = (typeof o.retentionMs === 'number' && o.retentionMs > 0)
    ? o.retentionMs
    : SETTLED_RETENTION_MS;
  this.tasks = new Map();
  this.seq = 0;
  this.currentTurnBySession = new Map();
  this.turnUsersBySession = new Map();
  this.dismissedIds = new Set();
}

TaskTracker.prototype._turnKey = function (sessionId, turn) {
  return String(sessionId) + ':' + String(turn);
};

TaskTracker.prototype._recordTurnUser = function (sessionId, turn, msgId) {
  if (!isNonEmptyString(sessionId) || typeof turn !== 'number' || turn <= 0 || !isNonEmptyString(msgId)) return;
  var key = this._turnKey(sessionId, turn);
  var set = this.turnUsersBySession.get(key);
  if (!set) {
    set = new Set();
    this.turnUsersBySession.set(key, set);
  }
  set.add(msgId);
  if (set.size > 1) {
    for (var entry of this.tasks) {
      var t = entry[1];
      if (t.targetSessionId === sessionId && t.turn === turn && !SETTLED_STATUSES[t.status]) {
        t.mixedWithForeign = true;
        t.cancelReason = tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.');
        t.updatedAt = Date.now();
      }
    }
  }
};

TaskTracker.prototype._clearStopTimer = function (task) {
  if (!task || !task.stopTimer) return;
  try { clearTimeout(task.stopTimer); } catch (_) { /* ignore */ }
  task.stopTimer = null;
};

TaskTracker.prototype._startStopTimer = function (task) {
  this._clearStopTimer(task);
  var self = this;
  var taskId = task.taskId;
  var reqAt = task.abortRequestedAt;
  task.stopTimer = setTimeout(function () {
    var cur = self.tasks.get(taskId);
    if (!cur || cur.status !== 'stopping' || cur.abortRequestedAt !== reqAt) return;
    cur.stopTimer = null;
    cur.status = 'unverified';
    cur.cancelState = 'timeout';
    cur.cancelReason = tr(self.state, 'Остановка не подтверждена вовремя — можно повторить проверку.', 'Stop was not confirmed in time — you can retry the check.');
    cur.updatedAt = Date.now();
    self.emitUpdate();
  }, this.stopTimeoutMs);
  if (task.stopTimer && typeof task.stopTimer.unref === 'function') task.stopTimer.unref();
};

TaskTracker.prototype._prune = function () {
  if (this.tasks.size <= MAX_TRACKED_TASKS) return;
  var now = Date.now();
  for (var entry of this.tasks) {
    var id = entry[0];
    var t = entry[1];
    if (SETTLED_STATUSES[t.status] && t.endedAt && (now - t.endedAt) > this.retentionMs) {
      this._clearStopTimer(t);
      this.tasks.delete(id);
      this.dismissedIds.delete(id);
    }
  }
  if (this.tasks.size <= MAX_TRACKED_TASKS) return;
  var settled = [];
  for (var e2 of this.tasks) {
    if (SETTLED_STATUSES[e2[1].status]) settled.push(e2[1]);
  }
  settled.sort(function (a, b) { return (a.endedAt || a.updatedAt) - (b.endedAt || b.updatedAt); });
  while (this.tasks.size > MAX_TRACKED_TASKS && settled.length) {
    var oldest = settled.shift();
    this._clearStopTimer(oldest);
    this.tasks.delete(oldest.taskId);
    this.dismissedIds.delete(oldest.taskId);
  }
};

TaskTracker.prototype.dispose = function () {
  for (var entry of this.tasks) {
    this._clearStopTimer(entry[1]);
  }
};

TaskTracker.prototype.createTask = function (opts) {
  var o = opts || {};
  var st = this.state;
  this.seq += 1;
  var now = Date.now();
  var taskId = 'vtask-' + now.toString(36) + '-' + this.seq;
  var originSid = isNonEmptyString(o.originSessionId)
    ? String(o.originSessionId)
    : ((st && (st.boundSessionId || st.conversationId)) || '');
  var targetSid = isNonEmptyString(o.targetSessionId) ? String(o.targetSessionId) : '';
  var task = {
    taskId: taskId,
    callId: (st && st.callSession && st.callSession.id) ? st.callSession.id : (o.callId || null),
    callGen: (st && typeof st.callGen === 'number') ? st.callGen : 0,
    originSessionId: originSid,
    targetSessionId: targetSid,
    wakeId: isNonEmptyString(o.wakeId) ? String(o.wakeId) : '',
    turn: null,
    title: shortTitle(o.title || o.text, st),
    text: isNonEmptyString(o.text) ? String(o.text) : '',
    status: 'sending',
    cancelState: 'none',
    cancelReason: '',
    mixedWithForeign: false,
    stopRequested: false,
    deliveryOutcome: 'pending',
    step: 0,
    tool: '',
    progressText: '',
    createdAt: now,
    updatedAt: now,
    endedAt: 0,
    abortRequestedAt: 0,
    stopTimer: null,
  };
  this.tasks.set(taskId, task);
  this._prune();
  this.emitUpdate();
  return task;
};

TaskTracker.prototype.prepareSend = function (taskId, targetSessionId, wakeId) {
  var t = this.tasks.get(taskId);
  if (!t) return null;
  if (isNonEmptyString(targetSessionId)) t.targetSessionId = String(targetSessionId);
  if (isNonEmptyString(wakeId)) t.wakeId = String(wakeId);
  t.updatedAt = Date.now();
  return t;
};

TaskTracker.prototype.markSent = function (taskId, targetSessionId, wakeId, deliveryTarget) {
  var t = this.tasks.get(taskId);
  if (!t) return null;
  var now = Date.now();
  if (isNonEmptyString(targetSessionId)) t.targetSessionId = String(targetSessionId);
  if (isNonEmptyString(wakeId)) t.wakeId = String(wakeId);
  t.deliveryOutcome = 'sent';
  if (deliveryTarget === 'next-step') {
    var curAgent = t.targetSessionId ? liveAgent(this.state, t.targetSessionId) : null;
    if (curAgent && curAgent.status === 'running') {
      t.mixedWithForeign = true;
      t.cancelReason = 'Не удалось подтвердить, какая задача выполняется.';
    }
  }
  if (t.status === 'sending') {
    t.status = 'queued';
  }
  t.updatedAt = now;
  this.emitUpdate();
  return t;
};

TaskTracker.prototype.markAbortedBeforeSend = function (taskId, targetSessionId) {
  var t = this.tasks.get(taskId);
  if (!t) return null;
  this._clearStopTimer(t);
  if (isNonEmptyString(targetSessionId)) t.targetSessionId = String(targetSessionId);
  t.deliveryOutcome = 'aborted_before_send';
  t.status = 'aborted_before_send';
  t.cancelState = 'confirmed';
  t.cancelReason = '';
  t.updatedAt = Date.now();
  t.endedAt = t.updatedAt;
  this.emitUpdate();
  return t;
};

TaskTracker.prototype.markSendFailed = function (taskId, message) {
  var t = this.tasks.get(taskId);
  if (!t) return null;
  this._clearStopTimer(t);
  t.deliveryOutcome = 'failed';
  t.status = 'error';
  t.cancelReason = isNonEmptyString(message) ? String(message) : tr(this.state, 'Не удалось передать поручение.', 'Failed to send task.');
  t.updatedAt = Date.now();
  t.endedAt = t.updatedAt;
  this.emitUpdate();
  return t;
};

TaskTracker.prototype._findByWake = function (sessionId, msgId) {
  if (!isNonEmptyString(msgId)) return null;
  for (var entry of this.tasks) {
    var t = entry[1];
    if (t.wakeId === msgId && (!sessionId || !t.targetSessionId || t.targetSessionId === sessionId)) {
      return t;
    }
  }
  return null;
};

TaskTracker.prototype.onInboxInserted = function (sessionId, message) {
  var msgId = message && typeof message.id === 'string' ? message.id : '';
  var t = this._findByWake(sessionId, msgId);
  if (!t) return;
  if (sessionId && !t.targetSessionId) t.targetSessionId = sessionId;
  if (t.status === 'sending') {
    t.status = 'queued';
    t.deliveryOutcome = 'sent';
    t.updatedAt = Date.now();
    this.emitUpdate();
  }
};

TaskTracker.prototype.onInboxClaimed = function (sessionId, message, turn) {
  var msgId = message && typeof message.id === 'string' ? message.id : '';
  var turnNum = typeof turn === 'number' && turn > 0 ? turn : 0;
  if (sessionId && turnNum > 0 && msgId && !isSyntheticSystemMessage(message)) {
    this._recordTurnUser(sessionId, turnNum, msgId);
  }
  var t = this._findByWake(sessionId, msgId);
  if (!t) return;
  if (sessionId && !t.targetSessionId) t.targetSessionId = sessionId;
  if (turnNum > 0) {
    t.turn = turnNum;
    this.currentTurnBySession.set(sessionId, turnNum);
    var key = this._turnKey(sessionId, turnNum);
    var users = this.turnUsersBySession.get(key);
    if (users && users.size > 1) {
      t.mixedWithForeign = true;
      t.cancelReason = tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.');
    }
  } else {
    t.mixedWithForeign = true;
    t.cancelReason = tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.');
  }
  if (t.status === 'sending' || t.status === 'queued') {
    t.status = 'running';
    t.deliveryOutcome = 'sent';
  }
  t.updatedAt = Date.now();
  this.emitUpdate();
};

TaskTracker.prototype.onInboxDiscarded = function (sessionId, message) {
  var msgId = message && typeof message.id === 'string' ? message.id : '';
  var t = this._findByWake(sessionId, msgId);
  if (!t) return;
  if (t.status === 'queued' || (t.status === 'stopping' && t.turn === null)) {
    this._clearStopTimer(t);
    t.status = 'stopped';
    t.cancelState = 'confirmed';
    t.cancelReason = '';
    t.updatedAt = Date.now();
    t.endedAt = t.updatedAt;
    this.emitUpdate();
  }
};

TaskTracker.prototype.onSessionEvent = function (sessionId, event) {
  if (!isNonEmptyString(sessionId) || !event || typeof event.type !== 'string') return;
  var data = event.data || {};
  var changed = false;

  if (event.type === 'turn/start') {
    var stTurn = typeof data.turn === 'number' ? data.turn : 0;
    if (stTurn > 0) this.currentTurnBySession.set(sessionId, stTurn);
    return;
  }

  if (event.type === 'user/message') {
    var umsg = extractMessageFromEvent(event);
    var umid = umsg && typeof umsg.id === 'string' ? umsg.id : '';
    var uturn = (typeof data.turn === 'number' && data.turn > 0)
      ? data.turn
      : (this.currentTurnBySession.get(sessionId) || 0);
    if (umid && uturn > 0 && !isSyntheticSystemMessage(umsg)) {
      // Fallback: if agent/inbox/claimed fired without turn or before wakeId binding,
      // match our exact wakeId from the durable user/message inside this turn.
      var matched = this._findByWake(sessionId, umid);
      if (matched) {
        if (!matched.targetSessionId) matched.targetSessionId = sessionId;
        if (!matched.turn) {
          matched.turn = uturn;
          matched.deliveryOutcome = 'sent';
          if (matched.status === 'sending' || matched.status === 'queued') {
            matched.status = 'running';
          }
          matched.updatedAt = Date.now();
          changed = true;
        }
      }
      this._recordTurnUser(sessionId, uturn, umid);
      if (changed) this.emitUpdate();
    }
    return;
  }

  if (event.type === 'step/start') {
    var sTurn = (typeof data.turn === 'number' && data.turn > 0) ? data.turn : (this.currentTurnBySession.get(sessionId) || 0);
    var sStep = typeof data.step === 'number' ? data.step : 0;
    for (var se of this.tasks) {
      var stask = se[1];
      if (stask.targetSessionId === sessionId && stask.turn === sTurn && !SETTLED_STATUSES[stask.status]) {
        stask.step = sStep;
        stask.tool = '';
        stask.progressText = sStep > 0
          ? (isEn(this.state) ? ('Running step ' + sStep + '…') : ('Выполняю шаг ' + sStep + '…'))
          : tr(this.state, 'Выполняется…', 'Running…');
        stask.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) this.emitUpdate();
    return;
  }

  if (event.type === 'tool/call') {
    var cTurn = (typeof data.turn === 'number' && data.turn > 0) ? data.turn : (this.currentTurnBySession.get(sessionId) || 0);
    var cName = typeof data.name === 'string' ? data.name : '';
    var cStep = typeof data.step === 'number' ? data.step : 0;
    for (var ce of this.tasks) {
      var ctask = ce[1];
      if (ctask.targetSessionId === sessionId && ctask.turn === cTurn && !SETTLED_STATUSES[ctask.status]) {
        if (cStep > 0) ctask.step = cStep;
        ctask.tool = cName;
        ctask.progressText = cName
          ? (isEn(this.state) ? ('Tool: ' + cName) : ('Инструмент: ' + cName))
          : tr(this.state, 'Выполняю инструмент…', 'Running tool…');
        ctask.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) this.emitUpdate();
    return;
  }

  if (event.type === 'turn/end') {
    var eTurn = typeof data.turn === 'number' ? data.turn : 0;
    if (eTurn > 0 && this.currentTurnBySession.get(sessionId) === eTurn) {
      this.currentTurnBySession.delete(sessionId);
    }
    if (eTurn > 0) this.turnUsersBySession.delete(this._turnKey(sessionId, eTurn));
    var reasonKind = data.reason && typeof data.reason.kind === 'string' ? data.reason.kind : '';
    var now = Date.now();
    for (var ee of this.tasks) {
      var etask = ee[1];
      if (etask.targetSessionId !== sessionId || etask.turn !== eTurn || SETTLED_STATUSES[etask.status]) continue;
      this._clearStopTimer(etask);
      if (reasonKind === 'aborted') {
        etask.status = 'stopped';
        etask.cancelState = 'confirmed';
        etask.cancelReason = '';
      } else if (reasonKind === 'completed' || reasonKind === 'max-tokens' || reasonKind === 'blocked') {
        etask.status = (etask.stopRequested || etask.status === 'stopping') ? 'already_completed' : 'completed';
        etask.cancelReason = '';
      } else if (reasonKind === 'error') {
        etask.status = 'error';
        etask.cancelReason = (data.reason && data.reason.error && data.reason.error.message)
          ? String(data.reason.error.message).slice(0, 180)
          : tr(this.state, 'Задача завершилась с ошибкой.', 'Task failed.');
      } else if (etask.status === 'stopping' || etask.status === 'unverified') {
        etask.status = 'unverified';
        etask.cancelReason = tr(this.state, 'Остановка не подтверждена: DSH не сообщил причину завершения.', 'Stop unconfirmed: DSH did not report a completion reason.');
      } else {
        etask.status = 'completed';
      }
      etask.updatedAt = now;
      etask.endedAt = now;
      if (this.state && this.state.agentProgress && this.state.agentProgress.sessionId === sessionId) {
        this.state.agentProgress = null;
      }
      changed = true;
    }
    if (changed) this.emitUpdate();
  }
};

TaskTracker.prototype.assessCancel = function (task) {
  if (!task) return { ok: false, reason: tr(this.state, 'Поручение не найдено.', 'Task not found.') };
  if (SETTLED_STATUSES[task.status]) return { ok: false, reason: tr(this.state, 'Поручение уже завершено.', 'Task has already finished.') };
  if (task.status === 'stopping') return { ok: false, reason: tr(this.state, 'Остановка уже выполняется…', 'Stop is already in progress…') };
  if (task.status === 'sending') {
    return { ok: true, mode: 'before_send' };
  }
  var agent = task.targetSessionId ? liveAgent(this.state, task.targetSessionId) : null;
  if (task.status === 'queued') {
    var where = findInInbox(agent, task.wakeId);
    if (where && agent && agent.inbox && typeof agent.inbox.remove === 'function') {
      return { ok: true, mode: 'inbox_remove', agent: agent };
    }
    return { ok: false, reason: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
  }
  // running or unverified retry
  if (task.mixedWithForeign) {
    return { ok: false, reason: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
  }
  if (!agent) {
    return { ok: false, reason: tr(this.state, 'Целевой чат сейчас не активен.', 'Target chat is not active right now.') };
  }
  if (agent.status !== 'running') {
    return { ok: false, reason: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
  }
  if (typeof task.turn !== 'number' || task.turn <= 0) {
    return { ok: false, reason: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
  }
  var activeTurn = this.currentTurnBySession.get(task.targetSessionId);
  if (typeof activeTurn === 'number' && activeTurn > 0 && activeTurn !== task.turn) {
    return { ok: false, reason: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
  }
  var users = this.turnUsersBySession.get(this._turnKey(task.targetSessionId, task.turn));
  if (users && users.size > 1) {
    return { ok: false, reason: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
  }
  if (typeof agent.cancel !== 'function') {
    return { ok: false, reason: tr(this.state, 'Безопасная остановка недоступна в этой версии DSH.', 'Safe stop is not available in this DSH version.') };
  }
  return { ok: true, mode: 'agent_cancel', agent: agent };
};

TaskTracker.prototype._cancelPendingRetryForTask = function (task) {
  var st = this.state;
  if (!st || !st.pendingTurns || !Array.isArray(st.pendingTurns.items)) return;
  var pt = st.pendingTurns;
  var matchIdx = -1;
  var sameSessionAgentIdxs = [];
  for (var i = 0; i < pt.items.length; i++) {
    var it = pt.items[i];
    if (!it) continue;
    var itemTaskId = it.taskId || (it.agentContext && it.agentContext.taskId) || '';
    if (itemTaskId && itemTaskId === task.taskId) { matchIdx = i; break; }
    if (
      !itemTaskId &&
      task.targetSessionId &&
      it.source === 'agent' &&
      it.agentContext &&
      it.agentContext.sessionId === task.targetSessionId
    ) {
      if (!task.text || it.agentContext.originalText === task.text || it.text === task.text) {
        matchIdx = i;
        break;
      }
      sameSessionAgentIdxs.push(i);
    }
  }
  if (matchIdx < 0 && sameSessionAgentIdxs.length === 1 && this.activeTasks(task.originSessionId).length <= 1) {
    matchIdx = sameSessionAgentIdxs[0];
  }
  if (matchIdx < 0) return;
  pt.items.splice(matchIdx, 1);
  if (!pt.items.length) {
    if (typeof pt._clearTimer === 'function') pt._clearTimer();
    pt.announcedCycle = false;
    pt.announcedPassive = false;
    pt.activeRetry = false;
  }
};

TaskTracker.prototype.cancelTask = function (taskId) {
  var task = this.tasks.get(taskId);
  if (!task) {
    return Promise.resolve({
      ok: false,
      code: 'not_found',
      message: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.'),
    });
  }
  if (SETTLED_STATUSES[task.status]) {
    return Promise.resolve({
      ok: true,
      status: task.status,
      task: this.serialize(task),
    });
  }
  if (task.status === 'stopping') {
    return Promise.resolve({
      ok: true,
      pending: true,
      status: 'stopping',
      task: this.serialize(task),
    });
  }

  task.stopRequested = true;
  this._cancelPendingRetryForTask(task);

  var check = this.assessCancel(task);
  if (!check.ok) {
    task.status = 'unverified';
    task.cancelState = 'ambiguous';
    task.cancelReason = check.reason;
    task.updatedAt = Date.now();
    this.emitUpdate();
    return Promise.resolve({
      ok: false,
      code: 'cannot_verify_target',
      message: check.reason,
      task: this.serialize(task),
    });
  }

  if (check.mode === 'before_send') {
    task.status = 'stopping';
    task.cancelState = 'requested';
    task.abortRequestedAt = Date.now();
    task.updatedAt = task.abortRequestedAt;
    this.emitUpdate();
    return Promise.resolve({
      ok: true,
      pending: true,
      status: 'stopping',
      task: this.serialize(task),
    });
  }

  if (check.mode === 'inbox_remove') {
    var removed = false;
    try {
      removed = check.agent.inbox.remove(task.wakeId) === true;
    } catch (err) {
      task.status = 'unverified';
      task.cancelState = 'failed';
      task.cancelReason = tr(this.state, 'Не удалось снять сообщение из очереди.', 'Failed to remove message from the queue.');
      task.updatedAt = Date.now();
      this.emitUpdate();
      return Promise.resolve({
        ok: false,
        code: 'interrupt_failed',
        message: task.cancelReason,
        task: this.serialize(task),
      });
    }
    if (removed) {
      this._clearStopTimer(task);
      task.status = 'stopped';
      task.cancelState = 'confirmed';
      task.cancelReason = '';
      task.updatedAt = Date.now();
      task.endedAt = task.updatedAt;
      this.emitUpdate();
      return Promise.resolve({
        ok: true,
        status: 'stopped',
        task: this.serialize(task),
      });
    }
    // Race: message was claimed between check and remove; re-evaluate strictly as active turn.
    var recheck = this.assessCancel(task);
    if (!recheck.ok || recheck.mode !== 'agent_cancel') {
      task.status = 'unverified';
      task.cancelState = 'ambiguous';
      task.cancelReason = tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.');
      task.updatedAt = Date.now();
      this.emitUpdate();
      return Promise.resolve({
        ok: false,
        code: 'cannot_verify_target',
        message: task.cancelReason,
        task: this.serialize(task),
      });
    }
    check = recheck;
  }

  // check.mode === 'agent_cancel' — always keepInbox: true!
  task.status = 'stopping';
  task.cancelState = 'requested';
  task.abortRequestedAt = Date.now();
  task.updatedAt = task.abortRequestedAt;
  this._startStopTimer(task);
  this.emitUpdate();
  try {
    check.agent.cancel({ kind: 'user' }, { keepInbox: true });
  } catch (err) {
    this._clearStopTimer(task);
    task.status = 'unverified';
    task.cancelState = 'failed';
    task.cancelReason = tr(this.state, 'Ошибка запроса остановки: ', 'Failed to request stop: ') + String(err && err.message || err).slice(0, 120);
    task.updatedAt = Date.now();
    this.emitUpdate();
    return Promise.resolve({
      ok: false,
      code: 'interrupt_failed',
      message: task.cancelReason,
      task: this.serialize(task),
    });
  }
  return Promise.resolve({
    ok: true,
    pending: true,
    status: 'stopping',
    task: this.serialize(task),
  });
};

TaskTracker.prototype.activeTasks = function (originSessionId) {
  var out = [];
  for (var entry of this.tasks) {
    var t = entry[1];
    if (!ACTIVE_STATUSES[t.status]) continue;
    if (originSessionId && t.originSessionId && t.originSessionId !== originSessionId) continue;
    out.push(t);
  }
  return out;
};

TaskTracker.prototype.resolveCancelTarget = function (hint) {
  var h = hint || {};
  if (isNonEmptyString(h.taskId)) {
    var byId = this.tasks.get(h.taskId);
    if (!byId) return { ok: false, code: 'not_found', message: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
    return { ok: true, task: byId };
  }
  var candidates = [];
  var filterSid = isNonEmptyString(h.sessionId) ? String(h.sessionId) : '';
  for (var entry of this.tasks) {
    var t = entry[1];
    if (!ACTIVE_STATUSES[t.status] && t.status !== 'unverified') continue;
    if (filterSid && t.targetSessionId !== filterSid && t.originSessionId !== filterSid) continue;
    candidates.push(t);
  }
  if (candidates.length === 1) return { ok: true, task: candidates[0] };
  return { ok: false, code: 'ambiguous_task', message: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
};

TaskTracker.prototype.cancelByHint = function (hint) {
  var resolved = this.resolveCancelTarget(hint);
  if (!resolved.ok) {
    return Promise.resolve({ ok: false, code: resolved.code, message: resolved.message });
  }
  return this.cancelTask(resolved.task.taskId);
};

TaskTracker.prototype.dismiss = function (taskId) {
  var t = this.tasks.get(taskId);
  if (!t || ACTIVE_STATUSES[t.status]) return false;
  this.dismissedIds.add(taskId);
  this.emitUpdate();
  return true;
};

TaskTracker.prototype.serialize = function (t) {
  var check = this.assessCancel(t);
  var isActive = !!ACTIVE_STATUSES[t.status];
  var canRetry = t.status === 'unverified' && check.ok;
  return {
    taskId: t.taskId,
    callId: t.callId,
    originSessionId: t.originSessionId || '',
    targetSessionId: t.targetSessionId || '',
    wakeId: t.wakeId || '',
    turn: t.turn,
    title: t.title,
    status: t.status,
    active: isActive,
    cancelState: t.cancelState,
    cancelable: isActive ? check.ok : canRetry,
    cancelReason: t.cancelReason || (check.ok ? '' : check.reason),
    mixedWithForeign: t.mixedWithForeign === true,
    step: t.step || 0,
    tool: t.tool || '',
    progressText: t.progressText || '',
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    endedAt: t.endedAt || 0,
  };
};

TaskTracker.prototype.snapshot = function (opts) {
  var o = opts || {};
  var filterOrigin = isNonEmptyString(o.sessionId) ? String(o.sessionId) : '';
  var now = Date.now();
  var out = [];
  for (var entry of this.tasks) {
    var t = entry[1];
    if (this.dismissedIds.has(t.taskId)) continue;
    if (SETTLED_STATUSES[t.status] && t.endedAt && (now - t.endedAt) > this.retentionMs) continue;
    if (filterOrigin && t.originSessionId !== filterOrigin && t.targetSessionId !== filterOrigin) continue;
    out.push(this.serialize(t));
  }
  out.sort(function (a, b) {
    if (a.active !== b.active) return a.active ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
  return out;
};

TaskTracker.prototype.emitUpdate = function () {
  var st = this.state;
  if (!st || !st.conn || st.conn.closed) return;
  try {
    sendBrowserEvent(st, { type: 'tasks.updated', tasks: this.snapshot() });
  } catch (_) { /* ignore */ }
};

module.exports = {
  TaskTracker: TaskTracker,
  shortTitle: shortTitle,
  findInInbox: findInInbox,
};
