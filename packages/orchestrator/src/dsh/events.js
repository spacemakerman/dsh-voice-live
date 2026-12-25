'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { extractTypedUserMessage, threadName } = require('../utils.js');
var { releaseThinking } = require('../core/fsm.js');
var { recordCallEntry } = require('../calls/call-store.js');

function registerEvents(state, ctx, logger) {
  var log = logger || console;
  ctx.on('agent/status', function (payload) {
    try {
      var agent = payload && payload.agent;
      var id = agent && typeof agent.id === 'string' ? agent.id : null;
      if (!id) return;
      var status = payload.status === 'running' ? 'running' : (payload.status === 'idle' ? 'idle' : 'unknown');
      var entry = state.threads.registry.get(id);
      if (entry) { entry.status = status; entry.lastActivity = Date.now(); }
      if (status === 'idle') {
        var w = state.replyWatch.get(id);
        if (w) {
          if (Date.now() - w.armedAt > TIMING.REPLY_WATCH_MAX_MS) {
            state.replyWatch.delete(id);
            releaseThinking(state, id, 'reply-expired');
          } else {
            var spoke = state.threads.speakReply(id);
            if (!spoke && w.claimed) releaseThinking(state, id, 'empty-reply');
          }
        } else if (state.agentProgress && state.agentProgress.sessionId === id) {
          releaseThinking(state, id, 'agent-idle');
        }
      }
      var ruStatus = status === 'running' ? 'выполняется' : (status === 'idle' ? 'готова' : status);
      state.threads.announce(id, 'status', 'Задача «' + threadName(state, id) + '» ' + ruStatus);
    } catch (e) { log.error('[dsh-voice-live] agent/status listener: ' + String(e && e.message || e)); }
  });

  ctx.on('agent/error', function (payload) {
    try {
      var id = payload && payload.agent && typeof payload.agent.id === 'string' ? payload.agent.id : null;
      if (!id) return;
      state.threads.announce(id, 'error', 'Задача «' + threadName(state, id) + '» завершилась с ошибкой');
      state.captions.push('error', 'thread error: ' + threadName(state, id));
      state.replyWatch.delete(id);
      releaseThinking(state, id, 'agent-error');
    } catch (e) { log.error('[dsh-voice-live] agent/error listener: ' + String(e && e.message || e)); }
  });

  ctx.on('agent/turn-stopping', function (payload) {
    try {
      var id = payload && payload.agent && typeof payload.agent.id === 'string' ? payload.agent.id : null;
      if (!id) return;
      var entry = state.threads.registry.get(id);
      if (entry) entry.lastActivity = Date.now();
    } catch (e) { /* ignore */ }
  });

  ctx.on('subagent/end', function (info) {
    try {
      var childId = info && typeof info.id === 'string' ? info.id : null;
      if (!childId) return;
      var reason = info.stopReason === 'complete' ? 'finished' : 'settled';
      state.threads.announce(childId, 'end', 'Thread "' + threadName(state, childId) + '" ' + reason);
    } catch (e) { log.error('[dsh-voice-live] subagent/end listener: ' + String(e && e.message || e)); }
  });

  ctx.on('goal/changed', function (payload) {
    try {
      var id = payload && payload.agent && typeof payload.agent.id === 'string' ? payload.agent.id : null;
      if (!id) return;
      var label = '';
      var change = payload.change;
      if (change) {
        if (typeof change.action === 'string' && change.action.length) label = change.action;
        else if (typeof change.phase === 'string' && change.phase.length) label = change.phase;
        else label = 'changed';
      }
      state.threads.announce(id, 'goal', 'Goal ' + label + ' on "' + threadName(state, id) + '"');
    } catch (e) { /* ignore */ }
  });

  ctx.on('session/event', function (session, event) {
    try {
      var sid = session && typeof session.id === 'string' ? session.id : null;
      if (!sid) return;
      var w = state.replyWatch.get(sid);
      if (!w) {
        var activeSid = state.boundSessionId || state.conversationId;
        if (state.liveMode && activeSid && sid === activeSid) {
          var typed = extractTypedUserMessage(event);
          if (typed) {
            var newW = state.threads.armReply(sid, typed.id || ('typed-' + Date.now()));
            newW.claimed = true;
            newW.texts = [];
            state.conversationId = sid;
            if (state.voiceChat) state.voiceChat.remember('user', typed.text);
            recordCallEntry(state, 'user', typed.text, 'typed');
            if (!state.queue.active) {
              var ackLang = state.voice && typeof state.voice.language === 'string'
                ? state.voice.language.trim().toLowerCase().split('-')[0] : 'ru';
              var ack = ackLang === 'en' ? 'Got your message, checking now.' : 'Вижу сообщение, сейчас посмотрю.';
              state.queue.push(ack, 1);
            }
          }
        }
        return;
      }
      if (Date.now() - w.armedAt > TIMING.REPLY_WATCH_MAX_MS) {
        state.replyWatch.delete(sid);
        releaseThinking(state, sid, 'watch-expired');
        return;
      }
      state.threads.touchReply(sid, event);
    } catch (e) { /* observer must never throw into session publication */ }
  });

  ctx.on('agent/inbox/claimed', function (payload) {
    try {
      var m = payload && payload.message;
      var msgId = m && typeof m.id === 'string' ? m.id : null;
      if (!msgId) return;
      var agent = payload && payload.agent;
      var id = agent && typeof agent.id === 'string' ? agent.id : null;
      if (id) state.threads.claimReply(id, msgId);
      else state.threads.claimReplyByMessageId(msgId);
    } catch (e) { /* ignore */ }
  });
}

module.exports = { registerEvents: registerEvents };
