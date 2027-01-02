/* GENERATED FILE — DO NOT EDIT DIRECTLY.
 * Source: packages/client/src/index.js (+ packages/client/src/styles/*.css + packages/shared/*)
 * Rebuild: npm run build
 */
window.__ModuleLoader__.load({
  id: "dsh-voice-live",
  factory: function (__hostRequire) {
    var __modules = {
  "packages/client/src/audio/mic.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/catalog.js":"packages/shared/catalog.js","../transport/rpc.js":"packages/client/src/transport/rpc.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { computeBargeInThreshold } = require('../../../shared/catalog.js');
var { rpc } = require('../transport/rpc.js');

var WORKLET_SRC =
  'class DvlTap extends AudioWorkletProcessor {' +
  ' constructor(){super();this.buf=new Float32Array(1024);this.n=0;}' +
  ' process(inputs){var ch=inputs[0]&&inputs[0][0];if(!ch)return true;' +
  ' for(var i=0;i<ch.length;i++){this.buf[this.n++]=ch[i];if(this.n>=1024){this.port.postMessage(this.buf.slice(0,this.n));this.n=0;}}' +
  ' return true;}}' +
  'registerProcessor("dvl-tap",DvlTap);';

function floatToInt16(f32) {
  var out = new Int16Array(f32.length);
  for (var i = 0; i < f32.length; i++) {
    var s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function encodePcm16(f32, srcRate) {
  var targetRate = 16000;
  var pcm = f32;
  if (srcRate && srcRate !== targetRate) {
    var ratio = srcRate / targetRate;
    var n = Math.floor(f32.length / ratio);
    pcm = new Float32Array(n);
    for (var j = 0; j < n; j++) pcm[j] = f32[Math.floor(j * ratio)];
  }
  return floatToInt16(pcm).buffer;
}

function ensureWorklet(ctxA) {
  var urls = [];
  try { urls.push(URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }))); } catch (e) { /* ignore */ }
  try { urls.push('data:text/javascript;base64,' + btoa(WORKLET_SRC)); } catch (e) { /* ignore */ }
  urls.push('/__dsh-voice-live/worklet.js');
  var i = 0;
  function next() {
    if (i >= urls.length) return Promise.reject(new Error('AudioWorklet не поддерживается'));
    var url = urls[i++];
    return ctxA.audioWorklet.addModule(url).catch(function (err) {
      console.warn('[dvl] worklet attempt failed:', err && err.message || err);
      return next();
    });
  }
  return next();
}

function createMicController(rt) {
  var mic = {
    stream: null, ctxA: null, node: null, analyser: null, freqBuf: null,
    lastLevelTs: 0, lastSpeechSignalTs: 0, suppress: false, previewMute: false,
    bargePaused: false, bargeTimer: null, bargeCommitTimer: null, bargeCommitSent: false, bargeLastVoiceAt: 0,
    ttsStartedAt: 0, vadVoiceMs: 0, vadLastChunkAt: 0, vadPreRoll: [],
  };

  function clearBargePauseTimer() {
    if (mic.bargeTimer) {
      try { clearTimeout(mic.bargeTimer); } catch (e) { /* ignore */ }
      mic.bargeTimer = null;
    }
    if (mic.bargeCommitTimer) {
      try { clearTimeout(mic.bargeCommitTimer); } catch (e) { /* ignore */ }
      mic.bargeCommitTimer = null;
    }
    mic.bargePaused = false;
    mic.bargeCommitSent = false;
    mic.bargeLastVoiceAt = 0;
  }

  function flushBargeCommitIfQuiet() {
    if (!mic.bargePaused || mic.bargeCommitSent) return;
    var elapsedQuiet = mic.bargeLastVoiceAt ? (Date.now() - mic.bargeLastVoiceAt) : 1000;
    if (elapsedQuiet < 350) {
      mic.bargeCommitTimer = setTimeout(flushBargeCommitIfQuiet, 200);
      return;
    }
    mic.bargeCommitSent = true;
    mic.bargeCommitTimer = null;
    try { rt.ws.sendJson({ type: 'listen.commit' }); } catch (e) { /* ignore */ }
  }

  function resumePlaybackAfterBargeNoise() {
    var wasPaused = mic.bargePaused;
    var needCommit = wasPaused && !mic.bargeCommitSent;
    clearBargePauseTimer();
    if (!wasPaused) return;
    if (needCommit) {
      // Flush any short word trapped in local STT (e.g. tinyasr/Whisper) before suppressing mic again.
      try { rt.ws.sendJson({ type: 'listen.commit' }); } catch (e) { /* ignore */ }
    }
    var st = rt.store.get();
    if (!st.liveActive || st.userMuted || st.phase !== 'speaking') return;
    mic.suppress = true;
    mic.vadVoiceMs = 0;
    mic.vadPreRoll.length = 0;
    rt.playback.resumePaused();
  }

  function pausePlaybackForBargeIn() {
    var pausedAny = rt.playback.pauseActive();
    if (!pausedAny) return false;
    clearBargePauseTimer();
    mic.bargePaused = true;
    mic.bargeCommitSent = false;
    mic.bargeLastVoiceAt = Date.now();
    mic.suppress = false;
    mic.bargeCommitTimer = setTimeout(flushBargeCommitIfQuiet, 1050);
    mic.bargeTimer = setTimeout(resumePlaybackAfterBargeNoise, TIMING.BARGE_IN_VERIFY_MS);
    return true;
  }

  function stopMic() {
    mic.analyser = null;
    mic.freqBuf = null;
    if (mic.node) { try { mic.node.port.onmessage = null; mic.node.disconnect(); } catch (e) {} mic.node = null; }
    if (mic.ctxA) { try { mic.ctxA.close(); } catch (e) {} mic.ctxA = null; }
    if (mic.stream) { mic.stream.getTracks().forEach(function (t) { t.stop(); }); mic.stream = null; }
    rt.store.set({ level: 0 });
  }

  function startMic() {
    var problems = rt.probe();
    if (problems.length) return Promise.resolve(false);
    if (mic.stream) return Promise.resolve(true);
    var myGen = rt.getLiveGen();
    return navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      .then(function (stream) {
        if (myGen !== rt.getLiveGen() || !rt.store.get().liveActive || rt.store.get().userMuted) {
          stream.getTracks().forEach(function (t) { t.stop(); });
          return false;
        }
        var AC = globalThis.AudioContext || globalThis.webkitAudioContext;
        var ctxA;
        try { ctxA = new AC({ sampleRate: 16000 }); } catch (e) { ctxA = new AC(); }
        mic.stream = stream;
        mic.ctxA = ctxA;
        var src = ctxA.createMediaStreamSource(stream);
        try {
          var analyser = ctxA.createAnalyser();
          analyser.fftSize = 64;
          analyser.smoothingTimeConstant = 0.72;
          src.connect(analyser);
          mic.analyser = analyser;
          mic.freqBuf = new Uint8Array(analyser.frequencyBinCount);
        } catch (e) { mic.analyser = null; }

        return ensureWorklet(ctxA).then(function () {
          if (myGen !== rt.getLiveGen() || !mic.stream) return false;
          var node = new AudioWorkletNode(ctxA, 'dvl-tap');
          node.port.onmessage = function (ev) {
            var f32 = ev.data;
            var now = Date.now();
            var sum = 0;
            var sampled = 0;
            for (var i = 0; i < f32.length; i += 8) { sum += f32[i] * f32[i]; sampled++; }
            var rms = sampled > 0 ? Math.sqrt(sum / sampled) : 0;
            if (now - mic.lastLevelTs > 60) {
              mic.lastLevelTs = now;
              rt.store.set({ level: Math.min(1, rms * 4.2) });
            }
            var stNow = rt.store.get();
            if (stNow.userMuted) return;
            if (mic.suppress) {
              if (!mic.previewMute && stNow.liveActive && stNow.phase === 'speaking' && stNow.vadEngine !== 'off' && stNow.bargeInEnabled !== false) {
                var pcmBuf = encodePcm16(f32, ctxA.sampleRate);
                mic.vadPreRoll.push(pcmBuf);
                var chunkMs = ctxA.sampleRate > 0 ? (f32.length / ctxA.sampleRate) * 1000 : 64;
                var maxPreRoll = Math.max(TIMING.BARGE_IN_PREROLL_MAX, Math.ceil(800 / Math.max(10, chunkMs)));
                while (mic.vadPreRoll.length > maxPreRoll) mic.vadPreRoll.shift();
                if (now - mic.vadLastChunkAt > 500) mic.vadVoiceMs = 0;
                mic.vadLastChunkAt = now;
                var graceElapsed = !mic.ttsStartedAt || (now - mic.ttsStartedAt) >= TIMING.BARGE_IN_GRACE_MS;
                var playEnergy = rt.playback.samplePlayEnergy();
                var vadThreshold = computeBargeInThreshold(playEnergy, stNow.speakerMuted, stNow.vadSensitivity);
                if (graceElapsed && rms >= vadThreshold) {
                  mic.vadVoiceMs += chunkMs;
                  if (mic.vadVoiceMs >= TIMING.BARGE_IN_HOLD_MS) {
                    var preRoll = mic.vadPreRoll.slice();
                    mic.vadVoiceMs = 0;
                    mic.vadPreRoll.length = 0;
                    if (pausePlaybackForBargeIn()) {
                      rt.session.ensureSttListening();
                    } else {
                      rt.session.interruptSpeech();
                    }
                    // Prepend 240 ms of clean silence to separate prior residual echo from the new onset
                    // (tinyasr-worker also adds 400 ms on fresh sessions).
                    rt.ws.sendBinary(new ArrayBuffer(7680));
                    rt.ws.sendBinaryBatch(preRoll);
                  }
                } else {
                  mic.vadVoiceMs = Math.max(0, mic.vadVoiceMs - chunkMs * 0.6);
                }
              } else {
                mic.vadVoiceMs = 0;
                mic.vadPreRoll.length = 0;
              }
              return;
            }
            if (mic.bargePaused && rms >= 0.012) {
              mic.bargeLastVoiceAt = now;
            }
            if (stNow.liveActive && !stNow.pendingTurn && rms >= 0.02 && (now - mic.lastSpeechSignalTs) >= 400) {
              mic.lastSpeechSignalTs = now;
              rpc('voice.activity.touch', { speaking: true });
            }
            rt.ws.sendBinary(encodePcm16(f32, ctxA.sampleRate));
          };
          src.connect(node);
          node.connect(ctxA.destination);
          try { node.disconnect(); } catch (e2) { /* ignore */ }
          mic.node = node;
          return true;
        });
      }).catch(function (err) {
        console.error('[dvl] mic failed:', err && err.message);
        rt.store.set({ errorText: 'Нет доступа к микрофону: ' + String(err && err.message || err) });
        stopMic();
        return false;
      });
  }

  return {
    state: mic,
    startMic: startMic,
    stopMic: stopMic,
    clearBargePauseTimer: clearBargePauseTimer,
    pausePlaybackForBargeIn: pausePlaybackForBargeIn,
    resumePlaybackAfterBargeNoise: resumePlaybackAfterBargeNoise,
  };
}

module.exports = {
  floatToInt16: floatToInt16,
  encodePcm16: encodePcm16,
  createMicController: createMicController,
};
    }
  },
  "packages/client/src/audio/playback.js": {
    deps: {"../../../shared/catalog.js":"packages/shared/catalog.js","../transport/rpc.js":"packages/client/src/transport/rpc.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { normalizeSpeechRate } = require('../../../shared/catalog.js');
var { rpc } = require('../transport/rpc.js');

function b64ToBytes(b64) {
  var bin = atob(b64);
  var out = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

var DUPLICATE_TTS_WINDOW_MS = 3500;

function normalizeTtsText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function createPlaybackEngine(rt) {
  var play = { ctxP: null, analyser: null, gain: null, freqBuf: null, utts: {}, activeCount: 0, queue: [], playingId: null, texts: {}, recentTexts: [] };
  var speakSync = { active: false, ctxStart: 0, duration: 0, rawDuration: 0, rate: 1, audioEl: null, text: '' };

  function setUtteranceText(id, text) {
    if (!id || typeof text !== 'string') return;
    play.texts[id] = text;
  }

  function isDuplicateRecentText(text) {
    var key = normalizeTtsText(text);
    if (!key) return false;
    var now = Date.now();
    play.recentTexts = play.recentTexts.filter(function (entry) { return (now - entry.ts) < DUPLICATE_TTS_WINDOW_MS; });
    for (var i = 0; i < play.recentTexts.length; i++) {
      if (play.recentTexts[i].key === key) return true;
    }
    play.recentTexts.push({ key: key, ts: now });
    return false;
  }

  function applySpeakerGain(muted) {
    var val = muted ? 0 : 1;
    if (play.gain && play.gain.gain) {
      try {
        if (typeof play.gain.gain.setValueAtTime === 'function' && play.ctxP) {
          play.gain.gain.setValueAtTime(val, play.ctxP.currentTime);
        } else {
          play.gain.gain.value = val;
        }
      } catch (e) {
        try { play.gain.gain.value = val; } catch (_) {}
      }
    }
    Object.keys(play.utts).forEach(function (id) {
      var u = play.utts[id];
      if (u && u.audio) {
        try { u.audio.muted = !!muted; u.audio.volume = val; } catch (_) {}
      }
    });
  }

  function applyPlaybackRate(rate) {
    var nextRate = normalizeSpeechRate(rate);
    Object.keys(play.utts).forEach(function (id) {
      var u = play.utts[id];
      if (!u) return;
      if (u.audio) {
        try {
          u.audio.preservesPitch = true;
          u.audio.mozPreservesPitch = true;
          u.audio.webkitPreservesPitch = true;
          u.audio.playbackRate = nextRate;
        } catch (_) {}
      }
      if (!Array.isArray(u.sources)) return;
      u.sources.forEach(function (src) {
        if (!src || !src.playbackRate) return;
        try {
          if (typeof src.playbackRate.setValueAtTime === 'function' && play.ctxP) {
            src.playbackRate.setValueAtTime(nextRate, play.ctxP.currentTime);
          } else {
            src.playbackRate.value = nextRate;
          }
        } catch (e) {
          try { src.playbackRate.value = nextRate; } catch (_) {}
        }
      });
    });
    if (!speakSync.audioEl && speakSync.active && speakSync.rawDuration > 0 && play.ctxP) {
      var prevRate = speakSync.rate || 1;
      var elapsed = Math.max(0, play.ctxP.currentTime - speakSync.ctxStart);
      var prevDur = speakSync.duration || (speakSync.rawDuration / prevRate);
      var progress = prevDur > 0 ? Math.min(1, elapsed / prevDur) : 0;
      var nextDur = speakSync.rawDuration / nextRate;
      speakSync.rate = nextRate;
      speakSync.duration = nextDur;
      speakSync.ctxStart = play.ctxP.currentTime - progress * nextDur;
    }
  }

  function ensurePlayCtx() {
    if (!play.ctxP) {
      var AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AC) return null;
      try {
        play.ctxP = new AC();
        var analyser = play.ctxP.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.72;
        var gain = typeof play.ctxP.createGain === 'function' ? play.ctxP.createGain() : null;
        if (gain) {
          gain.gain.value = rt.store.get().speakerMuted ? 0 : 1;
          analyser.connect(gain);
          gain.connect(play.ctxP.destination);
          play.gain = gain;
        } else {
          analyser.connect(play.ctxP.destination);
          play.gain = null;
        }
        play.analyser = analyser;
        play.freqBuf = new Uint8Array(analyser.frequencyBinCount);
      } catch (e) { play.ctxP = null; play.analyser = null; play.gain = null; }
    }
    if (play.ctxP && play.ctxP.state === 'suspended') {
      try { var p = play.ctxP.resume(); if (p && typeof p.catch === 'function') p.catch(function () {}); } catch (e) {}
    }
    applySpeakerGain(rt.store.get().speakerMuted);
    return play.ctxP;
  }

  function samplePlayEnergy() {
    if (!play.analyser || !play.freqBuf || rt.store.get().speakerMuted) return 0;
    try {
      play.analyser.getByteFrequencyData(play.freqBuf);
      var eSum = 0;
      var eCount = Math.min(play.freqBuf.length, 14);
      for (var eb = 0; eb < eCount; eb++) eSum += play.freqBuf[eb];
      return eCount > 0 ? Math.min(1, (eSum / eCount) / 115) : 0;
    } catch (_) { return 0; }
  }

  function finishPlayback(id) {
    var u = play.utts[id];
    if (!u) return;
    u.canceled = true;
    if (u.audio) {
      if (speakSync.audioEl === u.audio) speakSync.audioEl = null;
      try { u.audio.onended = null; u.audio.onerror = null; } catch (e) {}
      u.audio = null;
    }
    if (u.mediaNode) {
      try { u.mediaNode.disconnect(); } catch (e) {}
      u.mediaNode = null;
    }
    if (u.audioUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(u.audioUrl); } catch (e) {}
      u.audioUrl = null;
    }
    if (play.activeCount > 0) play.activeCount--;
    var wasPlaying = play.playingId === id;
    if (wasPlaying) play.playingId = null;
    var qi = play.queue.indexOf(id);
    if (qi >= 0) play.queue.splice(qi, 1);
    delete play.utts[id];
    delete play.texts[id];
    if (wasPlaying && play.queue.length > 0) {
      var nextId = play.queue.shift();
      var nextU = play.utts[nextId];
      if (nextU && !nextU.canceled) {
        startPlaybackNow(nextId, nextU);
        return;
      }
    }
    if (play.activeCount <= 0) {
      play.playingId = null;
      rt.mic.state.suppress = false;
      rt.session.resumeListeningAfterSpeech(true);
    }
  }

  function cancelPlayback(id) {
    var u = play.utts[id];
    if (!u) return;
    if (u.audio) {
      try { u.audio.pause(); u.audio.currentTime = 0; } catch (e) {}
    }
    u.sources.forEach(function (s) { try { s.stop(); } catch (e) {} });
    finishPlayback(id);
  }

  function resetPlayback() {
    rt.mic.clearBargePauseTimer();
    play.queue.length = 0;
    play.playingId = null;
    Object.keys(play.utts).forEach(function (id) { cancelPlayback(id); });
    play.activeCount = 0;
    play.texts = {};
    play.recentTexts = [];
    rt.mic.state.suppress = false;
    rt.mic.state.previewMute = false;
    rt.mic.state.ttsStartedAt = 0;
    rt.mic.state.vadVoiceMs = 0;
    rt.mic.state.vadPreRoll.length = 0;
    speakSync.active = false;
    speakSync.duration = 0;
    speakSync.audioEl = null;
  }

  function bargeIn() {
    rt.mic.clearBargePauseTimer();
    play.queue.length = 0;
    play.playingId = null;
    rt.ws.sendJson({ type: 'tts.cancel' });
    rpc('voice.tts.cancel');
    Object.keys(play.utts).forEach(function (id) { cancelPlayback(id); });
    rt.mic.state.suppress = false;
    rt.mic.state.ttsStartedAt = 0;
    rt.mic.state.vadVoiceMs = 0;
    rt.mic.state.vadPreRoll.length = 0;
    if (rt.mic.state.previewMute) {
      rt.mic.state.previewMute = false;
      rt.store.set({ userMuted: false });
    }
  }

  function pauseActive() {
    var pausedAny = false;
    Object.keys(play.utts).forEach(function (id) {
      var u = play.utts[id];
      if (u && u.audio && !u.audio.paused) {
        try { u.audio.pause(); pausedAny = true; } catch (e) {}
      }
    });
    return pausedAny;
  }

  function resumePaused() {
    Object.keys(play.utts).forEach(function (id) {
      var u = play.utts[id];
      if (u && u.audio && u.audio.paused) {
        try {
          var p = u.audio.play();
          if (p && typeof p.catch === 'function') p.catch(function () {});
        } catch (e) {}
      }
    });
  }

  function playWithWebAudio(id, u) {
    var ctxP = ensurePlayCtx();
    if (!ctxP) { cancelPlayback(id); return; }
    var buffers = [];
    var chain = Promise.resolve();
    u.chunks.forEach(function (b) {
      chain = chain.then(function () {
        return ctxP.decodeAudioData(b64ToBytes(b).buffer.slice(0));
      }).then(function (buf) { buffers.push(buf); }).catch(function () {});
    });
    chain.then(function () {
      if (play.utts[id] !== u) return;
      if (buffers.length === 0) {
        finishPlayback(id);
        rt.store.set({ phase: rt.store.get().liveActive ? 'listening' : 'ready', speakingText: '', speakProgress: 0 });
        return;
      }
      var rate = normalizeSpeechRate(rt.store.get().speechRate);
      var totalDur = 0;
      for (var d = 0; d < buffers.length; d++) totalDur += buffers[d].duration;
      var scaledTotal = totalDur / rate;
      var startAt = Math.max(ctxP.currentTime + 0.02, u.nextAt || 0);
      speakSync.active = true;
      speakSync.audioEl = null;
      speakSync.ctxStart = startAt;
      speakSync.rawDuration = totalDur;
      speakSync.rate = rate;
      speakSync.duration = scaledTotal;
      var dest = play.analyser || play.gain || ctxP.destination;
      var at = startAt;
      buffers.forEach(function (buf, i) {
        var src = ctxP.createBufferSource();
        src.buffer = buf;
        if (src.playbackRate) { try { src.playbackRate.value = rate; } catch (e) {} }
        src.connect(dest);
        src.start(at);
        u.sources.push(src);
        if (i === buffers.length - 1) src.onended = function () { finishPlayback(id); };
        at += buf.duration / rate;
      });
      u.nextAt = at;
      rt.glow.ensureWaveformLoop();
    });
  }

  function maybeFinishStream(id, u) {
    if (play.utts[id] !== u || u.canceled) return;
    if (u.streamDone && u.pendingDecode <= 0 && u.pendingSources <= 0) {
      finishPlayback(id);
    }
  }

  function enqueueStreamChunk(id, u, b64) {
    var ctxP = ensurePlayCtx();
    if (!ctxP) {
      if (u.streamDone) cancelPlayback(id);
      return;
    }
    u.pendingDecode += 1;
    if (!u.decodeChain) u.decodeChain = Promise.resolve();
    u.decodeChain = u.decodeChain.then(function () {
      if (play.utts[id] !== u || u.canceled) return null;
      return ctxP.decodeAudioData(b64ToBytes(b64).buffer.slice(0)).catch(function () { return null; });
    }).then(function (buf) {
      u.pendingDecode = Math.max(0, u.pendingDecode - 1);
      if (play.utts[id] !== u || u.canceled) return;
      if (!buf) {
        maybeFinishStream(id, u);
        return;
      }
      var rate = normalizeSpeechRate(rt.store.get().speechRate);
      var startAt = Math.max(ctxP.currentTime + 0.02, u.nextAt || 0);
      if (!u.streamStarted) {
        u.streamStarted = true;
        speakSync.active = true;
        speakSync.audioEl = null;
        speakSync.ctxStart = startAt;
        speakSync.rawDuration = buf.duration;
        speakSync.rate = rate;
        speakSync.duration = buf.duration / rate;
      } else {
        speakSync.rawDuration += buf.duration;
        speakSync.duration = speakSync.rawDuration / rate;
      }
      var dest = play.analyser || play.gain || ctxP.destination;
      var src = ctxP.createBufferSource();
      src.buffer = buf;
      if (src.playbackRate) { try { src.playbackRate.value = rate; } catch (e) {} }
      src.connect(dest);
      u.pendingSources += 1;
      src.onended = function () {
        u.pendingSources = Math.max(0, u.pendingSources - 1);
        maybeFinishStream(id, u);
      };
      src.start(startAt);
      u.sources.push(src);
      u.nextAt = startAt + buf.duration / rate;
      rt.glow.ensureWaveformLoop();
    });
  }

  function startPlaybackNow(id, u) {
    if (play.utts[id] !== u || u.canceled || u.played) return;
    u.played = true;
    play.playingId = id;
    var uText = u.text || play.texts[id] || '';
    if (uText) {
      speakSync.text = uText;
      rt.store.set({ phase: 'speaking', speakingText: uText, speakProgress: 0 });
    }
    var canUseHtmlAudio = (
      u.chunks.length === 1 &&
      typeof globalThis.Audio === 'function' &&
      typeof globalThis.Blob === 'function' &&
      typeof globalThis.URL === 'function' &&
      typeof URL.createObjectURL === 'function'
    );
    if (canUseHtmlAudio) {
      try {
        var blob = new Blob([b64ToBytes(u.chunks[0])], { type: u.mime || 'audio/wav' });
        var url = URL.createObjectURL(blob);
        var audio = new Audio(url);
        audio.preservesPitch = true;
        audio.mozPreservesPitch = true;
        audio.webkitPreservesPitch = true;
        var rateNow = normalizeSpeechRate(rt.store.get().speechRate);
        audio.playbackRate = rateNow;
        var isMuted = !!rt.store.get().speakerMuted;
        audio.muted = isMuted;
        audio.volume = isMuted ? 0 : 1;
        u.audio = audio;
        u.audioUrl = url;
        var ctxP = ensurePlayCtx();
        if (ctxP && typeof ctxP.createMediaElementSource === 'function') {
          try {
            var mediaNode = ctxP.createMediaElementSource(audio);
            mediaNode.connect(play.analyser || play.gain || ctxP.destination);
            u.mediaNode = mediaNode;
          } catch (e) { u.mediaNode = null; }
        }
        speakSync.active = true;
        speakSync.audioEl = audio;
        speakSync.rate = rateNow;
        speakSync.duration = 0;
        audio.onended = function () { finishPlayback(id); };
        audio.onerror = function () { finishPlayback(id); };
        rt.glow.ensureWaveformLoop();
        var started = audio.play();
        if (started && typeof started.catch === 'function') {
          started.catch(function () {
            if (play.utts[id] !== u || u.canceled) return;
            if (u.audio === audio) {
              try {
                audio.onended = null;
                audio.onerror = null;
                audio.muted = true;
                audio.pause();
                audio.src = '';
              } catch (_) {}
              if (speakSync.audioEl === audio) speakSync.audioEl = null;
              u.audio = null;
            }
            if (u.mediaNode) { try { u.mediaNode.disconnect(); } catch (_) {} u.mediaNode = null; }
            if (u.audioUrl) { try { URL.revokeObjectURL(u.audioUrl); } catch (_) {} u.audioUrl = null; }
            playWithWebAudio(id, u);
          });
        }
        return;
      } catch (e) {
        if (u.audioUrl) { try { URL.revokeObjectURL(u.audioUrl); } catch (_) {} u.audioUrl = null; }
        u.audio = null;
        u.mediaNode = null;
      }
    }
    playWithWebAudio(id, u);
  }

  function playChunk(id, b64, done, mime, stream) {
    if (!b64 && !done) return;
    var u = play.utts[id];
    if (!u) {
      u = play.utts[id] = {
        chunks: [],
        sources: [],
        nextAt: 0,
        audio: null,
        audioUrl: null,
        mediaNode: null,
        mime: mime || 'audio/wav',
        streaming: stream === true,
        streamDone: false,
        streamStarted: false,
        pendingDecode: 0,
        pendingSources: 0,
        decodeChain: null,
        canceled: false,
        played: false,
        text: play.texts[id] || '',
      };
      play.activeCount++;
      rt.mic.state.suppress = true;
    } else {
      if (mime) u.mime = mime;
      if (stream === true) u.streaming = true;
      if (!u.text && play.texts[id]) u.text = play.texts[id];
    }

    if (u.streaming) {
      if (b64) {
        u.chunks.push(b64);
        if (!play.playingId || play.playingId === id) {
          play.playingId = id;
          enqueueStreamChunk(id, u, b64);
        }
      }
      if (done) {
        u.streamDone = true;
        if (!u.chunks.length) {
          finishPlayback(id);
          return;
        }
        if (play.playingId && play.playingId !== id) {
          if (play.queue.indexOf(id) < 0) play.queue.push(id);
          return;
        }
        maybeFinishStream(id, u);
      }
      return;
    }

    if (b64) u.chunks.push(b64);
    if (!done) return;
    if (u.played) return;
    if (!u.chunks.length) {
      finishPlayback(id);
      return;
    }
    if (u.text && isDuplicateRecentText(u.text)) {
      finishPlayback(id);
      return;
    }
    if (play.playingId && play.playingId !== id) {
      if (play.queue.indexOf(id) < 0) play.queue.push(id);
      return;
    }
    startPlaybackNow(id, u);
  }

  function close() {
    Object.keys(play.utts).forEach(function (id) { cancelPlayback(id); });
    if (play.ctxP) { try { play.ctxP.close(); } catch (e) {} play.ctxP = null; }
  }

  return {
    state: play,
    speakSync: speakSync,
    applySpeakerGain: applySpeakerGain,
    applyPlaybackRate: applyPlaybackRate,
    ensurePlayCtx: ensurePlayCtx,
    seedPlayCtx: ensurePlayCtx,
    samplePlayEnergy: samplePlayEnergy,
    finishPlayback: finishPlayback,
    cancelPlayback: cancelPlayback,
    resetPlayback: resetPlayback,
    bargeIn: bargeIn,
    pauseActive: pauseActive,
    resumePaused: resumePaused,
    setUtteranceText: setUtteranceText,
    playChunk: playChunk,
    close: close,
  };
}

module.exports = {
  b64ToBytes: b64ToBytes,
  createPlaybackEngine: createPlaybackEngine,
};
    }
  },
  "packages/client/src/call/hotkey.js": {
    deps: {},
    fn: function (module, exports, require, __dirname) {
'use strict';

function parseCombo(combo, e) {
  var parts = String(combo || '').split('+').map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean);
  if (!parts.length) return false;
  var needAlt = parts.indexOf('alt') >= 0;
  var needCtrl = parts.indexOf('ctrl') >= 0 || parts.indexOf('control') >= 0;
  var needShift = parts.indexOf('shift') >= 0;
  var needMeta = parts.indexOf('meta') >= 0 || parts.indexOf('cmd') >= 0;
  var codePart = parts.filter(function (p) { return ['alt', 'ctrl', 'control', 'shift', 'meta', 'cmd'].indexOf(p) < 0; })[0];
  if (!codePart) return false;
  var code = 'Key' + codePart.toUpperCase();
  if (code.length <= 4 && /^[0-9]$/.test(codePart)) code = 'Digit' + codePart;
  return e.altKey === needAlt && e.ctrlKey === needCtrl && e.shiftKey === needShift && e.metaKey === needMeta && e.code === code;
}

function createHotkeyController(rt) {
  var listeners = null;
  var installedCombo = '';

  function uninstall() {
    if (listeners && typeof document !== 'undefined') {
      document.removeEventListener('keydown', listeners.down);
    }
    listeners = null;
    installedCombo = '';
  }

  function install() {
    var combo = rt.store.get().hotkey;
    if (combo === installedCombo) return;
    uninstall();
    if (!combo || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    var onKey = function (e) {
      if (!parseCombo(combo, e)) return;
      e.preventDefault();
      if (e.repeat) return;
      rt.session.toggleLive(rt.store.get().activeSessionId);
    };
    document.addEventListener('keydown', onKey);
    listeners = { down: onKey };
    installedCombo = combo;
  }

  return { install: install, uninstall: uninstall };
}

module.exports = { parseCombo: parseCombo, createHotkeyController: createHotkeyController };
    }
  },
  "packages/client/src/call/session.js": {
    deps: {"../../../shared/catalog.js":"packages/shared/catalog.js","../../../shared/text-utils.js":"packages/shared/text-utils.js","../transport/rpc.js":"packages/client/src/transport/rpc.js","../utils/format.js":"packages/client/src/utils/format.js"},
    fn: function (module, exports, require, __dirname) {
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
    }
  },
  "packages/client/src/effects/glow.js": {
    deps: {"../store.js":"packages/client/src/store.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { phaseKeyOf, GLOW_MODES, GLOW_MODE_LABELS, normalizeGlowStyle, normalizeGlowBrightness } = require('../store.js');

function roundedRectPath(x, y, w, h, r) {
  var rr = Math.max(0, Math.min(r || 0, w / 2, h / 2));
  var x0 = Math.round(x * 10) / 10;
  var y0 = Math.round(y * 10) / 10;
  var x1 = Math.round((x + w) * 10) / 10;
  var y1 = Math.round((y + h) * 10) / 10;
  var rv = Math.round(rr * 10) / 10;
  return 'M' + (x0 + rv) + ',' + y0 +
    ' H' + (x1 - rv) +
    ' Q' + x1 + ',' + y0 + ' ' + x1 + ',' + (y0 + rv) +
    ' V' + (y1 - rv) +
    ' Q' + x1 + ',' + y1 + ' ' + (x1 - rv) + ',' + y1 +
    ' H' + (x0 + rv) +
    ' Q' + x0 + ',' + y1 + ' ' + x0 + ',' + (y1 - rv) +
    ' V' + (y0 + rv) +
    ' Q' + x0 + ',' + y0 + ' ' + (x0 + rv) + ',' + y0 + ' Z';
}

function readCornerRadius(elNode, fallback) {
  try {
    if (typeof getComputedStyle === 'function' && elNode) {
      var v = parseFloat(getComputedStyle(elNode).borderTopLeftRadius);
      if (isFinite(v) && v >= 0) return v;
    }
  } catch (_) {}
  return fallback;
}

function computeGapMidY(panelRect, cardRect) {
  if (!panelRect || !cardRect) return null;
  if (!(panelRect.height > 10) || !(cardRect.height > 10)) return null;
  if (!(cardRect.top > panelRect.bottom - 2)) return null;
  return (panelRect.bottom + cardRect.top) / 2;
}

function computeGridOffset(anchorCoord, cell) {
  var c = isFinite(cell) && cell > 0 ? cell : 10;
  if (!isFinite(anchorCoord)) return 0;
  return ((((anchorCoord - c * 0.5) % c) + c) % c);
}

var BEAM_BASE_RX = 460;
var BEAM_BASE_RY = 240;
var LAYOUT_CACHE_MS = 250;
var DOT_FRAME_INTERVAL_MS = 50;
var DOT_ALPHA_BUCKETS = 20;

function setCssVar(node, cache, name, value) {
  if (!node || !node.style) return;
  if (cache[name] === value) return;
  cache[name] = value;
  node.style.setProperty(name, value);
}

function createGlowController(rt) {
  var refs = { glowTarget: null, ambient: null, dotsCanvas: null, dockDotsCanvas: null, card: null };
  var animRaf = 0;
  var lastDotDraw = 0;
  var lastFrameTs = 0;
  var wavePhase = 0;
  var lastAlignKey = '';
  var lastAlignNode = null;
  var lastClipKey = '';
  var lastClipNode = null;
  var dotsCleared = false;
  var lastLayoutAt = 0;
  var layoutDirty = true;
  var cachedPanelRect = null;
  var cachedCardRect = null;
  var cachedAmbientNode = null;
  var cachedPanelNode = null;
  var cachedCardNode = null;
  var lastScreenDotsKey = '';
  var lastDockDotsKey = '';
  var glowTargetVars = {};
  var ambientVars = {};
  var cardVars = {};
  var resizeBound = false;

  function markLayoutDirty() {
    layoutDirty = true;
  }

  function ensureResizeListener() {
    if (resizeBound || typeof globalThis.addEventListener !== 'function') return;
    resizeBound = true;
    globalThis.addEventListener('resize', markLayoutDirty, { passive: true });
  }
  // Persistent animated flow state so transitions glide smoothly left <-> right
  var flowState = {
    initialized: false,
    pos: 0.22,
    rgb: [255, 255, 255],
    rgb2: [226, 232, 240],
    alpha: 0.34,
  };

  function glowTargetForPhase(phaseKey, isDark) {
    if (phaseKey === 'listening') {
      return {
        pos: 0.22,
        rgb: isDark ? [255, 255, 255] : [100, 116, 139],
        rgb2: isDark ? [226, 232, 240] : [148, 163, 184],
        alpha: isDark ? 0.34 : 0.24,
      };
    }
    if (phaseKey === 'speaking') {
      return {
        pos: 0.78,
        rgb: [77, 107, 254],
        rgb2: [147, 197, 253],
        alpha: isDark ? 0.38 : 0.28,
      };
    }
    if (phaseKey === 'thinking' || phaseKey === 'connecting') {
      return {
        pos: 0.50,
        rgb: isDark ? [146, 168, 255] : [77, 107, 254],
        rgb2: isDark ? [208, 222, 255] : [148, 163, 184],
        alpha: isDark ? 0.34 : 0.24,
      };
    }
    if (phaseKey === 'muted') {
      return { pos: 0.50, rgb: [148, 163, 184], rgb2: [148, 163, 184], alpha: 0.14 };
    }
    if (phaseKey === 'error') {
      return { pos: 0.50, rgb: [239, 68, 68], rgb2: [248, 113, 113], alpha: 0.26 };
    }
    return { pos: 0.50, rgb: [77, 107, 254], rgb2: [147, 197, 253], alpha: isDark ? 0.30 : 0.22 };
  }

  function lerpNum(a, b, t) { return a + (b - a) * t; }
  function lerpRgb(cur, tgt, t) {
    cur[0] = lerpNum(cur[0], tgt[0], t);
    cur[1] = lerpNum(cur[1], tgt[1], t);
    cur[2] = lerpNum(cur[2], tgt[2], t);
  }
  function rgbCss(rgb) {
    return Math.round(rgb[0]) + ',' + Math.round(rgb[1]) + ',' + Math.round(rgb[2]);
  }

  function setGlowStyle(next, silent) {
    var mode = normalizeGlowStyle(next);
    try { if (globalThis.localStorage) globalThis.localStorage.setItem('dvl.glowStyle', mode); } catch (_) {}
    var patch = { glowStyle: mode };
    if (!silent) {
      var notice = 'Подсветка: ' + (GLOW_MODE_LABELS[mode] || mode);
      patch.switchStatus = notice;
      rt.ctx.timeout(function () {
        if (rt.store.get().switchStatus === notice) rt.store.set({ switchStatus: '' });
      }, 1600);
    }
    rt.store.set(patch);
    ensureWaveformLoop();
    return mode;
  }

  function setGlowBrightness(val) {
    var num = normalizeGlowBrightness(val);
    try { if (globalThis.localStorage) globalThis.localStorage.setItem('dvl.glowBrightness', String(num)); } catch (_) {}
    rt.store.set({ glowBrightness: num });
    ensureWaveformLoop();
    return num;
  }

  function toggleGlowStyle() {
    var cur = normalizeGlowStyle(rt.store.get().glowStyle);
    var nextIdx = (GLOW_MODES.indexOf(cur) + 1) % GLOW_MODES.length;
    return setGlowStyle(GLOW_MODES[nextIdx], false);
  }

  try {
    globalThis.__dvlSetGlowStyle = setGlowStyle;
    globalThis.__dvlSetGlowBrightness = setGlowBrightness;
    globalThis.__dvlToggleGlowStyle = toggleGlowStyle;
  } catch (_) {}

  function syncAmbientCutout(vw, vh) {
    if (!refs.ambient || !refs.ambient.style) return;
    try {
      var holes = [];
      var dockEl = null;
      if (refs.glowTarget) {
        dockEl = (refs.glowTarget.querySelector && refs.glowTarget.querySelector('.dvl-dock-panel')) || refs.glowTarget;
      }
      if (dockEl && dockEl.getBoundingClientRect) {
        var dr = dockEl.getBoundingClientRect();
        if (dr.width > 20 && dr.height > 10) holes.push(roundedRectPath(dr.left, dr.top, dr.width, dr.height, readCornerRadius(dockEl, 18)));
      }
      if (refs.card && refs.card.getBoundingClientRect) {
        var cr = refs.card.getBoundingClientRect();
        if (cr.width > 20 && cr.height > 10) holes.push(roundedRectPath(cr.left, cr.top, cr.width, cr.height, readCornerRadius(refs.card, 18)));
      }
      if (typeof document !== 'undefined' && document.querySelector) {
        var pop = document.querySelector('.dvl-speed-pop');
        if (pop && pop.getBoundingClientRect) {
          var pr = pop.getBoundingClientRect();
          if (pr.width > 20 && pr.height > 10) holes.push(roundedRectPath(pr.left, pr.top, pr.width, pr.height, readCornerRadius(pop, 16)));
        }
      }
      var clipVal = holes.length ? ('path(evenodd, "M0,0 H' + vw + ' V' + vh + ' H0 Z ' + holes.join(' ') + '")') : 'none';
      if (refs.ambient === lastClipNode && clipVal === lastClipKey) return;
      lastClipNode = refs.ambient;
      lastClipKey = clipVal;
      refs.ambient.style.clipPath = clipVal;
      refs.ambient.style.webkitClipPath = clipVal;
    } catch (_) {}
  }

  function syncDockAlignment() {
    if (!refs.glowTarget || !refs.card || !refs.glowTarget.parentElement) return;
    try {
      var cr = refs.card.getBoundingClientRect();
      var pr = refs.glowTarget.parentElement.getBoundingClientRect();
      if (cr.width < 80 || pr.width < 80) return;
      // Match DSH working chat column width (--dsh-chat-content-width = composerCard - 32px)
      var chatInset = 16;
      var w = Math.max(240, Math.round(cr.width) - chatInset * 2);
      var ml = Math.round(cr.left - pr.left) + Math.round((cr.width - w) / 2);
      var key = ml + ':' + w;
      if (refs.glowTarget === lastAlignNode && key === lastAlignKey) return;
      lastAlignNode = refs.glowTarget;
      lastAlignKey = key;
      refs.glowTarget.style.marginLeft = ml + 'px';
      refs.glowTarget.style.marginRight = '0';
      refs.glowTarget.style.width = w + 'px';
      refs.glowTarget.style.maxWidth = 'none';
      refs.glowTarget.style.padding = '0';
    } catch (_) {}
  }

  function drawHalftoneDots(canvas, phaseKey, energy, anchor, brightness, centerOverride, flowColor, radiiOverride, gridOpts) {
    if (!canvas || typeof canvas.getContext !== 'function') return;
    var w = canvas.clientWidth || 0;
    var h = canvas.clientHeight || 0;
    if (w < 8 || h < 8) return;
    var dpr = Math.min(globalThis.devicePixelRatio || 1, 1.25);
    var bw = Math.round(w * dpr);
    var bh = Math.round(h * dpr);
    var resized = canvas.width !== bw || canvas.height !== bh;
    if (resized) { canvas.width = bw; canvas.height = bh; canvas.__dvlDirty = null; }
    var c = canvas.getContext('2d');
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (resized) {
      c.clearRect(0, 0, w, h);
    } else if (canvas.__dvlDirty) {
      c.clearRect(canvas.__dvlDirty.x, canvas.__dvlDirty.y, canvas.__dvlDirty.w, canvas.__dvlDirty.h);
      canvas.__dvlDirty = null;
    }
    var bright = normalizeGlowBrightness(brightness);
    if (bright <= 0) return;
    var isDark = !(typeof document !== 'undefined' && document.body && !document.body.hasAttribute('data-ds-dark-theme'));
    var box = anchor;
    var rx = (radiiOverride && isFinite(radiiOverride.rx)) ? radiiOverride.rx : Math.max(280, box.width * 0.56);
    var ry = (radiiOverride && isFinite(radiiOverride.ry)) ? radiiOverride.ry : Math.max(180, box.height * 0.88);
    var fallbackTgt = glowTargetForPhase(phaseKey, isDark);
    var cx = box.left + box.width * fallbackTgt.pos;
    var cy = box.top + box.height * 0.52;
    var rgb = (flowColor && flowColor.rgb) ? flowColor.rgb : rgbCss(fallbackTgt.rgb);
    var baseAlpha = (flowColor && isFinite(flowColor.alpha)) ? flowColor.alpha : fallbackTgt.alpha;
    var alphaScale = baseAlpha * bright;
    var cell = (gridOpts && isFinite(gridOpts.cell)) ? gridOpts.cell : (w >= 600 ? 10 : 8);
    var ox = (gridOpts && isFinite(gridOpts.ox)) ? gridOpts.ox : 0;
    var oy = (gridOpts && isFinite(gridOpts.oy)) ? gridOpts.oy : 0;
    var fx = (centerOverride && isFinite(centerOverride.x)) ? centerOverride.x : cx;
    var fy = (centerOverride && isFinite(centerOverride.y)) ? centerOverride.y : cy;
    // Smooth radial falloff centered strictly on (fx, fy) so dot halo always matches glow center
    var energyBoost = 0.52 + Math.min(1, Math.max(0, energy)) * 0.82;
    var minY = Math.floor((Math.max(0, fy - ry) - oy) / cell) * cell + oy;
    while (minY + cell * 0.5 < 0) minY += cell;
    var maxY = Math.min(h, Math.ceil((fy + ry - oy) / cell) * cell + oy);
    var minX = Math.floor((Math.max(0, fx - rx) - ox) / cell) * cell + ox;
    while (minX + cell * 0.5 < 0) minX += cell;
    var maxX = Math.min(w, Math.ceil((fx + rx - ox) / cell) * cell + ox);
    var buckets = [];
    for (var b = 0; b < DOT_ALPHA_BUCKETS; b++) buckets.push([]);
    var dirtyLeft = w;
    var dirtyTop = h;
    var dirtyRight = 0;
    var dirtyBottom = 0;
    var drewAny = false;
    for (var y = minY + cell * 0.5; y < maxY; y += cell) {
      var dy = (y - fy) / ry;
      var dy2 = dy * dy;
      if (dy2 > 1) continue;
      for (var x = minX + cell * 0.5; x < maxX; x += cell) {
        var dx = (x - fx) / rx;
        var dist2 = dx * dx + dy2;
        if (dist2 > 1) continue;
        var falloff = Math.max(0, 1 - Math.sqrt(dist2));
        var raw = falloff * falloff * energyBoost * 1.4;
        if (raw < 0.04) continue;
        var alpha = Math.min(0.42, raw * alphaScale);
        if (alpha < 0.01) continue;
        var radius = Math.min(cell * 0.34, 0.55 + raw * (cell * 0.24));
        var bi = Math.min(DOT_ALPHA_BUCKETS - 1, Math.floor((alpha / 0.42) * DOT_ALPHA_BUCKETS));
        buckets[bi].push(x, y, radius);
        var padR = radius + 2;
        if (x - padR < dirtyLeft) dirtyLeft = x - padR;
        if (y - padR < dirtyTop) dirtyTop = y - padR;
        if (x + padR > dirtyRight) dirtyRight = x + padR;
        if (y + padR > dirtyBottom) dirtyBottom = y + padR;
        drewAny = true;
      }
    }
    c.fillStyle = 'rgb(' + rgb + ')';
    for (var bi2 = 0; bi2 < DOT_ALPHA_BUCKETS; bi2++) {
      var pts = buckets[bi2];
      if (!pts.length) continue;
      c.globalAlpha = ((bi2 + 0.5) / DOT_ALPHA_BUCKETS) * 0.42;
      c.beginPath();
      for (var pi = 0; pi < pts.length; pi += 3) {
        var px = pts[pi];
        var py = pts[pi + 1];
        var pr = pts[pi + 2];
        c.moveTo(px + pr, py);
        c.arc(px, py, pr, 0, Math.PI * 2);
      }
      c.fill();
    }
    c.globalAlpha = 1;
    if (drewAny) {
      var dl = Math.max(0, Math.floor(dirtyLeft));
      var dtRect = Math.max(0, Math.floor(dirtyTop));
      var dr = Math.min(w, Math.ceil(dirtyRight));
      var db = Math.min(h, Math.ceil(dirtyBottom));
      if (dr > dl && db > dtRect) canvas.__dvlDirty = { x: dl, y: dtRect, w: dr - dl, h: db - dtRect };
    }
  }

  function clearDotsCanvases() {
    if (dotsCleared) return;
    dotsCleared = true;
    lastScreenDotsKey = '';
    lastDockDotsKey = '';
    if (refs.dotsCanvas) {
      refs.dotsCanvas.__dvlDirty = null;
      var dc = refs.dotsCanvas.getContext && refs.dotsCanvas.getContext('2d');
      if (dc) dc.clearRect(0, 0, refs.dotsCanvas.width, refs.dotsCanvas.height);
    }
    if (refs.dockDotsCanvas) {
      refs.dockDotsCanvas.__dvlDirty = null;
      var ddc = refs.dockDotsCanvas.getContext && refs.dockDotsCanvas.getContext('2d');
      if (ddc) ddc.clearRect(0, 0, refs.dockDotsCanvas.width, refs.dockDotsCanvas.height);
    }
  }

  function refreshLayoutCache(ts, vw, vh) {
    var panelEl = refs.glowTarget ? ((refs.glowTarget.querySelector && refs.glowTarget.querySelector('.dvl-dock-panel')) || refs.glowTarget) : null;
    var cardEl = refs.card || null;
    if (refs.ambient !== cachedAmbientNode) {
      cachedAmbientNode = refs.ambient;
      ambientVars = {};
      lastScreenDotsKey = '';
      layoutDirty = true;
    }
    if (panelEl !== cachedPanelNode) {
      glowTargetVars = {};
      lastDockDotsKey = '';
    }
    if (cardEl !== cachedCardNode) cardVars = {};
    var nodeChanged = panelEl !== cachedPanelNode || cardEl !== cachedCardNode;
    if (!layoutDirty && !nodeChanged && (ts - lastLayoutAt) < LAYOUT_CACHE_MS) {
      return { panelRect: cachedPanelRect, cardRect: cachedCardRect };
    }
    layoutDirty = false;
    lastLayoutAt = ts;
    cachedPanelNode = panelEl;
    cachedCardNode = cardEl;
    cachedPanelRect = (panelEl && panelEl.getBoundingClientRect) ? panelEl.getBoundingClientRect() : null;
    cachedCardRect = (cardEl && cardEl.getBoundingClientRect) ? cardEl.getBoundingClientRect() : null;
    syncDockAlignment();
    syncAmbientCutout(vw, vh);
    return { panelRect: cachedPanelRect, cardRect: cachedCardRect };
  }

  function ensureWaveformLoop() {
    ensureResizeListener();
    if (animRaf || typeof requestAnimationFrame !== 'function') return;
    var lastWordTick = 0;
    var smoothEnergy = 0;
    function maybeSyncSpeakProgress(ts, st, speakSync, playState) {
      if (st.phase !== 'speaking' || !speakSync.active || ts - lastWordTick <= 50) return;
      if (speakSync.audioEl && speakSync.audioEl.duration > 0 && isFinite(speakSync.audioEl.duration)) {
        lastWordTick = ts;
        var aProg = Math.min(1, Math.max(0, speakSync.audioEl.currentTime / speakSync.audioEl.duration));
        if (Math.abs(aProg - st.speakProgress) > 0.01) rt.store.set({ speakProgress: aProg });
      } else if (speakSync.duration > 0 && playState.ctxP) {
        lastWordTick = ts;
        var elapsed = Math.max(0, playState.ctxP.currentTime - speakSync.ctxStart);
        var prog = Math.min(1, elapsed / speakSync.duration);
        if (Math.abs(prog - st.speakProgress) > 0.01) rt.store.set({ speakProgress: prog });
      }
    }

    function tick(ts) {
      var st = rt.store.get();
      var active = st.liveActive || st.phase === 'speaking' || st.phase === 'listening' || st.phase === 'connecting' || st.phase === 'thinking';
      if (!active) {
        animRaf = 0;
        lastFrameTs = 0;
        glowTargetVars = {};
        ambientVars = {};
        cardVars = {};
        return;
      }
      var glowMode = normalizeGlowStyle(st.glowStyle);
      var glowBright = st.glowSuspended ? 0 : normalizeGlowBrightness(st.glowBrightness);
      var hasGlow = (glowMode === 'aurora' || glowMode === 'hybrid') && glowBright > 0;
      var hasGrid = (glowMode === 'grid' || glowMode === 'hybrid') && glowBright > 0;
      var micState = rt.mic.state;
      var playState = rt.playback.state;
      var speakSync = rt.playback.speakSync;
      var needSpeakSync = st.phase === 'speaking' && speakSync.active;

      var vw = (typeof globalThis.innerWidth === 'number' && globalThis.innerWidth > 0) ? globalThis.innerWidth : 1280;
      var vh = (typeof globalThis.innerHeight === 'number' && globalThis.innerHeight > 0) ? globalThis.innerHeight : 720;
      // The shell may outlive the conversation. Never anchor to the viewport or composer alone.
      var mounted = st.dockCount > 0 && refs.glowTarget && refs.glowTarget.isConnected !== false;
      var rects = mounted && (hasGlow || hasGrid) ? refreshLayoutCache(ts, vw, vh) : {};
      var panelRect = rects.panelRect;
      var cardRect = rects.cardRect;
      // A zero-size dock resumes via ResizeObserver, without idle animation frames.
      var measured = panelRect && panelRect.width > 20 && panelRect.height > 10;
      if (!measured) {
        setCssVar(refs.ambient, ambientVars, '--dvl-ambient-visibility', 'hidden');
        syncDockAlignment();
        clearDotsCanvases();
        setCssVar(refs.glowTarget, glowTargetVars, '--dvl-glow-bright', '0');
        setCssVar(refs.card, cardVars, '--dvl-glow-bright', '0');
        maybeSyncSpeakProgress(ts, st, speakSync, playState);
        if (!needSpeakSync) { animRaf = 0; lastFrameTs = 0; return; }
        animRaf = requestAnimationFrame(tick);
        return;
      }

      // Grid-only mode has no 60 FPS CSS aurora to animate; throttle full work loop to DOT_FRAME_INTERVAL_MS (~20 FPS).
      if (!hasGlow && hasGrid && lastDotDraw > 0 && (ts - lastDotDraw) < DOT_FRAME_INTERVAL_MS) {
        maybeSyncSpeakProgress(ts, st, speakSync, playState);
        animRaf = requestAnimationFrame(tick);
        return;
      }

      var dt = lastFrameTs > 0 ? Math.min(0.08, Math.max(0.004, (ts - lastFrameTs) / 1000)) : (1 / 60);
      lastFrameTs = ts;
      var useMic = st.phase === 'listening' && !st.userMuted && micState.analyser && micState.freqBuf;
      var usePlay = st.phase === 'speaking' && !st.speakerMuted && playState.analyser && playState.freqBuf;
      var bins = null;
      if (usePlay) { playState.analyser.getByteFrequencyData(playState.freqBuf); bins = playState.freqBuf; }
      else if (useMic) { micState.analyser.getByteFrequencyData(micState.freqBuf); bins = micState.freqBuf; }

      var rawEnergy = 0;
      var hasVoice = false;
      if (bins) {
        var eSum = 0;
        var eCount = Math.min(bins.length, 14);
        for (var eb = 0; eb < eCount; eb++) eSum += bins[eb];
        rawEnergy = eCount > 0 ? Math.min(1, (eSum / eCount) / 115) : 0;
        if (rawEnergy < 0.05) rawEnergy = 0;
        else hasVoice = true;
      } else if (st.phase === 'listening' && !st.userMuted) {
        rawEnergy = st.level >= 0.05 ? Math.min(1, st.level * 1.25) : 0;
        hasVoice = rawEnergy > 0;
      } else if (st.phase === 'speaking') {
        rawEnergy = 0.22 + 0.08 * (Math.sin(wavePhase * 1.2) * 0.5 + 0.5);
      }
      var lerpBase = hasVoice
        ? (rawEnergy > smoothEnergy ? 0.38 : 0.14)
        : (rawEnergy > smoothEnergy ? 0.08 : 0.06);
      var lerp = 1 - Math.pow(1 - lerpBase, dt * 60);
      smoothEnergy += (rawEnergy - smoothEnergy) * lerp;
      if (!hasVoice && rawEnergy === 0 && smoothEnergy < 0.005) smoothEnergy = 0;
      var reducedMotion = false;
      try { reducedMotion = !!(globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (_) {}
      var activeWave = !reducedMotion && (st.phase === 'speaking' || st.phase === 'thinking' || st.phase === 'connecting' || (!st.userMuted && (hasVoice || smoothEnergy > 0.01)));
      if (activeWave) wavePhase += dt * 0.5;
      var slowBreath = Math.sin(wavePhase) * 0.5 + 0.5;
      var baseGlow = (st.userMuted && st.phase !== 'speaking') ? 0.12 : (0.20 + 0.10 * slowBreath);
      var glowVal = Math.min(1, baseGlow + smoothEnergy * 0.72);
      var brightCss = hasGlow ? glowBright.toFixed(3) : '0';
      var anchor = (cardRect && cardRect.width > 20 && cardRect.height > 10)
        ? {
            left: Math.min(panelRect.left, cardRect.left),
            top: Math.min(panelRect.top, cardRect.top),
            width: Math.max(panelRect.right, cardRect.right) - Math.min(panelRect.left, cardRect.left),
            height: Math.max(panelRect.bottom, cardRect.bottom) - Math.min(panelRect.top, cardRect.top),
          }
        : panelRect;
      var gapMidY = computeGapMidY(panelRect, cardRect);
      // Shared flowing position & color state keep beams, dock aurora, card border, and dot grid gliding together
      var pk = phaseKeyOf(st);
      var isDark = !(typeof document !== 'undefined' && document.body && !document.body.hasAttribute('data-ds-dark-theme'));
      var tgt = glowTargetForPhase(pk, isDark);
      if (!flowState.initialized || reducedMotion) {
        flowState.initialized = true;
        flowState.pos = tgt.pos;
        flowState.rgb = tgt.rgb.slice();
        flowState.rgb2 = tgt.rgb2.slice();
        flowState.alpha = tgt.alpha;
      } else {
        var kPos = 1 - Math.exp(-dt * 4.2);
        var kCol = 1 - Math.exp(-dt * 4.8);
        flowState.pos = lerpNum(flowState.pos, tgt.pos, kPos);
        lerpRgb(flowState.rgb, tgt.rgb, kCol);
        lerpRgb(flowState.rgb2, tgt.rgb2, kCol);
        flowState.alpha = lerpNum(flowState.alpha, tgt.alpha, kCol);
      }
      var driftX = reducedMotion ? 0 : Math.sin(wavePhase * 0.7) * Math.min(28, anchor.width * 0.04);
      var driftY = reducedMotion ? 0 : Math.cos(wavePhase * 0.45) * Math.min(12, anchor.height * 0.03);
      var scaleNum = 0.97 + slowBreath * 0.04 + smoothEnergy * 0.22;
      var axFlow = Math.round(anchor.left + anchor.width * flowState.pos + driftX);
      var ayBase = gapMidY !== null ? gapMidY : (anchor.top + anchor.height * 0.52);
      var ayShared = Math.round(ayBase + driftY);
      // Single shared ellipse geometry for ambient beams, dock aurora, and halftone dot grid
      var rxShared = Math.round(Math.max(280, anchor.width * 0.56) * scaleNum);
      var ryShared = Math.round(Math.max(180, anchor.height * 0.88) * scaleNum);
      var sxCss = (rxShared / BEAM_BASE_RX).toFixed(3);
      var syCss = (ryShared / BEAM_BASE_RY).toFixed(3);
      var flowRgbStr = rgbCss(flowState.rgb);
      var flowRgb2Str = rgbCss(flowState.rgb2);
      var cardOx = Math.round((flowState.pos - 0.5) * 78) + 'px';
      var sharedCenter = { x: axFlow, y: ayShared };
      var sharedColor = { rgb: flowRgbStr, alpha: flowState.alpha };
      var sharedRadii = { rx: rxShared, ry: ryShared };
      var localCenter = { x: Math.round(axFlow - panelRect.left), y: Math.round(ayShared - panelRect.top) };
      if (hasGlow) {
        var glowCss = glowVal.toFixed(2);
        var panelAxCss = localCenter.x + 'px';
        var panelAyCss = localCenter.y + 'px';
        setCssVar(refs.glowTarget, glowTargetVars, '--dvl-glow', glowCss);
        setCssVar(refs.glowTarget, glowTargetVars, '--dvl-glow-bright', brightCss);
        setCssVar(refs.glowTarget, glowTargetVars, '--dvl-panel-ax', panelAxCss);
        setCssVar(refs.glowTarget, glowTargetVars, '--dvl-panel-ay', panelAyCss);
        setCssVar(refs.glowTarget, glowTargetVars, '--dvl-sx', sxCss);
        setCssVar(refs.glowTarget, glowTargetVars, '--dvl-sy', syCss);
        setCssVar(refs.glowTarget, glowTargetVars, '--dvl-flow-rgb', flowRgbStr);
        setCssVar(refs.glowTarget, glowTargetVars, '--dvl-flow-rgb2', flowRgb2Str);
        setCssVar(refs.ambient, ambientVars, '--dvl-glow', glowCss);
        setCssVar(refs.ambient, ambientVars, '--dvl-glow-bright', brightCss);
        setCssVar(refs.ambient, ambientVars, '--dvl-ax-flow', axFlow + 'px');
        setCssVar(refs.ambient, ambientVars, '--dvl-ay', ayShared + 'px');
        setCssVar(refs.ambient, ambientVars, '--dvl-sx', sxCss);
        setCssVar(refs.ambient, ambientVars, '--dvl-sy', syCss);
        setCssVar(refs.ambient, ambientVars, '--dvl-flow-rgb', flowRgbStr);
        setCssVar(refs.ambient, ambientVars, '--dvl-flow-rgb2', flowRgb2Str);
        setCssVar(refs.card, cardVars, '--dvl-glow', glowCss);
        setCssVar(refs.card, cardVars, '--dvl-glow-bright', brightCss);
        setCssVar(refs.card, cardVars, '--dvl-flow-rgb', flowRgbStr);
        setCssVar(refs.card, cardVars, '--dvl-card-ox', cardOx);
      } else {
        setCssVar(refs.glowTarget, glowTargetVars, '--dvl-glow-bright', '0');
        setCssVar(refs.ambient, ambientVars, '--dvl-glow-bright', '0');
        setCssVar(refs.card, cardVars, '--dvl-glow-bright', '0');
      }
      if ((refs.dotsCanvas || refs.dockDotsCanvas) && (lastDotDraw === 0 || (ts - lastDotDraw >= DOT_FRAME_INTERVAL_MS))) {
        lastDotDraw = ts;
        if (hasGrid) {
          dotsCleared = false;
          var sharedCell = vw >= 600 ? 10 : 8;
          var screenOy = gapMidY !== null ? computeGridOffset(gapMidY, sharedCell) : 0;
          var qEnergy = Math.round(smoothEnergy * 40);
          var qAlpha = Math.round(flowState.alpha * 100);
          if (refs.dotsCanvas) {
            var screenKey = axFlow + ':' + ayShared + ':' + rxShared + ':' + ryShared + ':' + flowRgbStr + ':' + qAlpha + ':' + qEnergy + ':' + glowBright + ':' + Math.round(screenOy) + ':' + sharedCell;
            if (screenKey !== lastScreenDotsKey) {
              lastScreenDotsKey = screenKey;
              drawHalftoneDots(refs.dotsCanvas, pk, smoothEnergy, anchor, glowBright, sharedCenter, sharedColor, sharedRadii, { cell: sharedCell, ox: 0, oy: screenOy });
            }
          }
          if (refs.dockDotsCanvas) {
            var ox = -((panelRect.left % sharedCell) + sharedCell) % sharedCell;
            var oy = (((screenOy - panelRect.top) % sharedCell) + sharedCell) % sharedCell;
            var dockKey = localCenter.x + ':' + localCenter.y + ':' + rxShared + ':' + ryShared + ':' + flowRgbStr + ':' + qAlpha + ':' + qEnergy + ':' + glowBright + ':' + Math.round(ox) + ':' + Math.round(oy) + ':' + sharedCell;
            if (dockKey !== lastDockDotsKey) {
              lastDockDotsKey = dockKey;
              drawHalftoneDots(refs.dockDotsCanvas, pk, smoothEnergy, anchor, glowBright, localCenter, sharedColor, sharedRadii, { cell: sharedCell, ox: ox, oy: oy });
            }
          }
        } else {
          clearDotsCanvases();
        }
      }

      setCssVar(refs.ambient, ambientVars, '--dvl-ambient-visibility', 'visible');
      maybeSyncSpeakProgress(ts, st, speakSync, playState);
      animRaf = requestAnimationFrame(tick);
    }
    animRaf = requestAnimationFrame(tick);
  }

  function stop() {
    if (animRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(animRaf);
      animRaf = 0;
    }
  }

  return {
    refs: refs,
    setGlowStyle: setGlowStyle,
    setGlowBrightness: setGlowBrightness,
    toggleGlowStyle: toggleGlowStyle,
    ensureWaveformLoop: ensureWaveformLoop,
    refreshGlow: function () {
      markLayoutDirty();
      glowTargetVars = {};
      ambientVars = {};
      cardVars = {};
      lastDotDraw = -Infinity;
      ensureWaveformLoop();
    },
    stop: stop,
  };
}

module.exports = {
  computeGapMidY: computeGapMidY,
  computeGridOffset: computeGridOffset,
  createGlowController: createGlowController,
};
    }
  },
  "packages/client/src/index.js": {
    deps: {"../../shared/defaults.js":"packages/shared/defaults.js","../../shared/text-utils.js":"packages/shared/text-utils.js","./styles/bundle.js":"packages/client/src/styles/bundle.js","./store.js":"packages/client/src/store.js","./transport/rpc.js":"packages/client/src/transport/rpc.js","./services/calls.js":"packages/client/src/services/calls.js","./services/catalog.js":"packages/client/src/services/catalog.js","./audio/mic.js":"packages/client/src/audio/mic.js","./audio/playback.js":"packages/client/src/audio/playback.js","./effects/glow.js":"packages/client/src/effects/glow.js","./transport/ws.js":"packages/client/src/transport/ws.js","./call/session.js":"packages/client/src/call/session.js","./call/hotkey.js":"packages/client/src/call/hotkey.js","./ui/icons.js":"packages/client/src/ui/icons.js","./ui/LiveVoiceDock.js":"packages/client/src/ui/LiveVoiceDock.js","./ui/VoiceCallCard.js":"packages/client/src/ui/VoiceCallCard.js","./ui/CallSummarySidebar.js":"packages/client/src/ui/CallSummarySidebar.js","./ui/LiveCallButton.js":"packages/client/src/ui/LiveCallButton.js","./ui/AmbientGlowOverlay.js":"packages/client/src/ui/AmbientGlowOverlay.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var React = require('react');
var { CALL_COMMAND_NAME, SIDEBAR_TAB_ID, SIDEBAR_TAB_KIND } = require('../../shared/defaults.js');
var { resolveUiLocale } = require('../../shared/text-utils.js');
var stylesCss = require('./styles/bundle.js');
var { createStore, saveSeenHints, ONBOARD_HINT_KEYS, areHintsActive } = require('./store.js');
var { insertCss } = require('./transport/rpc.js');
var { createCallsService } = require('./services/calls.js');
var { createCatalogService } = require('./services/catalog.js');
var { createMicController } = require('./audio/mic.js');
var { createPlaybackEngine } = require('./audio/playback.js');
var { createGlowController } = require('./effects/glow.js');
var { createWsClient } = require('./transport/ws.js');
var { createCallSession } = require('./call/session.js');
var { createHotkeyController } = require('./call/hotkey.js');
var { createIcons } = require('./ui/icons.js');
var { createLiveVoiceDock } = require('./ui/LiveVoiceDock.js');
var { createCallCardComponents } = require('./ui/VoiceCallCard.js');
var { createCallSummarySidebarComponents } = require('./ui/CallSummarySidebar.js');
var { createLiveCallButton } = require('./ui/LiveCallButton.js');
var { createOverlayComponents } = require('./ui/AmbientGlowOverlay.js');

var inject = ['slots', 'std:timer'];

function apply(ctx) {
  if (!React) { console.error('[dvl] missing react'); return; }

  var store = createStore();
  var probed = null;
  var liveGen = 0;

  function probe() {
    if (probed) return probed;
    var problems = [];
    try {
      if (!globalThis.navigator || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) problems.push('микрофон');
      if (typeof globalThis.WebSocket !== 'function') problems.push('WebSocket');
      if (!globalThis.AudioContext && !globalThis.webkitAudioContext) problems.push('AudioContext');
      if (!globalThis.Blob || !globalThis.URL || !URL.createObjectURL) problems.push('AudioWorklet');
    } catch (e) { problems.push('проверка браузера'); }
    probed = problems;
    if (problems.length) store.set({ errorText: 'Требуется: ' + problems.join(', ') });
    return problems;
  }

  function el(type, props) {
    var kids = Array.prototype.slice.call(arguments, 2);
    return React.createElement.apply(React, [type, props || null].concat(kids));
  }

  function useStore() {
    var tick = React.useState(0)[1];
    React.useEffect(function () {
      return store.subscribe(function () { tick(function (n) { return n + 1; }); });
    }, []);
    return store.get();
  }

  function markHintSeen(key) {
    if (!key) return;
    var cur = store.get().seenHints || {};
    if (cur[key]) return;
    var next = Object.assign({}, cur);
    next[key] = true;
    saveSeenHints(next);
    store.set({ seenHints: next });
  }

  function markHintsSeen(keys) {
    if (!Array.isArray(keys) || !keys.length) return;
    var cur = store.get().seenHints || {};
    var next = Object.assign({}, cur);
    var changed = false;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k && !next[k]) {
        next[k] = true;
        changed = true;
      }
    }
    if (!changed) return;
    saveSeenHints(next);
    store.set({ seenHints: next });
  }

  function resetHints() {
    saveSeenHints({});
    store.set({ seenHints: {} });
  }

  function toggleHints() {
    if (areHintsActive(store.get())) {
      markHintsSeen(ONBOARD_HINT_KEYS);
      return false;
    }
    resetHints();
    return true;
  }

  try {
    globalThis.__dvlResetHints = resetHints;
  } catch (_) {}

  var rt = {
    ctx: ctx,
    store: store,
    useStore: useStore,
    probe: probe,
    markHintSeen: markHintSeen,
    markHintsSeen: markHintsSeen,
    resetHints: resetHints,
    toggleHints: toggleHints,
    getLiveGen: function () { return liveGen; },
    bumpLiveGen: function () { return ++liveGen; },
  };
  rt.calls = createCallsService(store);
  rt.catalog = createCatalogService(store);
  rt.mic = createMicController(rt);
  rt.playback = createPlaybackEngine(rt);
  rt.glow = createGlowController(rt);
  rt.ws = createWsClient(rt);
  rt.session = createCallSession(rt);
  rt.hotkey = createHotkeyController(rt);

  insertCss(stylesCss);

  var icons = createIcons(el);
  var LiveVoiceDock = createLiveVoiceDock(React, el, icons, rt);
  var LiveCallButton = createLiveCallButton(React, el, icons, rt);
  var callCards = createCallCardComponents(React, el, icons, rt);
  var sidebar = createCallSummarySidebarComponents(React, el, icons, rt);
  var overlays = createOverlayComponents(el, icons, rt);

  var slots = ctx.slots;
  if (!slots) { console.error('[dvl] slots service absent'); return; }

  slots.inject('conversation.input.dock', function () {
    return slots.register({
      name: 'conversation.input.dock',
      id: 'dvl-voice-dock',
      order: 50,
      inject: function (sessionId) { return { sessionId: sessionId || '' }; },
    }, LiveVoiceDock);
  });

  slots.inject('conversation.input.right', function () {
    return slots.register({
      name: 'conversation.input.right',
      id: 'dvl-voice-call',
      order: 10,
      inject: function (sessionId) { return { sessionId: sessionId || '' }; },
    }, LiveCallButton);
  });

  slots.inject('shell.overlay', function () {
    return slots.register({ name: 'shell.overlay', id: 'dvl-voice-ambient', order: 5 }, overlays.AmbientGlowOverlay);
  });

  slots.inject('shell.overlay', function () {
    return slots.register({ name: 'shell.overlay', id: 'dvl-voice-pill', order: 50 }, overlays.FallbackPill);
  });

  slots.inject('conversation.chat.commandview', function () {
    return slots.register({
      name: 'conversation.chat.commandview',
      key: CALL_COMMAND_NAME,
      inject: function (sessionId) { return { sessionId: sessionId || '' }; },
    }, callCards.VoiceCallCommandCard);
  });

  slots.inject('conversation.session.header.actions', function () {
    return slots.register({
      name: 'conversation.session.header.actions',
      id: 'dvl-session-calls-btn',
      order: 40,
      inject: function (sessionId) { return { sessionId: sessionId || '' }; },
    }, callCards.SessionCallsHeaderButton);
  });

  if (typeof ctx.inject === 'function') {
    ctx.inject(['locale'], function (scope) {
      var loc = scope.locale;
      function syncLocale(snap) {
        var active = (snap && typeof snap.active === 'string')
          ? snap.active
          : (loc && typeof loc.getLocale === 'function' && loc.getLocale() ? loc.getLocale().active : '');
        store.set({ uiLocale: resolveUiLocale(active) });
      }
      syncLocale();
      var unsubLoc = (loc && typeof loc.subscribe === 'function')
        ? loc.subscribe(function () { syncLocale(); })
        : null;
      var offEv = (typeof scope.on === 'function')
        ? scope.on('locale/change', syncLocale)
        : null;
      scope.effect(function () {
        return function () {
          if (typeof unsubLoc === 'function') unsubLoc();
          if (typeof offEv === 'function') offEv();
        };
      }, 'dvl: locale binding');
    });
    ctx.inject(['uiWorkspace'], function (scope) {
      rt.session.setWorkspaceApi(scope.uiWorkspace);
      scope.effect(function () {
        return function () {
          rt.session.setWorkspaceApi(null);
        };
      }, 'dvl: workspace navigation binding');
    });
    ctx.inject(['sidebarRight', 'sidebarRightTabs'], function (scope) {
      rt.calls.setSidebarApi(scope.sidebarRight);
      store.set({ sidebarRightReady: true });
      scope.effect(function () {
        var disposeType = scope.sidebarRightTabs.register({
          id: SIDEBAR_TAB_ID,
          kind: SIDEBAR_TAB_KIND,
          multiple: true,
          priority: 'extension',
          title: function () { return store.get().uiLocale === 'ru' ? 'Итог звонка' : 'Call summary'; },
          guide: [{
            id: 'calls',
            order: 60,
            title: function () { return store.get().uiLocale === 'ru' ? 'Сводки звонков' : 'Call summaries'; },
            description: function () { return store.get().uiLocale === 'ru' ? 'Итоги и транскрипты звонков этого чата' : 'Summaries and transcripts for this chat'; },
            icon: icons.IconVoiceDoc,
          }],
        });
        return function () {
          if (rt.calls.getSidebarApi() === scope.sidebarRight) {
            rt.calls.setSidebarApi(null);
            store.set({ sidebarRightReady: false });
          }
          if (typeof disposeType === 'function') disposeType();
        };
      }, 'dvl: sidebar-right tab type');
      scope.effect(function () {
        return scope.slots.inject('sidebar.right.pane.tab', function () {
          return scope.slots.register({
            name: 'sidebar.right.pane.tab',
            key: SIDEBAR_TAB_ID,
            inject: function (sessionId) { return { sessionId: sessionId || '' }; },
          }, sidebar.VoiceSummarySidebarTab);
        });
      }, 'dvl: sidebar-right tab body');
      scope.effect(function () {
        return scope.slots.inject('sidebar.right.pane.tab.title', function () {
          return scope.slots.register({
            name: 'sidebar.right.pane.tab.title',
            key: SIDEBAR_TAB_ID,
            inject: function (sessionId) { return { sessionId: sessionId || '' }; },
          }, sidebar.VoiceSummarySidebarTitle);
        });
      }, 'dvl: sidebar-right tab title');
    });
  }

  ctx.effect(function () {
    rt.session.refreshState().then(function (st) {
      rt.hotkey.install();
      if (st && st.powered && st.helperReady) rt.ws.connectWs();
    });
    var poll = ctx.interval(function () {
      rt.session.refreshState();
      rt.hotkey.install();
    }, 4000);
    var fastPoll = ctx.interval(function () {
      var st = store.get();
      if (st.phase === 'thinking' || (st.pendingTurn && st.pendingTurn.status === 'reconnecting')) {
        rt.session.refreshState();
      }
    }, 1000);
    var onGesture = function () { rt.playback.seedPlayCtx(); };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('pointerdown', onGesture, true);
      document.addEventListener('keydown', onGesture, true);
    }
    return function () {
      poll();
      fastPoll();
      rt.session.stopCallTimer();
      rt.glow.stop();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('pointerdown', onGesture, true);
        document.removeEventListener('keydown', onGesture, true);
      }
      rt.hotkey.uninstall();
      rt.ws.disconnectWs();
      rt.mic.stopMic();
      rt.playback.close();
    };
  });

  console.log('[dsh-voice-live] client activated');
}

module.exports = {
  inject: inject,
  apply: apply,
};
    }
  },
  "packages/client/src/services/calls.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../transport/rpc.js":"packages/client/src/transport/rpc.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { SIDEBAR_TAB_KIND, SIDEBAR_CONTENT_PREFIX } = require('../../../shared/defaults.js');
var { rpc } = require('../transport/rpc.js');

function parseCallMarkerArgs(raw) {
  if (!raw || typeof raw !== 'string') return {};
  try {
    var obj = JSON.parse(raw);
    return (obj && typeof obj === 'object') ? obj : {};
  } catch (e) {
    return {};
  }
}

function parseCallIdFromAddress(address) {
  if (typeof address !== 'string') return '';
  if (address.indexOf(SIDEBAR_CONTENT_PREFIX) !== 0) return '';
  var tail = address.slice(SIDEBAR_CONTENT_PREFIX.length);
  try { return decodeURIComponent(tail); } catch (e) { return tail; }
}

function createCallsService(store) {
  var sidebarRightApi = null;
  var autoOpenedCallIds = {};

  function cacheCallSummary(summary) {
    if (!summary || typeof summary !== 'object' || !summary.id) return;
    var cur = store.get();
    var next = Object.assign({}, cur.callSummariesById || {});
    next[summary.id] = summary;
    var patch = {
      callSummariesById: next,
      lastCallSummary: summary,
      callsVersion: (cur.callsVersion || 0) + 1,
    };
    if (summary.sessionId) {
      var sid = String(summary.sessionId);
      var prevBySess = cur.callsBySession || {};
      var list = Array.isArray(prevBySess[sid]) ? prevBySess[sid].slice() : [];
      var idx = -1;
      for (var i = 0; i < list.length; i++) {
        if (list[i] && list[i].id === summary.id) { idx = i; break; }
      }
      if (idx >= 0) list[idx] = Object.assign({}, list[idx], summary);
      else list.unshift(summary);
      list.sort(function (a, b) { return ((b && b.endedAt) || 0) - ((a && a.endedAt) || 0); });
      var nextBySess = Object.assign({}, prevBySess);
      nextBySess[sid] = list;
      patch.callsBySession = nextBySess;
    }
    store.set(patch);
  }

  function loadCallsForSession(sessionId) {
    var sid = sessionId ? String(sessionId) : '';
    if (!sid) return Promise.resolve([]);
    return rpc('voice.calls.list', { sessionId: sid }).then(function (res) {
      if (!res || !res.ok || !Array.isArray(res.calls)) return [];
      var cur = store.get();
      var nextBySess = Object.assign({}, cur.callsBySession || {});
      nextBySess[sid] = res.calls;
      store.set({ callsBySession: nextBySess });
      return res.calls;
    }, function () {
      return [];
    });
  }

  function openVoiceSummaryInSidebar(sessionId, callId) {
    if (!sidebarRightApi) return false;
    var sid = sessionId || store.get().activeSessionId || '';
    var cid = callId ? String(callId) : '';
    try {
      if (cid && typeof sidebarRightApi.openContent === 'function' && (!sid || sid === store.get().activeSessionId)) {
        sidebarRightApi.openContent(SIDEBAR_TAB_KIND, { callId: cid, sessionId: sid }, { key: cid });
        return true;
      }
      if (typeof sidebarRightApi.openTabIn === 'function' && sid) {
        sidebarRightApi.openTabIn(sid, SIDEBAR_TAB_KIND, {
          params: cid ? { callId: cid, sessionId: sid } : { mode: 'list', sessionId: sid },
        });
        return true;
      }
      if (typeof sidebarRightApi.openTab === 'function') {
        sidebarRightApi.openTab(SIDEBAR_TAB_KIND, {
          params: cid ? { callId: cid, sessionId: sid } : { mode: 'list', sessionId: sid },
        });
        return true;
      }
    } catch (err) {
      console.warn('[dvl] failed to open sidebar summary tab:', err && err.message || err);
    }
    return false;
  }

  return {
    setSidebarApi: function (api) { sidebarRightApi = api; },
    getSidebarApi: function () { return sidebarRightApi; },
    hasAutoOpened: function (callId) { return !!autoOpenedCallIds[callId]; },
    markAutoOpened: function (callId) { autoOpenedCallIds[callId] = true; },
    cacheCallSummary: cacheCallSummary,
    loadCallsForSession: loadCallsForSession,
    openVoiceSummaryInSidebar: openVoiceSummaryInSidebar,
  };
}

module.exports = {
  parseCallMarkerArgs: parseCallMarkerArgs,
  parseCallIdFromAddress: parseCallIdFromAddress,
  createCallsService: createCallsService,
};
    }
  },
  "packages/client/src/services/catalog.js": {
    deps: {"../../../shared/catalog.js":"packages/shared/catalog.js","../transport/rpc.js":"packages/client/src/transport/rpc.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { isCartesiaModel } = require('../../../shared/catalog.js');
var { rpc } = require('../transport/rpc.js');

function applyVoiceFilters(pool, genderFilter, languageFilter, isCartesia, catalogReady) {
  var langPool = pool;
  if (isCartesia && languageFilter !== 'auto' && catalogReady) {
    langPool = pool.filter(function (v) {
      var l = String(v.language || '').toLowerCase();
      return !l || l === languageFilter || l.indexOf(languageFilter + '-') === 0;
    });
  }
  return genderFilter === 'all' ? langPool : langPool.filter(function (v) { return v.gender === genderFilter; });
}

function createCatalogService(store) {
  function switchVoiceConfig(patch, notice) {
    if (store.get().liveActive) {
      store.markLocal({ errorText: '', switchStatus: notice || 'Переключаю модель…' });
      rpc('voice.error.clear');
    }
    return rpc('voice.config.set', { patch: patch }).then(function (res) {
      if (!res || !res.ok) {
        var message = (res && res.error && res.error.message) || 'Не удалось применить настройки озвучки.';
        store.set({ switchStatus: '', errorText: message });
        return res;
      }
      if (res.restarted === false && store.get().switchStatus) {
        store.set({ switchStatus: '' });
      }
      return res;
    }, function (err) {
      var message = 'Не удалось применить настройки озвучки: ' + String(err && err.message || err);
      store.set({ switchStatus: '', errorText: message });
      return { ok: false, error: { message: message } };
    });
  }

  function loadSttStatus(refresh) {
    if (store.get().sttStatusLoading) return Promise.resolve(null);
    store.set({ sttStatusLoading: true });
    return rpc('voice.stt.status', { refresh: !!refresh }).then(function (res) {
      if (res && res.ok) {
        store.set({ sttStatus: res, sttStatusLoading: false });
        return res;
      }
      store.set({ sttStatusLoading: false });
      return null;
    }, function () {
      store.set({ sttStatusLoading: false });
      return null;
    });
  }

  function loadTtsVoices(refresh) {
    if (store.get().ttsVoicesLoading) return Promise.resolve(null);
    store.set({ ttsVoicesLoading: true, ttsVoicesError: '' });
    return rpc('voice.tts.voices', {
      provider: 'cartesia',
      model: (store.get().models && store.get().models.tts) || '',
      refresh: !!refresh,
    }).then(function (res) {
      if (!res || !res.ok) {
        var message = (res && res.error && res.error.message) || 'Не удалось загрузить голоса Cartesia.';
        store.set({ ttsVoicesLoading: false, ttsVoicesError: message });
        return null;
      }
      var voices = Array.isArray(res.voices) ? res.voices.filter(function (v) {
        return v && typeof v.id === 'string' && v.id.length;
      }).map(function (v) {
        return {
          id: v.id,
          name: (typeof v.name === 'string' && v.name.trim()) ? v.name.trim() : v.id,
          language: typeof v.language === 'string' ? v.language : '',
          gender: typeof v.gender === 'string' ? v.gender : '',
        };
      }) : [];
      store.set({ ttsVoicesLoading: false, ttsVoices: voices, ttsVoicesError: '' });
      var stNow = store.get();
      var curModel = (stNow.models && stNow.models.tts) || '';
      if (voices.length && isCartesiaModel(curModel)) {
        var langNow = (stNow.models && stNow.models.language) || 'ru';
        var gNow = stNow.ttsGenderFilter || 'all';
        var pool = applyVoiceFilters(voices, gNow, langNow, true, true);
        var curVoice = (stNow.models && stNow.models.voice) || '';
        var hasVoice = pool.some(function (v) { return v.id === curVoice; });
        if (!hasVoice && pool.length) {
          var picked = pool[0].id;
          store.set({ models: Object.assign({}, stNow.models || {}, { voice: picked }) });
          switchVoiceConfig({ voiceName: picked }, 'Применяю настройки озвучки…');
        }
      }
      return voices;
    });
  }

  return {
    switchVoiceConfig: switchVoiceConfig,
    loadSttStatus: loadSttStatus,
    loadTtsVoices: loadTtsVoices,
  };
}

module.exports = {
  applyVoiceFilters: applyVoiceFilters,
  createCatalogService: createCatalogService,
};
    }
  },
  "packages/client/src/store.js": {
    deps: {"../../shared/catalog.js":"packages/shared/catalog.js","../../shared/text-utils.js":"packages/shared/text-utils.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { DEFAULT_GEMINI_TTS_MODEL, DEFAULT_GEMINI_STT_MODEL, DEFAULT_GEMINI_VOICE, DEFAULT_VAD_SENSITIVITY, DEFAULT_UTTERANCE_PAUSE_MS } = require('../../shared/catalog.js');
var { resolveUiLocale } = require('../../shared/text-utils.js');

function detectBrowserLocale() {
  try {
    if (typeof document !== 'undefined' && document.documentElement && typeof document.documentElement.lang === 'string' && document.documentElement.lang.trim()) {
      return resolveUiLocale(document.documentElement.lang);
    }
    if (typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language.trim()) {
      return resolveUiLocale(navigator.language);
    }
  } catch (_) { /* ignore */ }
  return 'en';
}

var PHASE_LABEL = Object.freeze({
  disconnected: 'Выключено',
  ready: 'Готово',
  connecting: 'Подключение…',
  listening: 'Слушаю…',
  thinking: 'Думаю…',
  speaking: 'Говорю…',
});

var GLOW_MODES = Object.freeze(['off', 'aurora', 'grid', 'hybrid']);

var GLOW_MODE_LABELS = Object.freeze({
  off: 'Выключено',
  aurora: 'Только свечение',
  grid: 'Только сетка',
  hybrid: 'Комбинированный',
});

var ONBOARD_HINT_KEYS = Object.freeze(['settings_open', 'settings_close', 'glow', 'hint_reset', 'summary', 'stop_long_press']);

function getActiveHintStep(s) {
  var seen = (s && s.seenHints && typeof s.seenHints === 'object') ? s.seenHints : {};
  if (s && s.liveActive) {
    if (!seen.settings_close) {
      return s.drawerOpen ? 'settings_close' : 'settings_open';
    }
    if (!seen.glow) return 'glow';
    if (!seen.hint_reset) return 'hint_reset';
    return null;
  }
  if (!seen.summary) return 'summary';
  return null;
}

function areHintsActive(s) {
  var seen = (s && s.seenHints && typeof s.seenHints === 'object') ? s.seenHints : {};
  if (s && s.liveActive) {
    return !(seen.settings_close && seen.glow && seen.hint_reset);
  }
  return !(seen.settings_close && seen.glow && seen.hint_reset && seen.summary);
}

function readSeenHints() {
  try {
    if (globalThis.localStorage) {
      var raw = globalThis.localStorage.getItem('dvl.seenHints');
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    }
  } catch (_) { /* ignore */ }
  return {};
}

function saveSeenHints(map) {
  try {
    if (globalThis.localStorage) globalThis.localStorage.setItem('dvl.seenHints', JSON.stringify(map || {}));
  } catch (_) { /* ignore */ }
}

function normalizeGlowStyle(val) {
  if (val === 'off' || val === 'aurora' || val === 'grid' || val === 'hybrid') return val;
  return 'grid';
}

function normalizeGlowBrightness(val) {
  var n = typeof val === 'number' ? val : parseFloat(val);
  if (!isFinite(n)) return 0.6;
  return Math.max(0, Math.min(1, n));
}

function readInitialGlowStyle() {
  try {
    if (globalThis.localStorage) {
      var saved = globalThis.localStorage.getItem('dvl.glowStyle') || globalThis.localStorage.getItem('dsvm.glowStyle');
      return normalizeGlowStyle(saved);
    }
  } catch (_) { /* ignore */ }
  return 'grid';
}

function readInitialGlowBrightness() {
  try {
    if (globalThis.localStorage) {
      var saved = globalThis.localStorage.getItem('dvl.glowBrightness');
      if (saved !== null && saved !== undefined && saved !== '') return normalizeGlowBrightness(saved);
    }
  } catch (_) { /* ignore */ }
  return 0.6;
}

function createInitialClientState() {
  return {
    phase: 'disconnected',
    liveActive: false,
    callStartedAt: 0,
    callElapsedSec: 0,
    powered: null,
    helperReady: false,
    muted: false,
    userMuted: false,
    speakerMuted: false,
    bargeInEnabled: true,
    vadSensitivity: DEFAULT_VAD_SENSITIVITY,
    utterancePauseMs: DEFAULT_UTTERANCE_PAUSE_MS,
    vadEngine: 'energy',
    speechRate: 1,
    partial: '',
    lastCommitted: '',
    captions: [],
    threads: [],
    speakingText: '',
    speakProgress: 0,
    level: 0,
    hotkey: '',
    models: {
      stt: DEFAULT_GEMINI_STT_MODEL,
      tts: DEFAULT_GEMINI_TTS_MODEL,
      voice: DEFAULT_GEMINI_VOICE,
      language: 'ru',
    },
    ttsVoices: null,
    ttsVoicesLoading: false,
    ttsVoicesError: '',
    agentProgress: null,
    chatProgress: null,
    pendingTurn: null,
    tasks: [],
    taskActionBusy: {},
    activeSessionId: '',
    callSessionId: '',
    errorText: '',
    switchStatus: '',
    drawerOpen: false,
    speedOpen: false,
    glowPopOpen: false,
    glowSuspended: false,
    quickComposeOpen: false,
    quickComposeText: '',
    quickComposeSending: false,
    quickComposeError: '',
    secTtsOpen: true,
    secSttOpen: true,
    sttBackend: null,
    ttsBackend: null,
    sttStatus: null,
    sttStatusLoading: false,
    sttCopyHint: '',
    ttsGenderFilter: 'all',
    lastCallSummary: null,
    callSummariesById: {},
    callsBySession: {},
    callsVersion: 0,
    sidebarRightReady: false,
    glowStyle: readInitialGlowStyle(),
    glowBrightness: readInitialGlowBrightness(),
    seenHints: readSeenHints(),
    uiLocale: detectBrowserLocale(),
    providers: { gemini: false, cartesia: false, openai: false },
    dockCount: 0,
  };
}

function createStore(init) {
  var listeners = [];
  var v = init || createInitialClientState();
  var lastLocalTransitionAt = 0;
  return {
    get: function () { return v; },
    set: function (patch) {
      var changed = false;
      for (var k in patch) {
        if (Object.prototype.hasOwnProperty.call(patch, k) && v[k] !== patch[k]) {
          v[k] = patch[k];
          changed = true;
        }
      }
      if (!changed) return;
      for (var i = 0; i < listeners.length; i++) {
        try { listeners[i](v); } catch (e) { /* ignore */ }
      }
    },
    markLocal: function (patch) {
      lastLocalTransitionAt = Date.now();
      this.set(patch);
    },
    lastLocalTransitionAt: function () { return lastLocalTransitionAt; },
    subscribe: function (fn) {
      listeners.push(fn);
      return function () {
        var i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };
}

function phaseKeyOf(s) {
  if (s.errorText && !s.liveActive) return 'error';
  if (s.liveActive && s.pendingTurn && s.phase !== 'speaking' && s.phase !== 'thinking') {
    return s.pendingTurn.status === 'reconnecting' ? 'connecting' : 'muted';
  }
  if (s.liveActive && s.userMuted && s.phase !== 'speaking') return 'muted';
  return s.phase || 'disconnected';
}

function phaseLabelOf(s) {
  if (s.errorText && !s.liveActive) return 'Ошибка';
  if (s.liveActive && s.pendingTurn && s.phase !== 'speaking' && s.phase !== 'thinking') {
    return s.pendingTurn.status === 'reconnecting' ? 'Переподключаюсь…' : 'Ввод на паузе';
  }
  if (s.liveActive && s.userMuted && s.phase !== 'speaking') return 'Микрофон выкл.';
  return PHASE_LABEL[s.phase] || s.phase;
}

module.exports = {
  PHASE_LABEL: PHASE_LABEL,
  GLOW_MODES: GLOW_MODES,
  GLOW_MODE_LABELS: GLOW_MODE_LABELS,
  ONBOARD_HINT_KEYS: ONBOARD_HINT_KEYS,
  getActiveHintStep: getActiveHintStep,
  areHintsActive: areHintsActive,
  readSeenHints: readSeenHints,
  saveSeenHints: saveSeenHints,
  normalizeGlowStyle: normalizeGlowStyle,
  normalizeGlowBrightness: normalizeGlowBrightness,
  createInitialClientState: createInitialClientState,
  detectBrowserLocale: detectBrowserLocale,
  createStore: createStore,
  phaseKeyOf: phaseKeyOf,
  phaseLabelOf: phaseLabelOf,
};
    }
  },
  "packages/client/src/styles/bundle.js": {
    deps: {},
    fn: function (module, exports, require, __dirname) {
'use strict';
module.exports = "/* base.css */\n/* Shared typography, call button, icon buttons, and reduced-motion rules */\n.dvl-dock-wrap,\n.dvl-call-btn,\n.dvl-float-pill,\n.dvl-float-shell {\n  font-family: var(--dsw-font-family, inherit);\n  box-sizing: border-box;\n}\n\n.dvl-call-btn {\n  position: relative;\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  flex: none;\n  width: 32px;\n  height: 32px;\n  padding: 0;\n  border: 0.5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));\n  border-radius: 999px;\n  corner-shape: round;\n  background: #ffffff;\n  color: #151821;\n  box-shadow: 0 1px 4px rgba(0, 0, 0, .12);\n  cursor: pointer;\n  transition: background-color .16s ease, color .16s ease, box-shadow .2s ease, transform .12s ease;\n}\n.dvl-call-btn svg { width: 16px; height: 16px; flex: none; display: block; }\n.dvl-call-btn:hover { background: #f1f5ff; box-shadow: 0 2px 10px rgba(77, 107, 254, .22); transform: translateY(-0.5px); }\n.dvl-call-btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #4d6bfe); outline-offset: 2px; }\n.dvl-call-active { border-color: transparent; background: var(--dsw-alias-button-info-fill, #4d6bfe); color: #ffffff; box-shadow: 0 0 16px color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 45%, transparent); }\n.dvl-call-active:hover { background: var(--dsw-alias-button-info-hover, #5d78ff); color: #ffffff; }\n.dvl-call-connecting { border-color: transparent; background: color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 20%, transparent); color: var(--dsw-alias-state-business-primary, #4d6bfe); box-shadow: none; }\n.dvl-call-connecting:hover { background: color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 28%, transparent); }\n.dvl-call-listening { background: var(--dsw-alias-button-info-fill, #4d6bfe); color: #ffffff; box-shadow: 0 0 0 0 color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 45%, transparent); animation: dvlCallRipple 1.9s ease-out infinite; }\n.dvl-call-thinking { background: var(--dsw-alias-button-info-fill, #4d6bfe); color: #ffffff; opacity: .92; }\n.dvl-call-muted { border-color: var(--dsw-alias-border-l2, rgba(128, 128, 128, .22)); background: var(--dsw-specific-selector, rgba(128, 128, 128, .22)); color: var(--dsw-alias-label-secondary, #81858c); box-shadow: none; }\n.dvl-call-muted:hover { background: var(--dsw-alias-interactive-bg-hover-solid, rgba(128, 128, 128, .3)); }\n\n.dvl-icon-btn { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 999px; corner-shape: round; background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, .16)); color: var(--dsw-alias-label-primary, #d8dce2); cursor: pointer; transition: background-color .12s ease, color .12s ease; }\n.dvl-icon-btn svg { flex: none; display: block; }\n.dvl-icon-btn:hover { background: var(--dsw-alias-interactive-bg-active, rgba(128, 128, 128, .26)); color: var(--dsw-alias-label-primary, #ffffff); }\n.dvl-icon-btn-sm { width: 22px; height: 22px; background: transparent; }\n.dvl-icon-btn-active { background: var(--dsw-alias-interactive-bg-active, rgba(128, 128, 128, .22)); color: var(--dsw-alias-label-primary, inherit); }\n.dvl-settings-btn svg { transition: transform .22s ease; }\n.dvl-settings-btn-open { background: color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 24%, transparent); color: var(--dsw-alias-state-business-primary, #7c94ff); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 62%, transparent), 0 0 10px color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 22%, transparent); }\n.dvl-settings-btn-open:hover { background: color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 32%, transparent); color: var(--dsw-alias-state-business-primary, #8ea3ff); }\n.dvl-settings-btn-open svg { transform: rotate(35deg); }\n.dvl-icon-btn-muted { background: #a8383b; color: #ffffff; opacity: 1; }\n.dvl-icon-btn-muted:hover { background: #bd4043; color: #ffffff; }\n.dvl-text-btn { padding: 3px 8px; border: 0; border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, .14)); color: var(--dsw-alias-label-primary, inherit); font-size: 11.5px; cursor: pointer; }\n.dvl-text-btn:hover { background: var(--dsw-alias-interactive-bg-active, rgba(128, 128, 128, .22)); }\n.dvl-btn-end:hover { background: var(--dsw-alias-interactive-bg-hover-danger, rgba(239, 68, 68, .15)); color: var(--dsw-alias-state-error-primary, #ef4444); }\n.dvl-spin { animation: dvlSpin .8s linear infinite; }\n\n@keyframes dvlCallRipple { 0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 45%, transparent); } 70% { box-shadow: 0 0 0 8px transparent; } 100% { box-shadow: 0 0 0 0 transparent; } }\n@keyframes dvlOnboardGlow {\n  0%, 100% { box-shadow: 0 0 0 1px color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 72%, transparent), 0 0 10px color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 48%, transparent); }\n  50% { box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 35%, transparent), 0 0 22px color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 82%, transparent); }\n}\n@keyframes dvlSpin { to { transform: rotate(360deg); } }\n\n.dvl-onboard-anchor { position: relative; display: inline-flex; align-items: center; }\n.dvl-onboard-glow { position: relative; z-index: 5; border-color: var(--dsw-alias-button-info-fill, #4d6bfe) !important; animation: dvlOnboardGlow 1.7s ease-in-out infinite !important; }\n.dvl-onboard-tip { position: absolute; bottom: calc(100% + 9px); right: 0; z-index: 40; display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px; border-radius: 10px; background: var(--dsw-specific-menu, rgba(20, 24, 34, .96)); backdrop-filter: var(--dsw-menu-backdrop-filter, blur(16px)); border: 0.5px solid color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 65%, transparent); color: var(--dsw-alias-label-primary, #f0f2f5); box-shadow: 0 8px 24px rgba(0, 0, 0, .38), 0 0 14px color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 26%, transparent); font-size: 11.5px; line-height: 15px; font-weight: 500; white-space: nowrap; pointer-events: auto; cursor: pointer; }\n.dvl-onboard-tip-left { left: 0; right: auto; }\n.dvl-onboard-tip-below { top: calc(100% + 8px); bottom: auto; }\n.dvl-onboard-tip-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--dsw-alias-button-info-fill, #4d6bfe); }\n.dvl-stop-tip { position: fixed; bottom: auto; right: auto; transform: translate(-100%, -100%); z-index: 90; }\n.dvl-stop-hold { animation: dvlStopHold 0.55s ease-out forwards !important; }\n@keyframes dvlStopHold {\n  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 55%, transparent); transform: scale(1); }\n  100% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 65%, transparent), 0 0 14px color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 55%, transparent); transform: scale(0.94); }\n}\n\n.dvl-stop-anchor { position: relative !important; z-index: 2 !important; }\n.dvl-call-stop-capsule {\n  z-index: 1;\n  width: calc(var(--dvl-stop-size, 32px) * 2 - 9px);\n  height: var(--dvl-stop-size, 32px);\n  padding: 0 calc(var(--dvl-stop-size, 32px) - 9px) 0 0;\n  margin-left: 0 !important;\n  margin-right: calc(-1 * (var(--dvl-stop-size, 32px) - 2px + var(--dvl-stop-gap, 0px))) !important;\n  border-radius: 999px;\n  border-top-right-radius: calc(var(--dvl-stop-pad, 16px) - 2px);\n  border-bottom-right-radius: calc(var(--dvl-stop-pad, 16px) - 2px);\n  overflow: hidden;\n  box-shadow: 0 1px 6px rgba(0, 0, 0, .18);\n  animation: dvlSlideCapsuleOut .26s cubic-bezier(.22, 1, .36, 1);\n}\n.dvl-call-stop-capsule:hover { transform: none; }\n@keyframes dvlSlideCapsuleOut {\n  0% {\n    opacity: 0;\n    width: var(--dvl-stop-size, 32px);\n    padding-right: 0;\n    margin-right: calc(-1 * (var(--dvl-stop-size, 32px) + var(--dvl-stop-gap, 0px)));\n    transform: scale(0.9);\n  }\n  100% {\n    opacity: 1;\n    width: calc(var(--dvl-stop-size, 32px) * 2 - 9px);\n    padding-right: calc(var(--dvl-stop-size, 32px) - 9px);\n    margin-right: calc(-1 * (var(--dvl-stop-size, 32px) - 2px + var(--dvl-stop-gap, 0px)));\n    transform: scale(1);\n  }\n}\n\n@media (prefers-reduced-motion: reduce) {\n  .dvl-orb, .dvl-dot-p, .dvl-aurora, .dvl-aurora-2, .dvl-call-listening,\n  .dvl-capsule-orb-btn, .dvl-capsule-orb-speaking, .dvl-capsule-orb-speaking svg path,\n  .dvl-capsule-orb-cooldown, .dvl-pending-dot, .dvl-onboard-glow, .dvl-hint-reset-corner-active, .dvl-stop-hold, .dvl-call-stop-capsule,\n  .dvl-shimmer, .dvl-caret, .dvl-spin, .dvl-dock-wrap,\n  .dvl-reconnect-spinner, .dvl-reconnect-fill {\n    animation: none !important;\n  }\n}\n\n/* glow.css */\n/* Directional ambient glow: GPU-composited pre-feathered gradients (zero full-screen blur filters) */\n[data-dvl-card-live] { transition: box-shadow .18s linear; --dvl-glow: 0.45; --dvl-glow-bright: 0.6; --dvl-flow-rgb: 255,255,255; --dvl-card-ox: -22px; }\n[data-dvl-card-live][data-dvl-glow-mode=\"off\"],\n[data-dvl-card-live][data-dvl-glow-mode=\"grid\"] { box-shadow: none !important; }\nbody[data-ds-dark-theme] [data-dvl-card-live][data-dvl-glow-mode=\"aurora\"],\nbody[data-ds-dark-theme] [data-dvl-card-live][data-dvl-glow-mode=\"hybrid\"] { box-shadow: 0 0 0 1px rgba(var(--dvl-flow-rgb,255,255,255),calc((0.09 + var(--dvl-glow)*0.15) * var(--dvl-glow-bright, 0.6))), var(--dvl-card-ox,-22px) -6px 56px rgba(var(--dvl-flow-rgb,255,255,255),calc((0.055 + var(--dvl-glow)*0.105) * var(--dvl-glow-bright, 0.6))), 0 -6px 48px rgba(var(--dvl-flow-rgb,77,107,254),calc((0.03 + var(--dvl-glow)*0.065) * var(--dvl-glow-bright, 0.6))) !important; }\nbody:not([data-ds-dark-theme]) [data-dvl-card-live][data-dvl-glow-mode=\"aurora\"],\nbody:not([data-ds-dark-theme]) [data-dvl-card-live][data-dvl-glow-mode=\"hybrid\"] { box-shadow: 0 0 0 1px rgba(var(--dvl-flow-rgb,77,107,254),calc(0.16 * var(--dvl-glow-bright, 0.6))), var(--dvl-card-ox,-16px) -6px 42px rgba(var(--dvl-flow-rgb,100,116,139),calc((0.065 + var(--dvl-glow)*0.095) * var(--dvl-glow-bright, 0.6))) !important; }\n\n.dvl-global-ambient { position: fixed; inset: 0; pointer-events: none; z-index: 10; overflow: hidden; --dvl-glow: 0.26; --dvl-glow-bright: 0.6; --dvl-energy: 0; --dvl-scale: 1; --dvl-sx: 1; --dvl-sy: 1; --dvl-ax: 50%; --dvl-ax-flow: 50%; --dvl-ay: 52%; --dvl-rx: 460px; --dvl-ry: 240px; --dvl-flow-rgb: 255,255,255; --dvl-flow-rgb2: 226,232,240; transition: opacity .4s ease; }\n.dvl-global-beam, .dvl-global-beam-2 { position: absolute; left: 0; top: 0; border-radius: 50%; pointer-events: none; will-change: transform, opacity; transition: opacity .25s ease; }\n.dvl-global-beam { width: 920px; height: 480px; margin-left: -460px; margin-top: -240px; opacity: calc(var(--dvl-glow, 0.26) * 0.34 * var(--dvl-glow-bright, 0.6)); transform: translate3d(var(--dvl-ax-flow,50vw), var(--dvl-ay,52vh), 0) scale(var(--dvl-sx,1), var(--dvl-sy,1)); background: radial-gradient(closest-side, rgba(var(--dvl-flow-rgb,255,255,255),.36) 0%, rgba(var(--dvl-flow-rgb,255,255,255),.16) 34%, rgba(var(--dvl-flow-rgb,255,255,255),.05) 66%, transparent 100%); }\n.dvl-global-beam-2 { width: 660px; height: 340px; margin-left: -330px; margin-top: -170px; opacity: calc(var(--dvl-glow, 0.26) * 0.22 * var(--dvl-glow-bright, 0.6)); transform: translate3d(var(--dvl-ax-flow,50vw), var(--dvl-ay,52vh), 0) scale(var(--dvl-sx,1), var(--dvl-sy,1)); background: radial-gradient(closest-side, rgba(var(--dvl-flow-rgb2,226,232,240),.24) 0%, rgba(var(--dvl-flow-rgb,77,107,254),.09) 42%, rgba(var(--dvl-flow-rgb,77,107,254),.02) 74%, transparent 100%); }\n[data-dvl-glow-mode=\"off\"] .dvl-global-beam,\n[data-dvl-glow-mode=\"off\"] .dvl-global-beam-2,\n[data-dvl-glow-mode=\"grid\"] .dvl-global-beam,\n[data-dvl-glow-mode=\"grid\"] .dvl-global-beam-2 { display: none !important; opacity: 0 !important; }\n.dvl-global-ambient[data-dvl-phase=\"muted\"] .dvl-global-beam, .dvl-global-ambient[data-dvl-phase=\"muted\"] .dvl-global-beam-2 { opacity: calc(.16 * var(--dvl-glow-bright, 0.6)); }\n\n.dvl-dock-ambient { display: none; }\n\n.dvl-aurora, .dvl-aurora-2 { position: absolute; left: 0; top: 0; z-index: -2; border-radius: 50%; pointer-events: none; will-change: transform, opacity; transition: opacity .22s ease; }\n.dvl-dots-canvas { position: absolute; inset: 0; width: 100%; height: 100%; z-index: 1; pointer-events: none; border-radius: inherit; display: block; }\n.dvl-dock-dots-canvas { position: absolute; inset: 0; width: 100%; height: 100%; z-index: -3; pointer-events: none; border-radius: inherit; display: block; }\n.dvl-aurora { width: 920px; height: 480px; margin-left: -460px; margin-top: -240px; opacity: calc(var(--dvl-glow, 0.26) * 0.44 * var(--dvl-glow-bright, 0.6)); transform: translate3d(var(--dvl-panel-ax,22%), var(--dvl-panel-ay,92%), 0) scale(var(--dvl-sx,1), var(--dvl-sy,1)); background: radial-gradient(closest-side, rgba(var(--dvl-flow-rgb,255,255,255),.42) 0%, rgba(var(--dvl-flow-rgb,255,255,255),.18) 36%, rgba(var(--dvl-flow-rgb,255,255,255),.05) 68%, transparent 100%); }\n.dvl-aurora-2 { width: 660px; height: 340px; margin-left: -330px; margin-top: -170px; opacity: calc(var(--dvl-glow, 0.26) * 0.26 * var(--dvl-glow-bright, 0.6)); transform: translate3d(var(--dvl-panel-ax,22%), var(--dvl-panel-ay,92%), 0) scale(var(--dvl-sx,1), var(--dvl-sy,1)); background: radial-gradient(closest-side, rgba(var(--dvl-flow-rgb2,226,232,240),.24) 0%, rgba(var(--dvl-flow-rgb,77,107,254),.09) 44%, rgba(var(--dvl-flow-rgb,77,107,254),.02) 74%, transparent 100%); }\n[data-dvl-glow-mode=\"off\"] .dvl-aurora,\n[data-dvl-glow-mode=\"off\"] .dvl-aurora-2,\n[data-dvl-glow-mode=\"grid\"] .dvl-aurora,\n[data-dvl-glow-mode=\"grid\"] .dvl-aurora-2 { display: none !important; opacity: 0 !important; }\n[data-dvl-phase=\"muted\"] .dvl-aurora, [data-dvl-phase=\"muted\"] .dvl-aurora-2 { opacity: calc(.22 * var(--dvl-glow-bright, 0.6)); }\n[data-dvl-phase=\"error\"] .dvl-aurora-2 { opacity: 0; }\n\n/* dock.css */\n/* Docked live voice panel, captions, status bars, speed popover, fallback pill */\n.dvl-dock-wrap { box-sizing: border-box; flex: none; position: relative; z-index: 2; width: calc(100% - var(--dsh-composer-side-clearance,16px) - var(--dsh-composer-side-clearance,16px) - 32px); max-width: var(--dsh-chat-content-width,880px); margin: 0 auto 4px; padding: 0; --dvl-glow: 0.26; --dvl-energy: 0; --dvl-scale: 1; animation: dvlDockIn .2s cubic-bezier(.2,.8,.2,1); }\n@keyframes dvlDockIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }\n.dvl-dock-panel { position: relative; isolation: isolate; width: 100%; min-height: 136px; box-sizing: border-box; border-radius: var(--dsw-radius-lg,18px); padding: 12px 16px 18px; display: flex; flex-direction: column; gap: 8px; color: var(--dsw-alias-label-primary,#e8eaed); box-shadow: 0 8px 28px rgba(0,0,0,.16); }\n.dvl-dock-bg { position: absolute; inset: 0; z-index: -2; overflow: hidden; border-radius: inherit; pointer-events: none; }\n.dvl-dock-panel::before { content: \"\"; position: absolute; inset: 0; z-index: -1; border-radius: inherit; background: linear-gradient(180deg,color-mix(in srgb,var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#2c2c2e)) 86%,transparent) 0%,color-mix(in srgb,var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#2c2c2e)) 54%,transparent) 48%,color-mix(in srgb,var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#2c2c2e)) 20%,transparent) 100%); pointer-events: none; }\n.dvl-dock-panel::after { content: \"\"; position: absolute; inset: 0; z-index: 1; border: 0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12)); border-radius: inherit; pointer-events: none; }\n.dvl-dock-panel > :not(.dvl-dock-bg):not(.dvl-dock-dots-canvas):not(.dvl-aurora):not(.dvl-aurora-2) { position: relative; z-index: 2; }\n.dvl-hint-reset-corner { position: absolute !important; right: 0; bottom: 0; width: 28px; height: 28px; z-index: 4 !important; cursor: default; background: transparent; border-bottom-right-radius: inherit; }\n.dvl-hint-reset-corner-active { right: 4px; bottom: 4px; width: 30px; height: 30px; cursor: pointer; border-radius: 10px; border-bottom-right-radius: inherit; border: 1px solid var(--dsw-alias-button-info-fill, #4d6bfe); background: color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 22%, transparent); animation: dvlOnboardGlow 1.7s ease-in-out infinite; }\n\n.dvl-dock-head { display: flex; align-items: center; gap: 12px; min-height: 30px; }\n.dvl-status-group { display: flex; align-items: center; gap: 8px; flex: none; min-width: 0; user-select: none; cursor: pointer; border-radius: 999px; }\n.dvl-status-group.dvl-onboard-glow { padding: 3px 10px; margin: -3px -10px; }\n.dvl-spacer { flex: 1; min-width: 12px; }\n.dvl-dots { display: inline-flex; align-items: center; gap: 3px; flex: none; }\n.dvl-dot-p { width: 4px; height: 4px; border-radius: 50%; background: var(--dsw-alias-state-business-primary,#4d6bfe); opacity: .85; }\n.dvl-dots-listening .dvl-dot-p { background: var(--dsw-alias-label-primary,#fff); animation: dvlDotBounce 2.4s ease-in-out infinite; }\n.dvl-dots-speaking .dvl-dot-p { background: var(--dsw-alias-state-business-primary,#4d6bfe); animation: dvlDotBounce 1.7s ease-in-out infinite; }\n.dvl-dots-thinking .dvl-dot-p, .dvl-dots-connecting .dvl-dot-p { background: color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 70%,var(--dsw-alias-label-primary,#fff)); animation: dvlDotBounce 2.2s ease-in-out infinite; }\n.dvl-dots-muted .dvl-dot-p { background: var(--dsw-alias-label-caption,#81858c); animation: none; }\n.dvl-dots-error .dvl-dot-p { background: var(--dsw-alias-state-error-primary,#ef4444); animation: none; }\n.dvl-dots .dvl-dot-p:nth-child(2) { animation-delay: .16s; }\n.dvl-dots .dvl-dot-p:nth-child(3) { animation-delay: .32s; }\n@keyframes dvlDotBounce { 0%,100% { transform: translateY(0); opacity: .55; } 50% { transform: translateY(-2px); opacity: 1; } }\n\n.dvl-orb { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--dsw-alias-state-idle-primary,#6b7280); transition: background-color .16s ease; }\n.dvl-orb-connecting, .dvl-orb-speaking, .dvl-orb-thinking { background: var(--dsw-alias-state-business-primary,#4d6bfe); animation: dvlOrbPulse 2.8s ease-in-out infinite; }\n.dvl-orb-listening { background: var(--dsw-alias-label-primary,#fff); animation: dvlOrbPulse 3.4s ease-in-out infinite; }\n.dvl-orb-muted { background: var(--dsw-alias-label-caption,#81858c); }\n.dvl-orb-error { background: var(--dsw-alias-state-error-primary,#ef4444); }\n@keyframes dvlOrbPulse { 0%,100% { transform: scale(1); opacity: 1; } 50% { transform: scale(1.28); opacity: .65; } }\n\n.dvl-status-label { font-size: 13px; font-weight: 600; line-height: 18px; color: var(--dsw-alias-label-primary,inherit); white-space: nowrap; }\n.dvl-timer { font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-tertiary,#9aa0a6); font-variant-numeric: tabular-nums; white-space: nowrap; }\n.dvl-actions { display: flex; align-items: center; gap: 6px; flex: none; }\n.dvl-vsep { width: 1px; height: 18px; background: var(--dsw-alias-border-l2,rgba(128,128,128,.22)); margin: 0 3px; }\n.dvl-end-pill { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 13px; border: 0.5px solid transparent; border-radius: 999px; background: #a8383b; color: #ffffff; font-size: 12.5px; font-weight: 600; cursor: pointer; transition: background-color .14s ease; }\n.dvl-end-pill:hover { background: #bd4043; color: #fff; }\n.dvl-end-pill svg { width: 12px; height: 12px; flex: none; }\n\n.dvl-speed-btn { width: auto; min-width: 46px; gap: 3px; padding: 0 8px; font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }\n.dvl-speed-pop { position: absolute; bottom: calc(100% + 8px); right: 48px; z-index: 30; width: 256px; padding: 11px 14px 13px; border-radius: var(--dsw-radius-lg,16px); background: var(--dsw-specific-menu,rgba(22,24,30,.95)); backdrop-filter: var(--dsw-menu-backdrop-filter,blur(20px)); border: 0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14)); box-shadow: 0 12px 32px rgba(0,0,0,.32); display: flex; flex-direction: column; gap: 9px; animation: dvlDockIn .14s cubic-bezier(.2,.8,.2,1); }\n.dvl-speed-title { font-size: 12.5px; font-weight: 500; line-height: 16px; color: var(--dsw-alias-label-secondary,#9aa0a6); }\n.dvl-speed-row { display: flex; align-items: center; gap: 12px; }\n.dvl-speed-track { position: relative; flex: 1; height: 28px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.26)); overflow: hidden; display: flex; align-items: center; }\n.dvl-speed-fill { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 999px; background: var(--dsw-alias-button-info-fill,#4d6bfe); transition: width .12s ease; pointer-events: none; }\n.dvl-speed-dots { position: relative; z-index: 1; width: 100%; height: 100%; display: flex; align-items: center; justify-content: space-between; padding: 0 12px; box-sizing: border-box; pointer-events: none; }\n.dvl-speed-dot { width: 4px; height: 4px; border-radius: 50%; background: rgba(148,163,184,.58); }\n.dvl-speed-dot-on { background: rgba(255,255,255,.82); }\n.dvl-speed-thumb { position: absolute; z-index: 2; top: 3px; width: 22px; height: 22px; border-radius: 50%; background: #ffffff; box-shadow: 0 1px 6px rgba(0,0,0,.32); transform: translateX(-50%); transition: left .12s ease; pointer-events: none; }\n.dvl-speed-range { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; z-index: 3; margin: 0; }\n.dvl-speed-val { flex: none; min-width: 40px; text-align: right; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary,#e8eaed); font-variant-numeric: tabular-nums; }\n.dvl-glow-pop { left: 0; right: auto; width: 280px; gap: 12px; }\n.dvl-glow-group { display: flex; flex-direction: column; gap: 7px; transition: opacity .15s ease; }\n.dvl-glow-group .dvl-speed-track { flex: none; width: 100%; height: 6px; min-height: 6px; overflow: visible; border-radius: 999px; margin: 7px 0; background: var(--dsw-alias-interactive-bg-hover,rgba(148,163,184,.28)); }\n.dvl-glow-group .dvl-speed-fill { border-radius: 999px; }\n.dvl-glow-group .dvl-speed-dots { padding: 0 5px; }\n.dvl-glow-group .dvl-speed-dot { width: 3.5px; height: 3.5px; background: rgba(148,163,184,.55); }\n.dvl-glow-group .dvl-speed-dot-on { background: rgba(255,255,255,.88); }\n.dvl-glow-group .dvl-speed-thumb { top: 50%; width: 14px; height: 14px; transform: translate(-50%, -50%); box-shadow: 0 1px 4px rgba(0,0,0,.38); }\n.dvl-glow-group .dvl-speed-range { top: -9px; bottom: -9px; height: 24px; }\n.dvl-glow-group-dim { opacity: 0.5; }\n.dvl-glow-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }\n.dvl-glow-val { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary,#e8eaed); white-space: nowrap; }\n.dvl-glow-marks { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; margin-top: -1px; }\n.dvl-glow-mark { padding: 2px 0; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary,#8f96a0); font-size: 11px; font-weight: 500; cursor: pointer; text-align: center; transition: color .12s ease, background-color .12s ease; }\n.dvl-glow-mark:hover { color: var(--dsw-alias-label-primary,#e8eaed); background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16)); }\n.dvl-glow-mark-on { color: var(--dsw-alias-label-primary,#e8eaed); font-weight: 600; }\n\n.dvl-caption { flex: 1; font-size: 14.5px; line-height: 22px; padding: 6px 2px 12px; max-height: 140px; overflow-y: auto; word-break: break-word; font-weight: 450; }\n.dvl-caption-live { color: var(--dsw-alias-label-primary,inherit); }\n.dvl-caption-muted { color: var(--dsw-alias-label-tertiary,#9aa0a6); font-size: 13.5px; font-weight: 400; }\n.dvl-last-dim { color: var(--dsw-alias-label-caption,#81858c); }\n.dvl-caption-think { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; color: var(--dsw-alias-label-secondary,#9aa0a6); font-size: 13.5px; }\n.dvl-committed { color: var(--dsw-alias-label-primary,inherit); }\n.dvl-shimmer { color: var(--dsw-alias-label-tertiary,#9aa0a6); animation: dvlShimmer 1.4s ease-in-out infinite; }\n@keyframes dvlShimmer { 0%,100% { opacity: .55; } 50% { opacity: 1; } }\n.dvl-caret { display: inline-block; width: 2px; height: 14px; margin-left: 3px; vertical-align: -2px; border-radius: 1px; background: var(--dsw-alias-label-primary,#fff); animation: dvlBlink .95s steps(1) infinite; }\n@keyframes dvlBlink { 0%,50% { opacity: 1; } 51%,100% { opacity: 0; } }\n.dvl-word { transition: color .18s ease; font-weight: 450; }\n.dvl-word-done, .dvl-word-now { color: var(--dsw-alias-label-primary,#f5f7fa); }\n.dvl-word-next { color: var(--dsw-alias-label-caption,#81858c); }\n\n/* Error inline bar (red danger tokens reserved strictly for real errors/quotas) */\n.dvl-error-bar{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-interactive-bg-hover-danger,rgba(239,68,68,.12));color:var(--dsw-alias-state-error-primary,#ef4444);font-size:12px;line-height:16px;}\n.dvl-error-text { flex: 1; min-width: 0; white-space: normal; word-break: break-word; }\n\n/* Neutral inline status (model/voice switch). Never use red/danger tokens here. */\n.dvl-switch-bar{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,#9aa0a6);font-size:12px;line-height:16px;}\n.dvl-switch-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: currentColor; animation: dvlOrbPulse 1s ease-in-out infinite; }\n.dvl-switch-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n\n/* Neutral pending/cooldown bar for rate-limited or timed-out turns. Never use red/danger tokens. */\n.dvl-pending-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 6px 10px; border-radius: var(--dsw-radius-sm, 10px); background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, .13)); border: 0.5px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, .1)); color: var(--dsw-alias-label-secondary, #b8bec8); font-size: 12px; line-height: 16px; }\n.dvl-pending-float { flex-direction: column; align-items: stretch; gap: 6px; width: min(320px, calc(100vw - 40px)); padding: 8px 10px 8px 12px; border-radius: 14px; background: var(--dsw-specific-menu, rgba(22, 24, 29, .96)); backdrop-filter: var(--dsw-menu-backdrop-filter, blur(20px)); box-shadow: 0 12px 32px rgba(0, 0, 0, .42); animation: dvlDockIn .15s cubic-bezier(.2, .8, .2, 1); }\n.dvl-pending-row { display: flex; align-items: center; gap: 8px; min-width: 0; }\n.dvl-pending-main { flex: 1; min-width: 220px; display: flex; flex-direction: column; gap: 2px; }\n.dvl-pending-hint { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary, #8d94a0); padding-left: 14px; }\n.dvl-pending-float .dvl-pending-hint { padding-left: 0; }\n.dvl-pending-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--dsw-alias-state-business-primary, #4d6bfe); animation: dvlOrbPulse 1.6s ease-in-out infinite; }\n.dvl-pending-dot-paused { animation: none; opacity: .72; }\n.dvl-pending-text { flex: 1; min-width: 0; word-break: break-word; }\n.dvl-pending-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }\n.dvl-pending-reconnecting { flex-direction: column; align-items: stretch; gap: 7px; padding: 7px 10px 8px; background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 10%, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, .12))); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 32%, transparent); color: var(--dsw-alias-label-primary, #e8eaed); }\n.dvl-reconnect-spinner { width: 12px; height: 12px; flex: none; border-radius: 50%; border: 1.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 28%, transparent); border-top-color: var(--dsw-alias-state-business-primary, #4d6bfe); animation: dvlSpin .85s linear infinite; }\n.dvl-reconnect-track { position: relative; width: 100%; height: 2px; border-radius: 999px; overflow: hidden; background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 18%, transparent); }\n.dvl-reconnect-fill { position: absolute; top: 0; bottom: 0; width: 42%; border-radius: 999px; background: linear-gradient(90deg, transparent, var(--dsw-alias-state-business-primary, #4d6bfe), color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 55%, #ffffff), transparent); animation: dvlReconnectSlide 1.35s ease-in-out infinite; }\n@keyframes dvlReconnectSlide { 0% { transform: translateX(-105%); } 100% { transform: translateX(250%); } }\n\n/* Off-chat compact fallback pill & active-call floating capsule */\n.dvl-float-pill { position: fixed; right: 18px; bottom: 18px; z-index: 9999; display: flex; align-items: center; gap: 8px; padding: 6px 8px 6px 12px; border-radius: 999px; corner-shape: round; background: var(--dsw-specific-menu,rgba(36,38,44,.92)); backdrop-filter: var(--dsw-menu-backdrop-filter,blur(14px)); border: 0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14)); color: var(--dsw-alias-label-primary,#e8eaed); box-shadow: 0 6px 20px rgba(0,0,0,.22); font-size: 12.5px; }\n.dvl-float-label { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n.dvl-float-shell { position: fixed; right: 20px; bottom: 18px; z-index: 9999; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }\n.dvl-float-row { display: inline-flex; align-items: center; gap: 8px; }\n.dvl-float-capsule { display: inline-flex; align-items: center; gap: 6px; padding: 5px; border-radius: 999px; corner-shape: round; background: var(--dsw-specific-menu,rgba(22,24,29,.94)); backdrop-filter: var(--dsw-menu-backdrop-filter,blur(18px)); border: 0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12)); box-shadow: 0 10px 28px rgba(0,0,0,.38); animation: dvlDockIn .18s cubic-bezier(.2,.8,.2,1); }\n.dvl-capsule-compose-btn { width: 42px; height: 42px; padding: 0; border-radius: 50%; corner-shape: round; background: var(--dsw-specific-menu,rgba(22,24,29,.94)); backdrop-filter: var(--dsw-menu-backdrop-filter,blur(18px)); border: 0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12)); color: var(--dsw-alias-label-primary,#e8eaed); box-shadow: 0 10px 28px rgba(0,0,0,.38); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none; transition: background-color .14s ease, border-color .14s ease, transform .14s ease; animation: dvlDockIn .18s cubic-bezier(.2,.8,.2,1); }\n.dvl-capsule-compose-btn svg { width: 15px; height: 15px; flex: none; display: block; }\n.dvl-capsule-compose-btn:hover { background: var(--dsw-alias-interactive-bg-hover-solid,rgba(46,50,60,.96)); transform: scale(1.04); }\n.dvl-capsule-compose-active { border-color: color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 58%,transparent); color: #ffffff; background: color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 24%,var(--dsw-specific-menu,rgba(22,24,29,.94))); }\n.dvl-quick-compose { display: flex; flex-direction: column; align-items: stretch; gap: 5px; width: min(320px, calc(100vw - 40px)); animation: dvlDockIn .15s cubic-bezier(.2,.8,.2,1); }\n.dvl-quick-compose-bar { display: flex; align-items: center; gap: 8px; height: 44px; padding: 0 6px 0 16px; border-radius: 999px; corner-shape: round; background: var(--dsw-specific-menu,rgba(22,24,29,.96)); backdrop-filter: var(--dsw-menu-backdrop-filter,blur(20px)); border: 0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14)); box-shadow: 0 12px 32px rgba(0,0,0,.42); transition: border-color .14s ease, box-shadow .14s ease; }\n.dvl-quick-compose-bar:focus-within { border-color: color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 55%,transparent); box-shadow: 0 12px 32px rgba(0,0,0,.44), 0 0 0 2px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 18%,transparent); }\n.dvl-quick-compose-input { flex: 1; min-width: 0; border: 0; outline: 0; background: transparent; color: var(--dsw-alias-label-primary,#f0f2f5); font-family: inherit; font-size: 13.5px; line-height: 20px; padding: 0; }\n.dvl-quick-compose-input::placeholder { color: var(--dsw-alias-label-tertiary,#8b929e); }\n.dvl-quick-compose-send { width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%; corner-shape: round; background: var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08)); color: var(--dsw-alias-label-tertiary,#7b828e); display: inline-flex; align-items: center; justify-content: center; flex: none; cursor: default; transition: background-color .14s ease, color .14s ease, transform .12s ease; }\n.dvl-quick-compose-send svg { width: 15px; height: 15px; flex: none; display: block; }\n.dvl-quick-compose-send-ready { background: var(--dsw-alias-button-info-fill,#4d6bfe); color: #ffffff; cursor: pointer; }\n.dvl-quick-compose-send-ready:hover { background: var(--dsw-alias-button-info-hover,#5d78ff); transform: scale(1.05); }\n.dvl-quick-compose-error { padding: 4px 12px; border-radius: 10px; background: var(--dsw-alias-interactive-bg-hover-danger,rgba(239,68,68,.14)); color: var(--dsw-alias-state-error-primary,#ef4444); font-size: 11.5px; line-height: 15px; }\n.dvl-capsule-orb-btn { position: relative; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%; corner-shape: round; background: var(--dsw-alias-button-info-fill,#4d6bfe); color: #ffffff; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none; box-shadow: none; animation: none; transition: background-color .16s ease, transform .14s ease, box-shadow .16s ease; }\n.dvl-capsule-orb-btn svg { width: 16px; height: 16px; flex: none; display: block; }\n.dvl-capsule-orb-btn:hover { background: var(--dsw-alias-button-info-hover,#5d78ff); transform: scale(1.06); }\n.dvl-capsule-orb-speaking { animation: dvlCapsuleSpeakPulse 1.05s ease-in-out infinite; }\n.dvl-capsule-orb-speaking svg path { transform-box: fill-box; transform-origin: center; animation: dvlWaveBar 0.78s ease-in-out infinite; }\n.dvl-capsule-orb-speaking svg path:nth-child(2), .dvl-capsule-orb-speaking svg path:nth-child(4) { animation-delay: .12s; }\n.dvl-capsule-orb-speaking svg path:nth-child(3) { animation-delay: .24s; }\n.dvl-capsule-orb-thinking, .dvl-capsule-orb-connecting { opacity: .92; animation: dvlCallRipple 1.5s ease-out infinite; }\n.dvl-capsule-orb-cooldown { opacity: .88; animation: dvlOrbPulse 2.4s ease-in-out infinite; }\n.dvl-capsule-orb-muted { background: var(--dsw-specific-selector,rgba(128,128,128,.28)); color: var(--dsw-alias-label-secondary,#a7adb7); box-shadow: none; animation: none; }\n.dvl-capsule-orb-muted:hover { background: var(--dsw-alias-interactive-bg-hover-solid,rgba(128,128,128,.38)); color: #fff; }\n.dvl-capsule-orb-error { background: var(--dsw-alias-state-error-primary,#ef4444); color: #fff; box-shadow: 0 0 12px rgba(239,68,68,.55); animation: none; }\n@keyframes dvlCapsuleSpeakPulse {\n  0%, 100% {\n    transform: scale(1);\n    box-shadow: 0 0 0 0 color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 58%,transparent), 0 0 8px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 35%,transparent);\n  }\n  45% {\n    transform: scale(1.09);\n    box-shadow: 0 0 0 6px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 0%,transparent), 0 0 18px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 68%,transparent);\n  }\n  70% {\n    transform: scale(1.02);\n    box-shadow: 0 0 0 8px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 0%,transparent), 0 0 10px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 28%,transparent);\n  }\n}\n@keyframes dvlWaveBar {\n  0%, 100% { transform: scaleY(0.62); }\n  50% { transform: scaleY(1.12); }\n}\n.dvl-capsule-mic-btn { width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%; corner-shape: round; background: var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08)); color: var(--dsw-alias-label-secondary,#c7ccd4); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none; transition: background-color .14s ease, color .14s ease; }\n.dvl-capsule-mic-btn svg { width: 15px; height: 15px; flex: none; display: block; }\n.dvl-capsule-mic-btn:hover { background: var(--dsw-alias-interactive-bg-active,rgba(255,255,255,.16)); color: var(--dsw-alias-label-primary,#fff); }\n.dvl-capsule-mic-muted { color: #ffffff; background: #a8383b; }\n.dvl-capsule-mic-muted:hover { background: #bd4043; color: #fff; }\n.dvl-capsule-end-btn { width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%; corner-shape: round; background: #cf4145; color: #fff; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none; transition: background-color .14s ease, transform .14s ease; }\n.dvl-capsule-end-btn svg { width: 15px; height: 15px; flex: none; display: block; }\n.dvl-capsule-end-btn:hover { background: #e04d52; transform: scale(1.05); }\n\n/* drawer.css */\n/* Expandable compact settings drawer */\n.dvl-drawer { border-top: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16)); margin-top: 2px; padding-top: 6px; display: flex; flex-direction: column; gap: 4px; max-height: 260px; overflow-y: auto; }\n.dvl-drawer-section { display: flex; flex-direction: column; gap: 4px; }\n.dvl-acc-sep { border-top: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.12)); padding-top: 4px; }\n.dvl-acc-head { display: flex; align-items: center; gap: 6px; width: 100%; padding: 4px; border: 0; border-radius: var(--dsw-radius-sm,8px); background: transparent; color: inherit; cursor: pointer; text-align: left; transition: background-color .12s ease; }\n.dvl-acc-head:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12)); }\n.dvl-acc-count { font-size: 10px; line-height: 14px; padding: 0 5px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16)); color: var(--dsw-alias-label-tertiary,#9aa0a6); font-variant-numeric: tabular-nums; }\n.dvl-acc-spacer { flex: 1; }\n.dvl-acc-toggle { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; color: var(--dsw-alias-label-tertiary,#9aa0a6); }\n.dvl-chev { transition: transform .16s ease; }\n.dvl-chev-open { transform: rotate(90deg); }\n.dvl-acc-body { display: flex; flex-direction: column; gap: 6px; padding: 2px 4px 4px; }\n.dvl-drawer-label { font-size: 11px; font-weight: 500; text-transform: uppercase; letter-spacing: .03em; color: var(--dsw-alias-label-caption,#81858c); }\n.dvl-model-row { display: flex; align-items: center; gap: 10px; font-size: 11.5px; }\n.dvl-model-label { color: var(--dsw-alias-label-tertiary,#9aa0a6); flex: none; width: 54px; min-width: 54px; }\n.dvl-label-with-help { display: inline-flex; align-items: flex-start; gap: 2px; overflow: visible; }\n.dvl-help-wrap { position: relative; display: inline-flex; align-items: center; cursor: help; outline: none; }\n.dvl-help-sup { display: inline-flex; align-items: center; justify-content: center; width: 13px; height: 13px; margin-top: -2px; border-radius: 999px; border: 0.5px solid var(--dsw-alias-border-l2,rgba(148,163,184,.45)); background: var(--dsw-alias-interactive-bg-hover,rgba(148,163,184,.16)); color: var(--dsw-alias-label-secondary,#b6bcc6); font-size: 9px; font-weight: 700; line-height: 1; transition: color .12s ease, border-color .12s ease, background-color .12s ease; }\n.dvl-help-wrap:hover .dvl-help-sup, .dvl-help-wrap:focus .dvl-help-sup, .dvl-help-wrap:focus-visible .dvl-help-sup { color: var(--dsw-alias-label-primary,#fff); border-color: var(--dsw-alias-state-business-primary,#4d6bfe); background: color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 24%,transparent); }\n.dvl-help-tip { position: absolute; left: -24px; bottom: calc(100% + 7px); z-index: 40; width: 280px; max-width: min(300px, 70vw); padding: 8px 10px; border-radius: var(--dsw-radius-sm,8px); background: var(--dsw-specific-menu,rgba(22,24,30,.97)); backdrop-filter: var(--dsw-menu-backdrop-filter,blur(16px)); border: 0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16)); box-shadow: 0 10px 26px rgba(0,0,0,.38); color: var(--dsw-alias-label-primary,#e8eaed); font-size: 11px; font-weight: 400; line-height: 15px; white-space: normal; text-align: left; opacity: 0; visibility: hidden; pointer-events: none; transform: translateY(3px); transition: opacity .12s ease, transform .12s ease, visibility .12s ease; }\n.dvl-help-wrap:hover .dvl-help-tip, .dvl-help-wrap:focus .dvl-help-tip, .dvl-help-wrap:focus-visible .dvl-help-tip { opacity: 1; visibility: visible; transform: translateY(0); }\n.dvl-model-select { flex: 1; min-width: 0; height: 24px; padding: 0 6px; border: 0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25)); border-radius: var(--dsw-radius-sm,8px); background: var(--dsw-specific-selector,rgba(128,128,128,.14)); color: var(--dsw-alias-label-primary,inherit); font-size: 11.5px; outline: none; cursor: pointer; }\n.dvl-sens-range { flex: 1; min-width: 0; height: 18px; margin: 0; accent-color: var(--dsw-alias-button-info-fill,#4d6bfe); cursor: pointer; }\n.dvl-sens-val { flex: none; min-width: 34px; text-align: right; font-size: 11px; color: var(--dsw-alias-label-secondary,#b6bcc6); font-variant-numeric: tabular-nums; }\n.dvl-model-meta { font-size: 10.5px; color: var(--dsw-alias-label-caption,#81858c); }\n.dvl-hist-list { display: flex; flex-direction: column; gap: 3px; }\n.dvl-hist-row { display: flex; align-items: baseline; gap: 6px; font-size: 12px; line-height: 16px; }\n.dvl-hist-role { flex: none; font-size: 10.5px; font-weight: 500; min-width: 40px; color: var(--dsw-alias-label-caption,#81858c); }\n.dvl-hist-transcript .dvl-hist-role { color: var(--dsw-alias-label-primary,inherit); }\n.dvl-hist-tts .dvl-hist-role { color: var(--dsw-alias-state-business-primary,#4d6bfe); }\n.dvl-hist-text { flex: 1; min-width: 0; color: var(--dsw-alias-label-secondary,inherit); word-break: break-word; }\n.dvl-summary-transcript { max-height: 180px; overflow-y: auto; padding-top: 4px; border-top: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.12)); }\n\n/* sidebar.css */\n/* Chat-pinned voice call card, session header shortcut, and Right Sidebar tab */\n.dvl-chat-call-card { margin: 4px 0; padding: 10px 12px; border-radius: var(--dsw-radius-md,12px); border: 0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22)); background: var(--dsw-specific-menu,rgba(128,128,128,.08)); font-family: var(--dsw-font-family,inherit); display: flex; flex-direction: column; gap: 6px; transition: border-color .14s ease, background-color .14s ease; }\n.dvl-chat-call-clickable { cursor: pointer; }\n.dvl-chat-call-clickable:hover { border-color: var(--dsw-alias-state-business-primary,#4d6bfe); background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12)); }\n.dvl-header-calls-btn { display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 9px; border-radius: var(--dsw-radius-sm,8px); border: 0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22)); background: transparent; color: var(--dsw-alias-label-secondary,inherit); font-family: var(--dsw-font-family,inherit); font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap; transition: background-color .14s ease, border-color .14s ease, color .14s ease; }\n.dvl-header-calls-btn:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12)); border-color: var(--dsw-alias-state-business-primary,#4d6bfe); color: var(--dsw-alias-label-primary,inherit); }\n.dvl-chat-call-head { display: flex; align-items: center; gap: 8px; min-width: 0; }\n.dvl-chat-call-icon { display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-state-business-primary,#4d6bfe); flex: none; }\n.dvl-chat-call-title { font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-primary,inherit); flex: none; }\n.dvl-chat-call-meta { font-size: 11.5px; color: var(--dsw-alias-label-caption,#81858c); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n.dvl-chat-call-open { flex: none; white-space: nowrap; }\n.dvl-chat-call-body { font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-secondary,inherit); white-space: pre-wrap; word-break: break-word; }\n\n.dvl-sb-title { display: inline-flex; align-items: center; gap: 6px; }\n.dvl-sb-title-icon { display: inline-flex; align-items: center; color: var(--dsw-alias-state-business-primary,#4d6bfe); }\n.dvl-sb-root { height: 100%; overflow: auto; padding: 14px 16px 20px; box-sizing: border-box; display: flex; flex-direction: column; gap: 12px; font-family: var(--dsw-font-family,inherit); color: var(--dsw-alias-label-primary,inherit); }\n.dvl-sb-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-bottom: 8px; border-bottom: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16)); }\n.dvl-sb-heading { display: flex; align-items: center; gap: 7px; font-size: 13.5px; font-weight: 600; }\n.dvl-sb-heading-icon { display: inline-flex; color: var(--dsw-alias-state-business-primary,#4d6bfe); }\n.dvl-sb-actions { display: flex; align-items: center; gap: 6px; }\n.dvl-sb-content { display: flex; flex-direction: column; gap: 14px; }\n.dvl-sb-meta { display: flex; flex-wrap: wrap; gap: 6px; }\n.dvl-sb-chip { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14)); color: var(--dsw-alias-label-secondary,inherit); }\n.dvl-sb-section { display: flex; flex-direction: column; gap: 8px; }\n.dvl-sb-summary { padding: 10px 12px; border-radius: var(--dsw-radius-md,10px); background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.08)); border: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14)); font-size: 13px; line-height: 19px; white-space: pre-wrap; word-break: break-word; }\n.dvl-sb-transcript { display: flex; flex-direction: column; gap: 10px; }\n.dvl-sb-turn { max-width: 82%; width: fit-content; min-width: 96px; padding: 8px 12px; border-radius: 14px; border: 0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18)); background: var(--dsw-specific-selector,rgba(128,128,128,.12)); display: flex; flex-direction: column; gap: 3px; box-sizing: border-box; }\n.dvl-sb-turn-ai { align-self: flex-start; border-bottom-left-radius: 4px; }\n.dvl-sb-turn-user { align-self: flex-end; border-bottom-right-radius: 4px; background: color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 20%,transparent); border-color: color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 42%,transparent); }\n.dvl-sb-turn-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 11px; }\n.dvl-sb-turn-role { font-weight: 600; color: var(--dsw-alias-label-primary,inherit); }\n.dvl-sb-turn-ai .dvl-sb-turn-role { color: var(--dsw-alias-state-business-primary,#4d6bfe); }\n.dvl-sb-turn-time { color: var(--dsw-alias-label-caption,#81858c); flex: none; font-variant-numeric: tabular-nums; }\n.dvl-sb-turn-text { font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-primary,inherit); white-space: pre-wrap; word-break: break-word; }\n.dvl-sb-turn-ai .dvl-sb-turn-text { color: var(--dsw-alias-label-secondary,inherit); }\n.dvl-sb-file { font-size: 11px; color: var(--dsw-alias-label-caption,#81858c); word-break: break-all; padding-top: 4px; border-top: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.12)); }\n.dvl-sb-list { display: flex; flex-direction: column; gap: 8px; }\n.dvl-sb-item { text-align: left; width: 100%; padding: 10px 12px; border-radius: var(--dsw-radius-md,10px); border: 0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18)); background: var(--dsw-specific-selector,rgba(128,128,128,.06)); color: inherit; cursor: pointer; display: flex; flex-direction: column; gap: 5px; transition: background-color .14s ease, border-color .14s ease; }\n.dvl-sb-item:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14)); border-color: var(--dsw-alias-state-business-primary,#4d6bfe); }\n.dvl-sb-item-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; }\n.dvl-sb-item-date { font-weight: 600; color: var(--dsw-alias-label-primary,inherit); }\n.dvl-sb-item-meta { color: var(--dsw-alias-label-caption,#81858c); flex: none; }\n.dvl-sb-item-summary { font-size: 12.5px; line-height: 17px; color: var(--dsw-alias-label-secondary,inherit); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }\n.dvl-sb-empty { font-size: 12.5px; color: var(--dsw-alias-label-caption,#81858c); padding: 12px 0; }\n.dvl-sb-error { font-size: 12px; color: var(--dsw-alias-state-error-primary,#ef4444); padding: 8px 10px; border-radius: 8px; background: rgba(239,68,68,.1); }";
    }
  },
  "packages/client/src/transport/rpc.js": {
    deps: {"../../../shared/protocol.js":"packages/shared/protocol.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { RPC_BASE } = require('../../../shared/protocol.js');

function rpc(method, args) {
  if (typeof fetch !== 'function') {
    return Promise.resolve({ ok: false, error: { code: 'no_fetch', message: 'fetch недоступен' } });
  }
  return fetch(RPC_BASE + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: args === undefined ? '{}' : JSON.stringify(args),
  }).then(function (r) { return r.json(); }).catch(function (e) {
    return { ok: false, error: { code: 'network', message: String(e && e.message || e) } };
  });
}

function insertCss(cssText) {
  if (typeof document === 'undefined') return;
  var prev = document.querySelector('style[data-dvl]');
  if (prev) prev.remove();
  var tag = document.createElement('style');
  tag.setAttribute('data-dvl', '1');
  tag.textContent = cssText;
  document.head.appendChild(tag);
}

module.exports = {
  rpc: rpc,
  insertCss: insertCss,
};
    }
  },
  "packages/client/src/transport/ws.js": {
    deps: {"../../../shared/protocol.js":"packages/shared/protocol.js","./rpc.js":"packages/client/src/transport/rpc.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { WS_PATH } = require('../../../shared/protocol.js');
var { rpc } = require('./rpc.js');

function voiceWsUrl(token) {
  var transport = globalThis.__DSH_TRANSPORT__;
  if (transport && typeof transport.streamBaseUrl === 'string' && transport.streamBaseUrl) {
    try {
      var base = new URL(transport.streamBaseUrl);
      var scheme = base.protocol === 'https:' ? 'wss:' : 'ws:';
      return scheme + '//' + base.host + WS_PATH + '?t=' + encodeURIComponent(token);
    } catch (e) { /* fall back to location */ }
  }
  var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  return proto + location.host + WS_PATH + '?t=' + encodeURIComponent(token);
}

function createWsClient(rt) {
  var net = {
    ws: null, backoffMs: 500, closedByUs: false, pingDisposer: null,
    waiters: [], helloToken: '', autoResume: false, reconnectPending: false,
  };

  function sendJson(obj) {
    if (net.ws && net.ws.readyState === 1) {
      try { net.ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ }
    }
  }

  function sendBinary(buf) {
    if (net.ws && net.ws.readyState === 1) {
      try { net.ws.send(buf); } catch (e) { /* ignore */ }
    }
  }

  function sendBinaryBatch(buffers) {
    if (!(net.ws && net.ws.readyState === 1)) return;
    for (var i = 0; i < buffers.length; i++) {
      try { net.ws.send(buffers[i]); } catch (e) { /* ignore */ }
    }
  }

  function resolveWaiters(ok) {
    var w = net.waiters;
    net.waiters = [];
    for (var i = 0; i < w.length; i++) {
      try { w[i](ok); } catch (e) { /* ignore */ }
    }
  }

  function scheduleReconnect() {
    if (!rt.store.get().liveActive) rt.store.set({ phase: 'disconnected' });
    if (net.reconnectPending) return;
    net.reconnectPending = true;
    var delay = net.backoffMs;
    net.backoffMs = Math.min(net.backoffMs * 2, 8000);
    var myGen = rt.getLiveGen();
    rt.ctx.timeout(function () {
      net.reconnectPending = false;
      if (myGen !== rt.getLiveGen() || !rt.store.get().liveActive || net.closedByUs) return;
      if (net.ws && (net.ws.readyState === 0 || net.ws.readyState === 1)) return;
      rt.session.refreshState().then(function (st) {
        if (myGen !== rt.getLiveGen() || !rt.store.get().liveActive || net.closedByUs) return;
        if (net.ws && (net.ws.readyState === 0 || net.ws.readyState === 1)) return;
        if (st && st.helperReady) {
          net.autoResume = true;
          connectWs();
        } else {
          scheduleReconnect();
        }
      });
    }, delay);
  }

  function resumeLiveAfterReconnect(socket) {
    var myGen = rt.getLiveGen();
    if (!rt.store.get().liveActive) return;
    if (rt.store.get().userMuted) {
      rt.store.markLocal({ phase: 'ready', errorText: '', switchStatus: '' });
      return;
    }
    rt.store.markLocal({ phase: 'connecting' });
    rt.mic.startMic().then(function (okMic) {
      if (myGen !== rt.getLiveGen() || net.ws !== socket) return;
      if (!okMic) {
        if (rt.store.get().liveActive) {
          rt.store.markLocal({
            phase: 'connecting',
            errorText: 'Не удалось снова включить микрофон после переподключения.',
            switchStatus: '',
          });
        }
        return;
      }
      return rpc('voice.listen.start', {
        mode: 'live',
        commit: 'vad',
        resume: true,
        sessionId: rt.store.get().activeSessionId || '',
      }).then(function (res) {
        if (myGen !== rt.getLiveGen() || net.ws !== socket) return;
        if (!res || !res.ok) {
          var errMsg = (res && res.error && res.error.message) || 'Не удалось возобновить прослушивание';
          rt.store.markLocal({ phase: 'connecting', errorText: errMsg, switchStatus: '' });
          try { socket.close(1011, 'resume failed'); } catch (e) {}
          return;
        }
        rt.store.markLocal({ phase: 'listening', partial: '', errorText: '', switchStatus: '' });
        rt.session.refreshThreads();
      });
    });
  }

  function connectWs() {
    var problems = rt.probe();
    if (problems.length || typeof WebSocket !== 'function') {
      resolveWaiters(false);
      return;
    }
    if (net.ws && (net.ws.readyState === 0 || net.ws.readyState === 1)) return;
    net.closedByUs = false;
    rpc('voice.handshake').then(function (res) {
      if (!res || !res.ok || !res.token) { scheduleReconnect(); return; }
      var ws;
      try { ws = new WebSocket(voiceWsUrl(res.token)); }
      catch (e) { scheduleReconnect(); return; }
      net.ws = ws;
      net.helloToken = res.token;
      ws.onopen = function () {
        net.backoffMs = 500;
        if (!rt.store.get().liveActive && rt.store.get().phase === 'disconnected') {
          rt.store.set({ phase: 'ready' });
        }
        sendJson({ type: 'hello', proto: 1, token: net.helloToken });
        sendJson({ type: 'ping', ts: Date.now() });
        resolveWaiters(true);
        if (net.pingDisposer) net.pingDisposer();
        net.pingDisposer = rt.ctx.interval(function () {
          sendJson({ type: 'ping', ts: Date.now() });
        }, 10000);
        if (net.autoResume) {
          net.autoResume = false;
          if (rt.store.get().liveActive) resumeLiveAfterReconnect(ws);
        }
      };
      ws.onmessage = function (ev) {
        var msg = null;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        rt.session.handleServer(msg);
      };
      ws.onclose = function () {
        if (net.ws !== ws) return;
        if (net.pingDisposer) { net.pingDisposer(); net.pingDisposer = null; }
        net.ws = null;
        rt.mic.stopMic();
        rt.playback.resetPlayback();
        if (!net.closedByUs) {
          if (rt.store.get().liveActive) {
            if (rt.store.get().switchStatus) {
              rt.store.set({ phase: 'connecting', errorText: '' });
            } else {
              rt.store.set({ phase: 'connecting', errorText: 'Связь прервалась, переподключаюсь…' });
            }
          }
          scheduleReconnect();
        } else {
          rt.session.refreshState();
        }
      };
      ws.onerror = function () {};
    });
  }

  function wsReady(timeoutMs) {
    if (net.ws && net.ws.readyState === 1) return Promise.resolve(true);
    var wait = timeoutMs || 5000;
    return new Promise(function (resolve) {
      net.waiters.push(resolve);
      connectWs();
      rt.ctx.timeout(function () {
        var i = net.waiters.indexOf(resolve);
        if (i >= 0) { net.waiters.splice(i, 1); resolve(false); }
      }, wait);
    });
  }

  function disconnectWs() {
    net.closedByUs = true;
    net.autoResume = false;
    net.reconnectPending = false;
    resolveWaiters(false);
    if (net.pingDisposer) { net.pingDisposer(); net.pingDisposer = null; }
    if (net.ws) { try { net.ws.close(1000, 'power off'); } catch (e) {} net.ws = null; }
    rt.mic.stopMic();
    rt.playback.resetPlayback();
  }

  function resetReconnectFlags() {
    net.autoResume = false;
    net.reconnectPending = false;
  }

  return {
    net: net,
    sendJson: sendJson,
    sendBinary: sendBinary,
    sendBinaryBatch: sendBinaryBatch,
    connectWs: connectWs,
    wsReady: wsReady,
    disconnectWs: disconnectWs,
    scheduleReconnect: scheduleReconnect,
    resetReconnectFlags: resetReconnectFlags,
  };
}

module.exports = {
  voiceWsUrl: voiceWsUrl,
  createWsClient: createWsClient,
};
    }
  },
  "packages/client/src/ui/AmbientGlowOverlay.js": {
    deps: {"../store.js":"packages/client/src/store.js","../utils/format.js":"packages/client/src/utils/format.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { phaseKeyOf, phaseLabelOf, normalizeGlowStyle } = require('../store.js');
var { formatDuration, formatPendingStatus } = require('../utils/format.js');

function createOverlayComponents(el, icons, rt) {
  function AmbientGlowOverlay() {
    var s = rt.useStore();
    var isOrigin = !s.liveActive || !s.callSessionId || !s.activeSessionId || s.activeSessionId === s.callSessionId;
    var active = isOrigin && (s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.phase === 'thinking');
    if (!active || !s.dockCount) return null;
    var glowMode = normalizeGlowStyle(s.glowStyle);
    if (glowMode === 'off') return null;
    var showGrid = glowMode === 'grid' || glowMode === 'hybrid';
    var showBeams = glowMode === 'aurora' || glowMode === 'hybrid';
    var pk = s.errorText ? 'error' : (s.userMuted && s.phase !== 'speaking' ? 'muted' : phaseKeyOf(s));
    return el('div', {
      className: 'dvl-global-ambient',
      style: { visibility: s.glowSuspended ? 'hidden' : 'var(--dvl-ambient-visibility, hidden)' },
      ref: function (n) { rt.glow.refs.ambient = n; },
      'data-dvl-phase': pk,
      'data-dvl-glow-mode': glowMode,
      'aria-hidden': 'true',
    },
      showBeams ? el('div', { className: 'dvl-global-beam' }) : null,
      showBeams ? el('div', { className: 'dvl-global-beam-2' }) : null,
      showGrid ? el('canvas', {
        ref: function (node) { rt.glow.refs.dotsCanvas = node; },
        className: 'dvl-dots-canvas',
        'aria-hidden': 'true',
      }) : null
    );
  }

  function FallbackPill() {
    var s = rt.useStore();
    if (s.dockCount > 0) return null;
    if (!s.liveActive && !s.errorText) return null;
    var pk = phaseKeyOf(s);
    if (s.liveActive) {
      var statusTip = 'Вернуться в чат звонка · ' + phaseLabelOf(s) + ' · ' + formatDuration(s.callElapsedSec);
      var composeOpen = s.quickComposeOpen === true;
      var draft = typeof s.quickComposeText === 'string' ? s.quickComposeText : '';
      var canSend = draft.trim().length > 0 && !s.quickComposeSending;
      var pending = s.pendingTurn && typeof s.pendingTurn === 'object' ? s.pendingTurn : null;
      var pendingReconnecting = !!(pending && pending.status === 'reconnecting');
      var orbCooldown = pending && !pendingReconnecting && s.phase !== 'speaking' && s.phase !== 'thinking';
      return el('div', { className: 'dvl-float-shell', 'data-dvl-phase': pk },
        pending ? (pendingReconnecting
          ? el('div', { className: 'dvl-pending-bar dvl-pending-float dvl-pending-reconnecting', role: 'status', 'aria-live': 'polite' },
              el('div', { className: 'dvl-pending-row' },
                el('span', { className: 'dvl-reconnect-spinner', 'aria-hidden': 'true' }),
                el('span', { className: 'dvl-pending-text' }, formatPendingStatus(pending)),
                el('button', {
                  type: 'button',
                  className: 'dvl-icon-btn dvl-icon-btn-sm',
                  title: 'Отменить сохранённое сообщение',
                  'aria-label': 'Отменить сохранённое сообщение',
                  onClick: rt.session.dismissPendingTurn,
                }, icons.IconClose(12))
              ),
              el('div', { className: 'dvl-reconnect-track', 'aria-hidden': 'true' },
                el('div', { className: 'dvl-reconnect-fill' })
              )
            )
          : el('div', { className: 'dvl-pending-bar dvl-pending-float', role: 'status', 'aria-live': 'polite' },
              el('div', { className: 'dvl-pending-row' },
                el('span', { className: 'dvl-pending-dot' + (pending.status === 'exhausted' ? ' dvl-pending-dot-paused' : ''), 'aria-hidden': 'true' }),
                el('span', {
                  className: 'dvl-pending-text',
                  title: pending.lastError || undefined,
                }, formatPendingStatus(pending)),
                el('button', {
                  type: 'button',
                  className: 'dvl-icon-btn dvl-icon-btn-sm',
                  title: 'Отменить сохранённое сообщение',
                  'aria-label': 'Отменить сохранённое сообщение',
                  onClick: rt.session.dismissPendingTurn,
                }, icons.IconClose(12))
              ),
              el('div', { className: 'dvl-pending-hint' },
                pending.status === 'exhausted'
                  ? 'Голосовые команды приостановлены. Смените модель в чате или заберите текст.'
                  : 'Голосовые команды приостановлены — жду ответа или смены модели.'
              ),
              el('div', { className: 'dvl-pending-actions' },
                pending.status !== 'retrying' ? el('button', {
                  type: 'button',
                  className: 'dvl-text-btn',
                  onClick: rt.session.retryPendingTurn,
                }, 'Повторить сейчас') : null,
                pending.text ? el('button', {
                  type: 'button',
                  className: 'dvl-text-btn',
                  onClick: rt.session.takePendingToCompose,
                }, 'В поле ввода') : null,
                el('button', {
                  type: 'button',
                  className: 'dvl-text-btn',
                  onClick: rt.session.returnToCallSession,
                }, 'Открыть чат')
              )
            )
        ) : null,
        composeOpen ? el('div', { className: 'dvl-quick-compose', role: 'dialog', 'aria-label': 'Быстрое текстовое сообщение' },
          el('div', { className: 'dvl-quick-compose-bar' },
            el('input', {
              type: 'text',
              className: 'dvl-quick-compose-input',
              placeholder: 'Напишите сообщение в этот чат',
              'aria-label': 'Сообщение в активный голосовой чат',
              autoFocus: true,
              value: draft,
              disabled: !!s.quickComposeSending,
              onChange: function (e) { rt.session.setQuickComposeText(e && e.target ? e.target.value : ''); },
              onKeyDown: function (e) {
                if (!e) return;
                if (e.key === 'Escape') {
                  if (typeof e.preventDefault === 'function') e.preventDefault();
                  rt.session.closeQuickCompose();
                } else if (e.key === 'Enter' && !e.shiftKey) {
                  if (typeof e.preventDefault === 'function') e.preventDefault();
                  if (canSend) rt.session.sendQuickCompose();
                }
              },
            }),
            el('button', {
              type: 'button',
              className: 'dvl-quick-compose-send' + (canSend ? ' dvl-quick-compose-send-ready' : ''),
              title: 'Отправить сообщение',
              'aria-label': 'Отправить сообщение',
              disabled: !canSend,
              onClick: function () { if (canSend) rt.session.sendQuickCompose(); },
            }, s.quickComposeSending ? icons.IconSpinner(14) : icons.IconSendUp(15))
          ),
          s.quickComposeError ? el('div', { className: 'dvl-quick-compose-error', role: 'alert' }, s.quickComposeError) : null
        ) : null,
        el('div', { className: 'dvl-float-row' },
          el('button', {
            type: 'button',
            className: 'dvl-capsule-compose-btn' + (composeOpen ? ' dvl-capsule-compose-active' : ''),
            title: composeOpen ? 'Скрыть поле ввода' : 'Написать сообщение текстом',
            'aria-label': composeOpen ? 'Скрыть поле ввода' : 'Написать сообщение текстом',
            'aria-expanded': composeOpen ? 'true' : 'false',
            onClick: rt.session.toggleQuickCompose,
          }, icons.IconPencil(15)),
          el('div', { className: 'dvl-float-capsule', 'data-dvl-phase': pk, role: 'region', 'aria-label': 'Активный голосовой вызов' },
            el('button', {
              type: 'button',
              className: 'dvl-capsule-orb-btn dvl-capsule-orb-' + pk + (orbCooldown ? ' dvl-capsule-orb-cooldown' : ''),
              title: statusTip,
              'aria-label': statusTip,
              onClick: rt.session.returnToCallSession,
            }, (s.phase === 'connecting' || pendingReconnecting) ? icons.IconSpinner(16) : icons.IconWave(16)),
            el('button', {
              type: 'button',
              className: 'dvl-capsule-mic-btn' + ((s.userMuted || !!pending) ? ' dvl-capsule-mic-muted' : ''),
              disabled: !!pending,
              title: pending ? 'Голосовой ввод приостановлен до ответа или смены модели' : (s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон'),
              'aria-label': pending ? 'Голосовой ввод приостановлен' : (s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон'),
              'aria-pressed': (s.userMuted || !!pending) ? 'true' : 'false',
              onClick: rt.session.toggleUserMute,
            }, (s.userMuted || !!pending) ? icons.IconMicOff(15) : icons.IconMic(15)),
            el('button', {
              type: 'button',
              className: 'dvl-capsule-end-btn',
              title: 'Завершить диалог',
              'aria-label': 'Завершить диалог',
              onClick: rt.session.stopLive,
            }, icons.IconClose(15))
          )
        )
      );
    }
    return el('div', { className: 'dvl-float-pill', 'data-dvl-phase': pk },
      el('span', { className: 'dvl-orb dvl-orb-' + pk }),
      el('span', { className: 'dvl-float-label' }, s.errorText),
      el('button', {
        type: 'button',
        className: 'dvl-icon-btn',
        title: 'Закрыть',
        onClick: rt.session.dismissError,
      }, icons.IconClose(12))
    );
  }

  return {
    AmbientGlowOverlay: AmbientGlowOverlay,
    FallbackPill: FallbackPill,
  };
}

module.exports = { createOverlayComponents: createOverlayComponents };
    }
  },
  "packages/client/src/ui/CallSummarySidebar.js": {
    deps: {"../services/calls.js":"packages/client/src/services/calls.js","../transport/rpc.js":"packages/client/src/transport/rpc.js","../utils/format.js":"packages/client/src/utils/format.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { parseCallIdFromAddress } = require('../services/calls.js');
var { rpc } = require('../transport/rpc.js');
var { formatCallClock, formatCallDateTime, formatCallDurationLabel, formatCallReasonLabel } = require('../utils/format.js');

function createCallSummarySidebarComponents(React, el, icons, rt) {
  function useVoiceTabMeta(props) {
    var tabInfo = null;
    try { if (props && typeof props.useTabInfo === 'function') tabInfo = props.useTabInfo(); } catch (e) { tabInfo = null; }
    var nav = tabInfo && tabInfo.tab && tabInfo.tab.navigation;
    var params = (nav && nav.params && typeof nav.params === 'object') ? nav.params : {};
    var address = (nav && typeof nav.address === 'string') ? nav.address : '';
    var callId = (params.callId ? String(params.callId) : '') || parseCallIdFromAddress(address) || '';
    var sessionId = (props && props.sessionId ? String(props.sessionId) : '') ||
      (params.sessionId ? String(params.sessionId) : '') ||
      rt.store.get().activeSessionId || '';
    return { callId: callId, sessionId: sessionId };
  }

  function VoiceSummarySidebarTitle(props) {
    var meta = useVoiceTabMeta(props);
    return el('span', { className: 'dvl-sb-title' },
      el('span', { className: 'dvl-sb-title-icon', 'aria-hidden': 'true' }, icons.IconVoiceDoc(14)),
      meta.callId ? 'Итог звонка' : 'Сводки звонков'
    );
  }

  function VoiceSummarySidebarTab(props) {
    var s = rt.useStore();
    var meta = useVoiceTabMeta(props);
    var viewState = React.useState(meta.callId);
    var selectedCallId = viewState[0];
    var setSelectedCallId = viewState[1];
    var listState = React.useState([]);
    var calls = listState[0];
    var setCalls = listState[1];
    var loadingListState = React.useState(false);
    var loadingList = loadingListState[0];
    var setLoadingList = loadingListState[1];
    var loadingDetailState = React.useState(false);
    var loadingDetail = loadingDetailState[0];
    var setLoadingDetail = loadingDetailState[1];
    var errorState = React.useState('');
    var error = errorState[0];
    var setError = errorState[1];
    var copyHintState = React.useState('');
    var copyHint = copyHintState[0];
    var setCopyHint = copyHintState[1];

    React.useEffect(function () { setSelectedCallId(meta.callId || ''); }, [meta.callId]);

    var activeCallId = selectedCallId || '';
    var detail = activeCallId && s.callSummariesById ? s.callSummariesById[activeCallId] : null;
    var cacheKey = Object.keys(s.callSummariesById || {}).length;

    React.useEffect(function () {
      if (activeCallId) return;
      var cancelled = false;
      setLoadingList(true);
      setError('');
      rpc('voice.calls.list', { sessionId: meta.sessionId || '' }).then(function (res) {
        if (cancelled) return;
        setLoadingList(false);
        if (!res || !res.ok) { setError((res && res.error && res.error.message) || 'Не удалось загрузить список звонков.'); return; }
        setCalls(Array.isArray(res.calls) ? res.calls : []);
      }, function () {
        if (cancelled) return;
        setLoadingList(false);
        setError('Не удалось загрузить список звонков.');
      });
      return function () { cancelled = true; };
    }, [activeCallId, meta.sessionId, cacheKey]);

    React.useEffect(function () {
      if (!activeCallId) return;
      if (detail && detail.status === 'ready' && Array.isArray(detail.entries) && detail.entries.length) return;
      var cancelled = false;
      setLoadingDetail(true);
      setError('');
      rpc('voice.calls.get', { id: activeCallId }).then(function (res) {
        if (cancelled) return;
        setLoadingDetail(false);
        if (!res || !res.ok || !res.call) { setError((res && res.error && res.error.message) || 'Сводка звонка не найдена.'); return; }
        rt.calls.cacheCallSummary(res.call);
      }, function () {
        if (cancelled) return;
        setLoadingDetail(false);
        setError('Не удалось загрузить сводку звонка.');
      });
      return function () { cancelled = true; };
    }, [activeCallId]);

    var copyTranscript = function (rec) {
      if (!rec) return;
      var lines = [
        'Итог голосового звонка',
        rec.startedAt ? ('Начало: ' + formatCallDateTime(rec.startedAt)) : '',
        rec.summary ? ('\nСуммаризация:\n' + rec.summary) : '',
      ];
      var ents = Array.isArray(rec.entries) ? rec.entries : [];
      if (ents.length) {
        lines.push('\nТранскрибация:');
        for (var i = 0; i < ents.length; i++) {
          var e = ents[i];
          var who = e.role === 'assistant' ? 'ИИ' : (e.kind === 'typed' ? 'Вы (текст)' : 'Вы');
          lines.push('[' + (e.timeLabel || formatCallClock(e.ts)) + '] ' + who + ': ' + String(e.text || ''));
        }
      }
      if (globalThis.navigator && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(lines.filter(Boolean).join('\n')).then(function () {
          setCopyHint('Скопировано');
          rt.ctx.timeout(function () { setCopyHint(''); }, 1800);
        }).catch(function () {});
      }
    };

    if (activeCallId) {
      var entries = (detail && Array.isArray(detail.entries)) ? detail.entries : [];
      var durLabel = (detail && detail.startedAt && detail.endedAt) ? formatCallDurationLabel(detail.startedAt, detail.endedAt) : '';
      return el('section', { className: 'dvl-sb-root', 'aria-label': 'Итог голосового звонка' },
        el('div', { className: 'dvl-sb-head' },
          el('div', { className: 'dvl-sb-heading' },
            el('span', { className: 'dvl-sb-heading-icon', 'aria-hidden': 'true' }, icons.IconWave(15)),
            el('span', null, 'Итог звонка')
          ),
          el('div', { className: 'dvl-sb-actions' },
            detail ? el('button', { type: 'button', className: 'dvl-text-btn', onClick: function () { copyTranscript(detail); } }, copyHint || 'Копировать') : null,
            el('button', { type: 'button', className: 'dvl-text-btn', onClick: function () { setSelectedCallId(''); } }, 'Все звонки')
          )
        ),
        error ? el('div', { className: 'dvl-sb-error' }, error) : null,
        (!detail && loadingDetail) ? el('div', { className: 'dvl-sb-empty' }, el('span', { className: 'dvl-shimmer' }, 'Загружаю сводку…')) : null,
        detail ? el('div', { className: 'dvl-sb-content' },
          el('div', { className: 'dvl-sb-meta' },
            detail.endedAt ? el('span', { className: 'dvl-sb-chip' }, formatCallDateTime(detail.endedAt)) : null,
            durLabel ? el('span', { className: 'dvl-sb-chip' }, durLabel) : null,
            el('span', { className: 'dvl-sb-chip' }, String(detail.count || entries.length) + ' репл.'),
            detail.reason ? el('span', { className: 'dvl-sb-chip' }, formatCallReasonLabel(detail.reason)) : null
          ),
          el('div', { className: 'dvl-sb-section' },
            el('div', { className: 'dvl-drawer-label' }, 'Суммаризация'),
            el('div', { className: 'dvl-sb-summary' },
              (detail.status === 'ready' && detail.summary)
                ? detail.summary
                : el('span', { className: 'dvl-shimmer' }, 'Готовлю итог разговора…')
            )
          ),
          el('div', { className: 'dvl-sb-section' },
            el('div', { className: 'dvl-drawer-label' }, 'Транскрибация'),
            entries.length
              ? el('div', { className: 'dvl-sb-transcript' },
                  entries.map(function (e, i) {
                    var isAi = e.role === 'assistant';
                    var who = isAi ? 'ИИ' : (e.kind === 'typed' ? 'Вы (текст)' : 'Вы');
                    return el('div', { key: i, className: 'dvl-sb-turn ' + (isAi ? 'dvl-sb-turn-ai' : 'dvl-sb-turn-user') },
                      el('div', { className: 'dvl-sb-turn-head' },
                        el('span', { className: 'dvl-sb-turn-role' }, who),
                        el('span', { className: 'dvl-sb-turn-time' }, e.timeLabel || formatCallClock(e.ts))
                      ),
                      el('div', { className: 'dvl-sb-turn-text' }, String(e.text || ''))
                    );
                  })
                )
              : el('div', { className: 'dvl-sb-empty' }, 'Реплики не найдены.')
          ),
          detail.fileName ? el('div', { className: 'dvl-sb-file' }, 'Файл: ' + detail.fileName) : null
        ) : null
      );
    }

    return el('section', { className: 'dvl-sb-root', 'aria-label': 'Сводки звонков этого чата' },
      el('div', { className: 'dvl-sb-head' },
        el('div', { className: 'dvl-sb-heading' },
          el('span', { className: 'dvl-sb-heading-icon', 'aria-hidden': 'true' }, icons.IconVoiceDoc(15)),
          el('span', null, 'Сводки звонков')
        ),
        el('div', { className: 'dvl-sb-actions' },
          el('button', {
            type: 'button',
            className: 'dvl-text-btn',
            title: 'Обновить список',
            onClick: function () {
              setLoadingList(true);
              rpc('voice.calls.list', { sessionId: meta.sessionId || '' }).then(function (res) {
                setLoadingList(false);
                if (res && res.ok) setCalls(Array.isArray(res.calls) ? res.calls : []);
              }, function () { setLoadingList(false); });
            },
          }, '↻')
        )
      ),
      error ? el('div', { className: 'dvl-sb-error' }, error) : null,
      loadingList && !calls.length ? el('div', { className: 'dvl-sb-empty' }, el('span', { className: 'dvl-shimmer' }, 'Загружаю звонки…')) : null,
      !loadingList && !calls.length ? el('div', { className: 'dvl-sb-empty' }, 'В этом чате пока нет завершённых голосовых звонков.') : null,
      calls.length ? el('div', { className: 'dvl-sb-list' },
        calls.map(function (c) {
          var dur = (c.startedAt && c.endedAt) ? formatCallDurationLabel(c.startedAt, c.endedAt) : '';
          return el('button', {
            key: c.id,
            type: 'button',
            className: 'dvl-sb-item',
            onClick: function () { setSelectedCallId(c.id); },
          },
            el('div', { className: 'dvl-sb-item-head' },
              el('span', { className: 'dvl-sb-item-date' }, c.endedAt ? formatCallDateTime(c.endedAt) : c.id),
              el('span', { className: 'dvl-sb-item-meta' }, [c.count ? (String(c.count) + ' репл.') : '', dur].filter(Boolean).join(' · '))
            ),
            el('div', { className: 'dvl-sb-item-summary' }, c.summary ? c.summary : 'Готовлю итог разговора…')
          );
        })
      ) : null
    );
  }

  return {
    VoiceSummarySidebarTitle: VoiceSummarySidebarTitle,
    VoiceSummarySidebarTab: VoiceSummarySidebarTab,
  };
}

module.exports = { createCallSummarySidebarComponents: createCallSummarySidebarComponents };
    }
  },
  "packages/client/src/ui/GlowPopover.js": {
    deps: {"../store.js":"packages/client/src/store.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var {
  GLOW_MODES,
  GLOW_MODE_LABELS,
  normalizeGlowStyle,
  normalizeGlowBrightness,
} = require('../store.js');

var GLOW_SHORT_LABELS = Object.freeze({
  off: 'Выкл',
  aurora: 'Свет',
  grid: 'Сетка',
  hybrid: 'Оба',
});

function renderGlowPopover(el, rt, s, glowPopRef) {
  if (!(s.glowPopOpen && (s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.drawerOpen))) return null;
  var mode = normalizeGlowStyle(s.glowStyle);
  var modeIdx = Math.max(0, GLOW_MODES.indexOf(mode));
  var modeFrac = GLOW_MODES.length > 1 ? (modeIdx / (GLOW_MODES.length - 1)) : 0;
  var brightness = normalizeGlowBrightness(s.glowBrightness);
  var pct = Math.round(brightness * 100);

  return el('div', {
    className: 'dvl-speed-pop dvl-glow-pop',
    ref: glowPopRef,
    role: 'dialog',
    'aria-label': 'Настройки подсветки',
  },
    el('div', { className: 'dvl-glow-group' },
      el('div', { className: 'dvl-glow-head' },
        el('span', { className: 'dvl-speed-title' }, 'Режим подсветки'),
        el('span', { className: 'dvl-glow-val' }, GLOW_MODE_LABELS[mode] || mode)
      ),
      el('div', { className: 'dvl-speed-track' },
        el('div', {
          className: 'dvl-speed-fill',
          style: { width: 'calc(7px + (100% - 14px) * ' + modeFrac + ')' },
        }),
        el('div', { className: 'dvl-speed-dots', 'aria-hidden': 'true' },
          GLOW_MODES.map(function (m, idx) {
            return el('span', { key: m, className: 'dvl-speed-dot' + (idx <= modeIdx ? ' dvl-speed-dot-on' : '') });
          })
        ),
        el('div', {
          className: 'dvl-speed-thumb',
          style: { left: 'calc(7px + (100% - 14px) * ' + modeFrac + ')' },
          'aria-hidden': 'true',
        }),
        el('input', {
          type: 'range',
          min: 0,
          max: GLOW_MODES.length - 1,
          step: 1,
          value: modeIdx,
          className: 'dvl-speed-range',
          'aria-label': 'Режим подсветки',
          onChange: function (e) {
            var i = parseInt(e.target && e.target.value, 10);
            if (isFinite(i) && GLOW_MODES[i] !== undefined) rt.glow.setGlowStyle(GLOW_MODES[i], true);
          },
        })
      ),
      el('div', { className: 'dvl-glow-marks' },
        GLOW_MODES.map(function (m) {
          return el('button', {
            key: m,
            type: 'button',
            className: 'dvl-glow-mark' + (m === mode ? ' dvl-glow-mark-on' : ''),
            onClick: function () { rt.glow.setGlowStyle(m, true); },
          }, GLOW_SHORT_LABELS[m] || m);
        })
      )
    ),
    el('div', { className: 'dvl-glow-group' + (mode === 'off' ? ' dvl-glow-group-dim' : '') },
      el('div', { className: 'dvl-glow-head' },
        el('span', { className: 'dvl-speed-title' }, 'Яркость свечения'),
        el('span', { className: 'dvl-speed-val' }, pct + '%')
      ),
      el('div', { className: 'dvl-speed-track' },
        el('div', {
          className: 'dvl-speed-fill',
          style: { width: 'calc(7px + (100% - 14px) * ' + brightness + ')' },
        }),
        el('div', {
          className: 'dvl-speed-thumb',
          style: { left: 'calc(7px + (100% - 14px) * ' + brightness + ')' },
          'aria-hidden': 'true',
        }),
        el('input', {
          type: 'range',
          min: 0,
          max: 100,
          step: 1,
          value: pct,
          className: 'dvl-speed-range',
          'aria-label': 'Яркость свечения',
          onChange: function (e) {
            var v = parseInt(e.target && e.target.value, 10);
            if (isFinite(v)) rt.glow.setGlowBrightness(v / 100);
          },
        })
      )
    )
  );
}

module.exports = { renderGlowPopover: renderGlowPopover };
    }
  },
  "packages/client/src/ui/LiveCallButton.js": {
    deps: {"../store.js":"packages/client/src/store.js","../../../shared/text-utils.js":"packages/shared/text-utils.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { phaseKeyOf } = require('../store.js');
var { resolveUiLocale } = require('../../../shared/text-utils.js');

var STOP_HOLD_MS = 550;
var STOP_MOVE_CANCEL_PX = 10;

function isEnUi(s) {
  if (s && typeof s.uiLocale === 'string' && s.uiLocale.trim()) {
    return resolveUiLocale(s.uiLocale) === 'en';
  }
  var lang = s && s.models && typeof s.models.language === 'string'
    ? s.models.language
    : '';
  return resolveUiLocale(lang) === 'en';
}

function stopTipText(s) {
  return isEnUi(s)
    ? 'Hold Stop to start voice chat'
    : 'Удерживайте «Стоп», чтобы начать голосовой чат';
}

function isSendOrStopButtonLike(node, selfBtn) {
  if (!node || node.tagName !== 'BUTTON' || node === selfBtn) return false;
  if (node.classList && node.classList.contains('dvl-call-btn')) return false;
  if (node.hasAttribute('aria-busy') || node.hasAttribute('data-sending')) return true;
  var al = (node.getAttribute('aria-label') || '').toLowerCase();
  return /отправ|останов|продолж|send|stop|continue/.test(al);
}

function isStopActionButton(node, selfBtn) {
  if (!isSendOrStopButtonLike(node, selfBtn) || node.disabled) return false;
  var al = (node.getAttribute('aria-label') || '').toLowerCase();
  if (/отправ|send|продолж|continue/.test(al)) return false;
  if (/останов|stop|прерва|cancel|abort/.test(al)) return true;
  return !!(node.querySelector && node.querySelector('svg rect'));
}

function shouldShowStopCapsule(hasStopBtn, liveActive, isOriginCard) {
  return !!(hasStopBtn && !(liveActive && isOriginCard));
}

function createLiveCallButton(React, el, icons, rt) {
  return function LiveCallButton(props) {
    var s = rt.useStore();
    var sessionId = props && props.sessionId ? String(props.sessionId) : '';
    var btnRef = React.useRef(null);

    React.useEffect(function () {
      if (sessionId && s.liveActive) rt.session.bindActiveSession(sessionId);
    }, [sessionId, s.liveActive]);

    React.useEffect(function () {
      var btn = btnRef.current;
      if (!btn || typeof MutationObserver !== 'function') return;

      function isSendOrStopButton(node) {
        return isSendOrStopButtonLike(node, btn);
      }
      function findSendBtn(container) {
        if (!container || !container.children) return null;
        for (var i = 0; i < container.children.length; i++) {
          if (isSendOrStopButton(container.children[i])) return container.children[i];
        }
        return null;
      }

      var chain = [];
      var cur = btn.parentElement;
      while (cur && cur.parentElement && chain.length < 6) {
        if (findSendBtn(cur.parentElement)) break;
        chain.push(cur);
        cur = cur.parentElement;
      }
      var std = cur;
      var trailing = std && std.parentElement;
      if (!trailing || !std || !findSendBtn(trailing)) return;

      var card = trailing.parentElement && trailing.parentElement.parentElement;
      if (card) rt.glow.refs.card = card;

      // Long-press on DSH's square Stop button starts/re-joins voice chat without stopping the running task.
      var holdTimer = null;
      var holdBtn = null;
      var holdStartX = 0;
      var holdStartY = 0;
      var holdTriggered = false;
      var suppressClickUntil = 0;
      var stopTipEl = null;
      var stopTipBtn = null;
      var stopAnchorBtn = null;

      function syncStopAnchor(nextStop) {
        if (stopAnchorBtn && stopAnchorBtn !== nextStop && stopAnchorBtn.classList) {
          try { stopAnchorBtn.classList.remove('dvl-stop-anchor'); } catch (_) { /* ignore */ }
        }
        stopAnchorBtn = nextStop || null;
        if (stopAnchorBtn && stopAnchorBtn.classList) {
          try { stopAnchorBtn.classList.add('dvl-stop-anchor'); } catch (_) { /* ignore */ }
        }
      }

      function findStopBtn() {
        for (var fi = 0; fi < trailing.children.length; fi++) {
          if (isStopActionButton(trailing.children[fi], btn)) return trailing.children[fi];
        }
        return null;
      }

      function removeStopTip() {
        if (stopTipEl && stopTipEl.parentNode) {
          try { stopTipEl.parentNode.removeChild(stopTipEl); } catch (_) { /* ignore */ }
        }
        stopTipEl = null;
        stopTipBtn = null;
      }

      function isOverlayBlocking() {
        if (typeof document === 'undefined') return true;
        if (document.hidden) return true;
        try {
          return !!document.querySelector('[data-global-panel="true"], [data-shortcut-modal="settings"], [aria-modal="true"]:not([hidden]), dialog[open]');
        } catch (_) {
          return false;
        }
      }

      function syncStopTip(stopBtn, st) {
        var seen = (st && st.seenHints && typeof st.seenHints === 'object') ? st.seenHints : {};
        var shouldShow = !!(
          stopBtn &&
          st &&
          !st.liveActive &&
          st.phase !== 'connecting' &&
          !st.drawerOpen &&
          !st.glowPopOpen &&
          !st.speedOpen &&
          !seen.stop_long_press &&
          typeof document !== 'undefined' &&
          document.body &&
          !isOverlayBlocking()
        );
        if (!shouldShow) {
          removeStopTip();
          return;
        }
        var rect = stopBtn.getBoundingClientRect ? stopBtn.getBoundingClientRect() : null;
        if (!rect || rect.width <= 0 || rect.height <= 0) {
          removeStopTip();
          return;
        }
        var tipCopy = stopTipText(st);
        if (!stopTipEl) {
          stopTipEl = document.createElement('div');
          stopTipEl.className = 'dvl-onboard-tip dvl-stop-tip';
          stopTipEl.setAttribute('role', 'note');
          var dot = document.createElement('span');
          dot.className = 'dvl-onboard-tip-dot';
          dot.setAttribute('aria-hidden', 'true');
          var txt = document.createTextNode(tipCopy);
          stopTipEl.appendChild(dot);
          stopTipEl.appendChild(txt);
          stopTipEl.addEventListener('click', function (ev) {
            if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
            if (typeof rt.markHintSeen === 'function') rt.markHintSeen('stop_long_press');
            removeStopTip();
          });
          document.body.appendChild(stopTipEl);
        } else if (stopTipEl.lastChild && stopTipEl.lastChild.nodeValue !== tipCopy) {
          stopTipEl.lastChild.nodeValue = tipCopy;
        }
        stopTipBtn = stopBtn;
        var winW = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 1280;
        var left = Math.max(16, Math.min(winW - 12, rect.right));
        var top = Math.max(16, rect.top - 9);
        stopTipEl.style.left = Math.round(left) + 'px';
        stopTipEl.style.top = Math.round(top) + 'px';
      }

      function clearHold() {
        if (holdTimer) {
          try { clearTimeout(holdTimer); } catch (_) { /* ignore */ }
          holdTimer = null;
        }
        if (holdBtn && holdBtn.classList) {
          try { holdBtn.classList.remove('dvl-stop-hold'); } catch (_) { /* ignore */ }
        }
        holdBtn = null;
        holdTriggered = false;
      }

      function matchStopTarget(ev) {
        var target = ev && ev.target;
        if (!target || !trailing.contains(target)) return null;
        var curNode = target;
        while (curNode && curNode !== trailing) {
          if (isStopActionButton(curNode, btn)) return curNode;
          curNode = curNode.parentElement;
        }
        return null;
      }

      function onPointerDown(ev) {
        if (!ev) return;
        if (ev.pointerType === 'mouse' && typeof ev.button === 'number' && ev.button !== 0) return;
        var stNow = rt.store.get();
        if (stNow.liveActive || stNow.phase === 'connecting') return;
        var stopBtn = matchStopTarget(ev);
        if (!stopBtn) return;
        clearHold();
        holdBtn = stopBtn;
        holdStartX = typeof ev.clientX === 'number' ? ev.clientX : 0;
        holdStartY = typeof ev.clientY === 'number' ? ev.clientY : 0;
        holdTriggered = false;
        if (stopBtn.classList) stopBtn.classList.add('dvl-stop-hold');
        holdTimer = setTimeout(function () {
          holdTimer = null;
          if (!holdBtn) return;
          holdTriggered = true;
          suppressClickUntil = Date.now() + 800;
          if (holdBtn.classList) holdBtn.classList.remove('dvl-stop-hold');
          removeStopTip();
          if (typeof rt.markHintSeen === 'function') rt.markHintSeen('stop_long_press');
          if (!rt.store.get().liveActive && rt.store.get().phase !== 'connecting') {
            rt.session.startLive(sessionId);
          }
        }, STOP_HOLD_MS);
      }

      function onPointerMove(ev) {
        if (!holdTimer || !ev) return;
        var dx = (typeof ev.clientX === 'number' ? ev.clientX : holdStartX) - holdStartX;
        var dy = (typeof ev.clientY === 'number' ? ev.clientY : holdStartY) - holdStartY;
        if ((dx * dx + dy * dy) > (STOP_MOVE_CANCEL_PX * STOP_MOVE_CANCEL_PX)) {
          clearHold();
        }
      }

      function onPointerEnd() {
        clearHold();
      }

      function onClickCapture(ev) {
        if (suppressClickUntil && Date.now() < suppressClickUntil && matchStopTarget(ev)) {
          suppressClickUntil = 0;
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
        }
      }

      function onContextMenu(ev) {
        if ((holdBtn || (suppressClickUntil && Date.now() < suppressClickUntil)) && matchStopTarget(ev)) {
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
        }
      }

      function onViewportMove() {
        if (stopTipEl && stopTipBtn) syncStopTip(stopTipBtn, rt.store.get());
      }

      trailing.addEventListener('pointerdown', onPointerDown, true);
      trailing.addEventListener('pointermove', onPointerMove, true);
      trailing.addEventListener('pointerup', onPointerEnd, true);
      trailing.addEventListener('pointercancel', onPointerEnd, true);
      trailing.addEventListener('pointerleave', onPointerEnd, true);
      trailing.addEventListener('click', onClickCapture, true);
      trailing.addEventListener('contextmenu', onContextMenu, true);
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', onViewportMove);
        window.addEventListener('scroll', onViewportMove, true);
      }

      var sync = function () {
        if (!std.hidden) std.style.setProperty('display', 'contents', 'important');
        else std.style.removeProperty('display');
        for (var ci = 0; ci < chain.length; ci++) chain[ci].style.setProperty('display', 'contents', 'important');

        var modelAnchor = chain.length ? chain[chain.length - 1] : btn;
        for (var si = 0; si < std.children.length; si++) {
          if (std.children[si] !== modelAnchor) std.children[si].style.setProperty('order', '1', 'important');
        }

        var hasEnabledAction = false;
        var hasDisabledSend = false;
        var sendNodes = [];
        for (var ti = 0; ti < trailing.children.length; ti++) {
          var tk = trailing.children[ti];
          if (tk === std) continue;
          tk.style.setProperty('order', '5', 'important');
          if (isSendOrStopButton(tk)) {
            sendNodes.push(tk);
            if (!tk.disabled || tk.hasAttribute('data-sending')) hasEnabledAction = true;
            else hasDisabledSend = true;
          }
        }

        var emptyDraft = hasDisabledSend && !hasEnabledAction;
        var st = rt.store.get();
        var stopBtn = findStopBtn();
        var isOriginCard = !st.callSessionId || !sessionId || sessionId === st.callSessionId;
        var showStopCapsule = shouldShowStopCapsule(stopBtn, st.liveActive, isOriginCard);

        btn.style.setProperty('margin-left', '0', 'important');
        if (showStopCapsule) {
          for (var si2 = 0; si2 < sendNodes.length; si2++) sendNodes[si2].style.removeProperty('display');
          syncStopAnchor(stopBtn);
          var stopSize = (stopBtn && stopBtn.offsetHeight > 20 && stopBtn.offsetHeight < 52) ? Math.round(stopBtn.offsetHeight) : 32;
          var halfStop = Math.round(stopSize / 2);
          var gap = 0;
          try {
            if (typeof getComputedStyle === 'function') {
              var cs = getComputedStyle(trailing);
              var g = parseFloat(cs.columnGap || cs.gap || '0');
              if (Number.isFinite(g) && g > 0) gap += g;
              var scs = stopBtn ? getComputedStyle(stopBtn) : null;
              var sml = scs ? parseFloat(scs.marginLeft || '0') : 0;
              if (Number.isFinite(sml) && sml > 0) gap += sml;
            }
          } catch (_) { /* ignore */ }
          btn.style.setProperty('--dvl-stop-size', stopSize + 'px');
          btn.style.setProperty('--dvl-stop-pad', halfStop + 'px');
          btn.style.setProperty('--dvl-stop-gap', gap + 'px');
          btn.style.setProperty('order', '4', 'important');
          btn.style.removeProperty('display');
          if (btn.classList) btn.classList.add('dvl-call-stop-capsule');
        } else {
          syncStopAnchor(null);
          if (btn.classList) btn.classList.remove('dvl-call-stop-capsule');
          btn.style.removeProperty('--dvl-stop-size');
          btn.style.removeProperty('--dvl-stop-pad');
          btn.style.removeProperty('--dvl-stop-gap');
          btn.style.setProperty('order', '99', 'important');
          if (emptyDraft) {
            for (var hi = 0; hi < sendNodes.length; hi++) sendNodes[hi].style.setProperty('display', 'none', 'important');
            if (st.liveActive && isOriginCard) btn.style.setProperty('display', 'none', 'important');
            else btn.style.removeProperty('display');
          } else {
            for (var ri = 0; ri < sendNodes.length; ri++) sendNodes[ri].style.removeProperty('display');
            btn.style.setProperty('display', 'none', 'important');
          }
        }

        if (card) {
          var cardGlowMode = (!st.dockCount || st.glowSuspended) ? 'off' : (st.glowStyle || 'grid');
          var cardHasAurora = cardGlowMode === 'aurora' || cardGlowMode === 'hybrid';
          if (isOriginCard && cardHasAurora && (st.liveActive || st.phase === 'speaking' || st.phase === 'connecting')) {
            card.setAttribute('data-dvl-card-live', phaseKeyOf(st));
            card.setAttribute('data-dvl-glow-mode', cardGlowMode);
          } else {
            card.removeAttribute('data-dvl-card-live');
            card.removeAttribute('data-dvl-glow-mode');
            card.style.removeProperty('--dvl-glow');
            card.style.removeProperty('--dvl-glow-bright');
            card.style.removeProperty('--dvl-flow-rgb');
            card.style.removeProperty('--dvl-card-ox');
            card.style.removeProperty('--dvl-energy');
          }
        }
        syncStopTip(stopBtn, st);
      };

      sync();
      var mo = new MutationObserver(sync);
      mo.observe(trailing, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'data-sending', 'aria-busy', 'aria-label', 'hidden'],
      });
      var unsub = rt.store.subscribe(sync);
      return function () {
        clearHold();
        removeStopTip();
        syncStopAnchor(null);
        if (btn.classList) btn.classList.remove('dvl-call-stop-capsule');
        btn.style.removeProperty('--dvl-stop-size');
        btn.style.removeProperty('--dvl-stop-pad');
        btn.style.removeProperty('--dvl-stop-gap');
        trailing.removeEventListener('pointerdown', onPointerDown, true);
        trailing.removeEventListener('pointermove', onPointerMove, true);
        trailing.removeEventListener('pointerup', onPointerEnd, true);
        trailing.removeEventListener('pointercancel', onPointerEnd, true);
        trailing.removeEventListener('pointerleave', onPointerEnd, true);
        trailing.removeEventListener('click', onClickCapture, true);
        trailing.removeEventListener('contextmenu', onContextMenu, true);
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('resize', onViewportMove);
          window.removeEventListener('scroll', onViewportMove, true);
        }
        unsub();
        mo.disconnect();
        std.style.removeProperty('display');
        for (var ci = 0; ci < chain.length; ci++) chain[ci].style.removeProperty('display');
        btn.style.removeProperty('order');
        btn.style.removeProperty('margin-left');
        btn.style.removeProperty('display');
        for (var si = 0; si < std.children.length; si++) std.children[si].style.removeProperty('order');
        for (var ti = 0; ti < trailing.children.length; ti++) {
          trailing.children[ti].style.removeProperty('order');
          if (isSendOrStopButton(trailing.children[ti])) trailing.children[ti].style.removeProperty('display');
        }
        if (card) {
          card.removeAttribute('data-dvl-card-live');
          card.removeAttribute('data-dvl-glow-mode');
          card.style.removeProperty('--dvl-glow');
          card.style.removeProperty('--dvl-glow-bright');
          card.style.removeProperty('--dvl-energy');
          if (rt.glow.refs.card === card) rt.glow.refs.card = null;
        }
      };
    }, []);

    var pk = phaseKeyOf(s);
    var active = s.liveActive;
    var isOtherChat = active && !!s.callSessionId && !!sessionId && sessionId !== s.callSessionId;
    var connecting = s.phase === 'connecting';
    var en = isEnUi(s);
    var tip = isOtherChat
      ? (en ? 'Live chat active in another chat — return' : 'Идёт лайв-чат в другом чате — вернуться')
      : (active
        ? ((en ? 'End live chat' : 'Завершить лайв-чат') + (s.hotkey ? ' (' + s.hotkey + ')' : ''))
        : ((en ? 'Start live voice chat' : 'Начать голосовой лайв-чат') + (s.hotkey ? ' (' + s.hotkey + ')' : '')));

    var content = connecting
      ? icons.IconSpinner(16)
      : (active && s.userMuted && s.phase !== 'speaking' ? icons.IconMicOff(15) : icons.IconWave(16));

    var cls = 'dvl-call-btn';
    if (connecting) cls += ' dvl-call-connecting';
    else if (active) cls += ' dvl-call-active dvl-call-' + pk;

    return el('button', {
      ref: btnRef,
      type: 'button',
      className: cls,
      title: tip,
      'aria-label': tip,
      'aria-pressed': active ? 'true' : 'false',
      onMouseDown: function (e) { e.preventDefault(); },
      onClick: function () {
        if (isOtherChat) rt.session.returnToCallSession();
        else rt.session.toggleLive(sessionId);
      },
    }, content);
  };
}

module.exports = {
  STOP_HOLD_MS: STOP_HOLD_MS,
  isStopActionButton: isStopActionButton,
  shouldShowStopCapsule: shouldShowStopCapsule,
  createLiveCallButton: createLiveCallButton,
};
    }
  },
  "packages/client/src/ui/LiveVoiceDock.js": {
    deps: {"../store.js":"packages/client/src/store.js","../utils/format.js":"packages/client/src/utils/format.js","../transport/rpc.js":"packages/client/src/transport/rpc.js","./SpokenCaption.js":"packages/client/src/ui/SpokenCaption.js","./TtsSettingsSection.js":"packages/client/src/ui/TtsSettingsSection.js","./SttSettingsSection.js":"packages/client/src/ui/SttSettingsSection.js","./SpeedPopover.js":"packages/client/src/ui/SpeedPopover.js","./GlowPopover.js":"packages/client/src/ui/GlowPopover.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { phaseKeyOf, phaseLabelOf, getActiveHintStep } = require('../store.js');
var { normalizeSpeechRate, formatSpeechRate, formatDuration, formatPendingStatus } = require('../utils/format.js');
var { rpc } = require('../transport/rpc.js');
var { createSpokenCaption } = require('./SpokenCaption.js');
var { renderTtsSettingsSection } = require('./TtsSettingsSection.js');
var { renderSttSettingsSection } = require('./SttSettingsSection.js');
var { renderSpeedPopover } = require('./SpeedPopover.js');
var { renderGlowPopover } = require('./GlowPopover.js');

// Host panels can replace the conversation or cover a still-mounted dock.
function watchDockVisibility(rt, pop, trigger, win, doc) {
  var blurred = !doc.hasFocus();
  function sync() {
    var away = blurred || doc.hidden || !!doc.querySelector(
      '[data-global-panel="true"], [data-shortcut-modal="settings"], [aria-modal="true"]:not([hidden]), dialog[open]'
    );
    if (away) {
      rt.store.set({ glowPopOpen: false, speedOpen: false, glowSuspended: true });
    } else if (rt.store.get().glowSuspended) {
      rt.store.set({ glowSuspended: false });
      rt.glow.refreshGlow();
    }
  }
  function down(ev) {
    if (!rt.store.get().glowPopOpen) return;
    if (pop.current && pop.current.contains(ev.target)) return;
    if (trigger.current && trigger.current.contains(ev.target)) return;
    rt.store.set({ glowPopOpen: false });
  }
  var events = [
    [win, 'blur', function () { blurred = true; sync(); }],
    [win, 'focus', function () { blurred = false; sync(); }],
    [doc, 'visibilitychange', sync],
    [doc, 'pointerdown', down, { capture: true }],
    [doc, 'keydown', function (ev) {
      if (ev.key === 'Escape') rt.store.set({ glowPopOpen: false });
    }, { capture: true }],
  ];
  var observer = new win.MutationObserver(sync);
  observer.observe(doc.body, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['data-global-panel', 'data-shortcut-modal', 'aria-modal', 'hidden', 'open'],
  });
  events.forEach(function (e) { e[0].addEventListener(e[1], e[2], e[3]); });
  sync();
  return function () {
    observer.disconnect();
    events.forEach(function (e) { e[0].removeEventListener(e[1], e[2], e[3]); });
  };
}

function createLiveVoiceDock(React, el, icons, rt) {
  var SpokenCaption = createSpokenCaption(el);

  return function LiveVoiceDock(props) {
    var s = rt.useStore();
    var sessionId = props && props.sessionId ? String(props.sessionId) : '';
    var wrapRef = React.useRef(null);
    var speedPopRef = React.useRef(null);
    var speedBtnRef = React.useRef(null);
    var glowPopRef = React.useRef(null);
    var statusGrpRef = React.useRef(null);
    var prevGlowOpenRef = React.useRef(false);
    var glowOpenedInStepRef = React.useRef(false);
    var activeHint = s.glowSuspended ? null : getActiveHintStep(s);

    React.useEffect(function () {
      var prev = prevGlowOpenRef.current;
      prevGlowOpenRef.current = !!s.glowPopOpen;
      if (activeHint === 'glow') {
        if (s.glowPopOpen) {
          glowOpenedInStepRef.current = true;
        } else if (prev && !s.glowPopOpen && glowOpenedInStepRef.current) {
          glowOpenedInStepRef.current = false;
          if (typeof rt.markHintSeen === 'function') rt.markHintSeen('glow');
        }
      } else {
        glowOpenedInStepRef.current = false;
      }
    }, [s.glowPopOpen, activeHint]);

    React.useEffect(function () {
      if (!s.speedOpen || typeof document === 'undefined') return;
      var onPointerDown = function (ev) {
        var target = ev && ev.target;
        if (speedPopRef.current && speedPopRef.current.contains(target)) return;
        if (speedBtnRef.current && speedBtnRef.current.contains(target)) return;
        rt.store.set({ speedOpen: false });
      };
      var onKeyDown = function (ev) { if (ev && ev.key === 'Escape') rt.store.set({ speedOpen: false }); };
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('keydown', onKeyDown, true);
      return function () {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
      };
    }, [s.speedOpen]);

    var isCallOrigin = !s.liveActive || !s.callSessionId || !sessionId || sessionId === s.callSessionId;

    var visible = isCallOrigin && (s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.drawerOpen || !!s.errorText || !!s.switchStatus);
    React.useEffect(function () {
      if (!visible || typeof document === 'undefined') return;
      var dispose = watchDockVisibility(rt, glowPopRef, statusGrpRef, window, document);
      var resize = null;
      if (wrapRef.current && typeof ResizeObserver === 'function') {
        resize = new ResizeObserver(rt.glow.refreshGlow);
        resize.observe(wrapRef.current);
      }
      return function () {
        if (resize) resize.disconnect();
        dispose();
        rt.store.set({ glowPopOpen: false, speedOpen: false, glowSuspended: false });
      };
    }, [visible, sessionId]);

    React.useEffect(function () {
      if (sessionId) rt.session.bindActiveSession(sessionId);
    }, [sessionId]);

    React.useEffect(function () {
      if (!isCallOrigin) return;
      rt.store.set({ dockCount: rt.store.get().dockCount + 1 });
      return function () { rt.store.set({ dockCount: Math.max(0, rt.store.get().dockCount - 1) }); };
    }, [sessionId, isCallOrigin]);

    React.useEffect(function () {
      if (visible && (s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.phase === 'thinking')) {
        rt.glow.ensureWaveformLoop();
      }
    }, [visible, sessionId, s.liveActive, s.phase]);

    React.useEffect(function () {
      if (s.providers && s.providers.cartesia && s.ttsVoices === null && !s.ttsVoicesLoading && !s.ttsVoicesError) {
        rt.catalog.loadTtsVoices(false);
      }
    }, [s.providers && s.providers.cartesia, s.drawerOpen]);

    React.useEffect(function () {
      if (s.drawerOpen && s.sttStatus === null && !s.sttStatusLoading) {
        rt.catalog.loadSttStatus(false);
      }
    }, [s.drawerOpen]);

    React.useEffect(function () {
      var node = wrapRef.current;
      if (!node || typeof getComputedStyle !== 'function') return;
      var syncGap = function () {
        var prev = node.previousElementSibling;
        if (!prev) { node.style.marginTop = ''; return; }
        var mb = parseFloat(getComputedStyle(prev).marginBottom || '0');
        node.style.marginTop = (isFinite(mb) && mb < 0) ? (-mb + 2) + 'px' : '';
      };
      syncGap();
      var parent = node.parentElement;
      if (!parent || typeof MutationObserver !== 'function') return;
      var mo = new MutationObserver(syncGap);
      mo.observe(parent, { childList: true });
      return function () { mo.disconnect(); };
    }, [sessionId, isCallOrigin]);

    if (!visible) return null;

    var pk = phaseKeyOf(s);
    var label = phaseLabelOf(s);
    var activeTasks = Array.isArray(s.tasks) ? s.tasks.filter(function (t) { return t && t.active === true; }) : [];
    var primaryTask = activeTasks.length === 1 ? activeTasks[0] : null;
    var busyMap = (s.taskActionBusy && typeof s.taskActionBusy === 'object') ? s.taskActionBusy : {};
    var taskStopping = !!(primaryTask && (primaryTask.status === 'stopping' || busyMap[primaryTask.taskId] === true));
    var taskCanStop = !!(primaryTask && !taskStopping && primaryTask.cancelable === true);
    var showSettingsOpenHint = s.liveActive && activeHint === 'settings_open';
    var showSettingsCloseHint = s.liveActive && activeHint === 'settings_close';
    var showSettingsHint = showSettingsOpenHint || showSettingsCloseHint;
    var showGlowHint = s.liveActive && activeHint === 'glow' && !s.glowPopOpen;
    var showHintResetHint = s.liveActive && activeHint === 'hint_reset';

    var captionNode = null;
    if (s.phase === 'speaking') {
      captionNode = el(SpokenCaption, { text: s.speakingText, progress: s.speakProgress });
    } else if (s.phase === 'thinking') {
      var progText = (s.chatProgress && s.chatProgress.text)
        ? s.chatProgress.text
        : ((s.agentProgress && s.agentProgress.text) ? s.agentProgress.text : 'Формулирую ответ…');
      captionNode = el('div', { className: 'dvl-caption dvl-caption-think' },
        s.lastCommitted ? el('span', { className: 'dvl-committed' }, s.lastCommitted) : null,
        el('span', { className: 'dvl-shimmer' }, progText),
        el('button', {
          type: 'button',
          className: 'dvl-text-btn',
          disabled: primaryTask ? !taskCanStop : false,
          title: primaryTask
            ? (taskStopping ? 'Останавливаем…' : (taskCanStop ? 'Остановить текущий шаг задачи' : (primaryTask.cancelReason || 'Безопасная остановка недоступна')))
            : 'Остановить текущий шаг агента',
          onClick: function () {
            if (primaryTask) {
              if (taskCanStop) rt.session.cancelTask(primaryTask.taskId);
            } else {
              rpc('voice.agent.cancel', { id: sessionId || s.activeSessionId });
            }
          },
        }, taskStopping ? 'Останавливаем…' : 'Прервать')
      );
    } else if (s.liveActive && s.pendingTurn && s.pendingTurn.status === 'reconnecting') {
      captionNode = el('div', { className: 'dvl-caption dvl-caption-think' },
        el('span', { className: 'dvl-shimmer' }, 'Короткая заминка — пробую восстановить связь с моделью…')
      );
    } else if (s.liveActive && s.pendingTurn) {
      captionNode = el('div', { className: 'dvl-caption dvl-caption-muted' }, 'Голосовой ввод приостановлен — жду отклика рабочей модели или её смены.');
    } else if (s.liveActive && s.userMuted) {
      captionNode = el('div', { className: 'dvl-caption dvl-caption-muted' }, 'Микрофон на паузе — нажмите на иконку микрофона, чтобы продолжить.');
    } else if (s.phase === 'connecting') {
      captionNode = el('div', { className: 'dvl-caption dvl-caption-muted' }, s.switchStatus ? 'Подключаюсь…' : 'Подключаю Gemini Live и микрофон…');
    } else if (s.liveActive) {
      captionNode = s.partial
        ? el('div', { className: 'dvl-caption dvl-caption-live' }, s.partial, el('span', { className: 'dvl-caret' }))
        : el('div', { className: 'dvl-caption dvl-caption-muted' },
            s.speakingText
              ? s.speakingText
              : [s.lastCommitted ? el('span', { key: 'l', className: 'dvl-last-dim' }, s.lastCommitted + ' · ') : null, 'Говорите — я слушаю…']);
    }

    function accordionHead(title, isOpen, onToggle) {
      return el('button', {
        type: 'button',
        className: 'dvl-acc-head',
        'aria-expanded': isOpen ? 'true' : 'false',
        onClick: onToggle,
      },
        el('span', { className: 'dvl-drawer-label' }, title),
        el('span', { className: 'dvl-acc-spacer' }),
        el('span', { className: 'dvl-acc-toggle', title: isOpen ? 'Свернуть' : 'Развернуть' }, icons.IconChevron(isOpen, 13))
      );
    }

    var drawerNode = s.drawerOpen ? el('div', { className: 'dvl-drawer' },
      el('div', { className: 'dvl-drawer-section' },
        accordionHead('TTS-модель', s.secTtsOpen, function () { rt.store.set({ secTtsOpen: !rt.store.get().secTtsOpen }); }),
        s.secTtsOpen ? renderTtsSettingsSection(el, rt, s) : null
      ),
      el('div', { className: 'dvl-drawer-section dvl-acc-sep' },
        accordionHead('Голосовой ввод (STT)', s.secSttOpen, function () { rt.store.set({ secSttOpen: !rt.store.get().secSttOpen }); }),
        s.secSttOpen ? renderSttSettingsSection(el, rt, s) : null
      )
    ) : null;

    return el('div', {
      className: 'dvl-dock-wrap',
      ref: function (n) { wrapRef.current = n; rt.glow.refs.glowTarget = n; },
      'data-dvl-phase': pk,
      'data-dvl-glow-mode': s.glowStyle || 'grid',
    },
      el('div', { className: 'dvl-dock-ambient', 'aria-hidden': 'true' }),
      renderGlowPopover(el, rt, s, glowPopRef),
      renderSpeedPopover(el, rt, s, speedPopRef),
      el('div', { className: 'dvl-dock-panel' },
        el('div', { className: 'dvl-dock-bg', style: s.glowSuspended ? { visibility: 'hidden' } : undefined, 'aria-hidden': 'true' },
          (s.glowStyle === 'grid' || s.glowStyle === 'hybrid' || !s.glowStyle) ? el('canvas', {
            ref: function (n) { rt.glow.refs.dockDotsCanvas = n; },
            className: 'dvl-dock-dots-canvas',
            'aria-hidden': 'true',
          }) : null,
          (s.glowStyle === 'aurora' || s.glowStyle === 'hybrid') ? el('div', { className: 'dvl-aurora', 'aria-hidden': 'true' }) : null,
          (s.glowStyle === 'aurora' || s.glowStyle === 'hybrid') ? el('div', { className: 'dvl-aurora-2', 'aria-hidden': 'true' }) : null
        ),
        el('div', { className: 'dvl-dock-head' },
          el('span', { className: 'dvl-onboard-anchor' },
            el('div', {
              className: 'dvl-status-group' + (showGlowHint ? ' dvl-onboard-glow' : ''),
              ref: statusGrpRef,
              title: 'Двойной клик — настройки подсветки',
              onDoubleClick: function (e) {
                if (e && typeof e.preventDefault === 'function') e.preventDefault();
                var next = !rt.store.get().glowPopOpen;
                rt.store.set({ glowPopOpen: next, speedOpen: false });
              },
            },
              el('span', { className: 'dvl-dots dvl-dots-' + pk, 'aria-hidden': 'true' },
                el('span', { key: 'a', className: 'dvl-dot-p' }),
                el('span', { key: 'b', className: 'dvl-dot-p' }),
                el('span', { key: 'c', className: 'dvl-dot-p' })
              ),
              el('span', { className: 'dvl-status-label' }, label),
              s.liveActive ? el('span', { className: 'dvl-timer' }, formatDuration(s.callElapsedSec)) : null
            ),
            showGlowHint ? el('span', {
              className: 'dvl-onboard-tip dvl-onboard-tip-left',
              role: 'note',
              onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); if (typeof rt.markHintSeen === 'function') rt.markHintSeen('glow'); },
            }, el('span', { className: 'dvl-onboard-tip-dot', 'aria-hidden': 'true' }), 'Двойной клик — настройка подсветки') : null
          ),
          el('div', { className: 'dvl-spacer', 'aria-hidden': 'true' }),
          el('div', { className: 'dvl-actions' },
            s.liveActive ? el('button', {
              type: 'button',
              className: 'dvl-icon-btn' + ((s.userMuted || !!s.pendingTurn) ? ' dvl-icon-btn-muted' : ''),
              disabled: !!s.pendingTurn,
              title: s.pendingTurn ? 'Голосовой ввод приостановлен до ответа или смены модели' : (s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон'),
              'aria-label': s.pendingTurn ? 'Голосовой ввод приостановлен' : (s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон'),
              onClick: rt.session.toggleUserMute,
            }, (s.userMuted || !!s.pendingTurn) ? icons.IconMicOff(15) : icons.IconMic(15)) : null,
            (s.liveActive || s.phase === 'speaking' || s.drawerOpen) ? el('button', {
              type: 'button',
              className: 'dvl-icon-btn' + (s.speakerMuted ? ' dvl-icon-btn-muted' : ''),
              title: s.speakerMuted ? 'Включить звук ответа' : 'Заглушить звук ответа',
              'aria-label': s.speakerMuted ? 'Включить звук ответа' : 'Заглушить звук ответа',
              'aria-pressed': s.speakerMuted ? 'true' : 'false',
              onClick: rt.session.toggleSpeakerMute,
            }, s.speakerMuted ? icons.IconVolumeOff(15) : icons.IconVolume(15)) : null,
            (s.liveActive || s.phase === 'speaking' || s.drawerOpen) ? el('button', {
              type: 'button',
              ref: speedBtnRef,
              className: 'dvl-icon-btn dvl-speed-btn' + ((s.speedOpen || normalizeSpeechRate(s.speechRate) !== 1) ? ' dvl-icon-btn-active' : ''),
              title: 'Скорость речи: ' + formatSpeechRate(s.speechRate),
              'aria-label': 'Скорость речи ' + formatSpeechRate(s.speechRate),
              'aria-expanded': s.speedOpen ? 'true' : 'false',
              onClick: function () { rt.store.set({ speedOpen: !rt.store.get().speedOpen }); },
            }, icons.IconSpeed(15), icons.IconChevronUp(s.speedOpen, 11)) : null,
            el('span', { className: 'dvl-onboard-anchor' },
              el('button', {
                type: 'button',
                className: 'dvl-icon-btn dvl-settings-btn' + (s.drawerOpen ? ' dvl-icon-btn-active dvl-settings-btn-open' : '') + (showSettingsHint ? ' dvl-onboard-glow' : ''),
                title: s.drawerOpen ? 'Свернуть настройки' : 'Настройки',
                'aria-label': s.drawerOpen ? 'Свернуть настройки' : 'Настройки',
                'aria-expanded': s.drawerOpen ? 'true' : 'false',
                'aria-pressed': s.drawerOpen ? 'true' : 'false',
                onClick: function () {
                  var next = !rt.store.get().drawerOpen;
                  if (typeof rt.markHintSeen === 'function') {
                    if (next) rt.markHintSeen('settings_open');
                    else rt.markHintSeen('settings_close');
                  }
                  rt.store.set({ drawerOpen: next, speedOpen: false });
                  if (next) rt.session.refreshThreads();
                },
              }, icons.IconSettings(15)),
              showSettingsHint ? el('span', {
                className: 'dvl-onboard-tip',
                role: 'note',
                onClick: function (e) {
                  if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
                  if (showSettingsOpenHint) {
                    if (typeof rt.markHintsSeen === 'function') rt.markHintsSeen(['settings_open', 'settings_close']);
                    else if (typeof rt.markHintSeen === 'function') { rt.markHintSeen('settings_open'); rt.markHintSeen('settings_close'); }
                  } else if (typeof rt.markHintSeen === 'function') {
                    rt.markHintSeen('settings_close');
                  }
                },
              }, el('span', { className: 'dvl-onboard-tip-dot', 'aria-hidden': 'true' }), showSettingsCloseHint ? 'Нажмите снова, чтобы закрыть настройки' : 'Голос и модель озвучки') : null
            ),
            s.liveActive ? el('span', { className: 'dvl-vsep', 'aria-hidden': 'true' }) : null,
            s.liveActive ? el('button', {
              type: 'button',
              className: 'dvl-end-pill',
              title: 'Завершить звонок',
              'aria-label': 'Завершить звонок',
              onClick: function () { rt.session.stopLive(); },
            }, icons.IconClose(13), el('span', null, 'Завершить')) : el('button', {
              type: 'button',
              className: 'dvl-icon-btn',
              title: 'Скрыть панель',
              'aria-label': 'Скрыть панель',
              onClick: function () { rt.store.set({ drawerOpen: false, glowPopOpen: false, speedOpen: false, errorText: '' }); },
            }, icons.IconClose(15))
          )
        ),
        captionNode,
        s.pendingTurn ? (s.pendingTurn.status === 'reconnecting'
          ? el('div', { className: 'dvl-pending-bar dvl-pending-reconnecting', role: 'status', 'aria-live': 'polite' },
              el('div', { className: 'dvl-pending-row' },
                el('span', { className: 'dvl-reconnect-spinner', 'aria-hidden': 'true' }),
                el('span', { className: 'dvl-pending-text' }, formatPendingStatus(s.pendingTurn)),
                el('button', {
                  type: 'button',
                  className: 'dvl-icon-btn dvl-icon-btn-sm',
                  title: 'Отменить сохранённое сообщение',
                  'aria-label': 'Отменить сохранённое сообщение',
                  onClick: rt.session.dismissPendingTurn,
                }, icons.IconClose(12))
              ),
              el('div', { className: 'dvl-reconnect-track', 'aria-hidden': 'true' },
                el('div', { className: 'dvl-reconnect-fill' })
              )
            )
          : el('div', { className: 'dvl-pending-bar', role: 'status', 'aria-live': 'polite' },
              el('div', { className: 'dvl-pending-main' },
                el('div', { className: 'dvl-pending-row' },
                  el('span', { className: 'dvl-pending-dot' + (s.pendingTurn.status === 'exhausted' ? ' dvl-pending-dot-paused' : ''), 'aria-hidden': 'true' }),
                  el('span', {
                    className: 'dvl-pending-text',
                    title: s.pendingTurn.lastError || undefined,
                  }, formatPendingStatus(s.pendingTurn))
                ),
                el('div', { className: 'dvl-pending-hint' },
                  s.pendingTurn.status === 'exhausted'
                    ? 'Голосовые команды приостановлены. Выберите другую модель внизу чата или скопируйте текст.'
                    : 'Голосовые команды приостановлены. Проверяю модель в фоне — отвечу сразу или после смены модели внизу чата.'
                )
              ),
              el('div', { className: 'dvl-pending-actions' },
                s.pendingTurn.status !== 'retrying' ? el('button', {
                  type: 'button',
                  className: 'dvl-text-btn',
                  onClick: rt.session.retryPendingTurn,
                }, 'Повторить сейчас') : null,
                s.pendingTurn.text ? el('button', {
                  type: 'button',
                  className: 'dvl-text-btn',
                  title: 'Скопировать текст в буфер обмена',
                  onClick: rt.session.takePendingToCompose,
                }, 'Скопировать') : null,
                el('button', {
                  type: 'button',
                  className: 'dvl-icon-btn dvl-icon-btn-sm',
                  title: 'Отменить сохранённое сообщение',
                  'aria-label': 'Отменить сохранённое сообщение',
                  onClick: rt.session.dismissPendingTurn,
                }, icons.IconClose(12))
              )
            )
        ) : null,
        s.switchStatus && !s.errorText ? el('div', { className: 'dvl-switch-bar', role: 'status', 'aria-live': 'polite' },
          el('span', { className: 'dvl-switch-dot', 'aria-hidden': 'true' }),
          el('span', { className: 'dvl-switch-text' }, s.switchStatus)
        ) : null,
        s.errorText ? el('div', { className: 'dvl-error-bar' },
          el('span', { className: 'dvl-error-text' }, s.errorText),
          !s.liveActive ? el('button', {
            type: 'button',
            className: 'dvl-text-btn',
            onClick: function () { rt.session.startLive(sessionId); },
          }, 'Повторить') : null,
          el('button', {
            type: 'button',
            className: 'dvl-icon-btn dvl-icon-btn-sm',
            title: 'Закрыть',
            onClick: rt.session.dismissError,
          }, icons.IconClose(12))
        ) : null,
        drawerNode,
        el('div', {
          className: 'dvl-hint-reset-corner' + (showHintResetHint ? ' dvl-hint-reset-corner-active' : ''),
          'aria-hidden': showHintResetHint ? undefined : 'true',
          title: 'Двойной клик — включить или выключить подсказки',
          onDoubleClick: function (e) {
            if (e && typeof e.preventDefault === 'function') e.preventDefault();
            var enabled = false;
            if (typeof rt.toggleHints === 'function') enabled = rt.toggleHints();
            else if (typeof rt.resetHints === 'function') { rt.resetHints(); enabled = true; }
            var notice = enabled ? 'Подсказки интерфейса включены снова.' : 'Подсказки интерфейса выключены.';
            rt.store.set({ switchStatus: notice });
            rt.ctx.timeout(function () {
              if (rt.store.get().switchStatus === notice) rt.store.set({ switchStatus: '' });
            }, 2200);
          },
        },
          showHintResetHint ? el('span', {
            className: 'dvl-onboard-tip',
            role: 'note',
            onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); if (typeof rt.markHintSeen === 'function') rt.markHintSeen('hint_reset'); },
          }, el('span', { className: 'dvl-onboard-tip-dot', 'aria-hidden': 'true' }), 'Двойной клик — вкл/выкл подсказки') : null
        )
      )
    );
  };
}

module.exports = { watchDockVisibility: watchDockVisibility, createLiveVoiceDock: createLiveVoiceDock };
    }
  },
  "packages/client/src/ui/SpeedPopover.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../utils/format.js":"packages/client/src/utils/format.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { SPEECH_RATES } = require('../../../shared/defaults.js');
var { speechRateIndex, formatSpeechRate } = require('../utils/format.js');

function renderSpeedPopover(el, rt, s, speedPopRef) {
  if (!(s.speedOpen && (s.liveActive || s.phase === 'speaking' || s.drawerOpen))) return null;
  var speedIdx = speechRateIndex(s.speechRate);
  var speedFrac = SPEECH_RATES.length > 1 ? (speedIdx / (SPEECH_RATES.length - 1)) : 0;
  return el('div', {
    className: 'dvl-speed-pop',
    ref: speedPopRef,
    role: 'dialog',
    'aria-label': 'Скорость речи',
  },
    el('div', { className: 'dvl-speed-title' }, 'Скорость речи'),
    el('div', { className: 'dvl-speed-row' },
      el('div', { className: 'dvl-speed-track' },
        el('div', {
          className: 'dvl-speed-fill',
          style: { width: 'calc(28px + (100% - 28px) * ' + speedFrac + ')' },
        }),
        el('div', { className: 'dvl-speed-dots', 'aria-hidden': 'true' },
          SPEECH_RATES.map(function (r, idx) {
            return el('span', { key: r, className: 'dvl-speed-dot' + (idx <= speedIdx ? ' dvl-speed-dot-on' : '') });
          })
        ),
        el('div', {
          className: 'dvl-speed-thumb',
          style: { left: 'calc(14px + (100% - 28px) * ' + speedFrac + ')' },
          'aria-hidden': 'true',
        }),
        el('input', {
          type: 'range',
          min: 0,
          max: SPEECH_RATES.length - 1,
          step: 1,
          value: speedIdx,
          className: 'dvl-speed-range',
          'aria-label': 'Скорость речи',
          onChange: function (e) {
            var i = parseInt(e.target && e.target.value, 10);
            if (isFinite(i) && SPEECH_RATES[i] !== undefined) rt.session.setSpeechRate(SPEECH_RATES[i]);
          },
        })
      ),
      el('span', { className: 'dvl-speed-val' }, formatSpeechRate(s.speechRate))
    )
  );
}

module.exports = { renderSpeedPopover: renderSpeedPopover };
    }
  },
  "packages/client/src/ui/SpokenCaption.js": {
    deps: {},
    fn: function (module, exports, require, __dirname) {
'use strict';

function createSpokenCaption(el) {
  return function SpokenCaption(props) {
    var text = props.text || '';
    var progress = props.progress || 0;
    if (!text) return el('div', { className: 'dvl-caption dvl-caption-muted' }, 'Воспроизвожу ответ…');
    var words = text.split(/\s+/).filter(Boolean);
    var activeIdx = progress <= 0 ? -1 : Math.min(words.length - 1, Math.floor(progress * words.length));
    return el('div', { className: 'dvl-caption dvl-caption-speak' },
      words.map(function (w, i) {
        var cls = i < activeIdx ? 'dvl-word dvl-word-done' : (i === activeIdx ? 'dvl-word dvl-word-now' : 'dvl-word dvl-word-next');
        return el('span', { key: i, className: cls }, w + (i < words.length - 1 ? ' ' : ''));
      })
    );
  };
}

module.exports = { createSpokenCaption: createSpokenCaption };
    }
  },
  "packages/client/src/ui/SttSettingsSection.js": {
    deps: {"../../../shared/catalog.js":"packages/shared/catalog.js","../transport/rpc.js":"packages/client/src/transport/rpc.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { DEFAULT_GEMINI_STT_MODEL, OPENAI_STT_MODELS, isTinyAsrModel, isOpenAiSttModel, normalizeVadSensitivity, normalizeUtterancePauseMs } = require('../../../shared/catalog.js');
var { rpc } = require('../transport/rpc.js');

function renderSttSettingsSection(el, rt, s) {
  var currentStt = (s.models && s.models.stt) || DEFAULT_GEMINI_STT_MODEL;
  var activeBackend = s.sttBackend;
  var sttInfo = s.sttStatus;
  var fwReady = !!(sttInfo && sttInfo.fasterWhisperInstalled);
  var tinyAsrInfo = (sttInfo && sttInfo.tinyasr) || null;
  var tinyAsrEnRuUk = tinyAsrInfo && tinyAsrInfo.models && tinyAsrInfo.models['en-ru-uk'];
  var tinyAsrReady = !!(tinyAsrEnRuUk && tinyAsrEnRuUk.installed);
  var statusKnown = !!sttInfo;
  var selectedIsTinyAsr = isTinyAsrModel(currentStt);
  var selectedIsOpenAi = isOpenAiSttModel(currentStt);
  var openaiKeyReady = !!(s.providers && s.providers.openai);

  function modelStatus(name) {
    return (sttInfo && sttInfo.models && sttInfo.models[name]) || null;
  }

  function whisperOptionLabel(baseLabel, modelName) {
    if (!statusKnown) return baseLabel;
    if (!fwReady) return baseLabel + ' · не установлено';
    var ms = modelStatus(modelName);
    if (ms && ms.installed) return baseLabel + ' · установлено';
    return baseLabel + ' · не скачано' + (ms && ms.approxSize ? ', ' + ms.approxSize : '');
  }

  function tinyAsrOptionLabel(baseLabel, modelName) {
    if (!statusKnown) return baseLabel;
    var ms = tinyAsrInfo && tinyAsrInfo.models && tinyAsrInfo.models[modelName];
    if (ms && ms.installed) return baseLabel + ' · установлено';
    return baseLabel + ' · не скачано' + (ms && ms.approxSize ? ', ' + ms.approxSize : '');
  }

  var largeMs = modelStatus('large-v3');
  var autoAvailable = !statusKnown || (fwReady && largeMs && largeMs.installed);
  var backendLabel = '';
  if (activeBackend && activeBackend.active === 'whisper') {
    var wName = String(activeBackend.model || 'faster-whisper:large-v3').replace(/^faster-whisper:/i, '');
    backendLabel = 'Активно: Faster-Whisper (' + wName + ')' + (activeBackend.fallback ? ' · автопереключение' : '');
  } else if (activeBackend && activeBackend.active === 'tinyasr') {
    var taName = String(activeBackend.model || 'tinyasr:en-ru-uk').replace(/^tinyasr:/i, '');
    var taLang = activeBackend.language ? ' · ' + String(activeBackend.language).toUpperCase() : '';
    backendLabel = 'Активно: tinyasr (' + taName + taLang + ') · встроенный Silero VAD';
  } else if (activeBackend && activeBackend.active === 'openai') {
    var oaName = String(activeBackend.model || 'openai:gpt-live-transcribe').replace(/^openai:/i, '');
    backendLabel = 'Активно: OpenAI Realtime (' + oaName + ')';
  } else if (activeBackend && activeBackend.active === 'gemini') {
    backendLabel = 'Активно: Gemini Live';
  } else if (currentStt === 'auto') {
    if (statusKnown && !fwReady) backendLabel = 'Авто: сейчас только Gemini (локальный резерв не установлен)';
    else if (statusKnown && largeMs && !largeMs.installed) backendLabel = 'Авто: скачайте Large v3 для локального резерва';
    else backendLabel = 'Режим авто: при сбое Gemini переключится на Faster-Whisper Large v3';
  } else if (selectedIsOpenAi) {
    backendLabel = openaiKeyReady
      ? 'OpenAI Realtime WS (отдельно, без автопереключения)'
      : 'Добавьте OPENAI_API_KEY в ~/.dsh/.credentials.yaml';
  } else if (selectedIsTinyAsr) {
    var taSel = currentStt.slice('tinyasr:'.length);
    var taSelMs = tinyAsrInfo && tinyAsrInfo.models && tinyAsrInfo.models[taSel];
    if (statusKnown && (!taSelMs || !taSelMs.installed)) {
      backendLabel = 'Файлы tinyasr не найдены' + (tinyAsrInfo && tinyAsrInfo.dir ? ' в ' + tinyAsrInfo.dir : '');
    } else {
      backendLabel = 'Локально (WASM' + (tinyAsrInfo && tinyAsrInfo.wasmVariant === 'relaxed' ? ', relaxed SIMD' : '') + ') · встроенный Silero VAD + EOT · 1 язык на сессию';
    }
  } else if (currentStt.indexOf('faster-whisper:') === 0) {
    var selName = currentStt.slice('faster-whisper:'.length);
    var selMs = modelStatus(selName);
    if (statusKnown && !fwReady) backendLabel = 'Локальный Faster-Whisper не установлен';
    else if (statusKnown && selMs && !selMs.installed) backendLabel = 'Модель ' + selName + ' не скачана (' + (selMs.approxSize || '') + ')';
    else if (fwReady) backendLabel = 'Локально · ' + (sttInfo.cudaAvailable ? 'CUDA' : 'CPU') + (selMs && selMs.installed ? ' · установлено' : '');
    else backendLabel = 'Локально на GPU без облачных лимитов';
  }

  var installCmd = (sttInfo && sttInfo.installCommand) || 'pip install faster-whisper';
  var vadEngine = s.vadEngine === 'silero' ? 'silero' : (s.vadEngine === 'off' ? 'off' : 'energy');
  var vadSens = normalizeVadSensitivity(s.vadSensitivity);
  var vadSensPct = Math.round(vadSens * 100);
  var pauseMs = normalizeUtterancePauseMs(s.utterancePauseMs);
  var pauseSecLabel = (pauseMs / 1000).toFixed(1).replace('.', ',') + ' с';
  var sileroVadReady = !(sttInfo && sttInfo.sileroVadInstalled === false);
  var sileroVadInstallCmd = (sttInfo && sttInfo.sileroVadInstallCommand) || 'pip install silero-vad onnxruntime';

  return el('div', { className: 'dvl-acc-body' },
    el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label' }, 'Модель'),
      el('select', {
        className: 'dvl-model-select',
        value: currentStt,
        onChange: function (e) {
          var val = e.target && e.target.value;
          if (!val) return;
          var nextModels = Object.assign({}, rt.store.get().models || {}, { stt: val });
          rt.store.set({ models: nextModels, sttBackend: null });
          rt.catalog.switchVoiceConfig({ sttModel: val }, 'Переключаю распознавание речи…');
        },
      },
        el('option', { value: DEFAULT_GEMINI_STT_MODEL }, 'Gemini Live (облако, по умолчанию)'),
        el('option', { value: 'auto' }, autoAvailable ? 'Авто (Gemini → Faster-Whisper Large v3)' : 'Авто (Gemini, резерв не готов)'),
        el('option', { value: 'faster-whisper:large-v3', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Large v3 (локально, рекомендовано)', 'large-v3')),
        el('option', { value: 'faster-whisper:small', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Small (локально, быстрая)', 'small')),
        el('option', { value: 'faster-whisper:base', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Base (локально, лёгкая)', 'base')),
        el('option', { value: 'faster-whisper:tiny', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Tiny (локально, ультрабыстрая)', 'tiny')),
        el('option', { value: 'tinyasr:en-ru-uk', disabled: statusKnown && !tinyAsrReady }, tinyAsrOptionLabel('tinyasr EN/RU/UK (локально, WASM, ~34 МБ)', 'en-ru-uk')),
        OPENAI_STT_MODELS.map(function (m) {
          return el('option', { key: m.id, value: m.id, disabled: !openaiKeyReady }, openaiKeyReady ? m.label : (m.label + ' · нужен OPENAI_API_KEY'));
        })
      ),
      el('button', {
        type: 'button',
        className: 'dvl-text-btn',
        title: 'Проверить локальные модели',
        style: { padding: '3px 7px', flexShrink: '0' },
        onClick: function () { rt.catalog.loadSttStatus(true); },
      }, s.sttStatusLoading ? '…' : '↻')
    ),
    backendLabel ? el('div', { className: 'dvl-model-meta' }, backendLabel) : null,
    el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label dvl-label-with-help' },
        'VAD',
        el('span', { className: 'dvl-help-wrap', tabIndex: 0, 'aria-label': 'Что такое VAD?' },
          el('sup', { className: 'dvl-help-sup' }, '?'),
          el('span', { className: 'dvl-help-tip', role: 'tooltip' },
            'VAD (детектор голосовой активности) определяет начало и конец речи для локального распознавания и перебивания голосом. «Энергетический» реагирует на громкость — лёгкий, для тихой комнаты. «Silero VAD» точнее отличает голос от шума. «Отключено» полностью выключает локальный VAD и автоперебивание голосом (у Gemini Live остаётся облачное определение пауз).'
          )
        )
      ),
      el('select', {
        className: 'dvl-model-select',
        value: vadEngine,
        onChange: function (e) {
          var raw = e.target && e.target.value;
          var val = raw === 'silero' ? 'silero' : (raw === 'off' ? 'off' : 'energy');
          rt.store.markLocal({ vadEngine: val });
          rt.catalog.switchVoiceConfig({ vadEngine: val }, val === 'off' ? 'Отключаю детектор речи…' : 'Переключаю детектор речи…');
        },
      },
        el('option', { value: 'energy' }, 'Энергетический (RMS, по умолчанию)'),
        el('option', { value: 'silero', disabled: statusKnown && !sileroVadReady }, sileroVadReady ? 'Silero VAD (ONNX, точнее в шуме)' : 'Silero VAD (ONNX) · не установлено'),
        el('option', { value: 'off' }, 'Отключено (без локального VAD)')
      )
    ),
    (vadEngine !== 'off') ? el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label dvl-label-with-help' },
        'Порог',
        el('span', { className: 'dvl-help-wrap', tabIndex: 0, 'aria-label': 'Что такое порог перебивания?' },
          el('sup', { className: 'dvl-help-sup' }, '?'),
          el('span', { className: 'dvl-help-tip', role: 'tooltip' },
            'Чувствительность перебивания голосом (0–100%). Выше — легче перебить модель обычным или тихим голосом (по умолчанию 85%). Ниже — строже защита от эха колонок и фонового шума.'
          )
        )
      ),
      el('input', {
        type: 'range',
        className: 'dvl-sens-range',
        min: 0,
        max: 100,
        step: 5,
        value: vadSensPct,
        'aria-label': 'Чувствительность перебивания голосом',
        onChange: function (e) {
          var raw = e && e.target ? Number(e.target.value) : vadSensPct;
          if (!isFinite(raw)) return;
          var nextVal = normalizeVadSensitivity(raw / 100);
          rt.store.markLocal({ vadSensitivity: nextVal });
          rpc('voice.config.set', { patch: { vadSensitivity: nextVal } });
        },
      }),
      el('span', { className: 'dvl-sens-val' }, vadSensPct + '%')
    ) : null,
    el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label dvl-label-with-help' },
        'Пауза',
        el('span', { className: 'dvl-help-wrap', tabIndex: 0, 'aria-label': 'Что такое пауза перед отправкой?' },
          el('sup', { className: 'dvl-help-sup' }, '?'),
          el('span', { className: 'dvl-help-tip', role: 'tooltip' },
            'Сколько секунд тишины ждать после вашей речи, прежде чем объединить все фрагменты и отправить запрос модели (1,0–5,0 с, по умолчанию 1,8 с). Больше — можно спокойно делать паузы, не боясь обрыва мысли.'
          )
        )
      ),
      el('input', {
        type: 'range',
        className: 'dvl-sens-range',
        min: 1000,
        max: 5000,
        step: 200,
        value: pauseMs,
        'aria-label': 'Пауза тишины перед отправкой запроса',
        onChange: function (e) {
          var raw = e && e.target ? Number(e.target.value) : pauseMs;
          if (!isFinite(raw)) return;
          var nextMs = normalizeUtterancePauseMs(raw);
          rt.store.markLocal({ utterancePauseMs: nextMs });
          rpc('voice.config.set', { patch: { utterancePauseMs: nextMs } });
        },
      }),
      el('span', { className: 'dvl-sens-val' }, pauseSecLabel)
    ),
    (selectedIsTinyAsr) ? el('div', { className: 'dvl-model-meta' },
      'Для tinyasr используется встроенный Silero VAD и определение конца фразы (выбор внешнего VAD ниже влияет только на перебивание и Faster-Whisper).'
    ) : null,
    (vadEngine === 'off') ? el('div', { className: 'dvl-model-meta' },
      'Локальный VAD и автоперебивание голосом отключены.'
    ) : null,
    (vadEngine === 'silero' && statusKnown && !sileroVadReady) ? el('div', { className: 'dvl-model-meta' },
      'Для Silero VAD: ' + sileroVadInstallCmd
    ) : null,
    (statusKnown && !fwReady) ? el('div', { className: 'dvl-model-meta', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
      el('span', null, 'Установка: ' + installCmd),
      el('button', {
        type: 'button',
        className: 'dvl-text-btn',
        onClick: function () {
          if (globalThis.navigator && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(installCmd).then(function () {
              rt.store.set({ sttCopyHint: 'Скопировано' });
              rt.ctx.timeout(function () { rt.store.set({ sttCopyHint: '' }); }, 2000);
            }).catch(function () {});
          }
        },
      }, s.sttCopyHint || 'Скопировать')
    ) : null
  );
}

module.exports = { renderSttSettingsSection: renderSttSettingsSection };
    }
  },
  "packages/client/src/ui/TtsSettingsSection.js": {
    deps: {"../../../shared/catalog.js":"packages/shared/catalog.js","../transport/rpc.js":"packages/client/src/transport/rpc.js","../utils/format.js":"packages/client/src/utils/format.js","../services/catalog.js":"packages/client/src/services/catalog.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var {
  GEMINI_TTS_MODELS,
  CARTESIA_TTS_MODELS,
  EDGE_TTS_MODELS,
  SILERO_TTS_MODELS,
  OPENAI_TTS_MODELS,
  GEMINI_VOICES,
  CARTESIA_FALLBACK_VOICES,
  EDGE_VOICES,
  SILERO_VOICES,
  OPENAI_VOICES,
  normalizeTtsModel,
  isCartesiaModel,
  isEdgeModel,
  isSileroModel,
  isOpenAiTtsModel,
} = require('../../../shared/catalog.js');
var { rpc } = require('../transport/rpc.js');
var { languageLabel, collectAvailableLanguages } = require('../utils/format.js');
var { applyVoiceFilters } = require('../services/catalog.js');

var _cartesiaCache = { src: null, options: [] };
var _langCache = { src: null, langFilter: '', list: [] };
var _filterCache = { pool: null, gender: '', lang: '', useLang: false, ready: false, list: [] };
var _voiceNodeCache = { el: null, list: null, nodes: [] };
var _langNodeCache = { el: null, list: null, nodes: [] };

function getCachedCartesiaOptions(ttsVoices) {
  if (_cartesiaCache.src === ttsVoices) return _cartesiaCache.options;
  var out = buildCartesiaOptions(ttsVoices);
  _cartesiaCache.src = ttsVoices;
  _cartesiaCache.options = out;
  return out;
}

function getCachedLanguages(catalogVoices, languageFilter) {
  if (_langCache.src === catalogVoices && _langCache.langFilter === languageFilter) {
    return _langCache.list;
  }
  var list = collectAvailableLanguages(catalogVoices, languageFilter);
  _langCache.src = catalogVoices;
  _langCache.langFilter = languageFilter;
  _langCache.list = list;
  return list;
}

function getCachedFilteredVoices(allVoices, genderFilter, languageFilter, useLang, ready) {
  if (
    _filterCache.pool === allVoices &&
    _filterCache.gender === genderFilter &&
    _filterCache.lang === languageFilter &&
    _filterCache.useLang === useLang &&
    _filterCache.ready === ready
  ) {
    return _filterCache.list;
  }
  var list = applyVoiceFilters(allVoices, genderFilter, languageFilter, useLang, ready);
  _filterCache.pool = allVoices;
  _filterCache.gender = genderFilter;
  _filterCache.lang = languageFilter;
  _filterCache.useLang = useLang;
  _filterCache.ready = ready;
  _filterCache.list = list;
  return list;
}

function getCachedVoiceOptionNodes(el, filteredVoices) {
  if (_voiceNodeCache.el === el && _voiceNodeCache.list === filteredVoices) {
    return _voiceNodeCache.nodes;
  }
  var nodes = filteredVoices.map(function (v) {
    return el('option', { key: v.value, value: v.value }, v.label);
  });
  _voiceNodeCache.el = el;
  _voiceNodeCache.list = filteredVoices;
  _voiceNodeCache.nodes = nodes;
  return nodes;
}

function getCachedLangOptionNodes(el, langs) {
  if (_langNodeCache.el === el && _langNodeCache.list === langs) {
    return _langNodeCache.nodes;
  }
  var nodes = langs.map(function (code) {
    return el('option', { key: code, value: code }, languageLabel(code));
  });
  _langNodeCache.el = el;
  _langNodeCache.list = langs;
  _langNodeCache.nodes = nodes;
  return nodes;
}

function buildCartesiaOptions(ttsVoices) {
  var out = [];
  if (!Array.isArray(ttsVoices)) return out;
  for (var i = 0; i < ttsVoices.length; i++) {
    var cv = ttsVoices[i];
    if (!cv || typeof cv.id !== 'string' || !cv.id) continue;
    var cl = String(cv.language || '').toLowerCase();
    var cg = cv.gender === 'female' ? 'женский' : (cv.gender === 'male' ? 'мужской' : (cv.gender === 'neutral' ? 'нейтральный' : ''));
    var meta = [];
    if (cl) meta.push(cl.toUpperCase());
    if (cg) meta.push(cg);
    out.push({
      value: cv.id,
      label: ((typeof cv.name === 'string' && cv.name) ? cv.name : cv.id) + (meta.length ? ' (' + meta.join(', ') + ')' : ''),
      gender: cv.gender || '',
      language: cl,
    });
  }
  return out;
}

function renderTtsSettingsSection(el, rt, s) {
  var currentModel = normalizeTtsModel((s.models && s.models.tts) || GEMINI_TTS_MODELS[0].id);
  var isCartesia = isCartesiaModel(currentModel);
  var isOpenAi = isOpenAiTtsModel(currentModel);
  var isEdge = isEdgeModel(currentModel);
  var isSilero = isSileroModel(currentModel);
  var cartesiaCatalogVoices = getCachedCartesiaOptions(s.ttsVoices);
  var voiceCatalogReady = cartesiaCatalogVoices.length > 0;
  var cartesiaVoices = voiceCatalogReady ? cartesiaCatalogVoices : CARTESIA_FALLBACK_VOICES;
  var allVoices = isCartesia ? cartesiaVoices : (isOpenAi ? OPENAI_VOICES : (isSilero ? SILERO_VOICES : (isEdge ? EDGE_VOICES : GEMINI_VOICES)));
  var genderFilter = s.ttsGenderFilter || 'all';
  var languageFilter = (s.models && s.models.language) || 'ru';
  var filteredVoices = getCachedFilteredVoices(allVoices, genderFilter, languageFilter, isCartesia || isEdge, isCartesia ? voiceCatalogReady : true);
  var availableLanguages = getCachedLanguages(cartesiaCatalogVoices, languageFilter);
  var currentVoice = (s.models && s.models.voice) || (allVoices[0] ? allVoices[0].value : 'Aoede');
  var hasCurrent = filteredVoices.some(function (v) { return v.value === currentVoice; });
  var effectiveVoice = hasCurrent ? currentVoice : (filteredVoices[0] ? filteredVoices[0].value : '');
  var ttsBackendLabel = (s.ttsBackend && s.ttsBackend.active)
    ? (s.ttsBackend.active === 'openai' ? 'OpenAI Realtime' : (s.ttsBackend.active === 'silero' ? 'Silero (локально)' : (s.ttsBackend.active === 'edge' ? 'Edge TTS' : (s.ttsBackend.active === 'cartesia' ? 'Cartesia' : 'Gemini'))))
    : '';
  var openaiKeyReady = !!(s.providers && s.providers.openai);
  var edgeInstalled = !(s.sttStatus && s.sttStatus.edgeTtsInstalled === false);
  var sileroInstalled = !(s.sttStatus && s.sttStatus.sileroInstalled === false);
  var sileroInstallCmd = (s.sttStatus && s.sttStatus.sileroInstallCommand) || 'pip install --index-url https://download.pytorch.org/whl/cpu torch omegaconf';

  return el('div', { className: 'dvl-acc-body' },
    el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label' }, 'Модель'),
      el('select', {
        className: 'dvl-model-select',
        value: currentModel,
        onChange: function (e) {
          var val = e.target && e.target.value;
          if (!val) return;
          var nextIsCartesia = isCartesiaModel(val);
          var nextIsOpenAi = isOpenAiTtsModel(val);
          var nextIsEdge = isEdgeModel(val);
          var nextIsSilero = isSileroModel(val);
          var nextPool = nextIsCartesia ? cartesiaVoices : (nextIsOpenAi ? OPENAI_VOICES : (nextIsSilero ? SILERO_VOICES : (nextIsEdge ? EDGE_VOICES : GEMINI_VOICES)));
          var stNow = rt.store.get();
          var g = stNow.ttsGenderFilter || 'all';
          var langNow = (stNow.models && stNow.models.language) || 'ru';
          var nextFiltered = applyVoiceFilters(nextPool, g, langNow, nextIsCartesia || nextIsEdge, nextIsCartesia ? voiceCatalogReady : true);
          if (!nextFiltered.length) nextFiltered = nextPool;
          var nextVoice = (nextFiltered[0] && nextFiltered[0].value) || (nextPool[0] && nextPool[0].value) || 'Aoede';
          var curVoice = (stNow.models && stNow.models.voice) || '';
          var keepVoice = nextPool.some(function (v) { return v.value === curVoice; });
          var patch = { ttsModel: val };
          var nextModels = Object.assign({}, stNow.models || {}, { tts: val });
          if (!keepVoice) { patch.voiceName = nextVoice; nextModels.voice = nextVoice; }
          rt.store.set({ models: nextModels, ttsBackend: null });
          rt.catalog.switchVoiceConfig(patch, 'Переключаю модель…');
          if (nextIsCartesia && !voiceCatalogReady) rt.catalog.loadTtsVoices(false);
        },
      },
        GEMINI_TTS_MODELS.map(function (m) {
          return el('option', { key: m.id, value: m.id }, m.label);
        }).concat(
          (s.providers && s.providers.cartesia)
            ? CARTESIA_TTS_MODELS.map(function (m) { return el('option', { key: m.id, value: m.id }, m.label); })
            : []
        ).concat(
          OPENAI_TTS_MODELS.map(function (m) {
            return el('option', { key: m.id, value: m.id, disabled: !openaiKeyReady }, openaiKeyReady ? m.label : (m.label + ' — нужен OPENAI_API_KEY'));
          })
        ).concat(
          SILERO_TTS_MODELS.map(function (m) {
            return el('option', { key: m.id, value: m.id }, sileroInstalled ? m.label : (m.label + ' — нужен torch'));
          })
        ).concat(
          EDGE_TTS_MODELS.map(function (m) {
            return el('option', { key: m.id, value: m.id }, edgeInstalled ? m.label : (m.label + ' — не установлен'));
          })
        )
      )
    ),
    ttsBackendLabel ? el('div', { className: 'dvl-model-meta' },
      'Активен: ' + ttsBackendLabel + (s.ttsBackend.fallback ? ' (резерв)' : '') + ' · цепочка: ' + (isOpenAi ? 'OpenAI (отдельно, без резерва)' : (isCartesia ? 'Cartesia → Gemini → Edge TTS → Silero' : (isSilero ? 'Silero (локально)' : (isEdge ? 'Edge TTS → Silero' : 'Gemini → Edge TTS → Silero'))))
    ) : null,
    (isOpenAi && !openaiKeyReady) ? el('div', { className: 'dvl-model-meta' },
      'Для OpenAI добавьте OPENAI_API_KEY в ~/.dsh/.credentials.yaml'
    ) : null,
    (isSilero && !sileroInstalled) ? el('div', { className: 'dvl-model-meta' },
      'Для Silero TTS: ' + sileroInstallCmd
    ) : null,
    (isEdge && !edgeInstalled) ? el('div', { className: 'dvl-model-meta' },
      'Для Edge TTS: pip install "edge-tts>=7.3.0"'
    ) : null,
    isCartesia && s.ttsVoicesLoading ? el('div', { className: 'dvl-model-meta' }, 'Загружаю все голоса Cartesia…') : null,
    isCartesia && s.ttsVoicesError ? el('div', { className: 'dvl-model-meta' },
      'Не удалось загрузить голоса: ' + String(s.ttsVoicesError).slice(0, 180) + ' ',
      el('button', {
        type: 'button',
        className: 'dvl-text-btn',
        onClick: function () { rt.catalog.loadTtsVoices(true); },
      }, 'Повторить')
    ) : null,
    isCartesia && voiceCatalogReady ? el('div', { className: 'dvl-model-meta' },
      'Голосов: ' + filteredVoices.length + ' из ' + allVoices.length + ' · ' +
      (languageFilter === 'auto' ? 'все языки' : String(languageFilter).toUpperCase())
    ) : null,
    el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label' }, 'Фильтр'),
      el('div', { style: { display: 'flex', gap: '6px', flex: '1', minWidth: '0' } },
        el('select', {
          className: 'dvl-model-select',
          style: { flex: '1', minWidth: '0' },
          value: genderFilter,
          onChange: function (e) {
            var g = (e.target && e.target.value) || 'all';
            var stNow = rt.store.get();
            var langNow = (stNow.models && stNow.models.language) || 'ru';
            var nextList = applyVoiceFilters(allVoices, g, langNow, isCartesia || isEdge, isCartesia ? voiceCatalogReady : true);
            var cur = (stNow.models && stNow.models.voice) || 'Aoede';
            var keep = nextList.some(function (v) { return v.value === cur; });
            if (!keep && nextList[0]) {
              rt.store.set({
                ttsGenderFilter: g,
                models: Object.assign({}, rt.store.get().models || {}, { voice: nextList[0].value }),
              });
              rt.catalog.switchVoiceConfig({ voiceName: nextList[0].value, ttsGenderFilter: g }, 'Применяю настройки озвучки…');
            } else {
              rt.store.set({ ttsGenderFilter: g });
              rpc('voice.config.set', { patch: { ttsGenderFilter: g } });
            }
          },
        },
          el('option', { value: 'all' }, 'Все'),
          el('option', { value: 'female' }, 'Женский'),
          el('option', { value: 'male' }, 'Мужской')
        ),
        el('select', {
          className: 'dvl-model-select',
          style: { flex: '1', minWidth: '0' },
          value: languageFilter,
          onChange: function (e) {
            var val = e.target && e.target.value;
            if (!val) return;
            var stNow = rt.store.get();
            var nextModels = Object.assign({}, stNow.models || {}, { language: val });
            var patch = { language: val };
            if (isCartesia && voiceCatalogReady) {
              var nextList = applyVoiceFilters(allVoices, stNow.ttsGenderFilter || 'all', val, true, true);
              var cur = nextModels.voice || '';
              if (!nextList.some(function (v) { return v.value === cur; }) && nextList[0]) {
                nextModels.voice = nextList[0].value;
                patch.voiceName = nextList[0].value;
              }
            }
            rt.store.set({ models: nextModels, ttsBackend: null });
            rt.catalog.switchVoiceConfig(patch, 'Применяю настройки озвучки…');
            if (isCartesia && !voiceCatalogReady) rt.catalog.loadTtsVoices(false);
          },
        },
          el('option', { value: 'auto' }, 'Авто (все голоса)'),
          getCachedLangOptionNodes(el, availableLanguages)
        )
      )
    ),
    el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label' }, 'Голос'),
      el('select', {
        className: 'dvl-model-select',
        value: effectiveVoice,
        onChange: function (e) {
          var val = e.target && e.target.value;
          if (!val) return;
          rt.store.set({ models: Object.assign({}, rt.store.get().models || {}, { voice: val }) });
          rt.catalog.switchVoiceConfig({ voiceName: val }, 'Применяю настройки озвучки…');
        },
      },
        filteredVoices.length
          ? getCachedVoiceOptionNodes(el, filteredVoices)
          : el('option', { value: '' }, 'Нет голосов под фильтр')
      ),
      el('button', {
        type: 'button',
        className: 'dvl-text-btn',
        title: 'Проиграть пример голоса',
        style: { padding: '3px 8px', flexShrink: '0' },
        onClick: rt.session.playVoicePreview,
      }, '▶')
    )
  );
}

module.exports = { renderTtsSettingsSection: renderTtsSettingsSection };
    }
  },
  "packages/client/src/ui/VoiceCallCard.js": {
    deps: {"../services/calls.js":"packages/client/src/services/calls.js","../store.js":"packages/client/src/store.js","../transport/rpc.js":"packages/client/src/transport/rpc.js","../utils/format.js":"packages/client/src/utils/format.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { parseCallMarkerArgs } = require('../services/calls.js');
var { getActiveHintStep } = require('../store.js');
var { rpc } = require('../transport/rpc.js');
var { formatCallClock, formatCallDurationLabel, formatCallReasonLabel } = require('../utils/format.js');

function createCallCardComponents(React, el, icons, rt) {
  function VoiceCallCommandCard(props) {
    var s = rt.useStore();
    var node = props && props.node;
    var meta = parseCallMarkerArgs(node && node.args);
    var callId = meta.callId ? String(meta.callId) : '';
    var cardSessionId = (meta.sessionId && String(meta.sessionId)) || (props && props.sessionId ? String(props.sessionId) : '');
    var cached = callId && s.callSummariesById ? s.callSummariesById[callId] : null;
    var fallbackOpenState = React.useState(false);
    var fallbackOpen = fallbackOpenState[0];
    var setFallbackOpen = fallbackOpenState[1];
    var loadedRef = React.useRef('');
    var outcomeText = node && node.outcome && typeof node.outcome.text === 'string' ? node.outcome.text : '';
    var summaryText = (cached && cached.summary) || outcomeText || '';
    var isPending = !summaryText && (!node || node.outcome === null) && (!cached || cached.status === 'pending');
    var count = (cached && cached.count) || meta.count || (cached && Array.isArray(cached.entries) ? cached.entries.length : 0);
    var startedAt = (cached && cached.startedAt) || meta.startedAt || (node && node.time) || 0;
    var endedAt = (cached && cached.endedAt) || meta.endedAt || startedAt;
    var entries = (cached && Array.isArray(cached.entries)) ? cached.entries : [];

    React.useEffect(function () {
      if (!callId || loadedRef.current === callId) return;
      if (cached && cached.status === 'ready') { loadedRef.current = callId; return; }
      if (node && node.outcome && outcomeText && !fallbackOpen) return;
      loadedRef.current = callId;
      rpc('voice.calls.get', { id: callId }).then(function (res) {
        if (res && res.ok && res.call) rt.calls.cacheCallSummary(res.call);
      });
    }, [callId, !!(cached && cached.status === 'ready'), fallbackOpen]);

    var showSummaryHint = !s.liveActive && getActiveHintStep(s) === 'summary' && !!s.lastCallSummary && s.lastCallSummary.id === callId;

    var onOpen = function () {
      if (typeof rt.markHintSeen === 'function') rt.markHintSeen('summary');
      if (rt.calls.openVoiceSummaryInSidebar(cardSessionId, callId)) return;
      setFallbackOpen(!fallbackOpen);
      if (callId && (!cached || !Array.isArray(cached.entries) || !cached.entries.length)) {
        rpc('voice.calls.get', { id: callId }).then(function (res) {
          if (res && res.ok && res.call) rt.calls.cacheCallSummary(res.call);
        });
      }
    };

    var reason = (cached && cached.reason) || meta.reason || '';
    var metaParts = [];
    if (count) metaParts.push(String(count) + ' репл.');
    if (startedAt && endedAt && endedAt >= startedAt) metaParts.push(formatCallDurationLabel(startedAt, endedAt));
    if (endedAt) metaParts.push(formatCallClock(endedAt));
    if (reason === 'idle') metaParts.push(formatCallReasonLabel(reason));

    return el('div', {
      className: 'dvl-chat-call-card dvl-chat-call-clickable',
      'data-dvl-call-id': callId || undefined,
      role: 'button',
      tabIndex: 0,
      onClick: onOpen,
      onKeyDown: function (e) { if (e && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(); } },
    },
      el('div', { className: 'dvl-chat-call-head' },
        el('span', { className: 'dvl-chat-call-icon', 'aria-hidden': 'true' }, icons.IconWave(14)),
        el('span', { className: 'dvl-chat-call-title' }, 'Голосовой звонок'),
        metaParts.length ? el('span', { className: 'dvl-chat-call-meta' }, metaParts.join(' · ')) : null,
        el('span', { className: 'dvl-acc-spacer' }),
        el('span', { className: 'dvl-onboard-anchor' },
          el('button', {
            type: 'button',
            className: 'dvl-text-btn dvl-chat-call-open' + (showSummaryHint ? ' dvl-onboard-glow' : ''),
            onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); onOpen(); },
          }, s.sidebarRightReady ? 'Открыть в боковой панели' : (fallbackOpen ? 'Скрыть текст' : 'Показать текст')),
          showSummaryHint ? el('span', {
            className: 'dvl-onboard-tip',
            role: 'note',
            onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); if (typeof rt.markHintSeen === 'function') rt.markHintSeen('summary'); },
          }, el('span', { className: 'dvl-onboard-tip-dot', 'aria-hidden': 'true' }), 'Здесь итог и транскрипт звонка') : null
        )
      ),
      el('div', { className: 'dvl-chat-call-body' },
        summaryText
          ? summaryText
          : (reason === 'idle'
            ? 'Связь автоматически завершена из-за отсутствия активности.'
            : (isPending ? el('span', { className: 'dvl-shimmer' }, 'Готовлю итог разговора…') : 'Сводка голосового звонка'))
      ),
      (fallbackOpen && entries.length) ? el('div', { className: 'dvl-hist-list dvl-summary-transcript' },
        entries.map(function (e, i) {
          var who = e.role === 'assistant' ? 'ИИ' : (e.kind === 'typed' ? 'Вы (текст)' : 'Вы');
          return el('div', { key: i, className: 'dvl-hist-row dvl-hist-' + (e.role === 'assistant' ? 'tts' : 'transcript') },
            el('span', { className: 'dvl-hist-role' }, (e.timeLabel || formatCallClock(e.ts)) + ' · ' + who),
            el('span', { className: 'dvl-hist-text' }, String(e.text || ''))
          );
        })
      ) : null
    );
  }

  function SessionCallsHeaderButton(props) {
    var s = rt.useStore();
    var sessionId = props && props.sessionId ? String(props.sessionId) : '';
    React.useEffect(function () {
      if (!sessionId) return;
      rt.calls.loadCallsForSession(sessionId);
    }, [sessionId, s.callsVersion]);
    if (!sessionId || !s.sidebarRightReady) return null;
    var calls = (s.callsBySession && Array.isArray(s.callsBySession[sessionId])) ? s.callsBySession[sessionId] : [];
    if (!calls.length) return null;
    return el('button', {
      type: 'button',
      className: 'dvl-header-calls-btn',
      title: 'Открыть сводки звонков этого чата в боковой панели',
      'aria-label': 'Сводки звонков (' + calls.length + ')',
      onClick: function () {
        if (calls.length === 1) rt.calls.openVoiceSummaryInSidebar(sessionId, calls[0].id);
        else rt.calls.openVoiceSummaryInSidebar(sessionId, '');
      },
    }, icons.IconVoiceDoc(14), el('span', null, 'Сводки (' + calls.length + ')'));
  }

  return {
    VoiceCallCommandCard: VoiceCallCommandCard,
    SessionCallsHeaderButton: SessionCallsHeaderButton,
  };
}

module.exports = { createCallCardComponents: createCallCardComponents };
    }
  },
  "packages/client/src/ui/icons.js": {
    deps: {},
    fn: function (module, exports, require, __dirname) {
'use strict';

function createIcons(el) {
  function svg(viewBox, size, kids, extraClass, strokeWidth) {
    var s = size || 16;
    return el('svg', {
      viewBox: viewBox || '0 0 24 24',
      width: s,
      height: s,
      preserveAspectRatio: 'xMidYMid meet',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: strokeWidth || 1.9,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      className: extraClass || undefined,
      style: { width: s + 'px', height: s + 'px', flex: 'none', display: 'block' },
      'aria-hidden': 'true',
    }, kids);
  }

  return {
    IconWave: function (size) {
      return svg('0 0 24 24', size || 16, [
        el('path', { key: '1', d: 'M3 10v4' }),
        el('path', { key: '2', d: 'M7.5 6v12' }),
        el('path', { key: '3', d: 'M12 3v18' }),
        el('path', { key: '4', d: 'M16.5 6v12' }),
        el('path', { key: '5', d: 'M21 10v4' }),
      ], undefined, 2.0);
    },
    IconMic: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: '1', d: 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z' }),
        el('path', { key: '2', d: 'M19 10v2a7 7 0 0 1-14 0v-2' }),
        el('line', { key: '3', x1: 12, y1: 19, x2: 12, y2: 22 }),
      ], undefined, 1.9);
    },
    IconMicOff: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('line', { key: '1', x1: 2, y1: 2, x2: 22, y2: 22 }),
        el('path', { key: '2', d: 'M18.89 13.23A7.12 7.12 0 0 0 19 12v-2' }),
        el('path', { key: '3', d: 'M5 10v2a7 7 0 0 0 12 5' }),
        el('path', { key: '4', d: 'M15 9.34V5a3 3 0 0 0-5.68-1.33' }),
        el('path', { key: '5', d: 'M9 9v3a3 3 0 0 0 5.12 2.12' }),
        el('line', { key: '6', x1: 12, y1: 19, x2: 12, y2: 22 }),
      ], undefined, 1.9);
    },
    IconVolume: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: '1', d: 'M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z' }),
        el('path', { key: '2', d: 'M16 9a5 5 0 0 1 0 6' }),
        el('path', { key: '3', d: 'M19.364 18.364a9 9 0 0 0 0-12.728' }),
      ], undefined, 1.9);
    },
    IconVolumeOff: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: '1', d: 'M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z' }),
        el('line', { key: '2', x1: 22, y1: 9, x2: 16, y2: 15 }),
        el('line', { key: '3', x1: 16, y1: 9, x2: 22, y2: 15 }),
      ], undefined, 1.9);
    },
    IconClose: function (size) {
      return svg('0 0 24 24', size || 14, [
        el('path', { key: '1', d: 'M18 6 6 18' }),
        el('path', { key: '2', d: 'm6 6 12 12' }),
      ], undefined, 2.2);
    },
    IconPencil: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: '1', d: 'M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z' }),
        el('path', { key: '2', d: 'm15 5 4 4' }),
      ], undefined, 1.9);
    },
    IconSendUp: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: '1', d: 'M12 19V5' }),
        el('path', { key: '2', d: 'm6 11 6-6 6 6' }),
      ], undefined, 2.1);
    },
    IconSettings: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: 'p', d: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z' }),
        el('circle', { key: 'c', cx: 12, cy: 12, r: 3 }),
      ], undefined, 1.9);
    },
    IconVoiceDoc: function (props) {
      var size = (props && typeof props.size === 'number') ? props.size : (typeof props === 'number' ? props : 16);
      return svg('0 0 24 24', size, [
        el('path', { key: '1', d: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z' }),
        el('path', { key: '2', d: 'M14 2v4a2 2 0 0 0 2 2h4' }),
        el('path', { key: '3', d: 'M9 13v2.5' }),
        el('path', { key: '4', d: 'M12 11v6' }),
        el('path', { key: '5', d: 'M15 13v2.5' }),
      ], undefined, 1.9);
    },
    IconChevron: function (open, size) {
      return svg('0 0 24 24', size || 13, [
        el('path', { key: '1', d: 'm9 18 6-6-6-6' }),
      ], 'dvl-chev' + (open ? ' dvl-chev-open' : ''), 2.2);
    },
    IconChevronUp: function (open, size) {
      return svg('0 0 24 24', size || 11, [
        el('path', { key: '1', d: open ? 'm6 9 6 6 6-6' : 'm18 15-6-6-6 6' }),
      ], undefined, 2.4);
    },
    IconSpeed: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: '1', d: 'm12 14 4-4' }),
        el('path', { key: '2', d: 'M3.34 19a10 10 0 1 1 17.32 0' }),
      ], undefined, 1.9);
    },
    IconSpinner: function (size) {
      return el('svg', {
        viewBox: '0 0 16 16',
        width: size || 16,
        height: size || 16,
        fill: 'none',
        className: 'dvl-spin',
        style: { width: (size || 16) + 'px', height: (size || 16) + 'px', flex: 'none' },
        'aria-hidden': 'true',
      }, [
        el('circle', { key: 'bg', cx: 8, cy: 8, r: 5.5, fill: 'none', stroke: 'currentColor', strokeOpacity: 0.28, strokeWidth: 1.8 }),
        el('path', { key: 'arc', d: 'M8 2.5a5.5 5.5 0 0 1 5.5 5.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
      ]);
    },
  };
}

module.exports = { createIcons: createIcons };
    }
  },
  "packages/client/src/utils/format.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/catalog.js":"packages/shared/catalog.js","../../../shared/text-utils.js":"packages/shared/text-utils.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { SPEECH_RATES } = require('../../../shared/defaults.js');
var { FALLBACK_LANGUAGES, normalizeSpeechRate } = require('../../../shared/catalog.js');
var { isTransientSttReset } = require('../../../shared/text-utils.js');

var STT_RECONNECT_NOTICE = 'Переподключаю распознавание речи (Gemini Live)…';

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function formatDuration(sec) {
  var s = Math.max(0, Math.floor(sec || 0));
  return pad2(Math.floor(s / 60)) + ':' + pad2(s % 60);
}

function formatCallClock(ts) {
  var d = new Date(ts || Date.now());
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function formatCallDateTime(ts) {
  var d = new Date(ts || Date.now());
  return pad2(d.getDate()) + '.' + pad2(d.getMonth() + 1) + '.' + d.getFullYear() + ', ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function formatCallDurationLabel(startedAt, endedAt) {
  return formatDuration(Math.max(0, Math.round(((endedAt || 0) - (startedAt || 0)) / 1000)));
}

function formatCallReasonLabel(reason) {
  if (reason === 'goodbye') return 'по прощанию';
  if (reason === 'idle') return 'по неактивности';
  if (reason === 'stop') return 'вручную';
  return reason ? String(reason) : 'завершён';
}

function formatSpeechRate(rate) {
  return String(normalizeSpeechRate(rate)) + '×';
}

function speechRateIndex(rate) {
  var r = normalizeSpeechRate(rate);
  var best = 0;
  var bestDiff = Infinity;
  for (var i = 0; i < SPEECH_RATES.length; i++) {
    var diff = Math.abs(SPEECH_RATES[i] - r);
    if (diff < bestDiff) { bestDiff = diff; best = i; }
  }
  return best;
}

function isTransientSttResetMessage(code, rawMessage) {
  return isTransientSttReset(String(code || '') + ' ' + String(rawMessage || ''));
}

function inferVoiceErrorProvider(code, provider, lower) {
  var p = String(provider || '').trim().toLowerCase();
  if (p === 'edge' || p === 'silero' || p === 'cartesia' || p === 'openai' || p === 'gemini') return p;
  if (String(code || '').toLowerCase().indexOf('stt') === 0) return 'stt';
  if (/silero|missing_silero|silero_load_failed/.test(lower)) return 'silero';
  if (/edge[-_ ]?tts|connectionclosedbeforeaudio|no audio chunks|wsserverhandshakeerror/.test(lower)) {
    return 'edge';
  }
  if (/openai/.test(lower)) return 'openai';
  if (/cartesia/.test(lower)) return 'cartesia';
  return 'gemini';
}

function formatVoiceError(code, rawMessage, provider) {
  var msg = String(rawMessage || code || '').trim();
  var lower = (String(code || '') + ' ' + msg).toLowerCase();
  var resolvedProvider = inferVoiceErrorProvider(code, provider, lower);

  if (resolvedProvider === 'silero') {
    if (/missing_silero|no module named ['"]?torch|dependencies missing/.test(lower)) {
      return 'Для Silero TTS установите PyTorch CPU: pip install --index-url https://download.pytorch.org/whl/cpu torch omegaconf';
    }
    if (/silero_load_failed|download/.test(lower)) {
      return 'Не удалось загрузить локальную модель Silero (v4_ru.pt). Проверьте интернет при первом запуске.';
    }
    return msg || 'Ошибка локального Silero TTS';
  }

  if (resolvedProvider === 'edge') {
    if (/missing_edge_tts|edge-tts not installed|no module named ['"]?edge_tts/.test(lower)) {
      return 'Пакет edge-tts не установлен (выполните: pip install "edge-tts>=7.3.0").';
    }
    if (/connectionclosedbeforeaudio|close code 1006|no audio chunks|wsserverhandshakeerror|429|rate.?limit|too many requests|timed out|stalled|econnreset|etimedout/.test(lower)) {
      return 'Сервер Microsoft Edge TTS временно ограничил запросы или оборвал соединение. Повторите попытку или выберите другую TTS-модель в настройках.';
    }
    return msg || 'Ошибка Edge TTS';
  }

  if (/429|resource_exhausted|quota|rate.?limit|too many requests|per.?day|per.?minute|exceeded.*limit/.test(lower)) {
    if (resolvedProvider === 'openai') {
      return 'Достигнут лимит запросов или квоты OpenAI. Подождите немного или смените модель в настройках.';
    }
    if (resolvedProvider === 'cartesia') {
      return 'Достигнут лимит запросов или квоты Cartesia. Подождите немного или смените TTS-модель в настройках.';
    }
    return 'Достигнут лимит запросов или квоты модели Gemini. Подождите немного или смените TTS-модель в настройках.';
  }
  if (/token|credit|balance|billing|insufficient|payment|fund|depleted/.test(lower)) {
    return 'Закончились токены или квота аккаунта модели. Проверьте баланс/тариф API или выберите другую модель.';
  }
  if (/tts_auth|stt_auth|api[ _-]?key|unauthenticated|permission_denied|401|403/.test(lower)) {
    if (resolvedProvider === 'openai') {
      return 'Ошибка доступа к OpenAI API (проверьте OPENAI_API_KEY).';
    }
    return 'Ошибка доступа к API (проверьте GEMINI_API_KEY / GOOGLE_API_KEY / CARTESIA_API_KEY / OPENAI_API_KEY).';
  }
  if (isTransientSttReset(lower)) return STT_RECONNECT_NOTICE;
  return msg || 'Неизвестная ошибка голосового модуля';
}

var langDisplayNames = null;
try {
  if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
    langDisplayNames = new Intl.DisplayNames(['ru'], { type: 'language' });
  }
} catch (e) { langDisplayNames = null; }

function languageLabel(code) {
  var c = String(code || '').trim().toLowerCase();
  if (!c || c === 'auto') return 'Авто (все голоса)';
  var name = '';
  if (langDisplayNames) {
    try { name = langDisplayNames.of(c) || ''; } catch (e) { name = ''; }
  }
  if (name && name.toLowerCase() !== c) {
    return name.charAt(0).toUpperCase() + name.slice(1) + ' (' + c + ')';
  }
  return c.toUpperCase();
}

function collectAvailableLanguages(catalogVoices, currentLang) {
  var seen = {};
  var list = [];
  function add(code) {
    var c = String(code || '').trim().toLowerCase();
    if (!c || c === 'auto' || seen[c]) return;
    seen[c] = true;
    list.push(c);
  }
  add('ru');
  add('en');
  if (Array.isArray(catalogVoices) && catalogVoices.length) {
    for (var i = 0; i < catalogVoices.length; i++) add(catalogVoices[i] && catalogVoices[i].language);
  } else {
    for (var j = 0; j < FALLBACK_LANGUAGES.length; j++) add(FALLBACK_LANGUAGES[j]);
  }
  if (currentLang && currentLang !== 'auto') add(currentLang);
  var pinned = [];
  var rest = [];
  for (var k = 0; k < list.length; k++) {
    if (list[k] === 'ru' || list[k] === 'en') pinned.push(list[k]);
    else rest.push(list[k]);
  }
  rest.sort(function (a, b) {
    var la = languageLabel(a);
    var lb = languageLabel(b);
    if (typeof la.localeCompare === 'function') return la.localeCompare(lb, 'ru');
    return la < lb ? -1 : (la > lb ? 1 : 0);
  });
  return pinned.concat(rest);
}

function formatPendingStatus(pending, nowMs) {
  if (!pending || typeof pending !== 'object') return '';
  var count = typeof pending.count === 'number' && pending.count > 1 ? ' (' + pending.count + ')' : '';
  if (pending.status === 'reconnecting') return 'Переподключаюсь к рабочей модели…';
  if (pending.status === 'retrying') return 'Повторно отправляю сохранённое сообщение' + count + '…';
  if (pending.status === 'exhausted') {
    return pending.kind === 'model_unavailable'
      ? 'Модель чата не выбрана · сообщение сохранено' + count
      : 'Лимит модели исчерпан · сообщение сохранено' + count;
  }
  if (pending.status === 'waiting_passive') {
    var passiveProbe = (typeof pending.failedProbes === 'number' && pending.failedProbes > 0)
      ? ' · проверка #' + pending.failedProbes + ' не пройдена'
      : '';
    return 'Жду ответа модели в фоне' + passiveProbe + ' · сохранено' + count;
  }
  var probeText = (typeof pending.failedProbes === 'number' && pending.failedProbes > 0)
    ? ' · проверка #' + pending.failedProbes + ' не пройдена'
    : ' · жду в фоне';
  var lead = pending.kind === 'timeout'
    ? 'Модель долго отвечает · сохранено' + count
    : (pending.kind === 'model_error'
      ? 'Модель не ответила · сохранено' + count
      : 'Модель на паузе (лимит) · сохранено' + count);
  return lead + probeText;
}

module.exports = {
  STT_RECONNECT_NOTICE: STT_RECONNECT_NOTICE,
  formatDuration: formatDuration,
  formatCallClock: formatCallClock,
  formatCallDateTime: formatCallDateTime,
  formatCallDurationLabel: formatCallDurationLabel,
  formatCallReasonLabel: formatCallReasonLabel,
  normalizeSpeechRate: normalizeSpeechRate,
  formatSpeechRate: formatSpeechRate,
  speechRateIndex: speechRateIndex,
  isTransientSttResetMessage: isTransientSttResetMessage,
  formatVoiceError: formatVoiceError,
  languageLabel: languageLabel,
  collectAvailableLanguages: collectAvailableLanguages,
  formatPendingStatus: formatPendingStatus,
};
    }
  },
  "packages/shared/catalog.js": {
    deps: {},
    fn: function (module, exports, require, __dirname) {
'use strict';

var DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
var DEFAULT_GEMINI_STT_MODEL = 'gemini-transcribe-live-1';
var DEFAULT_GEMINI_VOICE = 'Aoede';
var DEFAULT_CARTESIA_MODEL = 'sonic-3.6';
var DEFAULT_EDGE_TTS_MODEL = 'edge:default';
var DEFAULT_EDGE_VOICE = 'ru-RU-SvetlanaNeural';
var DEFAULT_SILERO_TTS_MODEL = 'silero:v4_ru';
var DEFAULT_SILERO_VOICE = 'xenia';
var DEFAULT_OPENAI_TTS_MODEL = 'gpt-realtime-2.1-mini';
var DEFAULT_OPENAI_STT_MODEL = 'gpt-live-transcribe';
var DEFAULT_OPENAI_VOICE = 'marin';
var DEFAULT_WHISPER_MODEL = 'large-v3';
var DEFAULT_TINYASR_MODEL = 'en-ru-uk';
var DEFAULT_VAD_SENSITIVITY = 0.85;
var DEFAULT_UTTERANCE_PAUSE_MS = 1800;
var CARTESIA_VOICES_VERSION = '2026-08-14';
var CARTESIA_TTS_VERSION = '2024-06-10';
var DEFAULT_SAMPLE_RATE = 24000;

var GEMINI_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'gemini-3.8-flash-lite-tts', label: 'Gemini 3.8 Flash Lite (быстрая)' }),
  Object.freeze({ id: 'gemini-3.8-flash-tts', label: 'Gemini 3.8 Flash (качество)' }),
  Object.freeze({ id: 'gemini-3.1-flash-tts-preview', label: 'Gemini 3.1 Flash Preview' }),
  Object.freeze({ id: 'gemini-2.5-flash-preview-tts', label: 'Gemini 2.5 Flash Preview (ранняя)' }),
  Object.freeze({ id: 'gemini-2.5-pro-preview-tts', label: 'Gemini 2.5 Pro Preview (ранняя)' }),
]);

var CARTESIA_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'cartesia:sonic-3.6', label: 'Cartesia Sonic 3.6 (новая)' }),
  Object.freeze({ id: 'cartesia:sonic-3.5', label: 'Cartesia Sonic 3.5' }),
  Object.freeze({ id: 'cartesia:sonic-3', label: 'Cartesia Sonic 3 (стабильная)' }),
]);

var EDGE_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'edge:default', label: 'Edge TTS (бесплатный, быстрый)' }),
]);

var SILERO_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'silero:v4_ru', label: 'Silero v4 RU (локально, офлайн)' }),
]);

var OPENAI_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'openai:gpt-realtime-2.1-mini', label: 'OpenAI Realtime 2.1 Mini (облако, отдельно)' }),
]);

var OPENAI_STT_MODELS = Object.freeze([
  Object.freeze({ id: 'openai:gpt-live-transcribe', label: 'OpenAI Live Transcribe (облако, Realtime WS)' }),
]);

var OPENAI_VOICES = Object.freeze([
  Object.freeze({ value: 'marin', label: 'Marin (женский, рекомендован)', gender: 'female' }),
  Object.freeze({ value: 'coral', label: 'Coral (женский)', gender: 'female' }),
  Object.freeze({ value: 'sage', label: 'Sage (женский)', gender: 'female' }),
  Object.freeze({ value: 'shimmer', label: 'Shimmer (женский)', gender: 'female' }),
  Object.freeze({ value: 'alloy', label: 'Alloy (нейтральный)', gender: 'female' }),
  Object.freeze({ value: 'cedar', label: 'Cedar (мужской, рекомендован)', gender: 'male' }),
  Object.freeze({ value: 'ash', label: 'Ash (мужской)', gender: 'male' }),
  Object.freeze({ value: 'ballad', label: 'Ballad (мужской)', gender: 'male' }),
  Object.freeze({ value: 'echo', label: 'Echo (мужской)', gender: 'male' }),
  Object.freeze({ value: 'verse', label: 'Verse (мужской)', gender: 'male' }),
]);

var SILERO_VOICES = Object.freeze([
  Object.freeze({ value: 'xenia', label: 'Xenia (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: 'baya', label: 'Baya (RU, женский, быстрая)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: 'kseniya', label: 'Kseniya (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: 'aidar', label: 'Aidar (RU, мужской)', gender: 'male', language: 'ru' }),
  Object.freeze({ value: 'eugene', label: 'Eugene (RU, мужской)', gender: 'male', language: 'ru' }),
]);

var EDGE_VOICES = Object.freeze([
  Object.freeze({ value: 'ru-RU-SvetlanaNeural', label: 'Svetlana (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: 'ru-RU-DmitryNeural', label: 'Dmitry (RU, мужской)', gender: 'male', language: 'ru' }),
  Object.freeze({ value: 'en-US-AriaNeural', label: 'Aria (EN-US, женский)', gender: 'female', language: 'en' }),
  Object.freeze({ value: 'en-US-GuyNeural', label: 'Guy (EN-US, мужской)', gender: 'male', language: 'en' }),
  Object.freeze({ value: 'en-GB-SoniaNeural', label: 'Sonia (EN-GB, женский)', gender: 'female', language: 'en' }),
  Object.freeze({ value: 'en-GB-RyanNeural', label: 'Ryan (EN-GB, мужской)', gender: 'male', language: 'en' }),
  Object.freeze({ value: 'de-DE-KatjaNeural', label: 'Katja (DE, женский)', gender: 'female', language: 'de' }),
  Object.freeze({ value: 'de-DE-ConradNeural', label: 'Conrad (DE, мужской)', gender: 'male', language: 'de' }),
  Object.freeze({ value: 'fr-FR-DeniseNeural', label: 'Denise (FR, женский)', gender: 'female', language: 'fr' }),
  Object.freeze({ value: 'fr-FR-HenriNeural', label: 'Henri (FR, мужской)', gender: 'male', language: 'fr' }),
  Object.freeze({ value: 'es-ES-ElviraNeural', label: 'Elvira (ES, женский)', gender: 'female', language: 'es' }),
  Object.freeze({ value: 'es-ES-AlvaroNeural', label: 'Alvaro (ES, мужской)', gender: 'male', language: 'es' }),
]);

var RETIRED_CARTESIA_MODELS = new Set(['sonic', 'sonic-2', 'sonic-turbo', 'sonic-latest']);

var GEMINI_VOICES = Object.freeze([
  Object.freeze({ value: 'Aoede', label: 'Aoede (женский)', gender: 'female' }),
  Object.freeze({ value: 'Kore', label: 'Kore (женский)', gender: 'female' }),
  Object.freeze({ value: 'Zephyr', label: 'Zephyr (женский)', gender: 'female' }),
  Object.freeze({ value: 'Puck', label: 'Puck (мужской)', gender: 'male' }),
  Object.freeze({ value: 'Charon', label: 'Charon (мужской)', gender: 'male' }),
  Object.freeze({ value: 'Fenrir', label: 'Fenrir (мужской)', gender: 'male' }),
]);

var SUPPORTED_GEMINI_VOICE_NAMES = Object.freeze(['Aoede', 'Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr']);

var GEMINI_VOICE_GENDERS = Object.freeze({
  Kore: 'female',
  Aoede: 'female',
  Zephyr: 'female',
  Puck: 'male',
  Charon: 'male',
  Fenrir: 'male',
});

var CARTESIA_FALLBACK_VOICES = Object.freeze([
  Object.freeze({ value: '7a62541e-5492-410e-95ff-3abd096fce87', label: 'Natalia (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: '25b7aaa6-1670-42dc-b791-419322400803', label: 'Daria (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: '064b17af-d36b-4bfb-b003-be07dba1b649', label: 'Tatiana (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: '1e4176b1-3db9-44d6-a601-4fe68b041942', label: 'Sergei (RU, мужской)', gender: 'male', language: 'ru' }),
  Object.freeze({ value: '069ff31a-5524-4945-a403-f746ee617507', label: 'Alexei (RU, мужской)', gender: 'male', language: 'ru' }),
]);

var FALLBACK_LANGUAGES = Object.freeze([
  'ru', 'en', 'de', 'fr', 'es', 'it', 'pt', 'pl', 'uk', 'tr',
  'ar', 'hi', 'ja', 'ko', 'zh', 'nl', 'sv', 'cs', 'he', 'vi',
  'th', 'id', 'ro', 'hu', 'el', 'da', 'fi', 'no', 'sk', 'bg',
  'hr', 'ms', 'ta', 'bn', 'tl', 'ka', 'kn', 'ml', 'mr', 'pa',
  'gu', 'te', 'ur',
]);

function isCartesiaModel(modelId) {
  return typeof modelId === 'string' && modelId.indexOf('cartesia:') === 0;
}

function isEdgeModel(modelId) {
  return typeof modelId === 'string' && modelId.indexOf('edge:') === 0;
}

function isSileroModel(modelId) {
  return typeof modelId === 'string' && modelId.indexOf('silero:') === 0;
}

function isOpenAiTtsModel(modelId) {
  return typeof modelId === 'string' && modelId.indexOf('openai:') === 0;
}

function parseOpenAiTtsModel(modelId, fallback) {
  var fb = fallback || DEFAULT_OPENAI_TTS_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('openai:') === 0) {
    return s.slice('openai:'.length).trim() || fb;
  }
  return s || fb;
}

function isOpenAiSttModel(modelId) {
  return typeof modelId === 'string' && modelId.trim().toLowerCase().indexOf('openai:') === 0;
}

function parseOpenAiSttModel(modelId, fallback) {
  var fb = fallback || DEFAULT_OPENAI_STT_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('openai:') === 0) {
    return s.slice('openai:'.length).trim() || fb;
  }
  return s || fb;
}

function ttsProviderOf(modelId) {
  if (isCartesiaModel(modelId)) return 'cartesia';
  if (isOpenAiTtsModel(modelId)) return 'openai';
  if (isSileroModel(modelId)) return 'silero';
  if (isEdgeModel(modelId)) return 'edge';
  return 'gemini';
}

function pickFallbackVoice(provider, language, genderFilter) {
  var lang = String(language || 'ru').trim().toLowerCase();
  if (lang.indexOf('-') > 0) lang = lang.split('-')[0];
  var g = (genderFilter === 'female' || genderFilter === 'male') ? genderFilter : '';
  if (provider === 'openai') {
    return g === 'male' ? 'cedar' : DEFAULT_OPENAI_VOICE;
  }
  if (provider === 'gemini') {
    if (g === 'male') return 'Puck';
    return DEFAULT_GEMINI_VOICE;
  }
  if (provider === 'silero') {
    if (g === 'male') return 'aidar';
    return DEFAULT_SILERO_VOICE;
  }
  if (provider === 'edge') {
    var byLang = lang && lang !== 'auto'
      ? EDGE_VOICES.filter(function (v) { return v.language === lang; })
      : EDGE_VOICES;
    var pool = byLang.length ? byLang : EDGE_VOICES;
    if (g) {
      var exact = pool.find(function (v) { return v.gender === g; });
      if (exact) return exact.value;
    }
    return pool[0] ? pool[0].value : DEFAULT_EDGE_VOICE;
  }
  return DEFAULT_GEMINI_VOICE;
}

function normalizeCartesiaModelId(modelId) {
  var raw = typeof modelId === 'string' ? modelId.trim() : '';
  if (!raw || RETIRED_CARTESIA_MODELS.has(raw)) return DEFAULT_CARTESIA_MODEL;
  return raw;
}

function normalizeTtsModel(modelId) {
  if (typeof modelId !== 'string') return DEFAULT_GEMINI_TTS_MODEL;
  var trimmed = modelId.trim();
  if (!trimmed) return DEFAULT_GEMINI_TTS_MODEL;
  if (trimmed.indexOf('cartesia:') === 0) {
    var inner = trimmed.slice('cartesia:'.length);
    return 'cartesia:' + normalizeCartesiaModelId(inner);
  }
  if (trimmed.indexOf('edge:') === 0) {
    return trimmed || DEFAULT_EDGE_TTS_MODEL;
  }
  if (trimmed.indexOf('silero:') === 0) {
    return trimmed || DEFAULT_SILERO_TTS_MODEL;
  }
  if (trimmed.indexOf('openai:') === 0) {
    var innerOa = trimmed.slice('openai:'.length).trim();
    return 'openai:' + (innerOa || DEFAULT_OPENAI_TTS_MODEL);
  }
  return trimmed;
}

function normalizeSpeechRate(raw) {
  var n = typeof raw === 'number' ? raw : parseFloat(raw);
  if (!isFinite(n)) return 1;
  return Math.max(0.5, Math.min(2.5, Math.round(n * 100) / 100));
}

var VOICE_PREVIEW_PHRASES_RU = Object.freeze([
  'Привет! Вот так звучит этот голос в обычном спокойном разговоре.',
  'Доброе утро! За окном прохладно, но день обещает быть солнечным и лёгким.',
  'Знаешь, иногда самое лучшее решение приходит, когда просто сделаешь паузу и выдохнешь.',
  'Проверка дикции и ударений: замки в старинном замке открываются ровно в полночь.',
  'У меня всё готово! Можем прямо сейчас разобраться с задачей или просто поболтать.',
  'Интересно, какую интонацию ты услышишь, когда я задам тебе короткий вопрос?',
  'На улице шёл мягкий вечерний дождь, а в комнате тепло пахло свежим кофе и корицей.',
  'Коротко по делу: три шага, пятнадцать минут, и результат будет аккуратно сохранён.',
  'Ого, вот это неожиданный поворот! Расскажи, пожалуйста, подробнее, что случилось.',
  'Не торопись, я внимательно тебя слушаю и запомню все важные детали.',
  'Лёгкий ветерок шевелил зелёные листья берёзы, и над озером плыло тихое эхо.',
  'Если понадобится помощь с кодом, заметками или планами на неделю — смело зови.',
  'Считаю вместе с тобой: раз, два, три, четыре, пять — слышно ли меня чётко и ровно?',
  'Хорошая новость: всё прошло без ошибок, и теперь можно спокойно двигаться дальше.',
  'Иногда тишина в начале фразы помогает почувствовать тембр, глубину и теплоту голоса.',
  'Надеюсь, тебе приятно меня слушать — давай вместе сделаем этот день продуктивным!',
]);

var VOICE_PREVIEW_PHRASES_EN = Object.freeze([
  'Hello! This is how this voice sounds in a calm, natural conversation.',
  'Good morning! It is cool outside, yet the day promises to be bright and clear.',
  'Sometimes the best idea arrives right after you pause, breathe, and look closer.',
  'Here is a quick question: does this tone feel warm, clear, and easy to follow?',
  'Everything is ready on my end — we can tackle your task or just chat for a minute.',
  'Rain tapped softly against the window while the room smelled faintly of fresh coffee.',
  'Quick summary: three small steps, fifteen minutes, and your work is safely saved.',
  'Oh, that is a surprising twist! Tell me a bit more about how it happened.',
  'Take your time, I am listening closely and will remember the details that matter.',
  'Counting clearly with you: one, two, three, four, five — how does the pacing feel?',
]);

function pickVoicePreviewPhrase(lastIndex, language, randomFn) {
  var lang = String(language || 'ru').trim().toLowerCase();
  var pool = lang.indexOf('en') === 0 ? VOICE_PREVIEW_PHRASES_EN : VOICE_PREVIEW_PHRASES_RU;
  var rng = typeof randomFn === 'function' ? randomFn : Math.random;
  if (!pool.length) return { index: 0, text: '' };
  if (pool.length === 1) return { index: 0, text: pool[0] };
  var idx = Math.floor(rng() * pool.length);
  if (idx < 0) idx = 0;
  if (idx >= pool.length) idx = pool.length - 1;
  if (idx === lastIndex) idx = (idx + 1) % pool.length;
  return { index: idx, text: pool[idx] };
}

function parseWhisperModel(modelId, fallback) {
  var fb = fallback || DEFAULT_WHISPER_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('faster-whisper:') === 0) {
    return s.slice('faster-whisper:'.length).trim() || fb;
  }
  return s && s.toLowerCase() !== 'auto' ? s : fb;
}

function isTinyAsrModel(modelId) {
  return typeof modelId === 'string' && modelId.trim().toLowerCase().indexOf('tinyasr:') === 0;
}

function parseTinyAsrModel(modelId, fallback) {
  var fb = fallback || DEFAULT_TINYASR_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('tinyasr:') === 0) {
    return s.slice('tinyasr:'.length).trim() || fb;
  }
  return s && s.toLowerCase() !== 'auto' ? s : fb;
}

function normalizeVadSensitivity(val) {
  var n = Number(val);
  if (!isFinite(n)) return DEFAULT_VAD_SENSITIVITY;
  return Math.max(0, Math.min(1, Math.round(n * 100) / 100));
}

function normalizeUtterancePauseMs(val) {
  var n = Number(val);
  if (!isFinite(n)) return DEFAULT_UTTERANCE_PAUSE_MS;
  return Math.max(1000, Math.min(5000, Math.round(n / 100) * 100));
}

function computeBargeInThreshold(playEnergy, speakerMuted, vadSensitivity) {
  var s = normalizeVadSensitivity(vadSensitivity);
  var pe = (typeof playEnergy === 'number' && isFinite(playEnergy) && playEnergy > 0) ? playEnergy : 0;
  var strict = 1 - s;
  if (speakerMuted) {
    return 0.012 + strict * 0.028;
  }
  var baseFloor = 0.016 + strict * 0.044;
  var base = 0.012 + strict * 0.036;
  var echoGain = 0.018 + strict * 0.08;
  return Math.max(baseFloor, base + pe * echoGain);
}

module.exports = {
  DEFAULT_GEMINI_TTS_MODEL: DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_STT_MODEL: DEFAULT_GEMINI_STT_MODEL,
  DEFAULT_GEMINI_VOICE: DEFAULT_GEMINI_VOICE,
  DEFAULT_CARTESIA_MODEL: DEFAULT_CARTESIA_MODEL,
  DEFAULT_EDGE_TTS_MODEL: DEFAULT_EDGE_TTS_MODEL,
  DEFAULT_EDGE_VOICE: DEFAULT_EDGE_VOICE,
  DEFAULT_SILERO_TTS_MODEL: DEFAULT_SILERO_TTS_MODEL,
  DEFAULT_SILERO_VOICE: DEFAULT_SILERO_VOICE,
  DEFAULT_OPENAI_TTS_MODEL: DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_STT_MODEL: DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_VOICE: DEFAULT_OPENAI_VOICE,
  DEFAULT_WHISPER_MODEL: DEFAULT_WHISPER_MODEL,
  DEFAULT_TINYASR_MODEL: DEFAULT_TINYASR_MODEL,
  DEFAULT_VAD_SENSITIVITY: DEFAULT_VAD_SENSITIVITY,
  DEFAULT_UTTERANCE_PAUSE_MS: DEFAULT_UTTERANCE_PAUSE_MS,
  CARTESIA_VOICES_VERSION: CARTESIA_VOICES_VERSION,
  CARTESIA_TTS_VERSION: CARTESIA_TTS_VERSION,
  DEFAULT_SAMPLE_RATE: DEFAULT_SAMPLE_RATE,
  GEMINI_TTS_MODELS: GEMINI_TTS_MODELS,
  CARTESIA_TTS_MODELS: CARTESIA_TTS_MODELS,
  EDGE_TTS_MODELS: EDGE_TTS_MODELS,
  EDGE_VOICES: EDGE_VOICES,
  SILERO_TTS_MODELS: SILERO_TTS_MODELS,
  OPENAI_TTS_MODELS: OPENAI_TTS_MODELS,
  OPENAI_STT_MODELS: OPENAI_STT_MODELS,
  OPENAI_VOICES: OPENAI_VOICES,
  SILERO_VOICES: SILERO_VOICES,
  RETIRED_CARTESIA_MODELS: RETIRED_CARTESIA_MODELS,
  GEMINI_VOICES: GEMINI_VOICES,
  SUPPORTED_GEMINI_VOICE_NAMES: SUPPORTED_GEMINI_VOICE_NAMES,
  GEMINI_VOICE_GENDERS: GEMINI_VOICE_GENDERS,
  VOICE_PREVIEW_PHRASES_RU: VOICE_PREVIEW_PHRASES_RU,
  VOICE_PREVIEW_PHRASES_EN: VOICE_PREVIEW_PHRASES_EN,
  pickVoicePreviewPhrase: pickVoicePreviewPhrase,
  CARTESIA_FALLBACK_VOICES: CARTESIA_FALLBACK_VOICES,
  FALLBACK_LANGUAGES: FALLBACK_LANGUAGES,
  isCartesiaModel: isCartesiaModel,
  isEdgeModel: isEdgeModel,
  isSileroModel: isSileroModel,
  isOpenAiTtsModel: isOpenAiTtsModel,
  parseOpenAiTtsModel: parseOpenAiTtsModel,
  isOpenAiSttModel: isOpenAiSttModel,
  parseOpenAiSttModel: parseOpenAiSttModel,
  ttsProviderOf: ttsProviderOf,
  pickFallbackVoice: pickFallbackVoice,
  normalizeCartesiaModelId: normalizeCartesiaModelId,
  normalizeTtsModel: normalizeTtsModel,
  normalizeSpeechRate: normalizeSpeechRate,
  parseWhisperModel: parseWhisperModel,
  isTinyAsrModel: isTinyAsrModel,
  parseTinyAsrModel: parseTinyAsrModel,
  normalizeVadSensitivity: normalizeVadSensitivity,
  normalizeUtterancePauseMs: normalizeUtterancePauseMs,
  computeBargeInThreshold: computeBargeInThreshold,
};
    }
  },
  "packages/shared/defaults.js": {
    deps: {},
    fn: function (module, exports, require, __dirname) {
'use strict';

var PLUGIN_ID = 'dsh-voice-live';
var SETTINGS_FILE_NAME = 'voice-live-settings.json';
var LEGACY_SETTINGS_FILE_NAME = 'voice-mode-settings.json';
var CALLS_DIR_NAME = 'voice-calls';
var CALL_COMMAND_NAME = 'voice-call';
var SIDEBAR_TAB_ID = PLUGIN_ID + '/call-summary';
var SIDEBAR_TAB_KIND = 'voice-call-summary';
var SIDEBAR_CONTENT_PREFIX = 'sidebar://' + SIDEBAR_TAB_KIND + '/content/';

var SPEECH_RATES = Object.freeze([0.75, 1, 1.25, 1.5, 1.75, 2]);

var TIMING = Object.freeze({
  TOKEN_TTL_MS: 60000,
  COALESCE_WINDOW_MS: 1500,
  UTTERANCE_COMMIT_DELAY_MS: 1800,
  UTTERANCE_MAX_HOLD_MS: 60000,
  SPEAK_CAP: 3,
  QUEUE_ABS_CAP: 20,
  THROTTLE_MS: 8000,
  CAPTIONS_MAX: 50,
  ROUTER_TIMEOUT_MS: 8000,
  VOICE_CHAT_TIMEOUT_MS: 12000,
  VOICE_CHAT_OUTPUT_TOKENS: 360,
  VOICE_CHAT_HISTORY_TURNS: 8,
  VOICE_CHAT_MAX_INPUT_CHARS: 4000,
  MODEL_RECONNECT_GRACE_MS: 5000,
  MODEL_RECONNECT_RETRY_MS: 2000,
  MODEL_RETRY_BACKOFF_MS: Object.freeze([15000, 30000, 60000, 120000]),
  MODEL_RETRY_MAX_ATTEMPTS: 3,
  MODEL_RETRY_PASSIVE_INTERVAL_MS: 120000,
  MODEL_RETRY_PASSIVE_MAX_MS: 30 * 60 * 1000,
  MODEL_RETRY_MAX_DELAY_MS: 120000,
  CARTESIA_VOICES_TTL_MS: 5 * 60 * 1000,
  STT_STATUS_TTL_MS: 60 * 1000,
  HELPER_READY_TIMEOUT_MS: 5000,
  REPLY_WATCH_MAX_MS: 20 * 60 * 1000,
  REPLY_MAX_CHARS: 1100,
  CALL_SUMMARY_TIMEOUT_MS: 15000,
  IDLE_WARN_MS: 10 * 60 * 1000,
  IDLE_DROP_MS: 2 * 60 * 1000,
  BARGE_IN_GRACE_MS: 350,
  BARGE_IN_HOLD_MS: 128,
  BARGE_IN_PREROLL_MAX: 12,
  BARGE_IN_VERIFY_MS: 2600,
});

var WHISPER_MODEL_SIZES = Object.freeze({
  'large-v3': '~3 ГБ',
  small: '~460 МБ',
  base: '~145 МБ',
  tiny: '~75 МБ',
});

var TINYASR_MODEL_SIZES = Object.freeze({
  'en-ru-uk': '~34 МБ',
});

var VOICE_DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'ptt',
  voiceName: 'Aoede',
  ttsModel: 'gemini-3.8-flash-lite-tts',
  language: 'ru',
  ttsGenderFilter: 'all',
  speakerMuted: false,
  speechRate: 1,
  sttModel: 'gemini-transcribe-live-1',
  sttLanguage: undefined,
  vadSensitivity: 0.85,
  utterancePauseMs: 1800,
  vadEngine: 'energy',
  bargeInEnabled: true,
  dailyCreditCap: undefined,
  autoSpeakReports: false,
  fastChat: true,
  hotkey: '',
});

var VOICE_TYPES = Object.freeze({
  enabled: { type: 'boolean', description: 'Master switch for the voice layer' },
  mode: { type: 'string', description: 'push-to-talk or always-on (v1: ptt)' },
  voiceName: { type: 'string', description: 'TTS voice name or provider voice ID' },
  ttsModel: { type: 'string', description: 'TTS model: Gemini model id or cartesia:<callable model>' },
  language: { type: 'string', description: 'TTS language code (e.g. ru, en, de, fr, ...) or auto' },
  ttsGenderFilter: { type: 'string', description: 'Voice picker gender filter and grammatical gender: all, female or male' },
  speakerMuted: { type: 'boolean', description: 'Mute TTS speaker playback in client dock' },
  speechRate: { type: 'number', description: 'TTS playback speed multiplier (0.5..2.5, default 1)' },
  sttModel: { type: 'string', description: 'STT model: gemini-transcribe-live-1, auto, faster-whisper:<size>, or tinyasr:<model>' },
  sttLanguage: { type: 'string', description: 'Optional STT language hint' },
  vadSensitivity: { type: 'number', description: 'Voice activity detection sensitivity 0..1' },
  utterancePauseMs: { type: 'number', description: 'Silence wait (ms) after user speech before sending the combined utterance (1000..5000)' },
  vadEngine: { type: 'string', description: 'VAD engine for local STT and client barge-in: off, energy or silero' },
  bargeInEnabled: { type: 'boolean', description: 'Interrupt TTS playback automatically when the user starts speaking' },
  dailyCreditCap: { type: 'number', description: 'Optional daily credit cap in credits' },
  autoSpeakReports: { type: 'boolean', description: 'Speak thread/goal status announcements' },
  fastChat: { type: 'boolean', description: 'Live voice uses a fast conversational model call; explicit work is delegated to the agent' },
  hotkey: { type: 'string', description: 'Global push-to-talk / live-call hotkey' },
});

var ENV_KEYS = Object.freeze({
  SETTINGS_PATH: 'DSH_VOICE_LIVE_SETTINGS_PATH',
  LEGACY_SETTINGS_PATH: 'DSH_VOICE_SETTINGS_PATH',
  CALLS_DIR: 'DSH_VOICE_LIVE_CALLS_DIR',
  LEGACY_CALLS_DIR: 'DSH_VOICE_CALLS_DIR',
  VOICE_NAME: 'DSH_VOICE_LIVE_VOICE_NAME',
  LEGACY_VOICE_NAME: 'GEMINI_VOICE_NAME',
  TTS_MODEL: 'DSH_VOICE_LIVE_TTS_MODEL',
  LEGACY_TTS_MODEL: 'GEMINI_TTS_MODEL',
  STT_MODEL: 'DSH_VOICE_LIVE_STT_MODEL',
  LEGACY_STT_MODEL: 'GEMINI_STT_MODEL',
  TTS_LANGUAGE: 'DSH_VOICE_LIVE_TTS_LANGUAGE',
  LEGACY_TTS_LANGUAGE: 'GEMINI_TTS_LANGUAGE',
  TTS_GENDER_FILTER: 'DSH_VOICE_LIVE_TTS_GENDER_FILTER',
  TTS_FALLBACK: 'DSH_VOICE_LIVE_TTS_FALLBACK',
  WHISPER_MODEL: 'DSH_WHISPER_MODEL',
  WHISPER_PYTHON: 'DSH_WHISPER_PYTHON',
  TINYASR_DIR: 'DSH_TINYASR_DIR',
  VAD_ENGINE: 'DSH_VOICE_LIVE_VAD_ENGINE',
});

module.exports = {
  PLUGIN_ID: PLUGIN_ID,
  SETTINGS_FILE_NAME: SETTINGS_FILE_NAME,
  LEGACY_SETTINGS_FILE_NAME: LEGACY_SETTINGS_FILE_NAME,
  CALLS_DIR_NAME: CALLS_DIR_NAME,
  CALL_COMMAND_NAME: CALL_COMMAND_NAME,
  SIDEBAR_TAB_ID: SIDEBAR_TAB_ID,
  SIDEBAR_TAB_KIND: SIDEBAR_TAB_KIND,
  SIDEBAR_CONTENT_PREFIX: SIDEBAR_CONTENT_PREFIX,
  SPEECH_RATES: SPEECH_RATES,
  TIMING: TIMING,
  WHISPER_MODEL_SIZES: WHISPER_MODEL_SIZES,
  TINYASR_MODEL_SIZES: TINYASR_MODEL_SIZES,
  VOICE_DEFAULTS: VOICE_DEFAULTS,
  VOICE_TYPES: VOICE_TYPES,
  ENV_KEYS: ENV_KEYS,
};
    }
  },
  "packages/shared/protocol.js": {
    deps: {},
    fn: function (module, exports, require, __dirname) {
'use strict';

var TUNNEL_MAGIC = 0x0D510001;
var CONN_IDX = 1;
var CONN_NAME = 'c1';

var RPC_BASE = '/__dsh-voice-live/rpc';
var WS_PATH = '/__dsh-voice-live/ws';
var LEGACY_WS_PATH = '/__dsh-voice/ws';

var REF_KEY_PRIMARY = 'GEMINI_API_KEY';
var REF_KEY_FALLBACK = 'GOOGLE_API_KEY';
var REF_KEY_CARTESIA = 'CARTESIA_API_KEY';
var REF_KEY_OPENAI = 'OPENAI_API_KEY';

var ROUTER_REASONING_EFFORT = 'low';
var VOICE_AGENT_REASONING_EFFORT = 'low';

var VERBS = Object.freeze([
  'create_thread',
  'message_thread',
  'status',
  'interrupt',
  'summarize',
  'speak_only',
  'route_current',
]);

var FSM_LEGAL = Object.freeze({
  disconnected: ['ready', 'disconnected'],
  ready: ['listening', 'speaking', 'disconnected'],
  listening: ['thinking', 'disconnected', 'ready', 'speaking'],
  thinking: ['speaking', 'listening', 'disconnected', 'ready'],
  speaking: ['ready', 'listening', 'disconnected', 'thinking'],
});

module.exports = {
  TUNNEL_MAGIC: TUNNEL_MAGIC,
  CONN_IDX: CONN_IDX,
  CONN_NAME: CONN_NAME,
  RPC_BASE: RPC_BASE,
  WS_PATH: WS_PATH,
  LEGACY_WS_PATH: LEGACY_WS_PATH,
  REF_KEY_PRIMARY: REF_KEY_PRIMARY,
  REF_KEY_FALLBACK: REF_KEY_FALLBACK,
  REF_KEY_CARTESIA: REF_KEY_CARTESIA,
  REF_KEY_OPENAI: REF_KEY_OPENAI,
  ROUTER_REASONING_EFFORT: ROUTER_REASONING_EFFORT,
  VOICE_AGENT_REASONING_EFFORT: VOICE_AGENT_REASONING_EFFORT,
  VERBS: VERBS,
  FSM_LEGAL: FSM_LEGAL,
};
    }
  },
  "packages/shared/text-utils.js": {
    deps: {"./catalog.js":"packages/shared/catalog.js","./defaults.js":"packages/shared/defaults.js","./protocol.js":"packages/shared/protocol.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { GEMINI_VOICE_GENDERS } = require('./catalog.js');
var { TIMING } = require('./defaults.js');
var { VERBS } = require('./protocol.js');

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function resolveUiLocale(raw) {
  var s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s && s.split(/[-_]/)[0] === 'ru') return 'ru';
  return 'en';
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function clampInt(v, lo, hi, fallback) {
  if (typeof v !== 'number' || !isFinite(v)) return fallback === undefined ? lo : fallback;
  var n = Math.floor(v);
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}

var COMMIT_HASH_RE = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*[0-9])[0-9a-f]+\b/i;
var TECH_NOISE_RE = /(?:[A-Za-z]:\\|\/[\w.-]+\/|\b[\w-]+\.(?:js|cjs|mjs|ts|tsx|jsx|json|md|yml|yaml|ps1|py|css|html|log)\b|\b[A-Za-z_][A-Za-z0-9_]*\(\)|```|^\s*[-*+]\s+|^\s*\d+\.\s+)/m;
var SESSION_CONTEXT_QUESTION_RE = /(?:на\s+ч[её]м\s+(?:мы\s+)?остановил|где\s+(?:мы\s+)?остановил|что\s+(?:мы\s+)?делал|какая\s+(?:была\s+)?(?:последн[а-яё]*\s+)?задач|продолжим|продолжить|напомни.*(?:задач|делал|говор|останов)|о\s+ч[её]м\s+(?:мы\s+)?говор|предыдущ[а-яё]*\s+(?:задач|переписк|разговор|сообщен)|такую\s+же(?:\s+задач)?|аналогичн[а-яё]*(?:\s+задач)?|как\s+в\s+прошл[а-яё]*\s+раз|повтори(?:\s+[а-яё]+){0,2}\s+задач|то\s+же\s+самое|истори[юяей]\s+(?:чата|разговора|переписки)|what\s+were\s+we\s+doing|where\s+did\s+we\s+leave\s+off|last\s+task|previous\s+(?:task|chat|conversation)|(?:repeat|same)(?:\s+the)?\s+task|like\s+last\s+time|continue\s+where)/i;
var STT_RESET_RE = /the operation was aborted|\b1008\b|\b1011\b|high demand|overloaded|service unavailable|try again later/i;

function isTransientSttReset(text) {
  return STT_RESET_RE.test(String(text || ''));
}

function isSessionContextQuestion(text) {
  return isNonEmptyString(text) && SESSION_CONTEXT_QUESTION_RE.test(String(text));
}

function sanitizeSpeech(text, maxChars) {
  if (!isNonEmptyString(text)) return '';
  var limit = typeof maxChars === 'number' && maxChars > 0 ? maxChars : TIMING.REPLY_MAX_CHARS;
  var t = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~>|#]/g, ' ')
    .replace(/^\s*[-+]\s+/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > limit) t = t.slice(0, limit) + ' …';
  return t;
}

function needsSpeechSummary(rawText) {
  if (!isNonEmptyString(rawText)) return false;
  var s = String(rawText).trim();
  if (s.length > 220) return true;
  if (COMMIT_HASH_RE.test(s)) return true;
  if (TECH_NOISE_RE.test(s)) return true;
  return false;
}

function compactSpeechFallback(rawText) {
  if (!isNonEmptyString(rawText)) return '';
  var t = String(rawText)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[A-Za-z]:\\[^\s,;)]+/g, ' ')
    .replace(/(?:\/[\w.-]+){2,}/g, ' ')
    .replace(/\b[\w-]+\.(?:js|cjs|mjs|ts|tsx|jsx|json|md|yml|yaml|ps1|py|css|html|log)\b/gi, ' ')
    .replace(new RegExp(COMMIT_HASH_RE.source, 'gi'), ' ')
    .replace(/\b[A-Za-z_][A-Za-z0-9_]*\(\)/g, ' ')
    .replace(/[*_~>|#]/g, ' ')
    .replace(/^\s*[-+*]\s+/gm, ' ')
    .replace(/\s*,\s*(?:,\s*)+/g, ', ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/[,—–:-]\s*([.!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.:;—–-]+|[\s,:;—–-]+$/g, '')
    .trim();
  if (!t) return 'Готово, задача выполнена.';
  var sentences = t.split(/(?<=[.!?])\s+/).filter(Boolean);
  var picked = '';
  for (var i = 0; i < sentences.length && i < 2; i++) {
    var next = (picked ? (picked + ' ') : '') + sentences[i].trim();
    if (picked && next.length > 260) break;
    picked = next;
  }
  if (picked.length > 260) {
    var cut = picked.slice(0, 260);
    var sp = cut.lastIndexOf(' ');
    picked = (sp > 120 ? cut.slice(0, sp) : cut).trim() + '…';
  }
  return picked || 'Готово, задача выполнена.';
}

function isGoodbyePhrase(transcript) {
  if (!isNonEmptyString(transcript)) return false;
  var t = transcript.trim().toLowerCase().replace(/^["'«»„“]+|["'«»„“]+$/g, '').replace(/[.!?,…;:—–-]+$/g, '').trim();
  t = t.replace(/^(?:(?:ну|ладно|окей|ок|хорошо|вс[её]|давай|так|понятно|ясно|отлично|супер|спасибо(?:\s+большое)?|большое\s+спасибо|благодарю|извини|прости|ok|okay|alright|well|thanks|thank\s+you)[,.\s]+)+/i, '').trim();
  t = t.replace(/(?:[,.\s]+(?:спасибо(?:\s+большое)?|большое\s+спасибо|благодарю|пока[\s-]+пока|пока|хорошего\s+(?:дня|вечера)|удачи|всего\s+доброго|всего\s+хорошего|спокойной\s+ночи|доброй\s+ночи|до\s+связи|до\s+встречи|до\s+скорого|до\s+завтра|счастливо|давай|ага|угу|thanks|thank\s+you|bye[\s-]+bye|bye))+$/i, '').trim();
  return /^(?:пока|пока[\s-]+пока|до\s+связи|до\s+свидания|до\s+завтра|до\s+встречи|до\s+скорого|прощай(?:те)?|всего\s+доброго|всего\s+хорошего|хорошего\s+(?:дня|вечера)|увидимся|услышимся|созвонимся|спишемся|счастливо|спокойной\s+ночи|доброй\s+ночи|бывай|отбой|конец\s+связи|закругляемся|хватит\s+на\s+сегодня|на\s+сегодня\s+вс[её]|отключайся|отключись|выключайся|выключись|можешь\s+отключаться|можешь\s+выключаться|ложись\s+спать|заверши(?:ть|м)?\s+(?:разговор|лайв(?:\s+чат)?|звонок|вызов|сессию|диалог)|выключи(?:ть|м)?\s+(?:лайв(?:\s+чат)?|звонок|вызов|голос)|положи(?:ть)?\s+трубку|сбрось\s+(?:звонок|вызов)|bye|bye[\s-]+bye|goodbye|good\s+bye|see\s+you(?:\s+(?:later|soon|tomorrow))?|talk\s+to\s+you\s+later|good\s+night|have\s+a\s+(?:good|nice)\s+(?:day|night|evening)|hang\s+up|end\s+(?:the\s+)?(?:voice|call|live|chat))$/.test(t);
}

function goodbyeReplyText(language) {
  var lang = typeof language === 'string' ? language.trim().toLowerCase().split('-')[0] : 'ru';
  if (lang === 'en') return 'Bye! Let me know whenever you need me.';
  return 'До связи! Если понадоблюсь — зови.';
}

var GOODBYE_ACTIVE_TASK_RU = Object.freeze([
  'До связи — но задача ещё выполняется, и после отбоя она продолжит идти. Если нужно её остановить, так и скажи; если оставляем — просто подтверди, и расходимся.',
  'Пока не прощаюсь: текущая работа ещё не закончена и пойдёт дальше в фоне. Могу остановить её по команде — или подтверди, и завершим звонок.',
  'Ладно, на связи — только учти, задача сейчас в процессе и продолжит работу без звонка. Остановить её или всё-таки расходимся?',
  'Хорошо, можем заканчивать, но задача пока идёт и останется работать в фоне. Скажи, если её нужно прервать, либо подтверди, что расходимся.',
]);

var GOODBYE_ACTIVE_TASK_EN = Object.freeze([
  'Before we hang up: a task is still running and will continue in the background. Tell me if you want me to stop it, or confirm and we will wrap up.',
  'Just a heads-up before we say bye — your current task is still in progress and will keep going. Say stop if I should cancel it, or confirm and we can end the call.',
  'Got it, though a task is still active and will carry on after the call. Want me to stop it, or should we go ahead and disconnect?',
]);

function pickGoodbyeWithActiveTaskText(language, lastIndex) {
  var lang = typeof language === 'string' ? language.trim().toLowerCase().split('-')[0] : 'ru';
  var list = lang === 'en' ? GOODBYE_ACTIVE_TASK_EN : GOODBYE_ACTIVE_TASK_RU;
  if (list.length <= 1) return { index: 0, text: list[0] };
  var idx = Math.floor(Math.random() * list.length);
  if (typeof lastIndex === 'number' && idx === lastIndex) {
    idx = (idx + 1 + Math.floor(Math.random() * (list.length - 1))) % list.length;
  }
  return { index: idx, text: list[idx] };
}

function isGoodbyeConfirmPhrase(transcript) {
  if (!isNonEmptyString(transcript)) return false;
  var t = transcript.trim().toLowerCase().replace(/^["'«»„“]+|["'«»„“]+$/g, '').replace(/[.!?,…;:—–-]+$/g, '').trim();
  return /^(?:(?:да|ага|угу|ок|окей|ладно|хорошо|подтверждаю|конечно|верно|именно|yes|yeah|yep|ok|okay|sure|confirm(?:ed)?)[,.\s]+)*(?:да|ага|угу|ок|окей|ладно|хорошо|подтверждаю|конечно|верно|именно|расходимся|прощаемся|оставляем|оставь(?:те)?(?:\s+(?:е[её]|работать|в\s+фоне|идти))?|пусть\s+(?:идёт|идет|работает|доделывает(?:ся)?|выполняется)|не\s+надо\s+останавливать|вс[её]\s+равно\s+(?:пока|завершай|выключай|расходимся)|завершай(?:те)?|завершаем|заканчивай(?:те)?|заканчиваем|отключай(?:ся|тесь)|давайте?\s+расходиться|пока(?:[\s-]+пока)?|до\s+связи|до\s+свидания|yes|yeah|yep|ok|okay|sure|confirm(?:ed)?|leave\s+it|keep\s+it\s+running|let\s+it\s+run|go\s+ahead|wrap\s+up|end\s+(?:the\s+)?call)(?:[,.\s]+(?:расходимся|прощаемся|оставляем|пусть\s+(?:идёт|идет|работает)|пока(?:[\s-]+пока)?|завершай(?:те)?|завершаем|bye|wrap\s+up))*$/.test(t);
}

function isGoodbyeStopTaskPhrase(transcript) {
  if (!isNonEmptyString(transcript)) return false;
  var t = transcript.trim().toLowerCase().replace(/^["'«»„“]+|["'«»„“]+$/g, '').replace(/[.!?,…;:—–-]+$/g, '').trim();
  return /^(?:(?:да|ага|угу|окей|ок|ладно|хорошо|пожалуйста|yes|yeah|yep|ok|okay|please)[,.\s]+)*(?:(?:да|ну)[,.\s]+)?(?:(?:задачу|е[её]|работу|выполнение|процесс)\s+(?:надо|нужно|стоит)\s+(?:остановить|прервать|отменить|выключить|завершить|закрыть)|(?:надо|нужно)\s+(?:остановить|прервать|отменить|завершить|закрыть)(?:\s+(?:задачу|е[её]|работу|выполнение|процесс))?|(?:останови(?:те|ть)?|прерви(?:те)?|отмени(?:те|ть)?|выключи(?:те)?|прекрати(?:те)?|стоп)(?:\s+(?:е[её]|эту|текущую|активную|задачу|работу|выполнение|процесс|и\s+(?:заверши|отключи|выключай|расходимся)(?:\s+(?:звонок|диалог|разговор))?))*|(?:заверши(?:те|ть)?|завершай(?:те)?|закрой(?:те)?|выруби(?:те)?|сбрось(?:те)?)\s+(?:е[её]|эту|текущую|активную|задачу|работу|выполнение|процесс)(?:\s+и\s+(?:заверши|отключи|выключай|расходимся)(?:\s+(?:звонок|диалог|разговор))?)?|(?:stop|cancel|interrupt|abort|kill|finish|end)(?:\s+(?:it|the\s+task|task|that|the\s+job))?)(?:[,\s]+(?:пожалуйста|please|и\s+(?:заверши(?:м|ть)?|расходимся|отключайся)(?:\s+(?:звонок|диалог|разговор))?))?$/.test(t);
}

function classifyNonSpeech(text) {
  if (!isNonEmptyString(text)) return 'noise';
  var s = String(text).trim().toLowerCase();
  if (!s) return 'noise';
  if (!/[a-zа-яё0-9]/i.test(s)) return 'noise';
  var compact = s.replace(/[\[\](){}*.,!?…—–-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!compact) return 'noise';
  if (/^(?:апчхи+|апчи+|пчхи+|чхи+|achoo+|bless me|sneeze|чих|чихнул|чихнула)$/i.test(compact)) {
    return 'sneeze';
  }
  if (/^(?:cough|coughing|throat ?clear|clear(?:ing)? throat|noise|static|silence|music|applause|laughter|laugh|gasp|sigh|snort|snore|burp|hiccup|grunt|groan|кашель|кашлянул|кашлянула|покашливани[ея]|шум|тишина|музыка|смех|вздох|кхм+|кхе+|кха+|пфф+|фью+|хм+)$/i.test(compact)) {
    return 'noise';
  }
  return null;
}

function isNonSpeechText(text) {
  return classifyNonSpeech(text) === 'noise';
}

function blessYouText(language) {
  var lang = typeof language === 'string' ? language.trim().toLowerCase().split('-')[0] : 'ru';
  return lang === 'en' ? 'Bless you!' : 'Будьте здоровы!';
}

function resolveVoiceGender(state) {
  var v = (state && state.voice) || {};
  var filter = typeof v.ttsGenderFilter === 'string' ? v.ttsGenderFilter.trim().toLowerCase() : 'all';
  if (filter === 'female' || filter === 'male') return filter;
  var voiceName = typeof v.voiceName === 'string' ? v.voiceName.trim() : '';
  if (!voiceName) return '';
  if (GEMINI_VOICE_GENDERS[voiceName]) return GEMINI_VOICE_GENDERS[voiceName];
  var catalog = state && state.voiceCatalog && Array.isArray(state.voiceCatalog.voices)
    ? state.voiceCatalog.voices : null;
  if (catalog) {
    for (var i = 0; i < catalog.length; i++) {
      var item = catalog[i];
      if (item && item.id === voiceName && (item.gender === 'female' || item.gender === 'male')) {
        return item.gender;
      }
    }
  }
  return '';
}

function buildVoicePersonaInstruction(state) {
  var v = (state && state.voice) || {};
  var lang = typeof v.language === 'string' ? v.language.trim().toLowerCase() : 'ru';
  var baseLang = lang ? lang.split('-')[0] : '';
  var gender = resolveVoiceGender(state);
  var parts = [];
  if (lang && lang !== 'auto') {
    parts.push(baseLang === 'ru'
      ? 'Язык ответа: русский (ru).'
      : ('Язык ответа: ' + lang + '.'));
  }
  if (gender === 'female') {
    if (baseLang === 'ru') {
      parts.push('Говори от первого лица строго в женском роде для всех глаголов (включая прошедшее время), причастий и кратких прилагательных: например «я сделала», «я запомнила», «я проверила», «я нашла», «я поняла», «я готова». Не используй мужской род от первого лица («сделал», «запомнил», «понял», «готов»).');
    } else if (!lang || lang === 'auto') {
      parts.push('Если отвечаешь на языке с грамматическим родом (например, русском), говори от первого лица строго в женском роде (например: «я сделала», «я запомнила», «я поняла», «я готова»).');
    } else {
      parts.push('Если в выбранном языке есть грамматический род, говори от первого лица в женском роде (feminine).');
    }
  } else if (gender === 'male') {
    if (baseLang === 'ru') {
      parts.push('Говори от первого лица строго в мужском роде для всех глаголов (включая прошедшее время), причастий и кратких прилагательных: например «я сделал», «я запомнил», «я проверил», «я нашёл», «я понял», «я готов». Не используй женский род от первого лица («сделала», «запомнила», «поняла», «готова»).');
    } else if (!lang || lang === 'auto') {
      parts.push('Если отвечаешь на языке с грамматическим родом (например, русском), говори от первого лица строго в мужском роде (например: «я сделал», «я запомнил», «я понял», «я готов»).');
    } else {
      parts.push('Если в выбранном языке есть грамматический род, говори от первого лица в мужском роде (masculine).');
    }
  }
  return parts.join(' ');
}

function parseVoiceChatReply(raw) {
  if (!isNonEmptyString(raw)) return null;
  var cleaned = String(raw).trim();
  var fence = cleaned.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fence) cleaned = fence[1].trim();
  if (cleaned.charAt(0) !== '{') {
    var start = cleaned.indexOf('{');
    var end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) cleaned = cleaned.slice(start, end + 1);
  }
  var obj = null;
  try { obj = JSON.parse(cleaned); } catch (e) { obj = null; }
  if (obj && typeof obj === 'object' && typeof obj.action === 'string') {
    var action = obj.action.toLowerCase();
    if (action === 'delegate') {
      var task = typeof obj.task === 'string' ? obj.task.trim() : '';
      var ack = typeof obj.ack === 'string' ? obj.ack.trim() : '';
      if (task) {
        return {
          action: 'delegate',
          ack: ack || 'Хорошо, сейчас займусь этим и скажу, когда будет готово.',
          task: task,
        };
      }
    } else if (action === 'interrupt') {
      var intAck = typeof obj.ack === 'string' ? obj.ack.trim() : '';
      return {
        action: 'interrupt',
        ack: intAck || 'Хорошо, останавливаю текущую задачу.',
      };
    } else if (action === 'goodbye') {
      var gbText = typeof obj.text === 'string' ? obj.text.trim() : '';
      return {
        action: 'goodbye',
        text: gbText,
      };
    } else if (action === 'answer' && typeof obj.text === 'string' && obj.text.trim()) {
      return { action: 'answer', text: obj.text.trim() };
    }
  }
  var plain = cleaned.replace(/^```(?:json|JSON)?\s*/, '').replace(/```$/, '').trim();
  if (plain && plain.charAt(0) !== '{') return { action: 'answer', text: plain };
  return null;
}

function parseRouterJson(raw) {
  if (!isNonEmptyString(raw)) return null;
  var cleaned = raw.trim();
  var m = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (m) cleaned = m[1].trim();
  var start = cleaned.indexOf('{');
  var end = cleaned.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  var obj = null;
  try { obj = JSON.parse(cleaned.slice(start, end + 1)); } catch (e) { return null; }
  if (!obj || typeof obj !== 'object' || VERBS.indexOf(obj.verb) < 0) return null;
  return {
    verb: obj.verb,
    threadTitle: isNonEmptyString(obj.threadTitle) ? obj.threadTitle : undefined,
    text: isNonEmptyString(obj.text) ? obj.text : undefined,
  };
}

function deterministicRoute(transcript) {
  if (!isNonEmptyString(transcript)) return null;
  var text = transcript.trim();
  var polite = '(?:(?:please|can you|could you|would you)\\s+)';

  var createRe = new RegExp('^' + polite + '?(?:start|create|open|launch|spawn|make)\\s+(?:(?:a|an|another|new)\\s+)?(?:thread|task|chat|session)\\b', 'i');
  if (createRe.test(text) || /^(?:new|another)\s+(?:thread|task|chat|session)\b/i.test(text)) {
    var named = text.match(/\b(?:called|named)\s+(.+?)(?=\s+(?:to|for|that|which)\s+|[,.!?]|$)/i);
    return {
      verb: 'create_thread',
      threadTitle: named && isNonEmptyString(named[1]) ? named[1].trim() : undefined,
      text: text,
    };
  }

  // Explicit speech-only silence commands must never cancel a running agent task.
  if (/^(?:(?:пожалуйста|please)[,\s]+)?(?:замолчи(?:те)?|помолчи(?:те)?|тихо|тише|не\s+говори(?:те)?|хватит\s+говорить|перестань\s+говорить|прерви\s+речь|останови\s+озвучку|выключи\s+звук|quiet|be\s+quiet|shut\s+up|stop\s+talking|shush|hush)(?:[,\s]+(?:пожалуйста|please))?[.!?]*$/i.test(text)) {
    return { verb: 'interrupt', speechOnly: true };
  }

  var stopRe = new RegExp('^' + polite + '?(?:stop|cancel|interrupt|halt|pause)(?:\\s+(?:the|this))?(?:\\s+(?:current|active))?(?:\\s+(?:thread|task|agent|work|session))?(?:\\s+(?:called|named|about))?(?:\\s+(.+?))?[.!?]*$', 'i');
  var stop = text.match(stopRe);
  if (stop && (/^(?:please\s+)?(?:stop|cancel|interrupt|halt|pause)[.!?]*$/i.test(text) || /\b(?:thread|task|agent|work|session)\b/i.test(text))) {
    var hasEnTarget = /\b(?:thread|task|agent|work|session)\b/i.test(text);
    return Object.assign(
      { verb: 'interrupt', threadTitle: isNonEmptyString(stop[1]) ? stop[1].trim() : undefined },
      hasEnTarget ? { explicit: true } : {}
    );
  }

  var statusRe = new RegExp('^' + polite + '?(?:' +
    'status|(?:any\\s+)?progress|progress update|status update|any updates?|' +
    '(?:check|show|tell|give|report)(?:\\s+me)?(?:\\s+the)?\\s+(?:status|progress)|' +
    'what(?:[\\x27’]s| is)\\s+(?:the\\s+)?(?:status|progress)|' +
    'what(?:[\\x27’]s| is)\\s+(?:running|happening)|' +
    'how\\s+(?:is|are)\\b.+\\bgoing|' +
    'when\\s+there(?:[\\x27’]s| is)\\s+progress' +
    ')[.!?]*$', 'i');
  if (statusRe.test(text)) return { verb: 'status' };
  if (/^(?:(?:please|can you|could you|would you)\s+)?(?:tell|notify|update)(?:\s+me)?(?:,\s*(?:um|uh),?)?\s+when\s+there(?:['’]s| is)\s+progress[.!?]*$/i.test(text)) {
    return { verb: 'status' };
  }
  var ruStopM = text.match(/^(?:пожалуйста[,\s]+)?(?:стоп|хватит|прерви(?:те)?|останови(?:те|ть)?|отмени(?:те|ть)?|прекрати(?:те|ть)?|перестань(?:те)?|не\s+делай(?:те)?)(?:\s+(?:уже|всё|все|выполнять|работать))?(?:\s+(?:текущую|активную|эту|последнюю))?(?:\s+(задачу|тред|агента|сессию|работу|действие|выполнение))?(?:[,\s]+пожалуйста)?[.!?]*$/i);
  if (ruStopM) {
    return ruStopM[1] ? { verb: 'interrupt', explicit: true } : { verb: 'interrupt' };
  }
  if (/^(?:пожалуйста[,\s]+)?(?:заверши(?:те|ть)?|завершай(?:те)?|закрой(?:те)?)\s+(?:(?:эту|текущую|активную|последнюю)\s+)?(?:задачу|тред|агента|работу|выполнение|процесс)(?:[,\s]+пожалуйста)?[.!?]*$/i.test(text)) {
    return { verb: 'interrupt', explicit: true };
  }
  if (/^(?:пожалуйста[,\s]+)?(?:статус|какой\s+статус|что\s+(?:сейчас\s+)?(?:происходит|запущено|работает|идёт|идет)|есть\s+прогресс|как\s+дела\s+с\s+(?:задачей|тредом))(?:[,\s]+пожалуйста)?[.!?]*$/i.test(text)) {
    return { verb: 'status' };
  }
  return null;
}

module.exports = {
  hasOwn: hasOwn,
  isNonEmptyString: isNonEmptyString,
  resolveUiLocale: resolveUiLocale,
  clampInt: clampInt,
  COMMIT_HASH_RE: COMMIT_HASH_RE,
  TECH_NOISE_RE: TECH_NOISE_RE,
  STT_RESET_RE: STT_RESET_RE,
  isTransientSttReset: isTransientSttReset,
  isSessionContextQuestion: isSessionContextQuestion,
  sanitizeSpeech: sanitizeSpeech,
  needsSpeechSummary: needsSpeechSummary,
  compactSpeechFallback: compactSpeechFallback,
  isGoodbyePhrase: isGoodbyePhrase,
  goodbyeReplyText: goodbyeReplyText,
  pickGoodbyeWithActiveTaskText: pickGoodbyeWithActiveTaskText,
  isGoodbyeConfirmPhrase: isGoodbyeConfirmPhrase,
  isGoodbyeStopTaskPhrase: isGoodbyeStopTaskPhrase,
  GOODBYE_ACTIVE_TASK_RU: GOODBYE_ACTIVE_TASK_RU,
  GOODBYE_ACTIVE_TASK_EN: GOODBYE_ACTIVE_TASK_EN,
  classifyNonSpeech: classifyNonSpeech,
  isNonSpeechText: isNonSpeechText,
  blessYouText: blessYouText,
  resolveVoiceGender: resolveVoiceGender,
  buildVoicePersonaInstruction: buildVoicePersonaInstruction,
  parseVoiceChatReply: parseVoiceChatReply,
  parseRouterJson: parseRouterJson,
  deterministicRoute: deterministicRoute,
};
    }
  }
};
    var __cache = Object.create(null);
    function __dvlRequire(id) {
      if (Object.prototype.hasOwnProperty.call(__cache, id)) return __cache[id].exports;
      var mod = __modules[id];
      if (!mod) return __hostRequire(id);
      var rec = { exports: {} };
      __cache[id] = rec;
      function localRequire(spec) {
        if (Object.prototype.hasOwnProperty.call(mod.deps, spec)) return __dvlRequire(mod.deps[spec]);
        return __hostRequire(spec);
      }
      mod.fn(rec, rec.exports, localRequire, "");
      return rec.exports;
    }
    return __dvlRequire("packages/client/src/index.js");
  }
});
