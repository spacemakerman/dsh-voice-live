'use strict';

var { TIMING, VOICE_DEFAULTS } = require('../../../shared/defaults.js');
var { normalizeVadSensitivity, normalizeUtterancePauseMs } = require('../../../shared/catalog.js');
var { hasOwn, isNonEmptyString, clampInt, resolveUiLocale } = require('../../../shared/text-utils.js');
var { readVoice, savePersistedVoiceSettings } = require('../config/settings.js');
var { detectProviders } = require('../config/credentials.js');
var { releaseThinking } = require('../core/fsm.js');
var {
  voiceCallsDir,
  ensureCallSession,
  recordCallEntry,
  loadCallSummariesFromDisk,
  finalizeCallSession,
} = require('../calls/call-store.js');
var { fetchCartesiaVoices } = require('../catalog/cartesia-voices.js');
var { detectLocalSttStatus } = require('../stt/local-status.js');
var { mintToken } = require('../transport/ws-upgrade.js');
var { closeConn, stopHelper, applyPowerState, cancelPendingUtterance, extendPendingUtterance, diagLog } = require('../transport/helper-process.js');

function readUiLocale(state) {
  try {
    var svc = state && state.svc && state.svc.settings;
    if (svc && typeof svc.get === 'function') {
      var loc = svc.get('locale');
      if (loc && typeof loc.preference === 'string' && loc.preference.trim()) {
        return resolveUiLocale(loc.preference);
      }
    }
  } catch (_) { /* ignore */ }
  var v = state && state.voice;
  return resolveUiLocale(v && typeof v.language === 'string' ? v.language : 'en');
}

function snapshotState(state) {
  var v = state.voice || readVoice(state);
  if (state.pendingTurns && typeof state.pendingTurns.checkModelSwitch === 'function') {
    state.pendingTurns.checkModelSwitch();
  }
  return {
    phase: state.fsm.phase,
    uiLocale: readUiLocale(state),
    muted: state.muted,
    listening: state.listening,
    liveMode: state.liveMode === true,
    partial: state.lastPartial || '',
    lastError: state.lastError || '',
    lastIdleNotice: state.lastIdleNotice || '',
    idleWarning: state.idleWarning || null,
    boundSessionId: state.boundSessionId || null,
    agentProgress: state.agentProgress || null,
    chatProgress: state.chatProgress || null,
    pendingTurn: (state.pendingTurns && typeof state.pendingTurns.snapshot === 'function') ? state.pendingTurns.snapshot() : null,
    tasks: (state.taskTracker && typeof state.taskTracker.snapshot === 'function') ? state.taskTracker.snapshot() : [],
    chat: state.chatDiag || null,
    captions: state.captions.recent(50),
    speaking: state.queue.active ? state.queue.active.text : '',
    helper: { running: state.helper.alive, ready: state.helper.ready, pid: state.helper.pid },
    models: {
      stt: v.sttModel || VOICE_DEFAULTS.sttModel,
      tts: v.ttsModel || VOICE_DEFAULTS.ttsModel,
      voice: v.voiceName || VOICE_DEFAULTS.voiceName,
      language: v.language || VOICE_DEFAULTS.language,
    },
    sttBackend: state.sttBackend || null,
    ttsBackend: state.ttsBackend || null,
    filters: {
      gender: v.ttsGenderFilter || VOICE_DEFAULTS.ttsGenderFilter,
    },
    speakerMuted: v.speakerMuted === true,
    bargeInEnabled: v.bargeInEnabled !== false,
    vadSensitivity: normalizeVadSensitivity(v.vadSensitivity),
    utterancePauseMs: normalizeUtterancePauseMs(v.utterancePauseMs),
    vadEngine: v.vadEngine === 'silero' ? 'silero' : (v.vadEngine === 'off' ? 'off' : 'energy'),
    lastCallSummary: state.lastCallSummary || null,
    speechRate: (typeof v.speechRate === 'number' && isFinite(v.speechRate)) ? Math.max(0.5, Math.min(2.5, v.speechRate)) : 1,
    providers: detectProviders(),
    threads: state.threads.rows().length,
    enabled: v.enabled,
    mode: v.mode,
    hotkey: v.hotkey || '',
    router: state.routeDiag,
  };
}

function createRpcHandlers(state, ctx, pkgDir, logger) {
  var log = logger || console;
  return {
    'voice.handshake': function () {
      return { ok: true, token: mintToken(state), expiresIn: TIMING.TOKEN_TTL_MS / 1000 };
    },
    'voice.state.get': function () {
      return { ok: true, state: snapshotState(state) };
    },
    'voice.listen.start': function (args) {
      var v = readVoice(state);
      if (!v.enabled) return { ok: false, error: { code: 'disabled', message: 'voice disabled' } };
      if (!state.conn || state.conn.closed) return { ok: false, error: { code: 'no_session', message: 'no active voice session' } };
      if (state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause()) {
        var isEnPause = readUiLocale(state) === 'en';
        return {
          ok: false,
          error: {
            code: 'model_paused',
            message: isEnPause
              ? 'Active model is unavailable — voice input is paused.'
              : 'Рабочая модель недоступна — голосовой ввод приостановлен.',
          },
        };
      }
      var msg = { type: 'listen.start', commit: 'vad' };
      if (args && (args.commit === 'manual' || args.commit === 'vad')) msg.commit = args.commit;
      if (args && args.ifNeeded) msg.ifNeeded = true;
      if (args && isNonEmptyString(args.language)) msg.language = args.language;
      if (args && typeof args.sessionId === 'string') {
        var nextBoundSid = args.sessionId.trim();
        state.boundSessionId = nextBoundSid || null;
        state.conversationId = nextBoundSid || null;
      }
      var wasLiveMode = state.liveMode === true;
      var isResume = !!(args && (args.ifNeeded || args.resume));
      state.liveMode = !(args && args.mode === 'ptt');
      if (state.liveMode) {
        if (!wasLiveMode || state.pendingGoodbye) {
          state.callGen = (state.callGen || 0) + 1;
          state.pendingGoodbye = false;
          state.goodbyeGen = (state.goodbyeGen || 0) + 1;
          state.goodbyeConfirmPending = false;
          state.goodbyeConfirmAt = 0;
        } else if (!isResume) {
          state.goodbyeConfirmPending = false;
          state.goodbyeConfirmAt = 0;
        }
        ensureCallSession(state);
        if (state.idleWatchdog) {
          if (!wasLiveMode || !state.idleWatchdog.active) state.idleWatchdog.start();
          else if (!isResume) state.idleWatchdog.touchActivity();
        }
      } else if (state.idleWatchdog) {
        state.idleWatchdog.stop();
      }
      state.lastError = '';
      state.lastPartial = '';
      state.tunnel.sendJson(msg);
      state.listening = true;
      state.fsm.transition('listening', 'rpc-listen-start');
      if (state.liveMode && state.goodbyeConfirmPending) {
        diagLog(state, 'rpc.listen.start', { ifNeeded: !!(args && args.ifNeeded), resume: !!(args && args.resume) });
      }
      return { ok: true };
    },
    'voice.listen.stop': function () {
      state.liveMode = false;
      state.listening = false;
      state.lastPartial = '';
      cancelPendingUtterance(state);
      if (state.idleWatchdog) state.idleWatchdog.stop();
      if (!state.conn || state.conn.closed) return { ok: false, error: { code: 'no_session', message: 'no active voice session' } };
      state.tunnel.sendJson({ type: 'listen.stop' });
      state.fsm.transition('ready', 'rpc-listen-stop');
      return { ok: true };
    },
    'voice.listen.pause': function () {
      state.listening = false;
      state.lastPartial = '';
      cancelPendingUtterance(state);
      if (!state.conn || state.conn.closed) return { ok: true };
      state.tunnel.sendJson({ type: 'listen.stop' });
      state.fsm.transition('ready', 'rpc-listen-pause');
      return { ok: true };
    },
    'voice.activity.touch': function (args) {
      if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
      if (state.liveMode && args && args.speaking === true) {
        extendPendingUtterance(state, ctx, log);
      }
      return { ok: true };
    },
    'voice.call.stop': function (args) {
      var reason = (args && args.reason === 'idle') ? 'idle' : 'stop';
      var stopTaskId = (args && isNonEmptyString(args.stopTaskId)) ? args.stopTaskId : '';
      // Increment callGen before clearing so late timers/replies/TTS from this call are suppressed.
      state.callGen = (state.callGen || 0) + 1;
      if (state.idleWatchdog) state.idleWatchdog.stop();
      cancelPendingUtterance(state);
      if (state.voiceChat) state.voiceChat.cancel('call-stop');
      if (state.pendingTurns && typeof state.pendingTurns.clear === 'function') state.pendingTurns.clear('call-stop');
      state.pendingGoodbye = false;
      state.goodbyeConfirmPending = false;
      state.goodbyeConfirmAt = 0;
      state.goodbyeGen = (state.goodbyeGen || 0) + 1;
      state.liveMode = false;
      state.listening = false;
      state.lastPartial = '';
      finalizeCallSession(state, ctx, reason, log);
      if (state.conn && !state.conn.closed) {
        state.tunnel.sendJson({ type: 'listen.stop' });
        state.queue.cancelAll();
        state.fsm.transition('ready', 'rpc-call-stop');
      } else {
        state.queue.pending.length = 0;
        state.queue.active = null;
      }
      if (stopTaskId && state.taskTracker && typeof state.taskTracker.cancelTask === 'function') {
        return state.taskTracker.cancelTask(stopTaskId).then(function (taskCancel) {
          return { ok: true, taskCancel: taskCancel };
        });
      }
      return { ok: true };
    },
    'voice.tasks.list': function (args) {
      if (!state.taskTracker || typeof state.taskTracker.snapshot !== 'function') {
        return { ok: true, tasks: [] };
      }
      return { ok: true, tasks: state.taskTracker.snapshot({ sessionId: args && args.sessionId }) };
    },
    'voice.task.cancel': function (args) {
      if (!args || !isNonEmptyString(args.taskId)) {
        return { ok: false, code: 'bad_args', message: 'taskId expected' };
      }
      if (!state.taskTracker || typeof state.taskTracker.cancelTask !== 'function') {
        var isEnUnavail = readUiLocale(state) === 'en';
        return {
          ok: false,
          code: 'unavailable',
          message: isEnUnavail
            ? 'Could not confirm which task is running.'
            : 'Не удалось подтвердить, какая задача выполняется.',
        };
      }
      return state.taskTracker.cancelTask(args.taskId);
    },
    'voice.task.dismiss': function (args) {
      if (!args || !isNonEmptyString(args.taskId)) {
        return { ok: false, code: 'bad_args', message: 'taskId expected' };
      }
      var dismissed = !!(state.taskTracker && typeof state.taskTracker.dismiss === 'function' && state.taskTracker.dismiss(args.taskId));
      return { ok: dismissed };
    },
    'voice.calls.list': function (args) {
      loadCallSummariesFromDisk(state);
      var filterSid = (args && isNonEmptyString(args.sessionId)) ? String(args.sessionId) : '';
      var list = state.callSummaries || [];
      if (filterSid) list = list.filter(function (c) { return c && c.sessionId === filterSid; });
      return {
        ok: true,
        dir: voiceCallsDir(),
        calls: list.map(function (c) {
          return {
            id: c.id, status: c.status, startedAt: c.startedAt, endedAt: c.endedAt,
            reason: c.reason, sessionId: c.sessionId, count: c.count,
            summary: c.summary, fileName: c.fileName, filePath: c.filePath,
          };
        }),
      };
    },
    'voice.calls.get': function (args) {
      var id = args && typeof args.id === 'string' ? args.id : '';
      var list = state.callSummaries || [];
      var found = id ? list.find(function (c) { return c.id === id; }) : (state.lastCallSummary || list[0] || null);
      if (!found) {
        loadCallSummariesFromDisk(state);
        list = state.callSummaries || [];
        found = id ? list.find(function (c) { return c.id === id; }) : (state.lastCallSummary || list[0] || null);
      }
      if (!found) return { ok: false, error: { code: 'not_found', message: 'call summary not found' } };
      return { ok: true, call: found };
    },
    'voice.calls.dismiss': function () {
      state.lastCallSummary = null;
      return { ok: true };
    },
    'voice.session.bind': function (args) {
      var prevSid = state.boundSessionId;
      var sid = args && typeof args.sessionId === 'string' && args.sessionId.length ? args.sessionId : null;
      state.boundSessionId = sid;
      if (sid) state.conversationId = sid;
      if (prevSid && sid && prevSid !== sid && state.voiceChat) {
        state.voiceChat.reset('session-switch');
      }
      return { ok: true, sessionId: state.boundSessionId };
    },
    'voice.error.clear': function () {
      state.lastError = '';
      return { ok: true };
    },
    'voice.chat.send': function (args) {
      var raw = args && typeof args.text === 'string' ? args.text : '';
      var text = raw.replace(/\s+/g, ' ').trim();
      if (!text) return { ok: false, error: { code: 'bad_args', message: 'text expected' } };
      if (!state.liveMode) return { ok: false, error: { code: 'no_call', message: 'no active voice call' } };
      if (state.pendingGoodbye) return { ok: false, error: { code: 'call_ending', message: 'call is ending' } };
      if (!state.router || typeof state.router.route !== 'function') {
        return { ok: false, error: { code: 'no_router', message: 'voice router unavailable' } };
      }
      if (text.length > TIMING.VOICE_CHAT_MAX_INPUT_CHARS) text = text.slice(0, TIMING.VOICE_CHAT_MAX_INPUT_CHARS);
      state.lastPartial = '';
      state.lastError = '';
      if (state.idleWatchdog) state.idleWatchdog.touchActivity();
      if (state.fsm.phase === 'speaking' && state.conn && !state.conn.closed && state.queue) {
        state.queue.cancelAll();
      }
      state.captions.push('transcript', text);
      recordCallEntry(state, 'user', text, 'typed');
      if (state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause()) {
        var queuedRes = state.pendingTurns.enqueue(text, { source: 'typed', silent: true });
        return { ok: true, queued: true, count: queuedRes.count };
      }
      state.lastUserTurnText = text;
      state.fsm.transition('thinking', 'typed-input');
      Promise.resolve().then(function () {
        return state.router.route(text);
      }).catch(function (err) {
        log.error('[dsh-voice-live] typed route failed: ' + String(err && err.message || err));
      });
      return { ok: true };
    },
    'voice.pending.retry': function () {
      if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
      if (!state.pendingTurns || typeof state.pendingTurns.retryNow !== 'function') {
        return { ok: false, error: { code: 'no_pending', message: 'nothing pending' } };
      }
      return state.pendingTurns.retryNow().then(function (r) {
        return r && r.ok === false && r.code === 'no_pending'
          ? { ok: false, error: { code: 'no_pending', message: 'nothing pending' } }
          : { ok: true };
      });
    },
    'voice.pending.dismiss': function () {
      if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
      if (state.pendingTurns && typeof state.pendingTurns.dismiss === 'function') state.pendingTurns.dismiss();
      return { ok: true };
    },
    'voice.pending.take': function () {
      if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
      var saved = (state.pendingTurns && typeof state.pendingTurns.takeText === 'function') ? state.pendingTurns.takeText() : '';
      return { ok: true, text: saved };
    },
    'voice.tts.cancel': function () {
      if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
      if (state.liveMode && state.goodbyeConfirmPending) diagLog(state, 'rpc.tts.cancel');
      if (state.conn && !state.conn.closed) {
        state.queue.cancelAll();
      } else {
        state.queue.pending.length = 0;
        state.queue.active = null;
      }
      if (state.liveMode) state.fsm.transition('listening', 'rpc-tts-cancel');
      else if (state.conn && !state.conn.closed) state.fsm.transition('ready', 'rpc-tts-cancel');
      return { ok: true };
    },
    'voice.agent.cancel': function (args) {
      if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
      if (state.taskTracker && typeof state.taskTracker.cancelByHint === 'function') {
        var hint = {
          taskId: args && isNonEmptyString(args.taskId) ? args.taskId : '',
          sessionId: args && isNonEmptyString(args.id) ? args.id : '',
        };
        return state.taskTracker.cancelByHint(hint);
      }
      var targetId = (args && isNonEmptyString(args.id))
        ? args.id
        : (state.agentProgress && state.agentProgress.sessionId) || state.boundSessionId || state.conversationId;
      if (state.voiceChat) state.voiceChat.cancel('agent-cancel');
      if (state.pendingTurns && typeof state.pendingTurns.clear === 'function') state.pendingTurns.clear('agent-cancel');
      state.chatProgress = null;
      state.agentProgress = null;
      if (state.conn && !state.conn.closed && state.queue && typeof state.queue.cancelAll === 'function') {
        state.queue.cancelAll();
      }
      if (!isNonEmptyString(targetId)) {
        releaseThinking(state, null, 'agent-cancel');
        return { ok: false, code: 'no_such_thread' };
      }
      return state.threads.interrupt(targetId).then(function (r) {
        releaseThinking(state, null, 'agent-cancel');
        return r;
      });
    },
    'voice.tts.say': function (args) {
      if (!args || !isNonEmptyString(args.text)) return { ok: false, error: { code: 'bad_args', message: 'text expected' } };
      state.queue.push(args.text, clampInt(args.priority, 0, 3, 0));
      return { ok: true, id: state.queue.active ? state.queue.active.id : null };
    },
    'voice.threads.list': function () {
      return state.threads.refresh().then(function () {
        return { ok: true, threads: state.threads.rows() };
      });
    },
    'voice.thread.create': function (args) {
      var title = args && typeof args.title === 'string' ? args.title : '';
      var text = args && typeof args.text === 'string' ? args.text : '';
      return state.threads.create(title, text);
    },
    'voice.thread.message': function (args) {
      if (!args || !isNonEmptyString(args.id)) return { ok: false, code: 'bad_args', message: 'id expected' };
      return state.threads.message(args.id, args.text || '');
    },
    'voice.thread.interrupt': function (args) {
      if (!args || !isNonEmptyString(args.id)) return { ok: false, code: 'bad_args', message: 'id expected' };
      return state.threads.interrupt(args.id);
    },
    'voice.history.recent': function (args) {
      var n = args && typeof args.limit === 'number' ? Math.floor(args.limit) : undefined;
      return { ok: true, captions: state.captions.recent(n), partial: state.lastPartial || '' };
    },
    'voice.config.get': function () {
      return { ok: true, config: readVoice(state) };
    },
    'voice.config.set': function (args) {
      var svc = state.svc.settings;
      if (!args || typeof args.patch !== 'object' || args.patch === null) {
        return { ok: false, error: { code: 'bad_args', message: 'patch expected' } };
      }
      state.lastError = '';
      var prevVoice = readVoice(state);
      var nextSttModel = hasOwn(args.patch, 'sttModel') ? String(args.patch.sttModel || '') : String(prevVoice.sttModel || '');
      var usesLocalVad = nextSttModel === 'auto' || nextSttModel.indexOf('faster-whisper:') === 0;
      var needsRestart = (
        (hasOwn(args.patch, 'voiceName') && args.patch.voiceName !== prevVoice.voiceName) ||
        (hasOwn(args.patch, 'ttsModel') && args.patch.ttsModel !== prevVoice.ttsModel) ||
        (hasOwn(args.patch, 'sttModel') && args.patch.sttModel !== prevVoice.sttModel) ||
        (usesLocalVad && hasOwn(args.patch, 'vadEngine') && args.patch.vadEngine !== prevVoice.vadEngine) ||
        (hasOwn(args.patch, 'language') && args.patch.language !== prevVoice.language)
      );
      if (!state.settingsRegistered || !svc || typeof svc.update !== 'function') {
        state.voiceOverrides = Object.assign({}, state.voiceOverrides || {}, args.patch);
        if (needsRestart && (state.helper.alive || state.helper.starting)) {
          closeConn(state, 1000, log);
          stopHelper(state, log);
        }
        if (hasOwn(args.patch, 'ttsModel') && args.patch.ttsModel !== prevVoice.ttsModel) {
          state.ttsBackend = null;
        }
        applyPowerState(state, ctx, pkgDir, log);
        savePersistedVoiceSettings(state, log);
        return Promise.resolve({ ok: true, config: readVoice(state), restarted: needsRestart });
      }
      return svc.update('voice', args.patch).then(function () {
        state.voiceOverrides = Object.assign({}, state.voiceOverrides || {}, args.patch);
        if (needsRestart && (state.helper.alive || state.helper.starting)) {
          closeConn(state, 1000, log);
          stopHelper(state, log);
        }
        if (hasOwn(args.patch, 'ttsModel') && args.patch.ttsModel !== prevVoice.ttsModel) {
          state.ttsBackend = null;
        }
        applyPowerState(state, ctx, pkgDir, log);
        savePersistedVoiceSettings(state, log);
        return { ok: true, config: readVoice(state), restarted: needsRestart };
      }).catch(function (err) {
        return { ok: false, error: { code: 'update_failed', message: String(err && err.message || err) } };
      });
    },
    'voice.tts.voices': function (args) {
      var provider = args && typeof args.provider === 'string' ? args.provider : '';
      var model = args && typeof args.model === 'string' ? args.model : '';
      if (provider !== 'cartesia' && model.indexOf('cartesia:') !== 0) {
        return { ok: true, provider: provider || 'gemini', voices: [], total: 0, cached: false };
      }
      return fetchCartesiaVoices(state, !!(args && args.refresh)).then(function (result) {
        return {
          ok: true,
          provider: 'cartesia',
          voices: result.voices,
          total: result.voices.length,
          cached: result.cached,
        };
      }, function (err) {
        return {
          ok: false,
          error: { code: 'voices_unavailable', message: String(err && err.message || err) },
        };
      });
    },
    'voice.stt.status': function (args) {
      return detectLocalSttStatus(state, !!(args && args.refresh));
    },
    'voice.diag.ping': function () {
      return {
        ok: true,
        pong: true,
        ts: Date.now(),
        fsm: state.fsm.phase,
        helper: { running: state.helper.alive, ready: state.helper.ready, pid: state.helper.pid, failed: state.helper.failed },
        conn: !!(state.conn && !state.conn.closed),
        queue: { pending: state.queue.pending.length, active: !!state.queue.active },
        threads: state.threads.registry.size,
        activeThreads: state.threads.rows(),
        recentCaptions: state.captions.recent(20),
        lastCallSummary: state.lastCallSummary ? {
          id: state.lastCallSummary.id,
          status: state.lastCallSummary.status,
          count: state.lastCallSummary.count,
          filePath: state.lastCallSummary.filePath,
          summary: state.lastCallSummary.summary,
        } : null,
        tokens: state.tokens.size,
        router: state.routeDiag,
      };
    },
  };
}

module.exports = {
  snapshotState: snapshotState,
  createRpcHandlers: createRpcHandlers,
};
