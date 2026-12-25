'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { normalizeSpeechRate } = require('../../../shared/catalog.js');
var { isNonSpeechText } = require('../../../shared/text-utils.js');
var { rpc } = require('../transport/rpc.js');
var { STT_RECONNECT_NOTICE, isTransientSttResetMessage, formatVoiceError } = require('../utils/format.js');

function createCallSession(rt) {
  var callTimerDisposer = null;
  var idleLastActivityAt = 0;
  var idleWarnedAt = 0;
  var idleNotice = '';

  function markActivity() {
    idleLastActivityAt = Date.now();
    idleWarnedAt = 0;
    if (idleNotice) {
      idleNotice = '';
      if (rt.store.get().errorText === 'Лайв-чат отключён из-за неактивности.') {
        rt.store.set({ errorText: '' });
      }
    }
  }

  function stopCallTimer() {
    if (callTimerDisposer) { try { callTimerDisposer(); } catch (e) {} callTimerDisposer = null; }
    idleLastActivityAt = 0;
    idleWarnedAt = 0;
    rt.store.set({ callStartedAt: 0, callElapsedSec: 0 });
  }

  function startCallTimer() {
    stopCallTimer();
    var started = Date.now();
    idleLastActivityAt = started;
    idleWarnedAt = 0;
    rt.store.set({ callStartedAt: started, callElapsedSec: 0 });
    callTimerDisposer = rt.ctx.interval(function () {
      var st = rt.store.get();
      if (!st.liveActive) { stopCallTimer(); return; }
      var now = Date.now();
      rt.store.set({ callElapsedSec: Math.max(0, Math.floor((now - started) / 1000)) });
      if (st.userMuted || st.phase !== 'listening') return;
      if (!idleWarnedAt && now - idleLastActivityAt >= TIMING.IDLE_WARN_MS) {
        idleWarnedAt = now;
        var checkInText = 'Вы ещё здесь? Если нет, я отключусь через пару минут.';
        rt.store.set({ lastCommitted: '', partial: '', speakingText: checkInText, speakProgress: 0 });
        rpc('voice.tts.say', { text: checkInText, priority: 1 });
      } else if (idleWarnedAt && now - idleWarnedAt >= TIMING.IDLE_DROP_MS) {
        idleNotice = 'Лайв-чат отключён из-за неактивности.';
        endLiveLocal();
        rt.store.set({ errorText: idleNotice });
        rpc('voice.call.stop');
      }
    }, 1000);
  }

  function ensureSttListening() {
    var st = rt.store.get();
    if (!st.liveActive || st.userMuted) return;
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
    var st = rt.store.get();
    var restoreAfterPreview = rt.mic.state.previewMute === true;
    rt.playback.speakSync.active = false;
    rt.playback.speakSync.duration = 0;
    rt.mic.state.suppress = false;
    rt.mic.state.previewMute = false;
    rt.mic.state.ttsStartedAt = 0;
    rt.mic.state.vadVoiceMs = 0;
    rt.mic.state.vadPreRoll.length = 0;
    if (st.liveActive && (!st.userMuted || restoreAfterPreview)) {
      if (!idleWarnedAt) markActivity();
      var patch = { phase: 'listening', speakingText: '', speakProgress: 0 };
      if (restoreAfterPreview) patch.userMuted = false;
      rt.store.markLocal(patch);
      if (ensureStt || restoreAfterPreview || !rt.mic.state.stream) ensureSttListening();
    } else if (st.liveActive && st.userMuted) {
      rt.store.markLocal({ phase: 'ready', speakingText: '', speakProgress: 0 });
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

  function refreshState() {
    if (typeof fetch !== 'function') return Promise.resolve(null);
    return rpc('voice.state.get').then(function (res) {
      var st = res && res.ok ? res.state : null;
      if (!st) return null;
      var cur = rt.store.get();
      var patch = {
        powered: st.enabled === true,
        helperReady: !!(st.helper && st.helper.running && st.helper.ready),
        muted: st.muted === true,
        captions: Array.isArray(st.captions) ? st.captions : cur.captions,
        models: (st.models && typeof st.models === 'object') ? st.models : cur.models,
        sttBackend: (st.sttBackend && typeof st.sttBackend === 'object') ? st.sttBackend : cur.sttBackend,
        providers: (st.providers && typeof st.providers === 'object') ? st.providers : cur.providers,
        agentProgress: (st.agentProgress && typeof st.agentProgress === 'object') ? st.agentProgress : null,
        chatProgress: (st.chatProgress && typeof st.chatProgress === 'object') ? st.chatProgress : null,
      };
      if (st.lastCallSummary && typeof st.lastCallSummary === 'object' && st.lastCallSummary.id) {
        var nextCache = Object.assign({}, cur.callSummariesById || {});
        nextCache[st.lastCallSummary.id] = st.lastCallSummary;
        patch.callSummariesById = nextCache;
        patch.lastCallSummary = st.lastCallSummary;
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
      if (!withinLocalGuard && typeof st.speechRate === 'number' && isFinite(st.speechRate)) {
        var clampedRate = normalizeSpeechRate(st.speechRate);
        patch.speechRate = clampedRate;
        rt.playback.applyPlaybackRate(clampedRate);
      }
      if (!withinLocalGuard && cur.phase !== 'connecting') {
        if (rt.playback.state.activeCount > 0) {
          patch.phase = 'speaking';
        } else if (cur.liveActive) {
          if (st.phase === 'thinking' || st.phase === 'speaking' || st.phase === 'listening') {
            patch.phase = cur.userMuted && st.phase === 'listening' ? 'ready' : st.phase;
          } else if (st.phase === 'ready' && cur.phase === 'thinking' && !st.agentProgress && !st.chatProgress) {
            patch.phase = cur.userMuted ? 'ready' : 'listening';
          } else if (st.phase === 'disconnected' && !st.enabled) {
            patch.liveActive = false;
            patch.phase = 'disconnected';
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
      rt.store.set(patch);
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
    rt.bumpLiveGen();
    rt.ws.resetReconnectFlags();
    stopCallTimer();
    rt.mic.stopMic();
    rt.playback.resetPlayback();
    rt.playback.speakSync.active = false;
    rt.playback.speakSync.duration = 0;
    rt.store.markLocal({
      liveActive: false,
      userMuted: false,
      speedOpen: false,
      partial: '',
      speakingText: '',
      speakProgress: 0,
      switchStatus: '',
      phase: rt.store.get().helperReady ? 'ready' : 'disconnected',
    });
  }

  function startLive(sessionId) {
    rt.playback.seedPlayCtx();
    if (sessionId) rt.store.set({ activeSessionId: sessionId });
    if (rt.probe().length) return;
    var myGen = rt.bumpLiveGen();
    rt.ws.resetReconnectFlags();
    rt.store.markLocal({
      liveActive: true,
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

  function stopLive() {
    endLiveLocal();
    rpc('voice.call.stop');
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
      markActivity();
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
    var text = 'Привет! Вот так звучит этот голос.';
    rt.playback.seedPlayCtx();
    markActivity();
    var st = rt.store.get();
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
    rt.playback.bargeIn();
    rpc('voice.error.clear');
    resumeListeningAfterSpeech(true);
  }

  function dismissError() {
    rt.store.set({ errorText: '' });
    rpc('voice.error.clear');
  }

  function bindActiveSession(sessionId) {
    if (!sessionId || rt.store.get().activeSessionId === sessionId) return;
    rt.store.set({ activeSessionId: sessionId });
    if (rt.store.get().liveActive) rpc('voice.session.bind', { sessionId: sessionId });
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
        markActivity();
        var partialStr = typeof msg.text === 'string' ? msg.text : '';
        if (rt.mic.state.bargePaused) {
          if (partialStr.trim() && !isNonSpeechText(partialStr)) {
            rt.mic.clearBargePauseTimer();
            interruptSpeech();
          }
        } else if (rt.store.get().phase === 'speaking' && partialStr.trim() && !isNonSpeechText(partialStr)) {
          rt.playback.bargeIn();
        }
        rt.store.set({
          partial: partialStr,
          errorText: '',
          switchStatus: rt.store.get().switchStatus === STT_RECONNECT_NOTICE ? '' : rt.store.get().switchStatus,
        });
        break;
      }
      case 'stt.committed': {
        markActivity();
        var commitStr = typeof msg.text === 'string' ? msg.text : '';
        if (rt.mic.state.bargePaused && isNonSpeechText(commitStr)) {
          rt.mic.resumePlaybackAfterBargeNoise();
          rt.store.set({ partial: '' });
          break;
        }
        if (rt.mic.state.bargePaused) {
          rt.mic.clearBargePauseTimer();
          rt.playback.bargeIn();
        }
        if (isNonSpeechText(commitStr)) {
          rt.store.set({ partial: '' });
          break;
        }
        rt.store.markLocal({
          lastCommitted: commitStr,
          partial: '',
          errorText: '',
          switchStatus: rt.store.get().switchStatus === STT_RECONNECT_NOTICE ? '' : rt.store.get().switchStatus,
          chatProgress: null,
          phase: rt.store.get().liveActive ? 'thinking' : 'ready',
        });
        break;
      }
      case 'stt.backend':
        rt.store.set({
          sttBackend: {
            active: msg.backend === 'whisper' ? 'whisper' : 'gemini',
            model: typeof msg.model === 'string' ? msg.model : '',
            fallback: msg.fallback === true,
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
      case 'call.ended':
        endLiveLocal();
        break;
      case 'call.summary':
        if (msg.summary && typeof msg.summary === 'object' && msg.summary.id) {
          rt.calls.cacheCallSummary(msg.summary);
          var sumSid = msg.summary.sessionId ? String(msg.summary.sessionId) : '';
          var curActiveSid = rt.store.get().activeSessionId || '';
          if (sumSid && curActiveSid && sumSid === curActiveSid && !rt.calls.hasAutoOpened(msg.summary.id)) {
            rt.calls.markAutoOpened(msg.summary.id);
            rt.calls.openVoiceSummaryInSidebar(sumSid, msg.summary.id);
          }
        }
        break;
      case 'tts.start':
        rt.mic.state.suppress = true;
        rt.mic.state.ttsStartedAt = Date.now();
        rt.mic.state.vadVoiceMs = 0;
        rt.mic.state.vadPreRoll.length = 0;
        rt.playback.speakSync.active = true;
        rt.playback.speakSync.text = typeof msg.text === 'string' ? msg.text : '';
        rt.playback.speakSync.ctxStart = 0;
        rt.playback.speakSync.duration = 0;
        rt.store.markLocal({
          phase: 'speaking',
          speakingText: rt.playback.speakSync.text || rt.store.get().speakingText,
          speakProgress: 0,
          errorText: '',
        });
        break;
      case 'tts.audio':
        rt.playback.playChunk(msg.id, msg.b64, msg.done === true);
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
        rt.store.set({ errorText: 'Озвучка недоступна: ' + formatVoiceError(msg.code, msg.message) });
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
    endLiveLocal: endLiveLocal,
    toggleLive: toggleLive,
    toggleUserMute: toggleUserMute,
    setSpeechRate: setSpeechRate,
    toggleSpeakerMute: toggleSpeakerMute,
    playVoicePreview: playVoicePreview,
    interruptSpeech: interruptSpeech,
    dismissError: dismissError,
    bindActiveSession: bindActiveSession,
    handleServer: handleServer,
  };
}

module.exports = { createCallSession: createCallSession };
