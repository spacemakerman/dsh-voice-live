'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { VOICE_AGENT_REASONING_EFFORT } = require('../../../shared/protocol.js');
var {
  isNonEmptyString,
  sanitizeSpeech,
  needsSpeechSummary,
  compactSpeechFallback,
} = require('../../../shared/text-utils.js');
var {
  hexOf,
  currentModel,
  defaultTitle,
  assistantTextOf,
  foldSessionText,
  liveAgent,
  threadName,
} = require('../utils.js');
var { releaseThinking } = require('../core/fsm.js');
var { recordCallEntry } = require('../calls/call-store.js');

function ThreadManager(state, ctx) {
  this.state = state;
  this.ctx = ctx;
  this.registry = new Map();
  this.handles = new Map();
  this.lastSpoke = new Map();
  this.seq = 0;
  this.defaultCwd = null;
  this.defaultPreset = null;
}

ThreadManager.prototype.mintSessionId = function () {
  this.seq += 1;
  return 'voice-' + Date.now().toString(36) + '-' + hexOf(this.seq) + hexOf(Math.floor(Math.random() * 4096));
};

ThreadManager.prototype.mintMessageId = function () {
  this.seq += 1;
  return 'vmsg-' + Date.now().toString(36) + '-' + hexOf(this.seq);
};

ThreadManager.prototype.makeUserMessage = function (text) {
  return {
    id: this.mintMessageId(),
    role: 'user',
    content: [{ type: 'text', text: text }],
    source: { kind: 'plugin:voice' },
  };
};

ThreadManager.prototype.isLive = function (id) {
  var agentsSvc = this.state.svc.agents;
  if (agentsSvc) {
    try {
      var a = agentsSvc.get(id);
      return a !== undefined && a !== null;
    } catch (e) { return false; }
  }
  return this.handles.has(id);
};

ThreadManager.prototype.touch = function (id, patch) {
  var e = this.registry.get(id);
  if (!e) return;
  if (patch && patch.status !== undefined) e.status = patch.status;
  if (patch && patch.title !== undefined) e.title = patch.title;
  if (patch && patch.watching !== undefined) e.watching = patch.watching;
  e.lastActivity = Date.now();
};

ThreadManager.prototype.armReply = function (id, msgId, meta) {
  var st = this.state;
  var m = (meta && typeof meta === 'object') ? meta : {};
  var callGen = (typeof m.callGen === 'number') ? m.callGen : ((typeof st.callGen === 'number') ? st.callGen : 0);
  var taskId = isNonEmptyString(m.taskId) ? String(m.taskId) : '';
  var w = st.replyWatch.get(id);
  if (!w) {
    w = {
      texts: [],
      armedAt: Date.now(),
      msgId: msgId,
      msgIds: isNonEmptyString(msgId) ? [msgId] : [],
      claimed: false,
      callGen: callGen,
      taskId: taskId,
    };
    st.replyWatch.set(id, w);
  } else {
    if (!w.claimed) w.texts = [];
    w.armedAt = Date.now();
    w.callGen = callGen;
    if (taskId) w.taskId = taskId;
    if (!Array.isArray(w.msgIds)) w.msgIds = isNonEmptyString(w.msgId) ? [w.msgId] : [];
    if (isNonEmptyString(msgId) && w.msgIds.indexOf(msgId) < 0) w.msgIds.push(msgId);
  }
  if (isNonEmptyString(msgId)) w.msgId = msgId;
  var armed = w.armedAt;
  this.ctx.timeout(TIMING.REPLY_WATCH_MAX_MS).then(function () {
    var cur = st.replyWatch.get(id);
    if (cur && cur.armedAt === armed) {
      st.replyWatch.delete(id);
      releaseThinking(st, id, 'reply-timeout');
    }
  }, function () {});
  return w;
};

ThreadManager.prototype.claimReply = function (id, msgId) {
  var w = this.state.replyWatch.get(id);
  if (!w || w.claimed) return;
  var known = Array.isArray(w.msgIds) ? w.msgIds : [];
  if (w.msgId && msgId && msgId !== w.msgId && known.indexOf(msgId) < 0) return;
  w.claimed = true;
  w.texts = [];
};

ThreadManager.prototype.claimReplyByMessageId = function (msgId) {
  if (!isNonEmptyString(msgId)) return;
  for (var entry of this.state.replyWatch) {
    var w = entry[1];
    if (!w || w.claimed) continue;
    var known = Array.isArray(w.msgIds) ? w.msgIds : [];
    if (w.msgId === msgId || known.indexOf(msgId) >= 0) {
      w.claimed = true;
      w.texts = [];
      return;
    }
  }
};

ThreadManager.prototype.touchReply = function (id, ev) {
  var st = this.state;
  var w = st.replyWatch.get(id);
  if (!w || !ev || typeof ev.type !== 'string') return;
  if (ev.type === 'tool/call') {
    var tdata = ev.data || {};
    var tname = typeof tdata.name === 'string' && tdata.name.length ? tdata.name : '';
    var tstep = typeof tdata.step === 'number' ? tdata.step : (st.agentProgress && st.agentProgress.step || 0);
    st.agentProgress = {
      sessionId: id,
      step: tstep,
      tool: tname,
      text: tname ? ('Вызываю инструмент: ' + tname) : 'Выполняю инструмент…',
      busy: true,
      updatedAt: Date.now(),
    };
    return;
  }
  if (ev.type === 'step/start') {
    var sdata = ev.data || {};
    var snum = typeof sdata.step === 'number' ? sdata.step : ((st.agentProgress && st.agentProgress.step || 0) + 1);
    st.agentProgress = {
      sessionId: id,
      step: snum,
      tool: '',
      text: 'Выполняю шаг ' + snum + '…',
      busy: true,
      updatedAt: Date.now(),
    };
    return;
  }
  if (!w.claimed && ev.type === 'user/message') {
    var udata = ev.data;
    var umsg = (udata && udata.message) ? udata.message : udata;
    var umid = umsg && typeof umsg.id === 'string' ? umsg.id : '';
    var usrc = umsg && umsg.source && umsg.source.kind;
    var known = Array.isArray(w.msgIds) ? w.msgIds : [];
    if ((w.msgId && umid === w.msgId) || known.indexOf(umid) >= 0 || usrc === 'plugin:voice') {
      w.claimed = true;
      w.texts = [];
    }
    return;
  }
  if (!w.claimed) return;
  if (ev.type === 'assistant/message') {
    var t = assistantTextOf(ev);
    if (isNonEmptyString(t)) {
      w.texts.push(t);
      st.agentProgress = {
        sessionId: id,
        step: (ev.data && typeof ev.data.step === 'number') ? ev.data.step : (st.agentProgress && st.agentProgress.step || 0),
        tool: '',
        text: 'Готовлю ответ…',
        busy: true,
        updatedAt: Date.now(),
      };
    } else if (ev.data && typeof ev.data.step === 'number') {
      st.agentProgress = {
        sessionId: id,
        step: ev.data.step,
        tool: st.agentProgress && st.agentProgress.tool || '',
        text: 'Размышляю (шаг ' + ev.data.step + ')…',
        busy: true,
        updatedAt: Date.now(),
      };
    }
  }
};

ThreadManager.prototype.clearReply = function (id) {
  this.state.replyWatch.delete(id);
};

ThreadManager.prototype.speakReply = function (id) {
  var st = this.state;
  var w = st.replyWatch.get(id);
  if (!w || !w.claimed) return false;
  st.replyWatch.delete(id);
  if (st.agentProgress && st.agentProgress.sessionId === id) st.agentProgress = null;
  // Never speak late replies from a closed or superseded call.
  var curCallGen = (typeof st.callGen === 'number') ? st.callGen : 0;
  var replyCallGen = (typeof w.callGen === 'number') ? w.callGen : curCallGen;
  if (!st.liveMode || replyCallGen !== curCallGen) {
    return false;
  }
  var rawText = null;
  for (var i = w.texts.length - 1; i >= 0; i--) {
    if (isNonEmptyString(w.texts[i])) { rawText = w.texts[i]; break; }
  }
  if (!rawText) return false;
  var text = sanitizeSpeech(rawText);
  if (!text) return false;
  var pending = st.queue.pending;
  for (var j = pending.length - 1; j >= 0; j--) {
    if (pending[j].source === 'system' && pending[j].priority >= 2 && pending[j].ts >= w.armedAt) pending.splice(j, 1);
  }
  this.lastSpoke.set(id, { status: Date.now(), end: Date.now(), error: Date.now(), goal: Date.now() });
  var prefix = (st.conversationId === id) ? '' : ('По задаче «' + threadName(st, id) + '»: ');
  if (st.liveMode && st.voiceChat && typeof st.voiceChat.summarizeForSpeech === 'function' && needsSpeechSummary(rawText)) {
    var summaryCallGen = curCallGen;
    st.chatProgress = { text: 'Подвожу итог…', startedAt: Date.now() };
    st.voiceChat.summarizeForSpeech(rawText).then(function (summary) {
      if (!st.liveMode || ((typeof st.callGen === 'number') ? st.callGen : 0) !== summaryCallGen) return;
      st.chatProgress = null;
      var spokenSummary = sanitizeSpeech(summary) || compactSpeechFallback(rawText);
      if (!spokenSummary) { releaseThinking(st, id, 'summary-empty'); return; }
      var ok = st.queue.push(prefix + spokenSummary, 1, { source: 'task', taskId: id });
      if (ok) {
        st.voiceChat.remember('assistant', spokenSummary);
        recordCallEntry(st, 'assistant', spokenSummary, 'voice');
      } else {
        releaseThinking(st, id, 'summary-unspoken');
      }
    }, function () {
      if (!st.liveMode || ((typeof st.callGen === 'number') ? st.callGen : 0) !== summaryCallGen) return;
      st.chatProgress = null;
      var fallback = compactSpeechFallback(rawText);
      if (!fallback || !st.queue.push(prefix + fallback, 1, { source: 'task', taskId: id })) {
        releaseThinking(st, id, 'summary-failed');
      }
    });
    return true;
  }
  var spoken = prefix + text;
  var queued = st.queue.push(spoken, 1, { source: 'task', taskId: id });
  if (queued && st.liveMode && st.voiceChat) st.voiceChat.remember('assistant', text);
  if (queued && st.liveMode) recordCallEntry(st, 'assistant', text, 'voice');
  return queued;
};

function createAgentOnce(state, ctx, options) {
  var agentsSvc = state.svc.agents;
  if (agentsSvc) return agentsSvc.create(options);
  var agentLoop = state.svc.agentLoop;
  if (agentLoop) return agentLoop.createAgent(ctx, options);
  return Promise.reject(new Error('no agent factory service'));
}

ThreadManager.prototype.create = function (title, text, opts) {
  var self = this;
  var st = this.state;
  var o = (opts && typeof opts === 'object') ? opts : {};
  var task = o.task || null;
  var deliveryTarget = (o.target === 'next-step' || o.target === 'next-turn') ? o.target : 'next-turn';
  var hasFactory = !!(st.svc.agents || st.svc.agentLoop);
  if (!hasFactory) {
    if (task && st.taskTracker) st.taskTracker.markSendFailed(task.taskId, 'agent factory unavailable');
    return Promise.resolve({ ok: false, code: 'service_unavailable', message: 'agent factory unavailable' });
  }
  var id = this.mintSessionId();
  var model = currentModel(st.svc);
  var t = isNonEmptyString(title) ? title : defaultTitle(text);
  st.fsm.transition('thinking', 'create_thread');
  var cwd = (typeof this.defaultCwd === 'string' && this.defaultCwd.length) ? this.defaultCwd : null;
  if (!cwd) {
    try {
      var sp = st.svc.sandboxPolicy;
      if (sp && typeof sp.workspaceRoot === 'string' && sp.workspaceRoot.length) cwd = sp.workspaceRoot;
    } catch (e) { /* ignore */ }
  }
  var options = { sessionId: id, agentOptions: model, setup: null };
  var ap = st.svc.agentPresets;
  if (ap && typeof ap.mount === 'function') {
    options.setup = async function (agentCtx) {
      try {
        var preset = await ap.mount(agentCtx, undefined);
        st.captions.push('status', 'voice preset joined: ' + String(preset && preset.id));
        agentCtx.on('agent/request', async function (_payload, next) {
          var request = await next();
          return Object.assign({}, request, { reasoningEffort: VOICE_AGENT_REASONING_EFFORT });
        });
      } catch (e) {
        st.captions.push('error', 'voice preset mount failed: ' + String(e && e.message || e));
      }
    };
  }
  if (cwd) {
    var meta = { cwd: cwd };
    if (typeof this.defaultPreset === 'string' && this.defaultPreset.length) meta.agentPreset = this.defaultPreset;
    options.meta = meta;
  }
  return createAgentOnce(st, this.ctx, options).then(function (handle) {
    self.handles.set(id, handle);
    self.registry.set(id, { title: t, status: 'running', lastActivity: Date.now(), watching: true });
    st.captions.push('status', 'thread started: ' + t);
    var callEndedBeforeSend = task && task.deliveryOutcome === 'pending' &&
      (typeof st.callGen === 'number') && task.callGen !== st.callGen;
    if (task && (task.stopRequested || callEndedBeforeSend)) {
      if (st.taskTracker) st.taskTracker.markAbortedBeforeSend(task.taskId, id);
      return { ok: false, aborted: true, code: 'aborted_before_send', id: id, title: t, taskId: task.taskId };
    }
    var wakeId = '';
    if (isNonEmptyString(text)) {
      var wake = self.makeUserMessage(text);
      wakeId = wake.id;
      if (task && st.taskTracker && typeof st.taskTracker.prepareSend === 'function') {
        st.taskTracker.prepareSend(task.taskId, id, wakeId);
      }
      var live = liveAgent(st, id);
      if (live) live.send(wake, deliveryTarget, true);
      else if (handle && handle.agent && handle.agent.send) handle.agent.send(wake, deliveryTarget, true);
      if (task && st.taskTracker) st.taskTracker.markSent(task.taskId, id, wakeId, deliveryTarget);
      self.armReply(id, wake.id, task ? { callGen: task.callGen, taskId: task.taskId } : undefined);
    }
    if (!st.liveMode && !task) st.queue.push('Thread "' + t + '" started', 1);
    return { ok: true, id: id, title: t, wakeId: wakeId, taskId: task ? task.taskId : '' };
  }).catch(function (err) {
    self.registry.delete(id);
    if (task && st.taskTracker) st.taskTracker.markSendFailed(task.taskId, String(err && err.message || err));
    st.captions.push('error', 'thread creation failed');
    return { ok: false, code: 'create_failed', message: String(err && err.message || err) };
  });
};

ThreadManager.prototype.message = function (id, text, opts) {
  var st = this.state;
  var o = (opts && typeof opts === 'object') ? opts : {};
  var task = o.task || null;
  var deliveryTarget = (o.target === 'next-step' || o.target === 'next-turn') ? o.target : 'next-turn';
  if (!isNonEmptyString(text)) return Promise.resolve({ ok: false, code: 'bad_args', message: 'text expected' });
  var callEndedBeforeMsg = task && task.deliveryOutcome === 'pending' &&
    (typeof st.callGen === 'number') && task.callGen !== st.callGen;
  if (task && (task.stopRequested || callEndedBeforeMsg)) {
    if (st.taskTracker) st.taskTracker.markAbortedBeforeSend(task.taskId, id);
    return Promise.resolve({ ok: false, aborted: true, code: 'aborted_before_send', id: id, taskId: task.taskId });
  }
  var agent = liveAgent(st, id);
  if (!agent) {
    if (task && st.taskTracker) st.taskTracker.markSendFailed(task.taskId, 'no live thread ' + id);
    return Promise.resolve({ ok: false, code: 'no_such_thread', message: 'no live thread ' + id });
  }
  try {
    var wake = this.makeUserMessage(text);
    if (task && st.taskTracker && typeof st.taskTracker.prepareSend === 'function') {
      st.taskTracker.prepareSend(task.taskId, id, wake.id);
    }
    agent.send(wake, deliveryTarget, true);
    this.touch(id, { watching: true });
    if (task && st.taskTracker) st.taskTracker.markSent(task.taskId, id, wake.id, deliveryTarget);
    this.armReply(id, wake.id, task ? { callGen: task.callGen, taskId: task.taskId } : undefined);
    if (!st.liveMode && !task) st.queue.push('Got it.', 1);
    return Promise.resolve({ ok: true, id: id, wakeId: wake.id, taskId: task ? task.taskId : '' });
  } catch (err) {
    if (task && st.taskTracker) st.taskTracker.markSendFailed(task.taskId, String(err && err.message || err));
    return Promise.resolve({ ok: false, code: 'delivery_failed', message: String(err && err.message || err) });
  }
};

ThreadManager.prototype.interrupt = function (id, opts) {
  var st = this.state;
  var silent = !!(opts && opts.silent === true);
  var keepInbox = !!(opts && opts.keepInbox === true);
  var lang = st.voice && typeof st.voice.language === 'string'
    ? st.voice.language.trim().toLowerCase().split('-')[0]
    : 'ru';
  var ack = lang === 'en' ? 'Stopping the current task.' : 'Останавливаю текущую задачу.';
  var agent = liveAgent(st, id);
  if (agent) {
    try { agent.cancel({ kind: 'user' }, { keepInbox: keepInbox }); }
    catch (err) { return Promise.resolve({ ok: false, code: 'interrupt_failed', message: String(err && err.message || err) }); }
    this.touch(id, { status: 'idle', watching: true });
    this.clearReply(id);
    releaseThinking(st, id, 'thread-interrupt');
    if (!silent) st.queue.push(ack, 1, { source: 'ack' });
    return Promise.resolve({ ok: true, id: id });
  }
  var subagents = st.svc.subagents;
  if (subagents) {
    try {
      subagents.interrupt(id, { kind: 'user', parentSessionId: id });
      releaseThinking(st, id, 'subagent-interrupt');
      if (!silent) st.queue.push(ack, 1, { source: 'ack' });
      return Promise.resolve({ ok: true, id: id });
    } catch (err) {
      return Promise.resolve({ ok: false, code: 'interrupt_failed', message: String(err && err.message || err) });
    }
  }
  return Promise.resolve({ ok: false, code: 'service_unavailable', message: 'agents/subagents unavailable' });
};

ThreadManager.prototype.summarize = function (id) {
  var st = this.state;
  var sq = st.svc.sessionQuery;
  if (!sq) return Promise.resolve({ ok: false, code: 'service_unavailable', message: 'sessionQuery unavailable' });
  return sq.readSession(id).then(function (snap) {
    var text = foldSessionText(snap);
    if (!text) { st.queue.push('That thread has nothing new yet.', 1); return { ok: true, text: '' }; }
    st.queue.push(text, 1);
    return { ok: true, text: text.slice(0, 400) };
  }).catch(function (err) {
    return { ok: false, code: 'read_failed', message: String(err && err.message || err) };
  });
};

ThreadManager.prototype.refresh = function () {
  var self = this;
  var st = this.state;
  var sq = st.svc.sessionQuery;
  if (!sq) return Promise.resolve(false);
  return sq.listSessions().then(function (records) {
    var newestTs = 0;
    var recordsArr = records || [];
    for (var rr = 0; rr < recordsArr.length; rr++) {
      var hd = recordsArr[rr] && recordsArr[rr].header;
      if (!hd || typeof hd.id !== 'string' || hd.id.indexOf('voice-') === 0) continue;
      var ts = typeof hd.createdAt === 'number' ? hd.createdAt : 0;
      if (ts < newestTs) continue;
      newestTs = ts;
      if (typeof hd.cwd === 'string' && hd.cwd.length) self.defaultCwd = hd.cwd;
      if (typeof hd.agentPreset === 'string' && hd.agentPreset.length) self.defaultPreset = hd.agentPreset;
    }
    var statusById = new Map();
    var agentsSvc = st.svc.agents;
    if (agentsSvc) {
      try {
        var list = agentsSvc.list() || [];
        for (var i = 0; i < list.length; i++) {
          var a = list[i];
          if (a && typeof a.id === 'string') {
            statusById.set(a.id, a.status === 'running' ? 'running' : (a.status === 'idle' ? 'idle' : 'unknown'));
          }
        }
      } catch (e) { /* ignore */ }
    }
    var ids = [];
    for (var j = 0; j < recordsArr.length; j++) {
      var h = recordsArr[j] && recordsArr[j].header;
      if (!h || typeof h.id !== 'string') continue;
      if (!self.registry.has(h.id)) {
        self.registry.set(h.id, {
          title: '',
          status: statusById.get(h.id) || 'unknown',
          lastActivity: typeof h.createdAt === 'number' ? h.createdAt : 0,
          watching: false,
        });
      }
      ids.push(h.id);
    }
    function applyStatuses() {
      for (var pair of statusById) {
        var e = self.registry.get(pair[0]);
        if (e) e.status = pair[1];
      }
      return true;
    }
    if (ids.length && sq.readTitleSnapshots) {
      return sq.readTitleSnapshots(ids).then(function (obs) {
        var arr = obs || [];
        for (var k = 0; k < arr.length; k++) {
          var o = arr[k];
          if (!o || o.status !== 'fulfilled' || typeof o.sessionId !== 'string') continue;
          var title = '';
          if (o.value && o.value.title && typeof o.value.title.title === 'string') title = o.value.title.title;
          var e = self.registry.get(o.sessionId);
          if (e && title) e.title = title;
        }
        return applyStatuses();
      });
    }
    return applyStatuses();
  }).catch(function () { return false; });
};

ThreadManager.prototype.rows = function () {
  var out = [];
  for (var entry of this.registry) {
    var e = entry[1];
    out.push({ id: entry[0], title: e.title, status: e.status, lastActivity: e.lastActivity, watching: e.watching });
  }
  out.sort(function (x, y) { return y.lastActivity - x.lastActivity; });
  return out;
};

ThreadManager.prototype.current = function () {
  var rows = this.rows();
  for (var i = 0; i < rows.length; i++) {
    if (this.isLive(rows[i].id) && isNonEmptyString(rows[i].title)) return rows[i];
  }
  for (var j = 0; j < rows.length; j++) {
    if (this.isLive(rows[j].id)) return rows[j];
  }
  return rows.length ? rows[0] : null;
};

ThreadManager.prototype.watching = function (id) {
  var e = this.registry.get(id);
  return !!e && e.watching === true;
};

ThreadManager.prototype.announce = function (id, kind, text) {
  var st = this.state;
  if (!this.watching(id)) return false;
  if (st.liveMode) {
    st.captions.push('status', text);
    return false;
  }
  if (!st.voice.enabled || st.muted || !st.voice.autoSpeakReports) return false;
  var now = Date.now();
  var last = this.lastSpoke.get(id) || {};
  if (typeof last[kind] === 'number' && now - last[kind] < TIMING.THROTTLE_MS) return false;
  last[kind] = now;
  this.lastSpoke.set(id, last);
  st.queue.push(text, 2, { source: 'system', taskId: id });
  return true;
};

ThreadManager.prototype.statusSummary = function () {
  var rows = this.rows();
  var running = 0;
  var idle = 0;
  var titled = [];
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].status === 'running') running++;
    else if (rows[i].status === 'idle') idle++;
    if (isNonEmptyString(rows[i].title) && rows[i].title.indexOf('session-') !== 0 && titled.length < 3) {
      titled.push('«' + rows[i].title + '»');
    }
  }
  if (rows.length === 0) return 'Активных чатов пока нет.';
  var parts = [];
  if (running) parts.push('выполняется ' + running);
  if (idle) parts.push('в ожидании ' + idle);
  var summary = 'Всего чатов: ' + rows.length + (parts.length ? ' (' + parts.join(', ') + ')' : '') + '.';
  if (this.state && this.state.agentProgress && this.state.agentProgress.busy) {
    var ap = this.state.agentProgress;
    summary = 'Сейчас в работе: ' + (ap.text || (ap.tool ? ('инструмент ' + ap.tool) : 'выполняю задачу')) +
      (ap.step ? (' (шаг ' + ap.step + ')') : '') + '. ' + summary;
  }
  if (titled.length) summary += ' Последние: ' + titled.join(', ') + '.';
  return summary.slice(0, 400);
};

module.exports = { ThreadManager: ThreadManager };
