'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { ROUTER_REASONING_EFFORT } = require('../../../shared/protocol.js');
var { isNonEmptyString, deterministicRoute, parseRouterJson } = require('../../../shared/text-utils.js');
var { currentModel, collectStream, resolveTarget } = require('../utils.js');
var { releaseThinking } = require('./fsm.js');
var { recordCallEntry } = require('../calls/call-store.js');

var ROUTER_SYSTEM =
  'You route a spoken request spoken to a coding-assistant harness into one verb. ' +
  'Answer ONLY with one JSON object, no prose, no markdown fences:\n' +
  '{"verb":"create_thread|message_thread|status|interrupt|summarize|speak_only|route_current","threadTitle?":"string","text?":"string"}\n' +
  'Rules: creating work => create_thread (threadTitle = short title, text = the full request). ' +
  'Adding to an existing thread => message_thread (text = the message). ' +
  'Asking what is happening => status. Stopping work => interrupt. ' +
  'Summarizing a thread => summarize (threadTitle = optional thread id). ' +
  'Pure speech with no action => speak_only (text = what to say). ' +
  'Conversational chatter, questions or replies to the assistant => route_current. ' +
  'Anything uncertain => route_current (text = the raw request).';

function recordRoute(state, source, verb, reason, startedAt, model, logger) {
  var diag = {
    ts: Date.now(),
    source: source,
    verb: verb,
    reason: reason || null,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    provider: model && model.provider || null,
    model: model && model.model || null,
    reasoningEffort: model && model.provider ? ROUTER_REASONING_EFFORT : null,
  };
  state.routeDiag = diag;
  var detail = reason ? ' (' + reason + ')' : '';
  state.captions.push('status', 'route: ' + verb + ' via ' + source + detail);
  (logger || console).log('[dsh-voice-live:router] ' + verb + ' via ' + source + detail + ' in ' + diag.elapsedMs + 'ms');
}

function IntentRouter(state, ctx, logger) {
  this.state = state;
  this.ctx = ctx;
  this.logger = logger || console;
}

IntentRouter.prototype.route = function (transcript) {
  var st = this.state;
  var startedAt = Date.now();
  var local = deterministicRoute(transcript);
  if (local) {
    recordRoute(st, 'deterministic', local.verb, null, startedAt, null, this.logger);
    return this.execute(transcript, local);
  }
  var llm = st.svc.llm;
  var model = currentModel(st.svc);
  if (st.liveMode && st.voiceChat && st.voice.fastChat !== false) {
    recordRoute(st, 'voice-chat', 'voice_chat', null, startedAt, model, this.logger);
    return st.voiceChat.respond(transcript);
  }
  if (!llm || !model.provider) {
    recordRoute(st, 'fallback', 'route_current', 'model_unavailable', startedAt, model, this.logger);
    return this.execute(transcript, { verb: 'route_current', text: transcript });
  }
  var options = {
    provider: model.provider,
    model: model.model,
    purpose: 'voice-intent-router',
    reasoningEffort: ROUTER_REASONING_EFFORT,
    messages: [{ role: 'user', content: [{ type: 'text', text: transcript }] }],
    system: ROUTER_SYSTEM,
    temperature: 0,
    maxTokens: 160,
  };
  var modelResult = Promise.resolve().then(function () {
    return collectStream(llm.stream(options));
  }).then(function (raw) {
    return { kind: 'model', raw: raw };
  }, function () {
    return { kind: 'error' };
  });
  var deadline = this.ctx.timeout(TIMING.ROUTER_TIMEOUT_MS).then(function () { return { kind: 'timeout' }; });
  return Promise.race([modelResult, deadline]).then(function (result) {
    if (result.kind === 'error') {
      recordRoute(st, 'fallback', 'route_current', 'model_error', startedAt, model, this.logger);
      return this.execute(transcript, { verb: 'route_current', text: transcript });
    }
    var parsed = result.kind === 'model' ? parseRouterJson(result.raw) : null;
    if (!parsed) {
      var reason = result.kind === 'timeout' ? 'timeout' : 'invalid_json';
      recordRoute(st, 'fallback', 'route_current', reason, startedAt, model, this.logger);
      return this.execute(transcript, { verb: 'route_current', text: transcript });
    }
    recordRoute(st, 'llm', parsed.verb, null, startedAt, model, this.logger);
    return this.execute(transcript, parsed);
  }.bind(this));
};

IntentRouter.prototype.execute = function (rawTranscript, parsed) {
  var st = this.state;
  var tm = st.threads;
  var verb = parsed.verb;
  var text = parsed.text || rawTranscript;
  var task = parsed.task || null;
  if (verb === 'create_thread') {
    var createdTask = task || (st.taskTracker && typeof st.taskTracker.createTask === 'function'
      ? st.taskTracker.createTask({ originSessionId: st.boundSessionId || st.conversationId || '', title: parsed.threadTitle, text: text })
      : null);
    return tm.create(parsed.threadTitle, text, createdTask ? { task: createdTask } : undefined).then(function (r) {
      return { verb: verb, ok: r.ok, id: r.id, title: r.title, wakeId: r.wakeId || '', taskId: r.taskId || '' };
    });
  }
  if (verb === 'message_thread') {
    var target = resolveTarget(tm, parsed.threadTitle);
    var msgTask = task || (st.taskTracker && typeof st.taskTracker.createTask === 'function'
      ? st.taskTracker.createTask({ originSessionId: st.boundSessionId || st.conversationId || '', targetSessionId: target ? target.id : '', text: text })
      : null);
    if (!target) {
      return tm.create(null, text, msgTask ? { task: msgTask } : undefined).then(function (r) {
        return { verb: 'create_thread', ok: r.ok, id: r.id, title: r.title, wakeId: r.wakeId || '', taskId: r.taskId || '' };
      });
    }
    return tm.message(target.id, text, msgTask ? { task: msgTask } : undefined).then(function (r) {
      return { verb: verb, ok: r.ok, id: target.id, wakeId: r.wakeId || '', taskId: r.taskId || '' };
    });
  }
  if (verb === 'status') {
    return tm.refresh().then(function () {
      var summary = tm.statusSummary();
      st.queue.push(summary, 2);
      return { verb: verb, ok: true, summary: summary };
    });
  }
  if (verb === 'interrupt') {
    var hasActiveSpeech = !!(st.queue && st.queue.active);
    // Explicit silence phrases ("замолчи", "тихо") or bare "стоп"/"хватит" while TTS is speaking
    // only silence speech and never cancel a running agent task.
    if (parsed.speechOnly === true || (!parsed.explicit && !isNonEmptyString(parsed.threadTitle) && hasActiveSpeech)) {
      if (st.voiceChat) st.voiceChat.cancel('speech-stop');
      if (st.conn && !st.conn.closed && st.queue && typeof st.queue.cancelAll === 'function') {
        st.queue.cancelAll();
      } else if (st.queue) {
        if (Array.isArray(st.queue.pending)) st.queue.pending.length = 0;
        st.queue.active = null;
      }
      if (st.fsm && st.fsm.phase === 'speaking') {
        st.fsm.transition(st.liveMode ? 'listening' : 'ready', 'speech-stop');
      }
      return Promise.resolve({ verb: verb, ok: true, speechOnly: true });
    }
    var wasGoodbyeConfirm = !!(st.goodbyeConfirmPending && (!st.goodbyeConfirmAt || (Date.now() - st.goodbyeConfirmAt) <= 45000));
    st.goodbyeConfirmPending = false;
    st.goodbyeConfirmAt = 0;
    var preferredInterruptId = (st.agentProgress && st.agentProgress.sessionId) || st.boundSessionId || st.conversationId;
    if (st.taskTracker && typeof st.taskTracker.cancelByHint === 'function') {
      var callGenBefore = (typeof st.callGen === 'number') ? st.callGen : 0;
      var hintSessionId = !isNonEmptyString(parsed.threadTitle) ? (preferredInterruptId || '') : (resolveTarget(tm, parsed.threadTitle) || {}).id || '';
      var routerSelf = this;
      return st.taskTracker.cancelByHint({ sessionId: hintSessionId }).then(function (r) {
        if (((typeof st.callGen === 'number') ? st.callGen : 0) !== callGenBefore) {
          return { verb: verb, ok: r.ok, code: r.code, message: r.message, status: r.status, task: r.task };
        }
        if (st.voiceChat && typeof st.voiceChat.cancel === 'function') st.voiceChat.cancel('user-interrupt');
        st.chatProgress = null;
        var isEnRouter = String(st.voice && st.voice.language || 'ru').trim().toLowerCase().indexOf('en') === 0;
        if (wasGoodbyeConfirm && typeof st.beginGoodbye === 'function') {
          var gbMsg = (r && r.ok)
            ? (isEnRouter ? 'Stopping the task and ending the call. Bye!' : 'Останавливаю задачу и завершаю звонок. До связи!')
            : (isEnRouter ? 'Could not confirm which task to stop. Ending the call — you can stop it in the chat. Bye!' : 'Не удалось точно подтвердить задачу для остановки, завершаю звонок — остановить можно в чате. До связи!');
          var gbStarted = st.beginGoodbye(gbMsg);
          if (gbStarted === false) {
            recordCallEntry(st, 'assistant', gbMsg, 'ack');
            if (!st.queue || typeof st.queue.push !== 'function' || !st.queue.push(gbMsg, 0, { source: 'ack' })) {
              releaseThinking(st, null, 'user-interrupt');
            }
          }
          return { verb: verb, ok: r.ok, code: r.code, message: r.message, status: r.status, task: r.task };
        }
        var replyMsg = (r && r.ok)
          ? (r.status === 'stopped'
            ? (isEnRouter ? 'Task stopped.' : 'Задача остановлена.')
            : (isEnRouter ? 'Stopping the current task.' : 'Хорошо, останавливаю текущую задачу.'))
          : ((r && isNonEmptyString(r.message))
            ? r.message
            : (isEnRouter ? 'Could not confirm which task is running.' : 'Не удалось подтвердить, какая задача выполняется.'));
        recordCallEntry(st, 'assistant', replyMsg, 'ack');
        var intQueued = (st.queue && typeof st.queue.push === 'function')
          ? st.queue.push(replyMsg, 0, { source: 'ack' })
          : false;
        if (!intQueued) releaseThinking(st, null, 'user-interrupt');
        return { verb: verb, ok: r.ok, code: r.code, message: r.message, status: r.status, task: r.task };
      }).catch(function (err) {
        if (routerSelf.logger) {
          routerSelf.logger.error('[dsh-voice-live:router] interrupt failed: ' + String(err && err.message || err));
        }
        if (((typeof st.callGen === 'number') ? st.callGen : 0) === callGenBefore) {
          var isEnErr = String(st.voice && st.voice.language || 'ru').trim().toLowerCase().indexOf('en') === 0;
          var errMsg = isEnErr ? 'Could not stop the task. Please check the chat.' : 'Не удалось подтвердить остановку задачи — проверь её в чате.';
          if (wasGoodbyeConfirm && typeof st.beginGoodbye === 'function') {
            if (st.beginGoodbye(errMsg + (isEnErr ? ' Bye!' : ' До связи!')) === false) {
              releaseThinking(st, null, 'user-interrupt-error');
            }
          } else {
            recordCallEntry(st, 'assistant', errMsg, 'ack');
            if (!st.queue || typeof st.queue.push !== 'function' || !st.queue.push(errMsg, 0, { source: 'ack' })) {
              releaseThinking(st, null, 'user-interrupt-error');
            }
          }
        }
        return { verb: verb, ok: false, code: 'interrupt_failed' };
      });
    }
    if (st.voiceChat) st.voiceChat.cancel('user-interrupt');
    if (st.pendingTurns && typeof st.pendingTurns.clear === 'function') st.pendingTurns.clear('user-interrupt');
    st.chatProgress = null;
    st.agentProgress = null;
    if (st.conn && !st.conn.closed && st.queue && typeof st.queue.cancelAll === 'function') {
      st.queue.cancelAll();
    }
    var t2 = null;
    if (!isNonEmptyString(parsed.threadTitle)) {
      if (isNonEmptyString(preferredInterruptId) && tm.isLive(preferredInterruptId)) {
        t2 = { id: preferredInterruptId };
      }
    }
    if (!t2) t2 = resolveTarget(tm, parsed.threadTitle);
    if (!t2) return Promise.resolve({ verb: verb, ok: false, code: 'no_such_thread' });
    return tm.interrupt(t2.id, { keepInbox: true }).then(function (r) { return { verb: verb, ok: r.ok, id: t2.id }; });
  }
  if (verb === 'summarize') {
    var t3 = resolveTarget(tm, parsed.threadTitle);
    if (!t3) return Promise.resolve({ verb: verb, ok: false, code: 'no_such_thread' });
    return tm.summarize(t3.id).then(function (r) { return { verb: verb, ok: r.ok, id: t3.id }; });
  }
  if (verb === 'speak_only') {
    if (isNonEmptyString(parsed.text)) st.queue.push(parsed.text, 1);
    return Promise.resolve({ verb: verb, ok: true, spoken: isNonEmptyString(parsed.text) });
  }
  var bound = null;
  if (isNonEmptyString(st.boundSessionId) && tm.isLive(st.boundSessionId)) {
    bound = { id: st.boundSessionId };
  }
  var now = bound || tm.current();
  if (now) {
    st.conversationId = now.id;
    return tm.message(now.id, text, task ? { task: task } : undefined).then(function (r) {
      return { verb: verb, ok: r.ok, id: now.id, wakeId: r.wakeId || '', taskId: r.taskId || '', fallback: false };
    });
  }
  return tm.create(null, text, task ? { task: task } : undefined).then(function (r) {
    if (r.ok) st.conversationId = r.id;
    return { verb: verb, ok: r.ok, id: r.id, wakeId: r.wakeId || '', taskId: r.taskId || '', fallback: true };
  });
};

module.exports = {
  ROUTER_SYSTEM: ROUTER_SYSTEM,
  IntentRouter: IntentRouter,
};
