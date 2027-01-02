'use strict';

var { normalizeSpeechRate, normalizeVadSensitivity, normalizeUtterancePauseMs, pickVoicePreviewPhrase } = require('../../../shared/catalog.js');
var { isNonSpeechText, classifyNonSpeech } = require('../../../shared/text-utils.js');
var { rpc } = require('../transport/rpc.js');
var { STT_RECONNECT_NOTICE, isTransientSttResetMessage, formatVoiceError } = require('../utils/format.js');

var IDLE_DROP_FALLBACK = 'Связь автоматически завершена из-за отсутствия активности.';

function createCallSession(rt) {
  var callTimerDisposer = null;
  var idleWarnNotice = '';
  var idleNotice = '';
  var pendingGoodbyeEnd = false;
  var pendingGoodbyeTimer = null;
  var bufferedUserText = '';
  var lastPreviewIdx = -1;
  var uiWorkspaceApi = null;

  function clearPendingGoodbyeEnd() {
    pendingGoodbyeEnd = false;
    if (pendingGoodbyeTimer) {
      try { pendingGoodbyeTimer(); } catch (_) { /* ignore */ }
      pendingGoodbyeTimer = null;
    }
  }

  function touchHostActivity() {
    if (rt.store.get().liveActive) rpc('voice.activity.touch');
  }

  function markActivity() {
    var patch = {};
    if (idleWarnNotice) {
      if (rt.store.get().switchStatus === idleWarnNotice) patch.switchStatus = '';
      idleWarnNotice = '';
    }
    if (idleNotice) {
      var curErr = rt.store.get().errorText;
      if (curErr === idleNotice || curErr === IDLE_DROP_FALLBACK || curErr === 'Лайв-чат отключён из-за неактивности.') {
        patch.errorText = '';
      }
      idleNotice = '';
    }
    if (Object.keys(patch).length) rt.store.set(patch);
  }

  function stopCallTimer() {
    if (callTimerDisposer) { try { callTimerDisposer(); } catch (e) {} callTimerDisposer = null; }
    rt.store.set({ callStartedAt: 0, callElapsedSec: 0 });
  }

  function startCallTimer() {
    stopCallTimer();
    var started = Date.now();
    rt.store.set({ callStartedAt: started, callElapsedSec: 0 });
    callTimerDisposer = rt.ctx.interval(function () {
      var st = rt.store.get();
      if (!st.liveActive) { stopCallTimer(); return; }
      var now = Date.now();
      rt.store.set({ callElapsedSec: Math.max(0, Math.floor((now - started) / 1000)) });
    }, 1000);
  }

  function ensureSttListening() {
    var st = rt.store.get();
    if (!st.liveActive || st.userMuted || st.pendingTurn) return;
    if (!rt.mic.state.stream) {
      rt.mic.startMic().then(function (ok) {
        if (ok && rt.store.get().liveActive && !rt.store.get().userMuted) {
          rpc('voice.listen.start', {
            mode: 'live',
            commit: 'vad',
            ifNeeded: true,
            sessionId: rt.store.get().activeSessionId || '',
          });
        }
      });
      return;
    }
    rpc('voice.listen.start', {
      mode: 'live',
      commit: 'vad',
      ifNeeded: true,
      sessionId: st.activeSessionId || '',
    });
  }

  function resumeListeningAfterSpeech(ensureStt) {
    if (pendingGoodbyeEnd) {
      endLiveLocal();
      return;
    }
    var st = rt.store.get();
    var restoreAfterPreview = rt.mic.state.previewMute === true;
    rt.playback.speakSync.active = false;
    rt.playback.speakSync.duration = 0;
    rt.mic.state.suppress = false;
    rt.mic.state.previewMute = false;
    rt.mic.state.ttsStartedAt = 0;
    rt.mic.state.vadVoiceMs = 0;
    rt.mic.state.vadPreRoll.length = 0;
    if (st.liveActive && st.pendingTurn) {
      rt.mic.stopMic();
      rt.store.markLocal({ phase: 'ready', speakProgress: 0, partial: '' });
    } else if (st.liveActive && (!st.userMuted || restoreAfterPreview)) {
      var patch = { phase: 'listening', speakProgress: 0 };
      if (restoreAfterPreview) patch.userMuted = false;
      rt.store.markLocal(patch);
      if (ensureStt || restoreAfterPreview || !rt.mic.state.stream) ensureSttListening();
    } else if (st.liveActive && st.userMuted) {
      rt.store.markLocal({ phase: 'ready', speakProgress: 0 });
    } else {
      rt.store.markLocal({ phase: st.helperReady ? 'ready' : 'disconnected', speakingText: '', speakProgress: 0 });
    }
  }

  function refreshThreads() {
    return rpc('voice.threads.list').then(function (res) {
      if (res && res.ok && Array.isArray(res.threads)) rt.store.set({ threads: res.threads });
    });
  }

  function waitForHelperReady(maxMs) {
    var deadline = Date.now() + (maxMs || 8000);
    return new Promise(function (resolve) {
      function check() {
        rpc('voice.state.get').then(function (res) {
          var st = res && res.ok ? res.state : null;
          if (st && st.helper && st.helper.running && st.helper.ready) {
            rt.store.set({ powered: st.enabled === true, helperReady: true });
            resolve(true);
            return;
          }
          if (Date.now() >= deadline) { resolve(false); return; }
          rt.ctx.timeout(check, 250);
        }).catch(function () {
          if (Date.now() >= deadline) { resolve(false); return; }
          rt.ctx.timeout(check, 300);
        });
      }
      check();
    });
  }

  function sameJson(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    try { return JSON.stringify(a) === JSON.stringify(b); } catch (_) { return false; }
  }

  function refreshState() {
    if (typeof fetch !== 'function') return Promise.resolve(null);
    return rpc('voice.state.get').then(function (res) {
      var st = res && res.ok ? res.state : null;
      if (!st) return null;
      var cur = rt.store.get();
      var nextCaptions = Array.isArray(st.captions) ? st.captions : cur.captions;
      var nextModels = (st.models && typeof st.models === 'object') ? st.models : cur.models;
      var nextSttBackend = (st.sttBackend && typeof st.sttBackend === 'object') ? st.sttBackend : cur.sttBackend;
      var nextTtsBackend = (st.ttsBackend && typeof st.ttsBackend === 'object') ? st.ttsBackend : cur.ttsBackend;
      var nextProviders = (st.providers && typeof st.providers === 'object') ? st.providers : cur.providers;
      var nextAgentProgress = (st.agentProgress && typeof st.agentProgress === 'object') ? st.agentProgress : null;
      var nextChatProgress = (st.chatProgress && typeof st.chatProgress === 'object') ? st.chatProgress : null;
      var nextPendingTurn = (st.pendingTurn && typeof st.pendingTurn === 'object') ? st.pendingTurn : null;
      var nextTasks = Array.isArray(st.tasks) ? st.tasks : cur.tasks;
      var patch = {
        powered: st.enabled === true,
        helperReady: !!(st.helper && st.helper.running && st.helper.ready),
        muted: st.muted === true,
        captions: sameJson(cur.captions, nextCaptions) ? cur.captions : nextCaptions,
        models: sameJson(cur.models, nextModels) ? cur.models : nextModels,
        sttBackend: sameJson(cur.sttBackend, nextSttBackend) ? cur.sttBackend : nextSttBackend,
        ttsBackend: sameJson(cur.ttsBackend, nextTtsBackend) ? cur.ttsBackend : nextTtsBackend,
        providers: sameJson(cur.providers, nextProviders) ? cur.providers : nextProviders,
        agentProgress: sameJson(cur.agentProgress, nextAgentProgress) ? cur.agentProgress : nextAgentProgress,
        chatProgress: sameJson(cur.chatProgress, nextChatProgress) ? cur.chatProgress : nextChatProgress,
        pendingTurn: sameJson(cur.pendingTurn, nextPendingTurn) ? cur.pendingTurn : nextPendingTurn,
        tasks: sameJson(cur.tasks, nextTasks) ? cur.tasks : nextTasks,
      };
      if (typeof st.hotkey === 'string') patch.hotkey = st.hotkey;
      if (st.lastCallSummary && typeof st.lastCallSummary === 'object' && st.lastCallSummary.id) {
        if (!cur.lastCallSummary || cur.lastCallSummary.id !== st.lastCallSummary.id || cur.lastCallSummary.status !== st.lastCallSummary.status || cur.lastCallSummary.summary !== st.lastCallSummary.summary) {
          var nextCache = Object.assign({}, cur.callSummariesById || {});
          nextCache[st.lastCallSummary.id] = st.lastCallSummary;
          patch.callSummariesById = nextCache;
          patch.lastCallSummary = st.lastCallSummary;
        }
      } else if (st.lastCallSummary === null && !cur.liveActive && cur.lastCallSummary) {
        patch.lastCallSummary = null;
      }
      if (st.filters && typeof st.filters.gender === 'string') patch.ttsGenderFilter = st.filters.gender;
      var withinLocalGuard = (Date.now() - rt.store.lastLocalTransitionAt()) < 2500;
      if (!withinLocalGuard && typeof st.speakerMuted === 'boolean') {
        patch.speakerMuted = st.speakerMuted;
        rt.playback.applySpeakerGain(st.speakerMuted);
      }
      if (!withinLocalGuard && typeof st.bargeInEnabled === 'boolean') {
        patch.bargeInEnabled = st.bargeInEnabled;
      }
      if (!withinLocalGuard && typeof st.vadSensitivity === 'number' && isFinite(st.vadSensitivity)) {
        patch.vadSensitivity = normalizeVadSensitivity(st.vadSensitivity);
      }
      if (!withinLocalGuard && typeof st.utterancePauseMs === 'number' && isFinite(st.utterancePauseMs)) {
        patch.utterancePauseMs = normalizeUtterancePauseMs(st.utterancePauseMs);
      }
      if (!withinLocalGuard && (st.vadEngine === 'silero' || st.vadEngine === 'energy' || st.vadEngine === 'off')) {
        patch.vadEngine = st.vadEngine;
      }
      if (!withinLocalGuard && typeof st.speechRate === 'number' && isFinite(st.speechRate)) {
        var clampedRate = normalizeSpeechRate(st.speechRate);
        patch.speechRate = clampedRate;
        rt.playback.applyPlaybackRate(clampedRate);
      }
      var hostIdleNotice = (typeof st.lastIdleNotice === 'string' && st.lastIdleNotice) ? st.lastIdleNotice : '';
      var hostEndedCall = cur.phase !== 'connecting' && cur.liveActive && !pendingGoodbyeEnd && st.liveMode === false && (!withinLocalGuard || !!hostIdleNotice);
      if (hostEndedCall) {
        endLiveLocal();
        if (hostIdleNotice) {
          idleNotice = hostIdleNotice;
          rt.store.set({ errorText: hostIdleNotice });
        }
        return rt.store.get();
      }
      if (!withinLocalGuard && cur.phase !== 'connecting') {
        if (rt.playback.state.activeCount > 0) {
          patch.phase = 'speaking';
        } else if (cur.liveActive) {
          if (st.phase === 'thinking' || st.phase === 'speaking' || st.phase === 'listening') {
            if (st.phase === 'thinking' || st.phase === 'speaking') bufferedUserText = '';
            patch.phase = cur.userMuted && st.phase === 'listening' ? 'ready' : st.phase;
          } else if (st.phase === 'ready' && cur.phase === 'thinking' && !st.agentProgress && !st.chatProgress) {
            patch.phase = cur.userMuted ? 'ready' : 'listening';
          } else if (st.phase === 'disconnected' && !st.enabled) {
            patch.liveActive = false;
            patch.callSessionId = '';
            patch.phase = 'disconnected';
          }
          if (!cur.callSessionId && st.boundSessionId) patch.callSessionId = String(st.boundSessionId);
          if (st.idleWarning && typeof st.idleWarning.text === 'string' && st.idleWarning.text && !cur.errorText && !cur.switchStatus) {
            idleWarnNotice = st.idleWarning.text;
            patch.switchStatus = st.idleWarning.text;
            if (!cur.speakingText) patch.speakingText = st.idleWarning.text;
          }
        } else {
          patch.phase = st.phase || 'disconnected';
        }
        if (typeof st.speaking === 'string' && st.speaking && !cur.speakingText) patch.speakingText = st.speaking;
        if (typeof st.partial === 'string' && st.partial !== '' && cur.phase === 'listening') patch.partial = st.partial;
        if (typeof st.lastError === 'string' && st.lastError && !cur.errorText && !cur.userMuted && !cur.switchStatus) {
          if (isTransientSttResetMessage('', st.lastError)) {
            if (st.phase !== 'listening') patch.switchStatus = formatVoiceError('', st.lastError);
          } else {
            patch.errorText = formatVoiceError('', st.lastError);
          }
        }
      }
      var prevPending = cur.pendingTurn;
      var nextPending = patch.pendingTurn;
      if (nextPending && cur.liveActive) {
        rt.mic.stopMic();
        patch.partial = '';
        if (patch.phase === 'listening' || (!patch.phase && cur.phase === 'listening')) {
          patch.phase = 'ready';
        }
      }
      rt.store.set(patch);
      if (prevPending && !nextPending && cur.liveActive && !cur.userMuted && rt.playback.state.activeCount <= 0) {
        ensureSttListening();
      }
      if (typeof st.hotkey === 'string') return rt.store.get();
      return rpc('voice.config.get').then(function (cres) {
        if (cres && cres.ok && cres.config) rt.store.set({ hotkey: cres.config.hotkey || '' });
        return rt.store.get();
      });
    }).catch(function () { return null; });
  }

  function powerOn() {
    return rpc('voice.config.set', { patch: { enabled: true } }).then(function () {
      return waitForHelperReady(9000);
    }).then(function (ready) {
      if (ready) { rt.ws.connectWs(); refreshThreads(); }
      return ready;
    });
  }

  function endLiveLocal() {
    clearPendingGoodbyeEnd();
    bufferedUserText = '';
    rt.bumpLiveGen();
    rt.ws.resetReconnectFlags();
    stopCallTimer();
    rt.mic.stopMic();
    rt.playback.resetPlayback();
    rt.playback.speakSync.active = false;
    rt.playback.speakSync.duration = 0;
    rt.store.markLocal({
      liveActive: false,
      callSessionId: '',
      userMuted: false,
      drawerOpen: false,
      glowPopOpen: false,
      speedOpen: false,
      quickComposeOpen: false,
      quickComposeText: '',
      quickComposeSending: false,
      quickComposeError: '',
      pendingTurn: null,
      partial: '',
      speakingText: '',
      speakProgress: 0,
      switchStatus: '',
      phase: rt.store.get().helperReady ? 'ready' : 'disconnected',
    });
  }

  function startLive(sessionId) {
    rt.playback.seedPlayCtx();
    var hasExplicitSid = typeof sessionId === 'string';
    var targetCallSid = hasExplicitSid ? sessionId : (rt.store.get().activeSessionId || '');
    if (hasExplicitSid) rt.store.set({ activeSessionId: targetCallSid });
    if (rt.probe().length) return;
    var myGen = rt.bumpLiveGen();
    clearPendingGoodbyeEnd();
    idleWarnNotice = '';
    idleNotice = '';
    rt.ws.resetReconnectFlags();
    rt.store.markLocal({
      liveActive: true,
      callSessionId: targetCallSid,
      userMuted: false,
      lastCallSummary: null,
      phase: 'connecting',
      partial: '',
      speakingText: '',
      speakProgress: 0,
      errorText: '',
      switchStatus: '',
    });
    rt.glow.ensureWaveformLoop();
    var prep = (rt.store.get().powered && rt.store.get().helperReady) ? Promise.resolve(true) : powerOn();
    prep.then(function (okHelper) {
      if (myGen !== rt.getLiveGen()) return false;
      if (!okHelper) {
        rt.store.markLocal({ liveActive: false, phase: 'disconnected', errorText: 'Голосовой модуль не запустился. Проверьте ключ API.' });
        return false;
      }
      return rt.ws.wsReady(5000);
    }).then(function (okWs) {
      if (myGen !== rt.getLiveGen() || okWs === false) return false;
      if (!okWs) {
        rt.store.markLocal({ liveActive: false, phase: 'ready', errorText: 'Не удалось подключиться к голосовому каналу.' });
        return false;
      }
      return rt.mic.startMic();
    }).then(function (okMic) {
      if (myGen !== rt.getLiveGen() || okMic === false) return;
      if (!okMic) { rt.store.markLocal({ liveActive: false, phase: 'ready' }); return; }
      startCallTimer();
      var targetSid = rt.store.get().activeSessionId || '';
      rpc('voice.listen.start', { mode: 'live', commit: 'vad', sessionId: targetSid }).then(function (res) {
        if (myGen !== rt.getLiveGen()) return;
        if (!res || !res.ok) {
          var errMsg = (res && res.error && res.error.message) || 'Не удалось начать прослушивание';
          rt.mic.stopMic();
          stopCallTimer();
          rt.store.markLocal({ liveActive: false, phase: 'ready', errorText: errMsg });
          return;
        }
        rt.store.markLocal({ phase: 'listening', partial: '', errorText: '', switchStatus: '' });
        refreshThreads();
      });
    });
  }

  function stopLive(opts) {
    var stopTaskId = (opts && typeof opts.stopTaskId === 'string' && opts.stopTaskId) ? opts.stopTaskId : '';
    endLiveLocal();
    return rpc('voice.call.stop', stopTaskId ? { stopTaskId: stopTaskId } : undefined).then(function (res) {
      if (stopTaskId) refreshState();
      return res;
    }, function () {
      if (stopTaskId) refreshState();
      return { ok: false };
    });
  }

  function stopLiveAndTask(taskId) {
    var targetId = (typeof taskId === 'string' && taskId) ? taskId : '';
    return stopLive(targetId ? { stopTaskId: targetId } : undefined);
  }

  function setTaskBusy(taskId, busy) {
    if (!taskId) return;
    var cur = rt.store.get().taskActionBusy || {};
    var next = Object.assign({}, cur);
    if (busy) next[taskId] = true;
    else delete next[taskId];
    rt.store.set({ taskActionBusy: next });
  }

  function cancelTask(taskId) {
    var id = (typeof taskId === 'string' && taskId) ? taskId : '';
    if (!id) return Promise.resolve({ ok: false });
    if (rt.store.get().taskActionBusy && rt.store.get().taskActionBusy[id]) {
      return Promise.resolve({ ok: true, pending: true });
    }
    setTaskBusy(id, true);
    return rpc('voice.task.cancel', { taskId: id }).then(function (res) {
      setTaskBusy(id, false);
      if (res && res.task && res.task.taskId) {
        var curTasks = Array.isArray(rt.store.get().tasks) ? rt.store.get().tasks.slice() : [];
        var idx = curTasks.findIndex(function (t) { return t && t.taskId === res.task.taskId; });
        if (idx >= 0) curTasks[idx] = res.task;
        else curTasks.unshift(res.task);
        rt.store.set({ tasks: curTasks });
      } else {
        refreshState();
      }
      return res;
    }, function () {
      setTaskBusy(id, false);
      refreshState();
      return { ok: false };
    });
  }

  function dismissTask(taskId) {
    var id = (typeof taskId === 'string' && taskId) ? taskId : '';
    if (!id) return Promise.resolve({ ok: false });
    var curTasks = Array.isArray(rt.store.get().tasks) ? rt.store.get().tasks : [];
    rt.store.set({ tasks: curTasks.filter(function (t) { return t && t.taskId !== id; }) });
    return rpc('voice.task.dismiss', { taskId: id });
  }

  function openTaskSession(sessionId) {
    var target = (typeof sessionId === 'string' && sessionId) ? sessionId : '';
    if (!target) return false;
    if (uiWorkspaceApi && typeof uiWorkspaceApi.openSession === 'function') {
      try {
        uiWorkspaceApi.openSession(target);
        return true;
      } catch (err) {
        console.warn('[dvl] failed to open task session:', err && err.message || err);
      }
    }
    return false;
  }

  function toggleLive(sessionId) {
    if (rt.store.get().liveActive) stopLive();
    else startLive(sessionId);
  }

  function toggleUserMute() {
    var st = rt.store.get();
    if (!st.liveActive) return;
    rt.playback.seedPlayCtx();
    rt.mic.state.previewMute = false;
    if (!st.userMuted) {
      rt.store.set({ userMuted: true, level: 0, errorText: '' });
      rt.mic.stopMic();
      rpc('voice.listen.pause');
      if (st.phase === 'listening') rt.store.markLocal({ phase: 'ready' });
    } else {
      if (st.pendingTurn) {
        rt.mic.stopMic();
        rt.store.set({ errorText: '' });
        return;
      }
      markActivity();
      touchHostActivity();
      rt.store.set({ userMuted: false, errorText: '' });
      if (rt.playback.state.activeCount <= 0) {
        rt.store.markLocal({ phase: 'listening' });
        rt.mic.startMic().then(function (ok) {
          if (ok && rt.store.get().liveActive && !rt.store.get().userMuted) {
            rpc('voice.listen.start', {
              mode: 'live',
              commit: 'vad',
              sessionId: rt.store.get().activeSessionId || '',
            });
          }
        });
      }
    }
  }

  function setSpeechRate(rate) {
    var next = normalizeSpeechRate(rate);
    rt.playback.applyPlaybackRate(next);
    rt.store.markLocal({ speechRate: next });
    rpc('voice.config.set', { patch: { speechRate: next } });
  }

  function toggleSpeakerMute() {
    var next = !rt.store.get().speakerMuted;
    rt.playback.seedPlayCtx();
    rt.playback.applySpeakerGain(next);
    rt.store.markLocal({ speakerMuted: next });
    rpc('voice.config.set', { patch: { speakerMuted: next } });
  }

  function playVoicePreview() {
    var st = rt.store.get();
    var lang = (st.models && st.models.language) || 'ru';
    var picked = pickVoicePreviewPhrase(lastPreviewIdx, lang);
    lastPreviewIdx = picked.index;
    var text = picked.text || 'Привет! Вот так звучит этот голос.';
    rt.playback.seedPlayCtx();
    markActivity();
    touchHostActivity();
    if (st.liveActive && !st.userMuted) {
      rt.mic.state.suppress = true;
      rt.mic.state.previewMute = true;
      rt.mic.state.vadVoiceMs = 0;
      rt.mic.state.vadPreRoll.length = 0;
      rt.store.markLocal({ userMuted: true, level: 0, partial: '' });
      rpc('voice.listen.pause').catch(function () { return null; }).then(function () {
        if (!rt.mic.state.previewMute) return null;
        return rpc('voice.tts.say', { text: text, priority: 1 });
      }).then(function (res) {
        if (rt.mic.state.previewMute && (!res || !res.ok)) resumeListeningAfterSpeech(true);
      }, function () {
        if (rt.mic.state.previewMute) resumeListeningAfterSpeech(true);
      });
      return;
    }
    rpc('voice.tts.say', { text: text, priority: 1 });
  }

  function interruptSpeech() {
    rt.playback.seedPlayCtx();
    markActivity();
    touchHostActivity();
    rt.playback.bargeIn();
    rpc('voice.error.clear');
    resumeListeningAfterSpeech(true);
  }

  function retryPendingTurn() {
    var st = rt.store.get();
    if (!st.liveActive || !st.pendingTurn) return Promise.resolve({ ok: false });
    markActivity();
    rt.store.markLocal({
      pendingTurn: Object.assign({}, st.pendingTurn, { status: 'retrying', retryAt: 0 }),
      phase: 'thinking',
      errorText: '',
    });
    return rpc('voice.pending.retry').then(function (res) {
      refreshState();
      return res;
    });
  }

  function resumeAfterPendingCleared() {
    var st = rt.store.get();
    if (!st.liveActive || st.userMuted || st.pendingTurn) return;
    if (rt.playback.state.activeCount > 0) return;
    markActivity();
    rt.store.markLocal({ phase: 'listening', partial: '' });
    ensureSttListening();
  }

  function dismissPendingTurn() {
    return rpc('voice.pending.dismiss').then(function (res) {
      if (!res || !res.ok) return res;
      rt.store.set({ pendingTurn: null });
      resumeAfterPendingCleared();
      return res;
    });
  }

  function takePendingToCompose() {
    var st = rt.store.get();
    var fallback = (st.pendingTurn && typeof st.pendingTurn.text === 'string') ? st.pendingTurn.text : '';
    var inOriginDock = st.dockCount > 0;
    return rpc('voice.pending.take').then(function (res) {
      if (!res || !res.ok) return '';
      rt.store.set({ pendingTurn: null });
      resumeAfterPendingCleared();
      var text = (typeof res.text === 'string' && res.text) ? res.text : fallback;
      if (!text) return '';
      if (!inOriginDock) {
        rt.store.set({ quickComposeOpen: true, quickComposeText: text, quickComposeError: '' });
      } else {
        rt.store.set({ quickComposeText: text });
        if (globalThis.navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(text).then(function () {
            rt.store.set({ switchStatus: 'Текст сохранённого сообщения скопирован в буфер.' });
            rt.ctx.timeout(function () {
              if (rt.store.get().switchStatus === 'Текст сохранённого сообщения скопирован в буфер.') {
                rt.store.set({ switchStatus: '' });
              }
            }, 2200);
          }, function () {});
        }
      }
      return text;
    });
  }

  function dismissError() {
    rt.store.set({ errorText: '' });
    rpc('voice.error.clear');
  }

  function toggleQuickCompose() {
    var st = rt.store.get();
    if (!st.liveActive) return;
    rt.store.set({ quickComposeOpen: !st.quickComposeOpen, quickComposeError: '' });
  }

  function closeQuickCompose() {
    rt.store.set({ quickComposeOpen: false, quickComposeError: '' });
  }

  function setQuickComposeText(text) {
    rt.store.set({ quickComposeText: typeof text === 'string' ? text : '', quickComposeError: '' });
  }

  function sendQuickCompose() {
    var st = rt.store.get();
    if (!st.liveActive || st.quickComposeSending) return Promise.resolve({ ok: false });
    var text = String(st.quickComposeText || '').replace(/\s+/g, ' ').trim();
    if (!text) return Promise.resolve({ ok: false });
    rt.playback.seedPlayCtx();
    markActivity();
    if (st.phase === 'speaking') rt.playback.bargeIn();
    rt.store.markLocal({ quickComposeSending: true, quickComposeError: '' });
    return rpc('voice.chat.send', { text: text }).then(function (res) {
      if (!res || !res.ok) {
        var msg = (res && res.error && res.error.message) || 'Не удалось отправить сообщение.';
        rt.store.set({ quickComposeSending: false, quickComposeError: msg });
        return res || { ok: false, error: { message: msg } };
      }
      if (res.queued === true) {
        rt.store.markLocal({
          quickComposeText: '',
          quickComposeSending: false,
          quickComposeError: '',
          lastCommitted: text,
          partial: '',
          errorText: '',
        });
        refreshState();
        return res;
      }
      rt.store.markLocal({
        quickComposeText: '',
        quickComposeSending: false,
        quickComposeError: '',
        lastCommitted: text,
        partial: '',
        errorText: '',
        chatProgress: null,
        phase: rt.store.get().liveActive ? 'thinking' : 'ready',
      });
      return res;
    }, function (err) {
      var msg = 'Не удалось отправить сообщение: ' + String(err && err.message || err);
      rt.store.set({ quickComposeSending: false, quickComposeError: msg });
      return { ok: false, error: { message: msg } };
    });
  }

  function bindActiveSession(sessionId) {
    if (!sessionId || rt.store.get().activeSessionId === sessionId) return;
    rt.store.set({ activeSessionId: sessionId });
    var st = rt.store.get();
    if (st.liveActive && (!st.callSessionId || st.callSessionId === sessionId)) {
      rpc('voice.session.bind', { sessionId: sessionId });
    }
  }

  function returnToCallSession() {
    var target = rt.store.get().callSessionId || rt.store.get().activeSessionId || '';
    if (!target) return false;
    if (uiWorkspaceApi && typeof uiWorkspaceApi.openSession === 'function') {
      try {
        uiWorkspaceApi.openSession(target);
        return true;
      } catch (err) {
        console.warn('[dvl] failed to return to call session:', err && err.message || err);
      }
    }
    return false;
  }

  function handleServer(msg) {
    if (!msg || typeof msg.type !== 'string') return;
    var st = rt.store.get();
    switch (msg.type) {
      case 'ready':
        if (!st.liveActive && st.phase !== 'connecting') rt.store.set({ phase: 'ready' });
        break;
      case 'session.state':
        if (msg.state === 'listening') {
          var clearRec = {};
          if (rt.store.get().switchStatus === STT_RECONNECT_NOTICE) clearRec.switchStatus = '';
          if (rt.store.get().errorText === STT_RECONNECT_NOTICE) clearRec.errorText = '';
          if (!st.userMuted && st.phase !== 'speaking') {
            rt.store.markLocal(Object.assign({ phase: 'listening', partial: st.partial || '' }, clearRec));
          } else if (Object.keys(clearRec).length) {
            rt.store.set(clearRec);
          }
        } else if (msg.state === 'idle' && rt.playback.state.activeCount <= 0 && st.phase !== 'thinking' && !st.liveActive) {
          rt.store.set({ phase: 'ready', speakingText: '', speakProgress: 0 });
        }
        break;
      case 'stt.partial': {
        var partialStr = typeof msg.text === 'string' ? msg.text : '';
        var hasRealPartial = !!(partialStr.trim() && !isNonSpeechText(partialStr));
        if (hasRealPartial) markActivity();
        if (rt.mic.state.bargePaused) {
          if (hasRealPartial) {
            rt.mic.clearBargePauseTimer();
            interruptSpeech();
          }
        } else if (rt.store.get().phase === 'speaking' && hasRealPartial) {
          rt.playback.bargeIn();
        }
        var displayPartial = bufferedUserText
          ? (partialStr.trim() ? (bufferedUserText + ' ' + partialStr.trim()) : bufferedUserText)
          : partialStr;
        rt.store.set(Object.assign({
          partial: displayPartial,
          errorText: '',
          switchStatus: rt.store.get().switchStatus === STT_RECONNECT_NOTICE ? '' : rt.store.get().switchStatus,
        }, hasRealPartial ? { speakingText: '', speakProgress: 0 } : {}));
        break;
      }
      case 'stt.committed': {
        var commitStr = typeof msg.text === 'string' ? msg.text.trim() : '';
        if (commitStr && classifyNonSpeech(commitStr) === null) markActivity();
        if (rt.mic.state.bargePaused && isNonSpeechText(commitStr)) {
          rt.mic.resumePlaybackAfterBargeNoise();
          rt.store.set({ partial: bufferedUserText });
          break;
        }
        if (rt.mic.state.bargePaused) {
          rt.mic.clearBargePauseTimer();
          rt.playback.bargeIn();
        }
        if (isNonSpeechText(commitStr)) {
          rt.store.set({ partial: bufferedUserText });
          break;
        }
        if (rt.store.get().liveActive) {
          bufferedUserText = bufferedUserText ? (bufferedUserText + ' ' + commitStr) : commitStr;
          rt.store.markLocal({
            lastCommitted: bufferedUserText,
            partial: bufferedUserText,
            speakingText: '',
            speakProgress: 0,
            errorText: '',
            switchStatus: rt.store.get().switchStatus === STT_RECONNECT_NOTICE ? '' : rt.store.get().switchStatus,
            chatProgress: null,
            phase: rt.store.get().userMuted ? 'ready' : 'listening',
          });
        } else {
          bufferedUserText = '';
          rt.store.markLocal({
            lastCommitted: commitStr,
            partial: '',
            speakingText: '',
            speakProgress: 0,
            errorText: '',
            switchStatus: rt.store.get().switchStatus === STT_RECONNECT_NOTICE ? '' : rt.store.get().switchStatus,
            chatProgress: null,
            phase: 'ready',
          });
        }
        break;
      }
      case 'turn.merged': {
        var mergedText = typeof msg.text === 'string' ? msg.text.trim() : '';
        if (mergedText) {
          bufferedUserText = mergedText;
          rt.store.markLocal({
            lastCommitted: mergedText,
            partial: mergedText,
            speakingText: '',
            speakProgress: 0,
            errorText: '',
            chatProgress: null,
            phase: rt.store.get().userMuted ? 'ready' : 'listening',
          });
        }
        break;
      }
      case 'turn.sending': {
        var sentText = (typeof msg.text === 'string' && msg.text.trim()) ? msg.text.trim() : bufferedUserText;
        bufferedUserText = '';
        rt.store.markLocal({
          lastCommitted: sentText,
          partial: '',
          speakingText: '',
          speakProgress: 0,
          errorText: '',
          switchStatus: rt.store.get().switchStatus === STT_RECONNECT_NOTICE ? '' : rt.store.get().switchStatus,
          chatProgress: { text: 'Формулирую ответ…', startedAt: Date.now() },
          phase: rt.store.get().liveActive ? 'thinking' : 'ready',
        });
        break;
      }
      case 'stt.backend':
        rt.store.set({
          sttBackend: {
            active: (msg.backend === 'whisper' || msg.backend === 'tinyasr' || msg.backend === 'openai') ? msg.backend : 'gemini',
            model: typeof msg.model === 'string' ? msg.model : '',
            fallback: msg.fallback === true,
            language: typeof msg.language === 'string' ? msg.language : '',
          },
        });
        break;
      case 'stt.fallback':
        rt.store.set({
          sttBackend: {
            active: 'whisper',
            model: typeof msg.model === 'string' ? msg.model : 'faster-whisper:large-v3',
            fallback: true,
          },
          switchStatus: (typeof msg.message === 'string' && msg.message)
            ? msg.message
            : 'Gemini сейчас недоступен, перехожу на локальное распознавание речи.',
          errorText: '',
        });
        break;
      case 'stt.error': {
        if (rt.store.get().userMuted && msg.code === 'stt_net') break;
        var friendlyStt = formatVoiceError(msg.code, msg.message);
        if (msg.code === 'stt_net' && isTransientSttResetMessage(msg.code, msg.message)) {
          rt.store.set({ switchStatus: friendlyStt, errorText: '' });
        } else if (msg.code === 'stt_net') {
          rt.store.set({ errorText: friendlyStt });
        } else {
          rt.mic.stopMic();
          stopCallTimer();
          rt.store.markLocal({ liveActive: false, userMuted: false, phase: 'ready', errorText: friendlyStt });
        }
        break;
      }
      case 'call.idle.warning': {
        var warnText = (typeof msg.text === 'string' && msg.text.trim())
          ? msg.text.trim()
          : 'Вы ещё здесь? Если не будет новых команд, я отключусь через пару минут.';
        idleWarnNotice = warnText;
        rt.store.set({
          lastCommitted: '',
          partial: '',
          speakingText: warnText,
          speakProgress: 0,
          switchStatus: warnText,
        });
        break;
      }
      case 'call.ended':
        if (msg.reason === 'goodbye' && rt.playback.state.activeCount > 0) {
          if (!pendingGoodbyeEnd) {
            pendingGoodbyeEnd = true;
            rt.mic.stopMic();
            stopCallTimer();
            rt.store.markLocal({ userMuted: false, partial: '', switchStatus: '' });
            pendingGoodbyeTimer = rt.ctx.timeout(function () {
              if (pendingGoodbyeEnd) endLiveLocal();
            }, 15000);
          }
          break;
        }
        endLiveLocal();
        if (msg.reason === 'idle') {
          idleNotice = (typeof msg.message === 'string' && msg.message.trim()) ? msg.message.trim() : IDLE_DROP_FALLBACK;
          rt.store.set({ errorText: idleNotice });
        }
        break;
      case 'call.summary':
        if (msg.summary && typeof msg.summary === 'object' && msg.summary.id) {
          rt.calls.cacheCallSummary(msg.summary);
        }
        break;
      case 'tasks.updated':
        if (Array.isArray(msg.tasks)) {
          rt.store.set({ tasks: msg.tasks });
        }
        break;
      case 'tts.start':
        bufferedUserText = '';
        rt.mic.state.suppress = true;
        rt.mic.state.ttsStartedAt = Date.now();
        rt.mic.state.vadVoiceMs = 0;
        rt.mic.state.vadPreRoll.length = 0;
        rt.playback.speakSync.active = true;
        rt.playback.speakSync.text = typeof msg.text === 'string' ? msg.text : '';
        if (typeof msg.id === 'string' && typeof rt.playback.setUtteranceText === 'function') {
          rt.playback.setUtteranceText(msg.id, rt.playback.speakSync.text);
        }
        rt.playback.speakSync.ctxStart = 0;
        rt.playback.speakSync.duration = 0;
        rt.store.markLocal({
          phase: 'speaking',
          speakingText: (rt.playback.state.playingId && rt.playback.state.playingId !== msg.id)
            ? rt.store.get().speakingText
            : (rt.playback.speakSync.text || rt.store.get().speakingText),
          speakProgress: (rt.playback.state.playingId && rt.playback.state.playingId !== msg.id)
            ? rt.store.get().speakProgress
            : 0,
          errorText: '',
        });
        break;
      case 'tts.backend':
        rt.store.set({
          ttsBackend: {
            active: (msg.backend === 'cartesia' || msg.backend === 'edge' || msg.backend === 'silero' || msg.backend === 'openai') ? msg.backend : 'gemini',
            model: typeof msg.model === 'string' ? msg.model : '',
            fallback: msg.fallback === true,
          },
        });
        break;
      case 'tts.fallback':
        rt.store.set({
          ttsBackend: {
            active: (msg.to === 'cartesia' || msg.to === 'edge' || msg.to === 'silero') ? msg.to : 'gemini',
            model: typeof msg.model === 'string' ? msg.model : '',
            fallback: true,
          },
          switchStatus: (typeof msg.message === 'string' && msg.message)
            ? msg.message
            : 'Переключаюсь на резервную озвучку…',
          errorText: '',
        });
        break;
      case 'tts.audio':
        rt.playback.playChunk(msg.id, msg.b64, msg.done === true, msg.mime, msg.stream === true);
        break;
      case 'tts.canceled':
        rt.playback.cancelPlayback(msg.id);
        if (rt.playback.state.activeCount <= 0) {
          rt.mic.state.suppress = false;
          resumeListeningAfterSpeech();
        }
        break;
      case 'tts.error': {
        rt.mic.state.suppress = false;
        rt.playback.resetPlayback();
        rt.store.set({ errorText: 'Озвучка недоступна: ' + formatVoiceError(msg.code, msg.message, msg.provider) });
        resumeListeningAfterSpeech();
        break;
      }
      case 'error':
        console.error('[dvl]', msg.code, msg.message);
        if (msg.message) rt.store.set({ errorText: formatVoiceError(msg.code, msg.message) });
        break;
      default:
        break;
    }
  }

  return {
    markActivity: markActivity,
    stopCallTimer: stopCallTimer,
    ensureSttListening: ensureSttListening,
    resumeListeningAfterSpeech: resumeListeningAfterSpeech,
    refreshThreads: refreshThreads,
    refreshState: refreshState,
    powerOn: powerOn,
    startLive: startLive,
    stopLive: stopLive,
    stopLiveAndTask: stopLiveAndTask,
    cancelTask: cancelTask,
    dismissTask: dismissTask,
    openTaskSession: openTaskSession,
    endLiveLocal: endLiveLocal,
    toggleLive: toggleLive,
    toggleUserMute: toggleUserMute,
    setSpeechRate: setSpeechRate,
    toggleSpeakerMute: toggleSpeakerMute,
    playVoicePreview: playVoicePreview,
    interruptSpeech: interruptSpeech,
    dismissError: dismissError,
    retryPendingTurn: retryPendingTurn,
    dismissPendingTurn: dismissPendingTurn,
    takePendingToCompose: takePendingToCompose,
    toggleQuickCompose: toggleQuickCompose,
    closeQuickCompose: closeQuickCompose,
    setQuickComposeText: setQuickComposeText,
    sendQuickCompose: sendQuickCompose,
    bindActiveSession: bindActiveSession,
    setWorkspaceApi: function (api) { uiWorkspaceApi = api; },
    returnToCallSession: returnToCallSession,
    handleServer: handleServer,
  };
}

module.exports = { createCallSession: createCallSession };
