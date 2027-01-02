'use strict';

var fs = require('node:fs');
var path = require('node:path');
var { TIMING, VOICE_DEFAULTS, ENV_KEYS } = require('../../../shared/defaults.js');
var { normalizeUtterancePauseMs } = require('../../../shared/catalog.js');
var { CONN_NAME, REF_KEY_PRIMARY, REF_KEY_CARTESIA, REF_KEY_OPENAI } = require('../../../shared/protocol.js');
var {
  isNonEmptyString,
  isTransientSttReset,
  isGoodbyePhrase,
  goodbyeReplyText,
  pickGoodbyeWithActiveTaskText,
  isGoodbyeConfirmPhrase,
  isGoodbyeStopTaskPhrase,
  classifyNonSpeech,
  isNonSpeechText,
  blessYouText,
} = require('../../../shared/text-utils.js');
var { readVoice } = require('../config/settings.js');
var { readCartesiaApiKey, readOpenAiApiKey, resolveGeminiKey } = require('../config/credentials.js');
var { StreamScanner, relayBytes, sendBrowserEvent } = require('../tunnel/framing.js');
var { voiceCallsDir, recordCallEntry, finalizeCallSession } = require('../calls/call-store.js');

function diagLog(state, tag, data) {
  try {
    if (typeof process === 'undefined' || !process.env || process.env.DSH_VOICE_DIAG !== '1') return;
    var dir = voiceCallsDir();
    if (!dir) return;
    var file = path.join(dir, 'voice-diag.log');
    try {
      var st = fs.statSync(file);
      if (st.size > 65536) {
        var tail = fs.readFileSync(file, 'utf8').slice(-32768);
        fs.writeFileSync(file, tail, { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(file, 0o600); } catch (_) { /* ignore on filesystems without POSIX modes */ }
      }
    } catch (_) { /* file may not exist yet */ }
    var line = new Date().toISOString() + ' ' + tag +
      ' live=' + (state && state.liveMode ? 1 : 0) +
      ' gbConfirm=' + (state && state.goodbyeConfirmPending ? 1 : 0) +
      ' pendingGb=' + (state && state.pendingGoodbye ? 1 : 0) +
      ' phase=' + (state && state.fsm ? state.fsm.phase : '?') +
      ' pGen=' + (state && state.goodbyePartialGen || 0) +
      ' cGen=' + (state && state.callGen || 0) +
      ' conn=' + (state && state.conn && !state.conn.closed ? 1 : 0) +
      (data ? (' ' + JSON.stringify(data).slice(0, 240)) : '') + '\n';
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch (_) { /* ignore on filesystems without POSIX modes */ }
    fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch (_) { /* ignore on filesystems without POSIX modes */ }
  } catch (_) { /* diag must never break voice */ }
}

var enc = new TextEncoder();
var dec = new TextDecoder();

function installedHelperPath(pkgDir) {
  if (typeof pkgDir === 'string' && pkgDir.length) {
    return path.join(pkgDir, '../../voice-link/entry.js');
  }
  if (typeof __dirname === 'string' && __dirname.length) {
    return path.resolve(__dirname, '../../../voice-link/entry.js');
  }
  return '';
}

function writeCtrl(state, obj, logger) {
  var h = state.helper.handle;
  if (!h || !h.stdin || !state.helper.alive) return;
  try { h.stdin.write(enc.encode(JSON.stringify(obj) + '\n')); }
  catch (e) { (logger || console).error('[dsh-voice-live] helper stdin write failed'); }
}

function closeConn(state, code, logger) {
  if (state.conn && !state.conn.closed) {
    state.conn.closed = true;
    try { state.conn.socket.end(); state.conn.socket.destroy(); } catch (e) { /* ignore */ }
    writeCtrl(state, { type: 'socket.detach', connId: CONN_NAME }, logger);
    state.conn = null;
  }
  state.fsm.transition('disconnected', 'conn-close-' + code);
}

function finishPendingGoodbye(state, ctx, delayMs, logger) {
  if (!state || !state.pendingGoodbye) return;
  var gen = state.goodbyeGen || 0;
  function finalize() {
    if (!state.pendingGoodbye || (state.goodbyeGen || 0) !== gen) return;
    state.pendingGoodbye = false;
    state.callGen = (state.callGen || 0) + 1;
    state.liveMode = false;
    state.listening = false;
    if (state.idleWatchdog) state.idleWatchdog.stop();
    state.captions.push('status', 'call ended by voice');
    sendBrowserEvent(state, { type: 'call.ended', reason: 'goodbye' });
    finalizeCallSession(state, ctx, 'goodbye', logger);
    state.fsm.transition(state.conn ? 'ready' : 'disconnected', 'voice-goodbye');
  }
  if (delayMs > 0) ctx.timeout(delayMs).then(finalize, finalize);
  else finalize();
}

function ensurePendingUtterance(state) {
  if (!state.pendingUtterance || typeof state.pendingUtterance !== 'object') {
    state.pendingUtterance = { parts: [], timerGen: 0, firstAt: 0, lastSpeechAt: 0 };
  }
  return state.pendingUtterance;
}

function utteranceDelayOf(state) {
  var raw = state && state.voice ? state.voice.utterancePauseMs : undefined;
  return normalizeUtterancePauseMs(raw !== undefined ? raw : TIMING.UTTERANCE_COMMIT_DELAY_MS);
}

function cancelPendingUtterance(state) {
  if (!state) return;
  state.goodbyePartialGen = (state.goodbyePartialGen || 0) + 1;
  if (!state.pendingUtterance) return;
  state.pendingUtterance.parts.length = 0;
  state.pendingUtterance.timerGen = (state.pendingUtterance.timerGen || 0) + 1;
  state.pendingUtterance.firstAt = 0;
  state.pendingUtterance.lastSpeechAt = 0;
}

function flushPendingUtterance(state, ctx, logger) {
  var log = logger || console;
  var pu = ensurePendingUtterance(state);
  if (!pu.parts.length) return;
  var now = Date.now();
  var delay = utteranceDelayOf(state);
  var maxHold = TIMING.UTTERANCE_MAX_HOLD_MS || 60000;
  // Never flush while live mic voice energy was detected moments ago (unless safety cap hit).
  if (pu.lastSpeechAt > 0 && (now - pu.lastSpeechAt) < Math.round(delay * 0.75) && (now - (pu.firstAt || now)) < maxHold) {
    scheduleUtteranceFlush(state, ctx, log);
    return;
  }
  var combined = pu.parts.join(' ').replace(/\s+/g, ' ').trim();
  pu.parts.length = 0;
  pu.timerGen = (pu.timerGen || 0) + 1;
  pu.firstAt = 0;
  pu.lastSpeechAt = 0;
  if (!combined) return;
  state.lastPartial = '';
  if (state.liveMode) recordCallEntry(state, 'user', combined, 'voice');
  if (state.liveMode && state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause()) {
    state.captions.push('status', 'voice input ignored while working model is unavailable');
    return;
  }
  state.lastUserTurnText = combined;
  state.fsm.transition('thinking', 'committed');
  sendBrowserEvent(state, { type: 'turn.sending', text: combined });
  state.router.route(combined).catch(function (err) {
    log.error('[dsh-voice-live] router chain failed: ' + String(err && err.message || err));
  });
}

function scheduleUtteranceFlush(state, ctx, logger) {
  var pu = ensurePendingUtterance(state);
  if (!pu.parts.length) return;
  var now = Date.now();
  if (!pu.firstAt) pu.firstAt = now;
  var maxHold = TIMING.UTTERANCE_MAX_HOLD_MS || 60000;
  var elapsed = now - pu.firstAt;
  var delay = utteranceDelayOf(state);
  if (elapsed >= maxHold) {
    flushPendingUtterance(state, ctx, logger);
    return;
  }
  var waitMs = Math.max(0, Math.min(delay, maxHold - elapsed));
  pu.timerGen = (pu.timerGen || 0) + 1;
  var gen = pu.timerGen;
  var callGenAtSchedule = (typeof state.callGen === 'number') ? state.callGen : 0;
  ctx.timeout(waitMs).then(function () {
    if (!state.pendingUtterance || state.pendingUtterance.timerGen !== gen) return;
    if (!state.liveMode || ((typeof state.callGen === 'number') ? state.callGen : 0) !== callGenAtSchedule) return;
    flushPendingUtterance(state, ctx, logger);
  }, function () {});
}

function extendPendingUtterance(state, ctx, logger) {
  if (!state || !state.liveMode) return;
  var pu = ensurePendingUtterance(state);
  pu.lastSpeechAt = Date.now();
  // If user keeps speaking while VoiceChat is still thinking (not yet speaking audio), cancel premature turn.
  var thinkingUnspoken = !!(state.voiceChat && state.voiceChat.pending && !(state.queue && state.queue.active));
  if (thinkingUnspoken) {
    var prevText = typeof state.voiceChat.pending.text === 'string' ? state.voiceChat.pending.text.trim() : '';
    state.voiceChat.cancel('user-continued');
    state.chatProgress = null;
    if (prevText && !pu.parts.length) {
      pu.parts.push(prevText);
      pu.firstAt = Date.now();
      state.lastPartial = prevText;
    }
    if (state.fsm && state.fsm.phase === 'thinking') {
      state.fsm.transition('listening', 'user-continued');
    }
    if (pu.parts.length) {
      sendBrowserEvent(state, { type: 'turn.merged', text: pu.parts.join(' ') });
    }
  }
  if (pu.parts.length) {
    scheduleUtteranceFlush(state, ctx, logger);
  }
}

function hasActiveTaskForGoodbye(state) {
  if (!state) return false;
  if (state.taskTracker && typeof state.taskTracker.activeTasks === 'function' && state.taskTracker.activeTasks().length > 0) {
    return true;
  }
  return !!(state.agentProgress && state.agentProgress.busy === true);
}

function isGoodbyeConfirmActive(state) {
  if (!state || !state.goodbyeConfirmPending) return false;
  if (state.goodbyeConfirmAt && (Date.now() - state.goodbyeConfirmAt) > 45000) {
    state.goodbyeConfirmPending = false;
    state.goodbyeConfirmAt = 0;
    return false;
  }
  return true;
}

function handleGoodbyeWithTaskCheck(state, ctx, replyText, lang, logger) {
  if (hasActiveTaskForGoodbye(state) && !isGoodbyeConfirmActive(state)) {
    var picked = pickGoodbyeWithActiveTaskText(lang, state.lastGoodbyeWarnIdx);
    state.lastGoodbyeWarnIdx = picked.index;
    state.goodbyeConfirmPending = true;
    state.goodbyeConfirmAt = Date.now();
    diagLog(state, 'gb.warn', { text: picked.text.slice(0, 60) });
    cancelPendingUtterance(state);
    if (state.voiceChat && typeof state.voiceChat.cancel === 'function') state.voiceChat.cancel('goodbye-warn');
    recordCallEntry(state, 'assistant', picked.text, 'voice');
    if (state.captions) state.captions.push('status', 'goodbye deferred: active task running');
    if (state.queue && typeof state.queue.push === 'function') {
      state.queue.push(picked.text, 0, { source: 'chat' });
    }
    return false;
  }
  state.goodbyeConfirmPending = false;
  state.goodbyeConfirmAt = 0;
  return beginPendingGoodbye(state, ctx, replyText, logger);
}

function handleGoodbyeConfirmText(state, ctx, trimmed, candidate, lang, log) {
  if (!isGoodbyeConfirmActive(state)) return false;
  diagLog(state, 'gb.confirm.check', { text: String(trimmed || '').slice(0, 60) });
  if (isGoodbyeStopTaskPhrase(trimmed)) {
    state.goodbyeConfirmPending = false;
    state.goodbyeConfirmAt = 0;
    state.goodbyePartialGen = (state.goodbyePartialGen || 0) + 1;
    // Cut off the warning TTS immediately on barge-in (do not wait for it to finish).
    if (state.voiceChat && typeof state.voiceChat.cancel === 'function') state.voiceChat.cancel('goodbye-stop-task');
    if (state.queue && typeof state.queue.cancelAll === 'function') state.queue.cancelAll();
    recordCallEntry(state, 'user', candidate, 'voice');
    var stopCallGen = (typeof state.callGen === 'number') ? state.callGen : 0;
    var intHintSid = (state.agentProgress && state.agentProgress.sessionId) || state.boundSessionId || state.conversationId || '';
    var isEnGb = String(lang || 'ru').trim().toLowerCase().indexOf('en') === 0;
    if (state.taskTracker && typeof state.taskTracker.cancelByHint === 'function') {
      Promise.resolve().then(function () {
        return state.taskTracker.cancelByHint({ sessionId: intHintSid });
      }).then(function (r) {
        if (!state.liveMode || ((typeof state.callGen === 'number') ? state.callGen : 0) !== stopCallGen) return;
        var msg = (r && r.ok)
          ? (isEnGb ? 'Stopping the task and ending the call. Bye!' : 'Останавливаю задачу и завершаю звонок. До связи!')
          : (isEnGb ? 'Could not confirm which task to stop. Ending the call — you can stop it in the chat. Bye!' : 'Не удалось точно подтвердить задачу для остановки, завершаю звонок — остановить можно в чате. До связи!');
        beginPendingGoodbye(state, ctx, msg, log);
      }).catch(function () {
        if (!state.liveMode || ((typeof state.callGen === 'number') ? state.callGen : 0) !== stopCallGen) return;
        var errMsg = isEnGb ? 'Could not confirm the task stop. Ending the call — please check the chat. Bye!' : 'Не удалось подтвердить остановку задачи, завершаю звонок — проверь её в чате. До связи!';
        beginPendingGoodbye(state, ctx, errMsg, log);
      });
    } else {
      beginPendingGoodbye(state, ctx, isEnGb ? 'Ending the call. Bye!' : 'Завершаю звонок. До связи!', log);
    }
    return true;
  }
  if (isGoodbyeConfirmPhrase(trimmed) || isGoodbyePhrase(trimmed)) {
    state.goodbyeConfirmPending = false;
    state.goodbyeConfirmAt = 0;
    state.goodbyePartialGen = (state.goodbyePartialGen || 0) + 1;
    if (state.voiceChat && typeof state.voiceChat.cancel === 'function') state.voiceChat.cancel('goodbye-confirm');
    recordCallEntry(state, 'user', candidate, 'voice');
    beginPendingGoodbye(state, ctx, goodbyeReplyText(lang), log);
    return true;
  }
  return false;
}

function scheduleGoodbyePartialCommit(state, ctx, rawText, lang, log) {
  var trimmed = String(rawText || '').trim();
  state.goodbyePartialGen = (state.goodbyePartialGen || 0) + 1;
  if (!trimmed || !state.liveMode || state.pendingGoodbye) return;
  var confirmOpen = isGoodbyeConfirmActive(state);
  var matches = confirmOpen
    ? (isGoodbyeStopTaskPhrase(trimmed) || isGoodbyeConfirmPhrase(trimmed) || isGoodbyePhrase(trimmed))
    : isGoodbyePhrase(trimmed);
  if (!matches) {
    diagLog(state, 'gb.partial.nomatch', { text: trimmed.slice(0, 60), confirmOpen: confirmOpen });
    return;
  }
  var gen = state.goodbyePartialGen;
  var callGenAt = (typeof state.callGen === 'number') ? state.callGen : 0;
  var commitWaitMs = confirmOpen ? 550 : 1200;
  var fallbackWaitMs = confirmOpen ? 300 : 350;
  diagLog(state, 'gb.partial.schedule', { gen: gen, text: trimmed.slice(0, 60), confirmOpen: confirmOpen, commitWaitMs: commitWaitMs });
  var timeoutP;
  try {
    timeoutP = ctx.timeout(commitWaitMs);
  } catch (err) {
    diagLog(state, 'gb.partial.err', { err: String(err && err.message || err) });
    if (log && typeof log.error === 'function') log.error('[dsh-voice-live] goodbye partial timer failed: ' + String(err && err.message || err));
    return;
  }
  timeoutP.then(function () {
    if (!state.liveMode || state.pendingGoodbye) { diagLog(state, 'gb.partial.abort', { at: 'commit', gen: gen, why: 'not_live_or_ending' }); return; }
    if (state.goodbyePartialGen !== gen || ((typeof state.callGen === 'number') ? state.callGen : 0) !== callGenAt) { diagLog(state, 'gb.partial.abort', { at: 'commit', gen: gen, why: 'gen_mismatch' }); return; }
    if (confirmOpen && !isGoodbyeConfirmActive(state)) { diagLog(state, 'gb.partial.abort', { at: 'commit', gen: gen, why: 'confirm_closed' }); return; }
    if (!confirmOpen && state.pendingUtterance && state.pendingUtterance.parts && state.pendingUtterance.parts.length) { diagLog(state, 'gb.partial.abort', { at: 'commit', gen: gen, why: 'has_buffered' }); return; }
    if (state.conn && !state.conn.closed && state.tunnel && typeof state.tunnel.sendJson === 'function') {
      try { state.tunnel.sendJson({ type: 'listen.commit' }); diagLog(state, 'gb.partial.commit', { gen: gen }); } catch (e) { diagLog(state, 'gb.partial.commit.err', { err: String(e && e.message || e) }); }
    }
    return ctx.timeout(fallbackWaitMs).then(function () {
      if (!state.liveMode || state.pendingGoodbye) { diagLog(state, 'gb.partial.abort', { at: 'fire', gen: gen, why: 'not_live_or_ending' }); return; }
      if (state.goodbyePartialGen !== gen || ((typeof state.callGen === 'number') ? state.callGen : 0) !== callGenAt) { diagLog(state, 'gb.partial.abort', { at: 'fire', gen: gen, why: 'gen_mismatch' }); return; }
      if (confirmOpen) {
        if (!isGoodbyeConfirmActive(state)) { diagLog(state, 'gb.partial.abort', { at: 'fire', gen: gen, why: 'confirm_closed' }); return; }
        diagLog(state, 'gb.partial.fire', { gen: gen, mode: 'confirm', text: trimmed.slice(0, 60) });
        handleGoodbyeConfirmText(state, ctx, trimmed, trimmed, lang, log);
        return;
      }
      if (state.pendingUtterance && state.pendingUtterance.parts && state.pendingUtterance.parts.length) { diagLog(state, 'gb.partial.abort', { at: 'fire', gen: gen, why: 'has_buffered' }); return; }
      diagLog(state, 'gb.partial.fire', { gen: gen, mode: 'standalone', text: trimmed.slice(0, 60) });
      state.lastPartialGoodbyeAt = Date.now();
      state.lastPartialGoodbyeText = trimmed.toLowerCase().replace(/^["'«»„“]+|["'«»„“]+$/g, '').replace(/[.!?,…;:—–-]+$/g, '').trim();
      state.lastPartial = '';
      recordCallEntry(state, 'user', trimmed, 'voice');
      handleGoodbyeWithTaskCheck(state, ctx, goodbyeReplyText(lang), lang, log);
    });
  }).catch(function (err) {
    diagLog(state, 'gb.partial.err', { err: String(err && err.message || err) });
    if (log && typeof log.error === 'function') log.error('[dsh-voice-live] goodbye partial timer failed: ' + String(err && err.message || err));
  });
}

function beginPendingGoodbye(state, ctx, replyText, logger) {
  if (!state || state.pendingGoodbye) return false;
  var log = logger || console;
  var lang = state.voice && state.voice.language;
  cancelPendingUtterance(state);
  if (state.voiceChat && typeof state.voiceChat.cancel === 'function') state.voiceChat.cancel('goodbye');
  state.listening = false;
  state.pendingGoodbye = true;
  state.goodbyeGen = (state.goodbyeGen || 0) + 1;
  var gbGen = state.goodbyeGen;
  if (state.idleWatchdog) state.idleWatchdog.stop();
  if (state.conn && !state.conn.closed) state.tunnel.sendJson({ type: 'listen.stop' });
  if (state.queue && typeof state.queue.cancelAll === 'function') state.queue.cancelAll();
  var gbText = isNonEmptyString(replyText) ? replyText.trim() : goodbyeReplyText(lang);
  recordCallEntry(state, 'assistant', gbText, 'voice');
  var gbQueued = state.queue && typeof state.queue.push === 'function'
    ? state.queue.push(gbText, 0, { source: 'chat' })
    : false;
  if (!gbQueued) {
    finishPendingGoodbye(state, ctx, 0, log);
  } else {
    ctx.timeout(7000).then(function () {
      if (state.pendingGoodbye && (state.goodbyeGen || 0) === gbGen) {
        finishPendingGoodbye(state, ctx, 0, log);
      }
    }, function () {});
  }
  return true;
}

function handleControl(state, obj, logger) {
  var log = logger || console;
  if (!obj || typeof obj.type !== 'string') return;
  if (obj.type === 'ready') {
    state.helper.ready = true;
    state.helper.proto = obj.proto || 0;
    state.captions.push('status', 'voice helper ready');
    if (state.helper.readyResolve) { state.helper.readyResolve(true); state.helper.readyResolve = null; }
    return;
  }
  if (obj.type === 'socket.open') { state.fsm.transition('ready', 'socket-open'); return; }
  if (obj.type === 'socket.close') { closeConn(state, (obj && obj.code) || 1006, log); return; }
  if (obj.type === 'log') { log.log('[voice-link] ' + String(obj.msg || '')); return; }
  if (obj.type === 'stopped') { state.helper.ready = false; log.log('[dsh-voice-live] helper stopped'); return; }
  if (obj.type === 'error') {
    state.captions.push('error', String(obj.message || 'helper error'));
    log.error('[dsh-voice-live] helper error: ' + String(obj.message || ''));
  }
}

function peekWsFrame(state, ctx, payload, logger) {
  var log = logger || console;
  if (!payload || payload.length === 0 || payload[0] !== 0x7B) return;
  var text = null;
  try { text = dec.decode(payload); } catch (e) { return; }
  var obj = null;
  try { obj = JSON.parse(text); } catch (e) { return; }
  if (!obj || typeof obj.type !== 'string') return;
  var type = obj.type;
  var lang = state.voice && state.voice.language;

  if (type === 'stt.committed' && typeof obj.text === 'string' && obj.text.length) {
    state.lastPartial = '';
    state.lastError = '';
    var nonSpeech = state.liveMode ? classifyNonSpeech(obj.text) : null;
    if (nonSpeech === 'noise') {
      diagLog(state, 'stt.committed.noise', { text: obj.text.slice(0, 60) });
      state.captions.push('status', 'non-speech ignored: ' + obj.text);
      return;
    }
    state.goodbyePartialGen = (state.goodbyePartialGen || 0) + 1;
    diagLog(state, 'stt.committed', { text: obj.text.slice(0, 60) });
    if (nonSpeech === 'sneeze') {
      state.captions.push('status', 'sneeze detected: ' + obj.text);
      state.queue.push(blessYouText(lang), 1, { source: 'system' });
      return;
    }
    state.captions.push('transcript', obj.text);
    if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
    if (state.liveMode && state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause()) {
      cancelPendingUtterance(state);
      state.captions.push('status', 'voice input ignored while working model is unavailable');
      return;
    }
    if (state.liveMode) {
      var pu = ensurePendingUtterance(state);
      var trimmed = obj.text.trim();
      // If user continued talking while fast-chat was still thinking, merge back instead of firing two turns.
      if (state.voiceChat && state.voiceChat.pending && !(state.queue && state.queue.active)) {
        var prevPending = typeof state.voiceChat.pending.text === 'string' ? state.voiceChat.pending.text.trim() : '';
        state.voiceChat.cancel('user-continued');
        state.chatProgress = null;
        if (prevPending && !pu.parts.length) pu.parts.push(prevPending);
        if (state.fsm && state.fsm.phase === 'thinking') state.fsm.transition('listening', 'user-continued');
        if (prevPending) {
          sendBrowserEvent(state, { type: 'turn.merged', text: pu.parts.join(' ') });
        }
      }
      var candidate = pu.parts.length ? (pu.parts.join(' ') + ' ' + trimmed) : trimmed;
      var normCommit = trimmed.toLowerCase().replace(/[.!?,…;:—–-]+$/g, '').trim();
      if (state.lastPartialGoodbyeAt && (Date.now() - state.lastPartialGoodbyeAt) < 1500 && state.lastPartialGoodbyeText === normCommit) {
        state.lastPartialGoodbyeAt = 0;
        state.lastPartialGoodbyeText = '';
        return;
      }
      state.lastPartialGoodbyeAt = 0;
      state.lastPartialGoodbyeText = '';
      if (handleGoodbyeConfirmText(state, ctx, trimmed, candidate, lang, log)) {
        return;
      }
      if (isGoodbyePhrase(candidate) || isGoodbyePhrase(trimmed)) {
        recordCallEntry(state, 'user', candidate, 'voice');
        handleGoodbyeWithTaskCheck(state, ctx, goodbyeReplyText(lang), lang, log);
        return;
      }
      pu.parts.push(trimmed);
      pu.lastSpeechAt = Date.now();
      state.lastPartial = pu.parts.join(' ');
      scheduleUtteranceFlush(state, ctx, log);
      return;
    }
    recordCallEntry(state, 'user', obj.text, 'voice');
    state.listening = false;
    state.lastUserTurnText = obj.text;
    state.fsm.transition('thinking', 'committed');
    state.router.route(obj.text).catch(function (err) {
      log.error('[dsh-voice-live] router chain failed: ' + String(err && err.message || err));
    });
    return;
  }
  if (type === 'stt.partial') {
    if (state.liveMode && state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause()) {
      state.lastPartial = '';
      return;
    }
    var rawPartial = typeof obj.text === 'string' ? obj.text : '';
    var hasBuffered = !!(state.pendingUtterance && state.pendingUtterance.parts && state.pendingUtterance.parts.length);
    if (hasBuffered) {
      var prefix = state.pendingUtterance.parts.join(' ');
      state.lastPartial = rawPartial.trim() ? (prefix + ' ' + rawPartial.trim()) : prefix;
      if (rawPartial.trim() && !isNonSpeechText(rawPartial)) {
        if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
        scheduleUtteranceFlush(state, ctx, log);
      }
    } else {
      state.lastPartial = rawPartial;
      if (state.liveMode && state.lastPartial.trim() && !isNonSpeechText(state.lastPartial) && state.idleWatchdog) {
        state.idleWatchdog.touchActivity();
      }
    }
    if (isTransientSttReset(state.lastError)) state.lastError = '';
    if (rawPartial.trim()) diagLog(state, 'stt.partial', { text: rawPartial.slice(0, 60), hasBuffered: hasBuffered });
    if (state.liveMode && !hasBuffered && rawPartial.trim()) {
      if (!isNonSpeechText(rawPartial)) {
        scheduleGoodbyePartialCommit(state, ctx, rawPartial, lang, log);
      }
    } else if (hasBuffered) {
      state.goodbyePartialGen = (state.goodbyePartialGen || 0) + 1;
    }
    if (!state.lastPartial && state.queue && typeof state.queue.pump === 'function') state.queue.pump();
    return;
  }
  if (type === 'stt.backend') {
    state.sttBackend = {
      active: (obj.backend === 'whisper' || obj.backend === 'tinyasr' || obj.backend === 'openai') ? obj.backend : 'gemini',
      model: typeof obj.model === 'string' ? obj.model : '',
      fallback: obj.fallback === true,
      language: typeof obj.language === 'string' ? obj.language : '',
    };
    return;
  }
  if (type === 'stt.fallback') {
    var isEnFb = String(lang || 'ru').trim().toLowerCase().indexOf('en') === 0;
    var fbMsg = isNonEmptyString(obj.message)
      ? obj.message
      : (isEnFb
        ? 'Gemini is currently unavailable; switching to local speech recognition.'
        : 'Gemini сейчас недоступен, перехожу на локальное распознавание речи.');
    state.sttBackend = {
      active: 'whisper',
      model: typeof obj.model === 'string' ? obj.model : 'faster-whisper:large-v3',
      fallback: true,
    };
    state.lastError = '';
    state.captions.push('status', fbMsg);
    var nowFb = Date.now();
    if (state.liveMode && (!state.lastSttFallbackAnnouncedAt || (nowFb - state.lastSttFallbackAnnouncedAt) > 5 * 60 * 1000)) {
      state.lastSttFallbackAnnouncedAt = nowFb;
      state.queue.push(fbMsg, 1, { source: 'system' });
    }
    return;
  }
  if (type === 'stt.error') {
    state.captions.push('error', 'speech error: ' + String(obj.code || 'stt') + ' ' + String(obj.message || ''));
    var sttRaw = String(obj.message || obj.code || 'STT error').slice(0, 300);
    if (!isTransientSttReset(sttRaw)) state.lastError = sttRaw;
    if (obj.code !== 'stt_net') {
      cancelPendingUtterance(state);
      state.listening = false;
      state.liveMode = false;
      if (state.idleWatchdog) state.idleWatchdog.stop();
    }
    state.fsm.transition(state.conn ? 'ready' : 'disconnected', 'stt-error');
    return;
  }
  if (type === 'tts.start') { state.fsm.transition('speaking', 'tts-start'); return; }
  if (type === 'tts.backend') {
    state.ttsBackend = {
      active: (obj.backend === 'cartesia' || obj.backend === 'edge' || obj.backend === 'silero' || obj.backend === 'openai') ? obj.backend : 'gemini',
      model: typeof obj.model === 'string' ? obj.model : '',
      fallback: obj.fallback === true,
    };
    return;
  }
  if (type === 'tts.fallback') {
    var isEnTtsFb = String(lang || 'ru').trim().toLowerCase().indexOf('en') === 0;
    var ttsFbMsg = isNonEmptyString(obj.message)
      ? obj.message
      : (isEnTtsFb ? 'Switching to backup voice…' : 'Переключаюсь на резервную озвучку…');
    state.ttsBackend = {
      active: (obj.to === 'cartesia' || obj.to === 'edge' || obj.to === 'silero') ? obj.to : 'gemini',
      model: typeof obj.model === 'string' ? obj.model : '',
      fallback: true,
    };
    state.lastError = '';
    state.captions.push('status', ttsFbMsg);
    return;
  }
  if (type === 'tts.audio' && obj.done === true && typeof obj.id === 'string') {
    state.queue.finish(obj.id);
    if (state.pendingGoodbye && !state.queue.active) finishPendingGoodbye(state, ctx, 900, log);
    return;
  }
  if (type === 'tts.canceled' && typeof obj.id === 'string') {
    state.queue.finish(obj.id);
    if (state.pendingGoodbye && !state.queue.active) finishPendingGoodbye(state, ctx, 0, log);
    return;
  }
  if (type === 'tts.error') {
    state.queue.finish(state.queue.active ? state.queue.active.id : null);
    var ttsDetail = typeof obj.message === 'string' && obj.message.length
      ? ': ' + obj.message.slice(0, 300) : '';
    state.lastError = String(obj.code || 'tts') + ttsDetail;
    state.captions.push('error', 'tts error: ' + state.lastError);
    if (state.pendingGoodbye && !state.queue.active) finishPendingGoodbye(state, ctx, 0, log);
    return;
  }
  if (type === 'session.state') {
    if (obj.state === 'listening') {
      if (isTransientSttReset(state.lastError)) state.lastError = '';
      state.fsm.transition('listening', 'peer');
    }
    if (obj.state === 'idle' && !state.listening && !state.liveMode) state.fsm.transition('ready', 'peer');
    return;
  }
  if (type === 'error') {
    var errDetail = String(obj.message || 'voice error' + (obj.code ? ' [' + obj.code + ']' : ''));
    state.captions.push('error', errDetail);
    state.lastError = errDetail.slice(0, 300);
  }
}

function handleTunnelRecord(state, ctx, connIdx, payload, logger) {
  if (!payload || payload.length === 0) return;
  if (state.conn && state.conn.idx === connIdx && !state.conn.closed) {
    try { state.conn.socket.write(relayBytes(payload)); }
    catch (e) { closeConn(state, 1006, logger); return; }
  }
  peekWsFrame(state, ctx, payload, logger);
}

function startHelper(state, ctx, pkgDir, logger) {
  var log = logger || console;
  var sub = state.svc.subprocess;
  if (!sub) { log.log('[dsh-voice-live] subprocess service absent; helper disabled'); return; }
  state.voice = readVoice(state);
  state.muted = !state.voice.enabled;
  if (!state.voice.enabled) {
    state.helper.stopped = true;
    return;
  }
  if (state.helper.alive || state.helper.starting || state.helper.stopped) return;
  var gen = (state.helper.gen = (state.helper.gen || 0) + 1);
  state.helper.starting = true;

  resolveGeminiKey(state.svc.credentials, log).then(function (resolved) {
    if (gen !== state.helper.gen) return;
    if (state.helper.stopped) { state.helper.starting = false; return; }
    var helperPath = installedHelperPath(pkgDir);
    if (!isNonEmptyString(helperPath)) {
      log.error('[dsh-voice-live] bundled helper path unavailable');
      state.helper.failed = true;
      state.helper.starting = false;
      return;
    }
    var spec = {
      argv: ['node', path.basename(helperPath)],
      cwd: path.dirname(helperPath),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 3000,
    };
    var helperEnv = {};
    var keyValue = resolved && isNonEmptyString(resolved.value) ? resolved.value : undefined;
    if (keyValue) helperEnv[REF_KEY_PRIMARY] = keyValue;
    var cartesiaKey = readCartesiaApiKey(state.svc.credentials);
    if (cartesiaKey) helperEnv[REF_KEY_CARTESIA] = cartesiaKey;
    var openaiKey = readOpenAiApiKey(state.svc.credentials);
    if (openaiKey) helperEnv[REF_KEY_OPENAI] = openaiKey;
    if (isNonEmptyString(state.voice.voiceName) && state.voice.voiceName !== VOICE_DEFAULTS.voiceName) {
      helperEnv[ENV_KEYS.VOICE_NAME] = state.voice.voiceName;
    }
    if (isNonEmptyString(state.voice.ttsModel) && state.voice.ttsModel !== VOICE_DEFAULTS.ttsModel) {
      helperEnv[ENV_KEYS.TTS_MODEL] = state.voice.ttsModel;
    }
    if (isNonEmptyString(state.voice.sttModel) && state.voice.sttModel !== VOICE_DEFAULTS.sttModel) {
      helperEnv[ENV_KEYS.STT_MODEL] = state.voice.sttModel;
    }
    if (typeof process !== 'undefined' && process.env && isNonEmptyString(process.env[ENV_KEYS.TINYASR_DIR])) {
      helperEnv[ENV_KEYS.TINYASR_DIR] = process.env[ENV_KEYS.TINYASR_DIR];
    }
    if (isNonEmptyString(state.voice.vadEngine) && state.voice.vadEngine !== VOICE_DEFAULTS.vadEngine) {
      helperEnv[ENV_KEYS.VAD_ENGINE] = state.voice.vadEngine;
    }
    if (isNonEmptyString(state.voice.language)) {
      helperEnv[ENV_KEYS.TTS_LANGUAGE] = state.voice.language;
    }
    if (isNonEmptyString(state.voice.ttsGenderFilter) && state.voice.ttsGenderFilter !== VOICE_DEFAULTS.ttsGenderFilter) {
      helperEnv[ENV_KEYS.TTS_GENDER_FILTER] = state.voice.ttsGenderFilter;
    }
    if (Object.keys(helperEnv).length > 0) spec.env = helperEnv;

    var handle;
    try {
      handle = sub.spawn(spec);
    } catch (err) {
      log.error('[dsh-voice-live] helper spawn threw: ' + String(err && err.message || err));
      state.helper.starting = false;
      return;
    }
    state.helper.handle = handle;
    state.helper.pid = handle ? handle.pid : -1;
    if (!handle || handle.pid === -1) {
      log.error('[dsh-voice-live] helper failed to spawn (pid -1)');
      state.helper.failed = true;
      state.helper.starting = false;
      return;
    }
    handle.done.then(function (outcome) {
      if (state.helper.handle !== handle) return;
      log.log('[dsh-voice-live] helper exited code=' + (outcome && outcome.exitCode) + ' signal=' + (outcome && outcome.signal));
      state.helper.alive = false;
      state.helper.ready = false;
      state.helper.starting = false;
    }, function (err) {
      if (state.helper.handle !== handle) return;
      log.error('[dsh-voice-live] helper spawn failure: ' + String(err && err.message || err));
      state.helper.alive = false;
      state.helper.ready = false;
      state.helper.failed = true;
      state.helper.starting = false;
    });
    if (handle.stdin) {
      handle.stdin.on('error', function (e) { log.error('[dsh-voice-live] helper stdin error: ' + String(e && e.message || e)); });
    }
    var scanner = new StreamScanner();
    scanner.onControl = function (obj) { if (state.helper.handle === handle) handleControl(state, obj, log); };
    scanner.onRecord = function (connIdx, payload) { if (state.helper.handle === handle) handleTunnelRecord(state, ctx, connIdx, payload, log); };
    scanner.onError = function (msg) { log.error('[dsh-voice-live] tunnel: ' + msg); };
    if (handle.stdout) handle.stdout.on('data', function (chunk) { scanner.push(chunk); });
    if (handle.stderr) {
      handle.stderr.setEncoding('utf8');
      handle.stderr.on('data', function (text) { log.log('[voice-link] ' + String(text).trim()); });
    }
    state.helper.alive = true;
    state.helper.failed = false;
    state.helper.starting = false;
    writeCtrl(state, { type: 'init', proto: 1, logLevel: 'info' }, log);
    ctx.timeout(TIMING.HELPER_READY_TIMEOUT_MS).then(function () {
      if (!state.helper.ready) log.log('[dsh-voice-live] helper not ready within ' + TIMING.HELPER_READY_TIMEOUT_MS + 'ms');
    }, function () {});
  });
}

function stopHelper(state, logger) {
  var log = logger || console;
  var h = state.helper.handle;
  state.helper.gen = (state.helper.gen || 0) + 1;
  if (h && state.helper.alive) {
    try { writeCtrl(state, { type: 'stop' }, log); } catch (e) { /* ignore */ }
  }
  state.helper.stopped = true;
  state.helper.starting = false;
  state.helper.alive = false;
  state.helper.ready = false;
  state.helper.pid = -1;
  cancelPendingUtterance(state);
  if (state.queue) {
    state.queue.pending.length = 0;
    state.queue.active = null;
  }
  if (state.voiceChat) state.voiceChat.cancel('helper-stop');
  if (h) {
    try { h.terminate(); } catch (e) { /* ignore */ }
    h.done.catch(function () {});
  }
  state.helper.handle = null;
  state.captions.push('status', 'voice powered off');
}

function applyPowerState(state, ctx, pkgDir, logger) {
  state.voice = readVoice(state);
  state.muted = !state.voice.enabled;
  if (!state.voice.enabled) {
    closeConn(state, 1000, logger);
    stopHelper(state, logger);
    state.fsm.transition('disconnected', 'power-off');
  } else if (!state.helper.alive && !state.helper.starting) {
    state.helper.stopped = false;
    startHelper(state, ctx, pkgDir, logger);
  }
}

module.exports = {
  installedHelperPath: installedHelperPath,
  writeCtrl: writeCtrl,
  closeConn: closeConn,
  diagLog: diagLog,
  hasActiveTaskForGoodbye: hasActiveTaskForGoodbye,
  handleGoodbyeWithTaskCheck: handleGoodbyeWithTaskCheck,
  beginPendingGoodbye: beginPendingGoodbye,
  cancelPendingUtterance: cancelPendingUtterance,
  extendPendingUtterance: extendPendingUtterance,
  flushPendingUtterance: flushPendingUtterance,
  handleControl: handleControl,
  peekWsFrame: peekWsFrame,
  handleTunnelRecord: handleTunnelRecord,
  startHelper: startHelper,
  stopHelper: stopHelper,
  applyPowerState: applyPowerState,
};
