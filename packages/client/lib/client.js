/* GENERATED FILE — DO NOT EDIT DIRECTLY.
 * Source: packages/client/src/index.js (+ packages/client/src/styles/*.css + packages/shared/*)
 * Rebuild: npm run build
 */
window.__ModuleLoader__.load({
  id: "dsh-voice-live",
  factory: function (__hostRequire) {
    var __modules = {
  "packages/client/src/audio/mic.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING } = require('../../../shared/defaults.js');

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
    lastLevelTs: 0, suppress: false, previewMute: false,
    bargePaused: false, bargeTimer: null,
    ttsStartedAt: 0, vadVoiceMs: 0, vadLastChunkAt: 0, vadPreRoll: [],
  };

  function clearBargePauseTimer() {
    if (mic.bargeTimer) {
      try { clearTimeout(mic.bargeTimer); } catch (e) { /* ignore */ }
      mic.bargeTimer = null;
    }
    mic.bargePaused = false;
  }

  function resumePlaybackAfterBargeNoise() {
    var wasPaused = mic.bargePaused;
    clearBargePauseTimer();
    if (!wasPaused) return;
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
    mic.suppress = false;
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
              if (!mic.previewMute && stNow.liveActive && stNow.phase === 'speaking') {
                var pcmBuf = encodePcm16(f32, ctxA.sampleRate);
                mic.vadPreRoll.push(pcmBuf);
                if (mic.vadPreRoll.length > TIMING.BARGE_IN_PREROLL_MAX) mic.vadPreRoll.shift();
                var chunkMs = ctxA.sampleRate > 0 ? (f32.length / ctxA.sampleRate) * 1000 : 64;
                if (now - mic.vadLastChunkAt > 500) mic.vadVoiceMs = 0;
                mic.vadLastChunkAt = now;
                var graceElapsed = !mic.ttsStartedAt || (now - mic.ttsStartedAt) >= TIMING.BARGE_IN_GRACE_MS;
                var playEnergy = rt.playback.samplePlayEnergy();
                var vadThreshold = stNow.speakerMuted
                  ? 0.032
                  : Math.max(0.055, 0.045 + playEnergy * 0.14);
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

function createPlaybackEngine(rt) {
  var play = { ctxP: null, analyser: null, gain: null, freqBuf: null, utts: {}, activeCount: 0 };
  var speakSync = { active: false, ctxStart: 0, duration: 0, rawDuration: 0, rate: 1, audioEl: null, text: '' };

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
    delete play.utts[id];
    if (play.activeCount <= 0) {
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
    Object.keys(play.utts).forEach(function (id) { cancelPlayback(id); });
    play.activeCount = 0;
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

  function playChunk(id, b64, done) {
    if (!b64 && !done) return;
    var u = play.utts[id];
    if (!u) {
      u = play.utts[id] = { chunks: [], sources: [], nextAt: 0, audio: null, audioUrl: null, mediaNode: null };
      play.activeCount++;
      rt.mic.state.suppress = true;
    }
    if (b64) u.chunks.push(b64);
    if (!done) return;
    if (!u.chunks.length) {
      finishPlayback(id);
      rt.store.set({ phase: rt.store.get().liveActive ? 'listening' : 'ready', speakingText: '', speakProgress: 0 });
      return;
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
        var blob = new Blob([b64ToBytes(u.chunks[0])], { type: 'audio/wav' });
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
            if (play.utts[id] !== u) return;
            if (u.audio === audio) {
              try { audio.onended = null; audio.onerror = null; audio.pause(); } catch (_) {}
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
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/catalog.js":"packages/shared/catalog.js","../../../shared/text-utils.js":"packages/shared/text-utils.js","../transport/rpc.js":"packages/client/src/transport/rpc.js","../utils/format.js":"packages/client/src/utils/format.js"},
    fn: function (module, exports, require, __dirname) {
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
    }
  },
  "packages/client/src/effects/glow.js": {
    deps: {"../store.js":"packages/client/src/store.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { phaseKeyOf } = require('../store.js');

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

function createGlowController(rt) {
  var refs = { glowTarget: null, ambient: null, dotsCanvas: null, card: null };
  var animRaf = 0;
  var lastDotDraw = 0;
  var wavePhase = 0;
  var lastAlignKey = '';
  var lastAlignNode = null;
  var lastClipKey = '';
  var lastClipNode = null;

  function setGlowStyle(next) {
    var mode = next === 'aurora' ? 'aurora' : 'hybrid';
    try { if (globalThis.localStorage) globalThis.localStorage.setItem('dvl.glowStyle', mode); } catch (_) {}
    var notice = mode === 'hybrid' ? 'Стиль свечения: гибрид (точки)' : 'Стиль свечения: исходный';
    rt.store.set({ glowStyle: mode, switchStatus: notice });
    rt.ctx.timeout(function () {
      if (rt.store.get().switchStatus === notice) rt.store.set({ switchStatus: '' });
    }, 1600);
    return mode;
  }

  function toggleGlowStyle() {
    return setGlowStyle(rt.store.get().glowStyle === 'aurora' ? 'hybrid' : 'aurora');
  }

  try {
    globalThis.__dvlSetGlowStyle = setGlowStyle;
    globalThis.__dvlToggleGlowStyle = toggleGlowStyle;
  } catch (_) {}

  function getGlowAnchor(w, h) {
    var r1 = null;
    var r2 = null;
    try { if (refs.glowTarget && refs.glowTarget.getBoundingClientRect) r1 = refs.glowTarget.getBoundingClientRect(); } catch (_) {}
    try { if (refs.card && refs.card.getBoundingClientRect) r2 = refs.card.getBoundingClientRect(); } catch (_) {}
    if (r1 && (r1.width < 20 || r1.height < 10)) r1 = null;
    if (r2 && (r2.width < 20 || r2.height < 10)) r2 = null;
    if (r1 && r2) {
      var left = Math.min(r1.left, r2.left);
      var right = Math.max(r1.right, r2.right);
      var top = Math.min(r1.top, r2.top);
      var bottom = Math.max(r1.bottom, r2.bottom);
      return { left: left, top: top, width: right - left, height: bottom - top };
    }
    var solo = r2 || r1;
    if (solo) return { left: solo.left, top: solo.top, width: solo.width, height: solo.height };
    return { left: w * 0.2, top: h * 0.58, width: w * 0.6, height: h * 0.34 };
  }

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
      var ml = Math.round(cr.left - pr.left);
      var w = Math.round(cr.width);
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

  function drawHalftoneDots(canvas, phaseKey, energy, phaseTime, anchor) {
    if (!canvas || typeof canvas.getContext !== 'function') return;
    var w = canvas.clientWidth || 0;
    var h = canvas.clientHeight || 0;
    if (w < 8 || h < 8) return;
    var dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
    var bw = Math.round(w * dpr);
    var bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    var c = canvas.getContext('2d');
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    var isDark = !(typeof document !== 'undefined' && document.body && !document.body.hasAttribute('data-ds-dark-theme'));
    var box = anchor || getGlowAnchor(w, h);
    var rx = Math.max(260, box.width * 0.78);
    var ry = Math.max(180, box.height * 0.96);
    var cx = box.left + box.width * 0.5;
    var cy = box.top + box.height * 0.52;
    var rgb = '77,107,254';
    var alphaScale = isDark ? 0.36 : 0.26;
    if (phaseKey === 'listening') {
      cx = box.left + box.width * 0.20;
      rgb = isDark ? '255,255,255' : '100,116,139';
      alphaScale = isDark ? 0.34 : 0.24;
    } else if (phaseKey === 'speaking') {
      cx = box.left + box.width * 0.80;
      rgb = '77,107,254';
      alphaScale = isDark ? 0.38 : 0.28;
    } else if (phaseKey === 'muted') {
      rgb = '148,163,184';
      alphaScale = 0.14;
    } else if (phaseKey === 'error') {
      rgb = '239,68,68';
      alphaScale = 0.26;
    }
    var cell = w >= 600 ? 10 : 8;
    var fx = cx + Math.sin(phaseTime * 0.7) * Math.min(28, box.width * 0.04);
    var reduced = false;
    try { reduced = !!(globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (_) {}
    var waveT = reduced ? 0 : phaseTime * 0.85;
    var energyBoost = 0.38 + Math.min(1, Math.max(0, energy)) * 0.92;
    var minY = Math.max(0, Math.floor((cy - ry * 1.12) / cell) * cell);
    var maxY = Math.min(h, Math.ceil((cy + ry * 1.12) / cell) * cell);
    var minX = Math.max(0, Math.floor((fx - rx * 1.12) / cell) * cell);
    var maxX = Math.min(w, Math.ceil((fx + rx * 1.12) / cell) * cell);
    c.fillStyle = 'rgb(' + rgb + ')';
    for (var y = minY + cell * 0.5; y < maxY; y += cell) {
      var dy = (y - cy) / ry;
      var dy2 = dy * dy;
      if (dy2 > 1.16) continue;
      for (var x = minX + cell * 0.5; x < maxX; x += cell) {
        var dx = (x - fx) / rx;
        var dist = Math.sqrt(dx * dx + dy2);
        if (dist > 1.08) continue;
        var wave = reduced ? 0.78 : (0.52 + 0.48 * Math.sin(dist * 7.2 - waveT));
        var falloff = Math.max(0, 1 - dist * 0.92);
        var raw = falloff * falloff * wave * energyBoost * 1.35;
        if (raw < 0.05) continue;
        var radius = Math.min(cell * 0.36, 0.55 + raw * (cell * 0.24));
        c.globalAlpha = Math.min(0.38, raw * alphaScale);
        c.beginPath();
        c.arc(x, y, radius, 0, Math.PI * 2);
        c.fill();
      }
    }
    c.globalAlpha = 1;
  }

  function ensureWaveformLoop() {
    if (animRaf || typeof requestAnimationFrame !== 'function') return;
    var lastWordTick = 0;
    var smoothEnergy = 0;
    function tick(ts) {
      var st = rt.store.get();
      var active = st.liveActive || st.phase === 'speaking' || st.phase === 'listening' || st.phase === 'connecting' || st.phase === 'thinking';
      if (!active) { animRaf = 0; return; }
      wavePhase += 0.008;
      var slowBreath = Math.sin(wavePhase) * 0.5 + 0.5;
      var micState = rt.mic.state;
      var playState = rt.playback.state;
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
      var lerp = hasVoice
        ? (rawEnergy > smoothEnergy ? 0.38 : 0.14)
        : (rawEnergy > smoothEnergy ? 0.08 : 0.06);
      smoothEnergy += (rawEnergy - smoothEnergy) * lerp;
      var baseGlow = (st.userMuted && st.phase !== 'speaking') ? 0.12 : (0.20 + 0.10 * slowBreath);
      var glowVal = Math.min(1, baseGlow + smoothEnergy * 0.72);
      var glowScale = (0.97 + slowBreath * 0.04 + smoothEnergy * 0.26).toFixed(3);
      if (refs.glowTarget && refs.glowTarget.style) {
        refs.glowTarget.style.setProperty('--dvl-glow', glowVal.toFixed(3));
        refs.glowTarget.style.setProperty('--dvl-energy', smoothEnergy.toFixed(3));
        refs.glowTarget.style.setProperty('--dvl-scale', glowScale);
      }
      var vw = (typeof globalThis.innerWidth === 'number' && globalThis.innerWidth > 0) ? globalThis.innerWidth : 1280;
      var vh = (typeof globalThis.innerHeight === 'number' && globalThis.innerHeight > 0) ? globalThis.innerHeight : 720;
      var anchor = getGlowAnchor(vw, vh);
      syncDockAlignment();
      syncAmbientCutout(vw, vh);
      if (refs.ambient && refs.ambient.style) {
        refs.ambient.style.setProperty('--dvl-glow', glowVal.toFixed(3));
        refs.ambient.style.setProperty('--dvl-energy', smoothEnergy.toFixed(3));
        refs.ambient.style.setProperty('--dvl-scale', glowScale);
        refs.ambient.style.setProperty('--dvl-ax', Math.round(anchor.left + anchor.width * 0.5) + 'px');
        refs.ambient.style.setProperty('--dvl-ay', Math.round(anchor.top + anchor.height * 0.52) + 'px');
        refs.ambient.style.setProperty('--dvl-ax-left', Math.round(anchor.left + anchor.width * 0.22) + 'px');
        refs.ambient.style.setProperty('--dvl-ax-right', Math.round(anchor.left + anchor.width * 0.78) + 'px');
      }
      if (refs.card && refs.card.style) {
        refs.card.style.setProperty('--dvl-glow', glowVal.toFixed(3));
        refs.card.style.setProperty('--dvl-energy', smoothEnergy.toFixed(3));
      }
      if (st.glowStyle !== 'aurora' && refs.dotsCanvas && (ts - lastDotDraw >= 41)) {
        lastDotDraw = ts;
        drawHalftoneDots(refs.dotsCanvas, phaseKeyOf(st), smoothEnergy, wavePhase, anchor);
      }

      var speakSync = rt.playback.speakSync;
      if (st.phase === 'speaking' && speakSync.active && ts - lastWordTick > 50) {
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
    toggleGlowStyle: toggleGlowStyle,
    ensureWaveformLoop: ensureWaveformLoop,
    stop: stop,
  };
}

module.exports = { createGlowController: createGlowController };
    }
  },
  "packages/client/src/index.js": {
    deps: {"../../shared/defaults.js":"packages/shared/defaults.js","./styles/bundle.js":"packages/client/src/styles/bundle.js","./store.js":"packages/client/src/store.js","./transport/rpc.js":"packages/client/src/transport/rpc.js","./services/calls.js":"packages/client/src/services/calls.js","./services/catalog.js":"packages/client/src/services/catalog.js","./audio/mic.js":"packages/client/src/audio/mic.js","./audio/playback.js":"packages/client/src/audio/playback.js","./effects/glow.js":"packages/client/src/effects/glow.js","./transport/ws.js":"packages/client/src/transport/ws.js","./call/session.js":"packages/client/src/call/session.js","./call/hotkey.js":"packages/client/src/call/hotkey.js","./ui/icons.js":"packages/client/src/ui/icons.js","./ui/LiveVoiceDock.js":"packages/client/src/ui/LiveVoiceDock.js","./ui/VoiceCallCard.js":"packages/client/src/ui/VoiceCallCard.js","./ui/CallSummarySidebar.js":"packages/client/src/ui/CallSummarySidebar.js","./ui/LiveCallButton.js":"packages/client/src/ui/LiveCallButton.js","./ui/AmbientGlowOverlay.js":"packages/client/src/ui/AmbientGlowOverlay.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var React = require('react');
var { CALL_COMMAND_NAME, SIDEBAR_TAB_ID, SIDEBAR_TAB_KIND } = require('../../shared/defaults.js');
var stylesCss = require('./styles/bundle.js');
var { createStore } = require('./store.js');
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

var inject = ['slots', 'timer'];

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

  var rt = {
    ctx: ctx,
    store: store,
    useStore: useStore,
    probe: probe,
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
    ctx.inject(['sidebarRight', 'sidebarRightTabs'], function (scope) {
      rt.calls.setSidebarApi(scope.sidebarRight);
      store.set({ sidebarRightReady: true });
      scope.effect(function () {
        var disposeType = scope.sidebarRightTabs.register({
          id: SIDEBAR_TAB_ID,
          kind: SIDEBAR_TAB_KIND,
          multiple: true,
          priority: 'extension',
          title: function () { return 'Итог звонка'; },
          guide: [{
            id: 'calls',
            order: 60,
            title: function () { return 'Сводки звонков'; },
            description: function () { return 'Итоги и транскрипты звонков этого чата'; },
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
      if (store.get().phase === 'thinking') rt.session.refreshState();
    }, 1200);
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
    deps: {"../../shared/catalog.js":"packages/shared/catalog.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { DEFAULT_GEMINI_TTS_MODEL, DEFAULT_GEMINI_STT_MODEL, DEFAULT_GEMINI_VOICE } = require('../../shared/catalog.js');

var PHASE_LABEL = Object.freeze({
  disconnected: 'Выключено',
  ready: 'Готово',
  connecting: 'Подключение…',
  listening: 'Слушаю…',
  thinking: 'Думаю…',
  speaking: 'Говорю…',
});

function readInitialGlowStyle() {
  try {
    if (globalThis.localStorage) {
      var saved = globalThis.localStorage.getItem('dvl.glowStyle') || globalThis.localStorage.getItem('dsvm.glowStyle');
      return saved === 'aurora' ? 'aurora' : 'hybrid';
    }
  } catch (_) { /* ignore */ }
  return 'hybrid';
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
    activeSessionId: '',
    errorText: '',
    switchStatus: '',
    drawerOpen: false,
    speedOpen: false,
    secTtsOpen: true,
    secSttOpen: true,
    sttBackend: null,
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
    providers: { gemini: false, cartesia: false },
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
  if (s.liveActive && s.userMuted && s.phase !== 'speaking') return 'muted';
  return s.phase || 'disconnected';
}

function phaseLabelOf(s) {
  if (s.errorText && !s.liveActive) return 'Ошибка';
  if (s.liveActive && s.userMuted && s.phase !== 'speaking') return 'Микрофон выкл.';
  return PHASE_LABEL[s.phase] || s.phase;
}

module.exports = {
  PHASE_LABEL: PHASE_LABEL,
  createInitialClientState: createInitialClientState,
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
module.exports = "/* base.css */\n/* Shared typography, call button, icon buttons, and reduced-motion rules */\n.dvl-dock-wrap,\n.dvl-call-btn,\n.dvl-float-pill {\n  font-family: var(--dsw-font-family, inherit);\n  box-sizing: border-box;\n}\n\n.dvl-call-btn {\n  position: relative;\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  flex: none;\n  width: 32px;\n  height: 32px;\n  padding: 0;\n  border: 0.5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));\n  border-radius: 999px;\n  corner-shape: round;\n  background: #ffffff;\n  color: #151821;\n  box-shadow: 0 1px 4px rgba(0, 0, 0, .12);\n  cursor: pointer;\n  transition: background-color .16s ease, color .16s ease, box-shadow .2s ease, transform .12s ease;\n}\n.dvl-call-btn svg { width: 16px; height: 16px; flex: none; display: block; }\n.dvl-call-btn:hover { background: #f1f5ff; box-shadow: 0 2px 10px rgba(77, 107, 254, .22); transform: translateY(-0.5px); }\n.dvl-call-btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #4d6bfe); outline-offset: 2px; }\n.dvl-call-active { border-color: transparent; background: var(--dsw-alias-button-info-fill, #4d6bfe); color: #ffffff; box-shadow: 0 0 16px color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 45%, transparent); }\n.dvl-call-active:hover { background: var(--dsw-alias-button-info-hover, #5d78ff); color: #ffffff; }\n.dvl-call-connecting { border-color: transparent; background: color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 20%, transparent); color: var(--dsw-alias-state-business-primary, #4d6bfe); box-shadow: none; }\n.dvl-call-connecting:hover { background: color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 28%, transparent); }\n.dvl-call-listening { background: var(--dsw-alias-button-info-fill, #4d6bfe); color: #ffffff; box-shadow: 0 0 0 0 color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 45%, transparent); animation: dvlCallRipple 1.9s ease-out infinite; }\n.dvl-call-thinking { background: var(--dsw-alias-button-info-fill, #4d6bfe); color: #ffffff; opacity: .92; }\n.dvl-call-muted { border-color: var(--dsw-alias-border-l2, rgba(128, 128, 128, .22)); background: var(--dsw-specific-selector, rgba(128, 128, 128, .22)); color: var(--dsw-alias-label-secondary, #81858c); box-shadow: none; }\n.dvl-call-muted:hover { background: var(--dsw-alias-interactive-bg-hover-solid, rgba(128, 128, 128, .3)); }\n\n.dvl-icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 999px; corner-shape: round; background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, .14)); color: var(--dsw-alias-label-secondary, #9aa0a6); cursor: pointer; transition: background-color .12s ease, color .12s ease; }\n.dvl-icon-btn:hover { background: var(--dsw-alias-interactive-bg-active, rgba(128, 128, 128, .24)); color: var(--dsw-alias-label-primary, inherit); }\n.dvl-icon-btn-sm { width: 22px; height: 22px; background: transparent; }\n.dvl-icon-btn-active { background: var(--dsw-alias-interactive-bg-active, rgba(128, 128, 128, .22)); color: var(--dsw-alias-label-primary, inherit); }\n.dvl-icon-btn-muted { background: #a8383b; color: #ffffff; opacity: 1; }\n.dvl-icon-btn-muted:hover { background: #bd4043; color: #ffffff; }\n.dvl-text-btn { padding: 3px 8px; border: 0; border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, .14)); color: var(--dsw-alias-label-primary, inherit); font-size: 11.5px; cursor: pointer; }\n.dvl-text-btn:hover { background: var(--dsw-alias-interactive-bg-active, rgba(128, 128, 128, .22)); }\n.dvl-btn-end:hover { background: var(--dsw-alias-interactive-bg-hover-danger, rgba(239, 68, 68, .15)); color: var(--dsw-alias-state-error-primary, #ef4444); }\n.dvl-spin { animation: dvlSpin .8s linear infinite; }\n\n@keyframes dvlCallRipple { 0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--dsw-alias-button-info-fill, #4d6bfe) 45%, transparent); } 70% { box-shadow: 0 0 0 8px transparent; } 100% { box-shadow: 0 0 0 0 transparent; } }\n@keyframes dvlSpin { to { transform: rotate(360deg); } }\n\n@media (prefers-reduced-motion: reduce) {\n  .dvl-orb, .dvl-dot-p, .dvl-aurora, .dvl-aurora-2, .dvl-call-listening,\n  .dvl-shimmer, .dvl-caret, .dvl-spin, .dvl-dock-wrap {\n    animation: none !important;\n  }\n}\n\n/* glow.css */\n/* Directional ambient glow: monochrome white (left: user) / DeepSeek blue (right: AI) */\n[data-dvl-card-live] { transition: box-shadow .35s ease; --dvl-glow: 0.45; }\nbody[data-ds-dark-theme] [data-dvl-card-live=\"listening\"] { box-shadow: 0 0 0 1px rgba(255,255,255,calc(0.10 + var(--dvl-glow)*0.18)), -22px -6px 64px rgba(255,255,255,calc(0.05 + var(--dvl-glow)*0.12)), 0 -6px 56px rgba(77,107,254,calc(0.03 + var(--dvl-glow)*0.07)) !important; }\nbody:not([data-ds-dark-theme]) [data-dvl-card-live=\"listening\"] { box-shadow: 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 20%,transparent), -16px -6px 48px rgba(100,116,139,calc(0.07 + var(--dvl-glow)*0.12)) !important; }\n[data-dvl-card-live=\"speaking\"] { box-shadow: 0 0 0 1px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) calc(20% + var(--dvl-glow)*24%),transparent), 22px -6px 68px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) calc(12% + var(--dvl-glow)*18%),transparent), 0 -6px 56px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) calc(7% + var(--dvl-glow)*12%),transparent) !important; }\n[data-dvl-card-live=\"thinking\"], [data-dvl-card-live=\"connecting\"] { box-shadow: 0 0 0 1px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 20%,transparent), 0 -6px 54px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) calc(7% + var(--dvl-glow)*12%),transparent) !important; }\n\n.dvl-global-ambient { position: fixed; inset: 0; pointer-events: none; z-index: 10; overflow: hidden; --dvl-glow: 0.26; --dvl-energy: 0; --dvl-scale: 1; --dvl-ax: 50%; --dvl-ay: 72%; --dvl-ax-left: 34%; --dvl-ax-right: 66%; transition: opacity .4s ease; }\nbody[data-ds-dark-theme] .dvl-global-ambient { mix-blend-mode: screen; }\n.dvl-global-beam, .dvl-global-beam-2 { position: absolute; inset: 0; pointer-events: none; filter: blur(72px); will-change: transform, opacity; transition: background .8s ease, opacity .25s ease; }\n.dvl-global-beam { opacity: calc(var(--dvl-glow, 0.26) * 0.48); transform: scale(var(--dvl-scale, 1)); transform-origin: var(--dvl-ax, 50%) var(--dvl-ay, 72%); }\n.dvl-global-beam-2 { opacity: calc(var(--dvl-glow, 0.26) * 0.30); transform: scale(var(--dvl-scale, 1)); transform-origin: var(--dvl-ax, 50%) var(--dvl-ay, 72%); }\nbody[data-ds-dark-theme] .dvl-global-ambient[data-dvl-phase=\"listening\"] .dvl-global-beam { background: radial-gradient(520px 300px at var(--dvl-ax-left,34%) var(--dvl-ay,72%),rgba(255,255,255,.32),rgba(226,232,240,.12) 48%,transparent 78%); animation: dvlBeamLeft 15s ease-in-out infinite alternate; }\nbody[data-ds-dark-theme] .dvl-global-ambient[data-dvl-phase=\"listening\"] .dvl-global-beam-2 { background: radial-gradient(460px 260px at var(--dvl-ax,50%) var(--dvl-ay,72%),rgba(255,255,255,.16),rgba(77,107,254,.08) 54%,transparent 78%); animation: dvlBeamLeft 19s ease-in-out infinite alternate-reverse; }\nbody:not([data-ds-dark-theme]) .dvl-global-ambient[data-dvl-phase=\"listening\"] .dvl-global-beam { background: radial-gradient(520px 300px at var(--dvl-ax-left,34%) var(--dvl-ay,72%),rgba(148,163,184,.24),transparent 78%); animation: dvlBeamLeft 15s ease-in-out infinite alternate; }\n.dvl-global-ambient[data-dvl-phase=\"speaking\"] .dvl-global-beam { background: radial-gradient(560px 320px at var(--dvl-ax-right,66%) var(--dvl-ay,72%),rgba(77,107,254,.44),rgba(77,107,254,.16) 46%,transparent 78%); animation: dvlBeamRight 14s ease-in-out infinite alternate; }\n.dvl-global-ambient[data-dvl-phase=\"speaking\"] .dvl-global-beam-2 { background: radial-gradient(460px 260px at var(--dvl-ax,50%) var(--dvl-ay,72%),rgba(147,197,253,.24),rgba(77,107,254,.10) 52%,transparent 78%); animation: dvlBeamRight 18s ease-in-out infinite alternate-reverse; }\n.dvl-global-ambient[data-dvl-phase=\"thinking\"] .dvl-global-beam, .dvl-global-ambient[data-dvl-phase=\"connecting\"] .dvl-global-beam { background: radial-gradient(560px 300px at var(--dvl-ax,50%) var(--dvl-ay,72%),rgba(77,107,254,.28),transparent 78%); animation: dvlBeamCenter 16s ease-in-out infinite alternate; }\nbody[data-ds-dark-theme] .dvl-global-ambient[data-dvl-phase=\"thinking\"] .dvl-global-beam-2, body[data-ds-dark-theme] .dvl-global-ambient[data-dvl-phase=\"connecting\"] .dvl-global-beam-2 { background: radial-gradient(460px 260px at var(--dvl-ax-left,34%) var(--dvl-ay,72%),rgba(255,255,255,.14),transparent 76%); animation: dvlBeamCenter 21s ease-in-out infinite alternate-reverse; }\n.dvl-global-ambient[data-dvl-phase=\"muted\"] .dvl-global-beam, .dvl-global-ambient[data-dvl-phase=\"muted\"] .dvl-global-beam-2 { background: radial-gradient(480px 260px at var(--dvl-ax,50%) var(--dvl-ay,72%),rgba(148,163,184,.12),transparent 76%); opacity: .22; }\n.dvl-global-ambient[data-dvl-phase=\"error\"] .dvl-global-beam { background: radial-gradient(520px 280px at var(--dvl-ax,50%) var(--dvl-ay,72%),rgba(239,68,68,.24),transparent 76%); }\n\n.dvl-dock-ambient { position: absolute; inset: -44px -88px -148px -88px; z-index: -1; pointer-events: none; border-radius: 999px; filter: blur(54px); opacity: calc(var(--dvl-glow, 0.26) * 0.54); transform: scale(var(--dvl-scale, 1)); transition: background .8s ease, opacity .22s ease; }\nbody[data-ds-dark-theme] [data-dvl-phase=\"listening\"] .dvl-dock-ambient { background: radial-gradient(56% 70% at 22% 72%,rgba(255,255,255,.32),rgba(77,107,254,.08) 54%,transparent 78%); }\nbody:not([data-ds-dark-theme]) [data-dvl-phase=\"listening\"] .dvl-dock-ambient { background: radial-gradient(56% 70% at 22% 72%,rgba(148,163,184,.28),transparent 78%); }\n[data-dvl-phase=\"speaking\"] .dvl-dock-ambient { background: radial-gradient(58% 72% at 78% 72%,rgba(77,107,254,.44),rgba(147,197,253,.14) 50%,transparent 78%); }\n[data-dvl-phase=\"thinking\"] .dvl-dock-ambient, [data-dvl-phase=\"connecting\"] .dvl-dock-ambient { background: radial-gradient(58% 68% at 50% 72%,rgba(77,107,254,.28),transparent 76%); }\n[data-dvl-phase=\"muted\"] .dvl-dock-ambient { background: radial-gradient(50% 60% at 50% 72%,rgba(148,163,184,.12),transparent 76%); opacity: .25; }\n[data-dvl-phase=\"error\"] .dvl-dock-ambient { background: radial-gradient(54% 66% at 50% 72%,rgba(239,68,68,.24),transparent 76%); }\n\n.dvl-aurora, .dvl-aurora-2 { position: absolute; inset: -10% -12% -34%; z-index: -1; pointer-events: none; border-radius: inherit; filter: blur(32px); will-change: transform, opacity; transition: background .8s ease, opacity .22s ease; }\n.dvl-dots-canvas { position: absolute; inset: 0; width: 100%; height: 100%; z-index: 1; pointer-events: none; border-radius: inherit; display: block; }\n.dvl-aurora { opacity: calc(var(--dvl-glow, 0.26) * 0.68); transform: scale(var(--dvl-scale, 1)); }\n.dvl-aurora-2 { opacity: calc(var(--dvl-glow, 0.26) * 0.38); transform: scale(var(--dvl-scale, 1)); }\nbody[data-ds-dark-theme] [data-dvl-phase=\"listening\"] .dvl-aurora { background: radial-gradient(54% 78% at 18% 92%,rgba(255,255,255,.52),rgba(226,232,240,.22) 45%,transparent 76%); animation: dvlBeamLeft 15s ease-in-out infinite alternate; }\nbody[data-ds-dark-theme] [data-dvl-phase=\"listening\"] .dvl-aurora-2 { background: radial-gradient(46% 62% at 30% 95%,rgba(255,255,255,.26),rgba(77,107,254,.10) 55%,transparent 78%); animation: dvlBeamLeft 19s ease-in-out infinite alternate-reverse; }\nbody:not([data-ds-dark-theme]) [data-dvl-phase=\"listening\"] .dvl-aurora { background: radial-gradient(54% 78% at 18% 92%,rgba(148,163,184,.40),rgba(203,213,225,.24) 48%,transparent 78%); animation: dvlBeamLeft 15s ease-in-out infinite alternate; }\nbody:not([data-ds-dark-theme]) [data-dvl-phase=\"listening\"] .dvl-aurora-2 { background: radial-gradient(42% 60% at 28% 95%,rgba(77,107,254,.16),transparent 76%); animation: dvlBeamLeft 19s ease-in-out infinite alternate-reverse; }\n[data-dvl-phase=\"speaking\"] .dvl-aurora { background: radial-gradient(56% 80% at 82% 92%,color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 72%,transparent),color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 28%,transparent) 48%,transparent 78%); animation: dvlBeamRight 14s ease-in-out infinite alternate; }\n[data-dvl-phase=\"speaking\"] .dvl-aurora-2 { background: radial-gradient(44% 66% at 68% 95%,rgba(147,197,253,.38),color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 18%,transparent) 52%,transparent 78%); animation: dvlBeamRight 18s ease-in-out infinite alternate-reverse; }\n[data-dvl-phase=\"thinking\"] .dvl-aurora, [data-dvl-phase=\"connecting\"] .dvl-aurora { background: radial-gradient(58% 76% at 50% 94%,color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 46%,transparent),transparent 76%); animation: dvlBeamCenter 16s ease-in-out infinite alternate; }\nbody[data-ds-dark-theme] [data-dvl-phase=\"thinking\"] .dvl-aurora-2, body[data-ds-dark-theme] [data-dvl-phase=\"connecting\"] .dvl-aurora-2 { background: radial-gradient(44% 64% at 44% 94%,rgba(255,255,255,.22),transparent 74%); animation: dvlBeamCenter 21s ease-in-out infinite alternate-reverse; }\nbody:not([data-ds-dark-theme]) [data-dvl-phase=\"thinking\"] .dvl-aurora-2, body:not([data-ds-dark-theme]) [data-dvl-phase=\"connecting\"] .dvl-aurora-2 { background: radial-gradient(44% 64% at 44% 94%,rgba(148,163,184,.24),transparent 74%); animation: dvlBeamCenter 21s ease-in-out infinite alternate-reverse; }\n[data-dvl-phase=\"muted\"] .dvl-aurora, [data-dvl-phase=\"muted\"] .dvl-aurora-2 { background: radial-gradient(50% 60% at 50% 95%,rgba(148,163,184,.16),transparent 75%); opacity: .3; }\n[data-dvl-phase=\"error\"] .dvl-aurora { background: radial-gradient(55% 70% at 50% 95%,rgba(239,68,68,.28),transparent 75%); }\n[data-dvl-phase=\"error\"] .dvl-aurora-2 { opacity: 0; }\n\n@keyframes dvlBeamLeft { 0% { translate: -5% 4%; } 100% { translate: 6% -2%; } }\n@keyframes dvlBeamRight { 0% { translate: 5% 4%; } 100% { translate: -6% -2%; } }\n@keyframes dvlBeamCenter { 0% { translate: -10% 3%; } 100% { translate: 10% -1%; } }\n\n/* dock.css */\n/* Docked live voice panel, captions, status bars, speed popover, fallback pill */\n.dvl-dock-wrap { box-sizing: border-box; flex: none; position: relative; z-index: 2; width: calc(100% - var(--dsh-composer-side-clearance,16px) - var(--dsh-composer-side-clearance,16px)); max-width: var(--dsh-composer-card-max-width,912px); margin: 0 auto 4px; padding: 0; --dvl-glow: 0.26; --dvl-energy: 0; --dvl-scale: 1; animation: dvlDockIn .2s cubic-bezier(.2,.8,.2,1); }\n@keyframes dvlDockIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }\n.dvl-dock-panel { position: relative; isolation: isolate; overflow: hidden; width: 100%; min-height: 136px; box-sizing: border-box; border-radius: var(--dsw-radius-lg,18px); padding: 12px 16px 18px; display: flex; flex-direction: column; gap: 8px; color: var(--dsw-alias-label-primary,#e8eaed); box-shadow: 0 8px 28px rgba(0,0,0,.16); }\n.dvl-dock-panel::before { content: \"\"; position: absolute; inset: 0; z-index: -2; border-radius: inherit; background: linear-gradient(180deg,color-mix(in srgb,var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#2c2c2e)) 96%,transparent) 0%,color-mix(in srgb,var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#2c2c2e)) 78%,transparent) 48%,color-mix(in srgb,var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#2c2c2e)) 30%,transparent) 100%); backdrop-filter: var(--dsw-menu-backdrop-filter,blur(18px)); pointer-events: none; }\n.dvl-dock-panel::after { content: \"\"; position: absolute; inset: 0; z-index: 1; border: 0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12)); border-radius: inherit; pointer-events: none; }\n\n.dvl-dock-head { display: flex; align-items: center; gap: 12px; min-height: 30px; }\n.dvl-status-group { display: flex; align-items: center; gap: 8px; flex: none; min-width: 0; }\n.dvl-spacer { flex: 1; min-width: 12px; }\n.dvl-dots { display: inline-flex; align-items: center; gap: 3px; flex: none; }\n.dvl-dot-p { width: 4px; height: 4px; border-radius: 50%; background: var(--dsw-alias-state-business-primary,#4d6bfe); opacity: .85; }\n.dvl-dots-listening .dvl-dot-p { background: var(--dsw-alias-label-primary,#fff); animation: dvlDotBounce 2.4s ease-in-out infinite; }\n.dvl-dots-speaking .dvl-dot-p { background: var(--dsw-alias-state-business-primary,#4d6bfe); animation: dvlDotBounce 1.7s ease-in-out infinite; }\n.dvl-dots-thinking .dvl-dot-p, .dvl-dots-connecting .dvl-dot-p { background: color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 70%,var(--dsw-alias-label-primary,#fff)); animation: dvlDotBounce 2.2s ease-in-out infinite; }\n.dvl-dots-muted .dvl-dot-p { background: var(--dsw-alias-label-caption,#81858c); animation: none; }\n.dvl-dots-error .dvl-dot-p { background: var(--dsw-alias-state-error-primary,#ef4444); animation: none; }\n.dvl-dots .dvl-dot-p:nth-child(2) { animation-delay: .16s; }\n.dvl-dots .dvl-dot-p:nth-child(3) { animation-delay: .32s; }\n@keyframes dvlDotBounce { 0%,100% { transform: translateY(0); opacity: .55; } 50% { transform: translateY(-2px); opacity: 1; } }\n\n.dvl-orb { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--dsw-alias-state-idle-primary,#6b7280); transition: background-color .16s ease; }\n.dvl-orb-connecting, .dvl-orb-speaking, .dvl-orb-thinking { background: var(--dsw-alias-state-business-primary,#4d6bfe); animation: dvlOrbPulse 2.8s ease-in-out infinite; }\n.dvl-orb-listening { background: var(--dsw-alias-label-primary,#fff); animation: dvlOrbPulse 3.4s ease-in-out infinite; }\n.dvl-orb-muted { background: var(--dsw-alias-label-caption,#81858c); }\n.dvl-orb-error { background: var(--dsw-alias-state-error-primary,#ef4444); }\n@keyframes dvlOrbPulse { 0%,100% { transform: scale(1); opacity: 1; } 50% { transform: scale(1.28); opacity: .65; } }\n\n.dvl-status-label { font-size: 13px; font-weight: 600; line-height: 18px; color: var(--dsw-alias-label-primary,inherit); white-space: nowrap; }\n.dvl-timer { font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-tertiary,#9aa0a6); font-variant-numeric: tabular-nums; white-space: nowrap; }\n.dvl-actions { display: flex; align-items: center; gap: 6px; flex: none; }\n.dvl-vsep { width: 1px; height: 18px; background: var(--dsw-alias-border-l2,rgba(128,128,128,.22)); margin: 0 3px; }\n.dvl-end-pill { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 13px; border: 0.5px solid transparent; border-radius: 999px; background: #a8383b; color: #ffffff; font-size: 12.5px; font-weight: 600; cursor: pointer; transition: background-color .14s ease; }\n.dvl-end-pill:hover { background: #bd4043; color: #fff; }\n.dvl-end-pill svg { width: 12px; height: 12px; flex: none; }\n\n.dvl-speed-btn { width: auto; min-width: 42px; gap: 3px; padding: 0 8px; font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }\n.dvl-speed-pop { position: absolute; bottom: calc(100% + 8px); right: 48px; z-index: 30; width: 256px; padding: 11px 14px 13px; border-radius: var(--dsw-radius-lg,16px); background: var(--dsw-specific-menu,rgba(22,24,30,.95)); backdrop-filter: var(--dsw-menu-backdrop-filter,blur(20px)); border: 0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14)); box-shadow: 0 12px 32px rgba(0,0,0,.32); display: flex; flex-direction: column; gap: 9px; animation: dvlDockIn .14s cubic-bezier(.2,.8,.2,1); }\n.dvl-speed-title { font-size: 12.5px; font-weight: 500; line-height: 16px; color: var(--dsw-alias-label-secondary,#9aa0a6); }\n.dvl-speed-row { display: flex; align-items: center; gap: 12px; }\n.dvl-speed-track { position: relative; flex: 1; height: 28px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.26)); overflow: hidden; display: flex; align-items: center; }\n.dvl-speed-fill { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 999px; background: var(--dsw-alias-button-info-fill,#4d6bfe); transition: width .12s ease; pointer-events: none; }\n.dvl-speed-dots { position: relative; z-index: 1; width: 100%; height: 100%; display: flex; align-items: center; justify-content: space-between; padding: 0 12px; box-sizing: border-box; pointer-events: none; }\n.dvl-speed-dot { width: 4px; height: 4px; border-radius: 50%; background: rgba(148,163,184,.58); }\n.dvl-speed-dot-on { background: rgba(255,255,255,.82); }\n.dvl-speed-thumb { position: absolute; z-index: 2; top: 3px; width: 22px; height: 22px; border-radius: 50%; background: #ffffff; box-shadow: 0 1px 6px rgba(0,0,0,.32); transform: translateX(-50%); transition: left .12s ease; pointer-events: none; }\n.dvl-speed-range { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; z-index: 3; margin: 0; }\n.dvl-speed-val { flex: none; min-width: 40px; text-align: right; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary,#e8eaed); font-variant-numeric: tabular-nums; }\n\n.dvl-caption { flex: 1; font-size: 14.5px; line-height: 22px; padding: 6px 2px 12px; max-height: 140px; overflow-y: auto; word-break: break-word; font-weight: 450; }\n.dvl-caption-live { color: var(--dsw-alias-label-primary,inherit); }\n.dvl-caption-muted { color: var(--dsw-alias-label-tertiary,#9aa0a6); font-size: 13.5px; font-weight: 400; }\n.dvl-last-dim { color: var(--dsw-alias-label-caption,#81858c); }\n.dvl-caption-think { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; color: var(--dsw-alias-label-secondary,#9aa0a6); font-size: 13.5px; }\n.dvl-committed { color: var(--dsw-alias-label-primary,inherit); }\n.dvl-shimmer { color: var(--dsw-alias-label-tertiary,#9aa0a6); animation: dvlShimmer 1.4s ease-in-out infinite; }\n@keyframes dvlShimmer { 0%,100% { opacity: .55; } 50% { opacity: 1; } }\n.dvl-caret { display: inline-block; width: 2px; height: 14px; margin-left: 3px; vertical-align: -2px; border-radius: 1px; background: var(--dsw-alias-label-primary,#fff); animation: dvlBlink .95s steps(1) infinite; }\n@keyframes dvlBlink { 0%,50% { opacity: 1; } 51%,100% { opacity: 0; } }\n.dvl-word { transition: color .09s ease; }\n.dvl-word-done { color: var(--dsw-alias-label-primary,inherit); font-weight: 500; }\n.dvl-word-now { color: var(--dsw-alias-state-business-primary,#4d6bfe); font-weight: 600; }\n.dvl-word-next { color: var(--dsw-alias-label-caption,#81858c); font-weight: 400; }\n\n/* Error inline bar (red danger tokens reserved strictly for real errors/quotas) */\n.dvl-error-bar{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-interactive-bg-hover-danger,rgba(239,68,68,.12));color:var(--dsw-alias-state-error-primary,#ef4444);font-size:12px;line-height:16px;}\n.dvl-error-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n\n/* Neutral inline status (model/voice switch). Never use red/danger tokens here. */\n.dvl-switch-bar{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,#9aa0a6);font-size:12px;line-height:16px;}\n.dvl-switch-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: currentColor; animation: dvlOrbPulse 1s ease-in-out infinite; }\n.dvl-switch-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n\n/* Off-chat compact fallback pill */\n.dvl-float-pill { position: fixed; right: 18px; bottom: 18px; z-index: 9999; display: flex; align-items: center; gap: 8px; padding: 6px 8px 6px 12px; border-radius: 999px; background: var(--dsw-specific-menu,rgba(36,38,44,.92)); backdrop-filter: var(--dsw-menu-backdrop-filter,blur(14px)); border: 0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14)); color: var(--dsw-alias-label-primary,#e8eaed); box-shadow: 0 6px 20px rgba(0,0,0,.22); font-size: 12.5px; }\n.dvl-float-label { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n\n/* drawer.css */\n/* Expandable compact settings drawer */\n.dvl-drawer { border-top: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16)); margin-top: 2px; padding-top: 6px; display: flex; flex-direction: column; gap: 4px; max-height: 260px; overflow-y: auto; }\n.dvl-drawer-section { display: flex; flex-direction: column; gap: 4px; }\n.dvl-acc-sep { border-top: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.12)); padding-top: 4px; }\n.dvl-acc-head { display: flex; align-items: center; gap: 6px; width: 100%; padding: 4px; border: 0; border-radius: var(--dsw-radius-sm,8px); background: transparent; color: inherit; cursor: pointer; text-align: left; transition: background-color .12s ease; }\n.dvl-acc-head:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12)); }\n.dvl-acc-count { font-size: 10px; line-height: 14px; padding: 0 5px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16)); color: var(--dsw-alias-label-tertiary,#9aa0a6); font-variant-numeric: tabular-nums; }\n.dvl-acc-spacer { flex: 1; }\n.dvl-acc-toggle { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; color: var(--dsw-alias-label-tertiary,#9aa0a6); }\n.dvl-chev { transition: transform .16s ease; }\n.dvl-chev-open { transform: rotate(90deg); }\n.dvl-acc-body { display: flex; flex-direction: column; gap: 6px; padding: 2px 4px 4px; }\n.dvl-drawer-label { font-size: 11px; font-weight: 500; text-transform: uppercase; letter-spacing: .03em; color: var(--dsw-alias-label-caption,#81858c); }\n.dvl-model-row { display: flex; align-items: center; gap: 10px; font-size: 11.5px; }\n.dvl-model-label { color: var(--dsw-alias-label-tertiary,#9aa0a6); flex: none; width: 54px; min-width: 54px; }\n.dvl-model-select { flex: 1; min-width: 0; height: 24px; padding: 0 6px; border: 0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25)); border-radius: var(--dsw-radius-sm,8px); background: var(--dsw-specific-selector,rgba(128,128,128,.14)); color: var(--dsw-alias-label-primary,inherit); font-size: 11.5px; outline: none; cursor: pointer; }\n.dvl-model-meta { font-size: 10.5px; color: var(--dsw-alias-label-caption,#81858c); }\n.dvl-hist-list { display: flex; flex-direction: column; gap: 3px; }\n.dvl-hist-row { display: flex; align-items: baseline; gap: 6px; font-size: 12px; line-height: 16px; }\n.dvl-hist-role { flex: none; font-size: 10.5px; font-weight: 500; min-width: 40px; color: var(--dsw-alias-label-caption,#81858c); }\n.dvl-hist-transcript .dvl-hist-role { color: var(--dsw-alias-label-primary,inherit); }\n.dvl-hist-tts .dvl-hist-role { color: var(--dsw-alias-state-business-primary,#4d6bfe); }\n.dvl-hist-text { flex: 1; min-width: 0; color: var(--dsw-alias-label-secondary,inherit); word-break: break-word; }\n.dvl-summary-transcript { max-height: 180px; overflow-y: auto; padding-top: 4px; border-top: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.12)); }\n\n/* sidebar.css */\n/* Chat-pinned voice call card, session header shortcut, and Right Sidebar tab */\n.dvl-chat-call-card { margin: 4px 0; padding: 10px 12px; border-radius: var(--dsw-radius-md,12px); border: 0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22)); background: var(--dsw-specific-menu,rgba(128,128,128,.08)); font-family: var(--dsw-font-family,inherit); display: flex; flex-direction: column; gap: 6px; transition: border-color .14s ease, background-color .14s ease; }\n.dvl-chat-call-clickable { cursor: pointer; }\n.dvl-chat-call-clickable:hover { border-color: var(--dsw-alias-state-business-primary,#4d6bfe); background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12)); }\n.dvl-header-calls-btn { display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 9px; border-radius: var(--dsw-radius-sm,8px); border: 0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22)); background: transparent; color: var(--dsw-alias-label-secondary,inherit); font-family: var(--dsw-font-family,inherit); font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap; transition: background-color .14s ease, border-color .14s ease, color .14s ease; }\n.dvl-header-calls-btn:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12)); border-color: var(--dsw-alias-state-business-primary,#4d6bfe); color: var(--dsw-alias-label-primary,inherit); }\n.dvl-chat-call-head { display: flex; align-items: center; gap: 8px; min-width: 0; }\n.dvl-chat-call-icon { display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-state-business-primary,#4d6bfe); flex: none; }\n.dvl-chat-call-title { font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-primary,inherit); flex: none; }\n.dvl-chat-call-meta { font-size: 11.5px; color: var(--dsw-alias-label-caption,#81858c); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n.dvl-chat-call-open { flex: none; white-space: nowrap; }\n.dvl-chat-call-body { font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-secondary,inherit); white-space: pre-wrap; word-break: break-word; }\n\n.dvl-sb-title { display: inline-flex; align-items: center; gap: 6px; }\n.dvl-sb-title-icon { display: inline-flex; align-items: center; color: var(--dsw-alias-state-business-primary,#4d6bfe); }\n.dvl-sb-root { height: 100%; overflow: auto; padding: 14px 16px 20px; box-sizing: border-box; display: flex; flex-direction: column; gap: 12px; font-family: var(--dsw-font-family,inherit); color: var(--dsw-alias-label-primary,inherit); }\n.dvl-sb-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-bottom: 8px; border-bottom: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16)); }\n.dvl-sb-heading { display: flex; align-items: center; gap: 7px; font-size: 13.5px; font-weight: 600; }\n.dvl-sb-heading-icon { display: inline-flex; color: var(--dsw-alias-state-business-primary,#4d6bfe); }\n.dvl-sb-actions { display: flex; align-items: center; gap: 6px; }\n.dvl-sb-content { display: flex; flex-direction: column; gap: 14px; }\n.dvl-sb-meta { display: flex; flex-wrap: wrap; gap: 6px; }\n.dvl-sb-chip { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14)); color: var(--dsw-alias-label-secondary,inherit); }\n.dvl-sb-section { display: flex; flex-direction: column; gap: 8px; }\n.dvl-sb-summary { padding: 10px 12px; border-radius: var(--dsw-radius-md,10px); background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.08)); border: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14)); font-size: 13px; line-height: 19px; white-space: pre-wrap; word-break: break-word; }\n.dvl-sb-transcript { display: flex; flex-direction: column; gap: 8px; }\n.dvl-sb-turn { padding: 8px 10px; border-radius: var(--dsw-radius-sm,8px); border: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14)); background: var(--dsw-specific-selector,rgba(128,128,128,.06)); display: flex; flex-direction: column; gap: 3px; }\n.dvl-sb-turn-ai { border-left: 2px solid var(--dsw-alias-state-business-primary,#4d6bfe); }\n.dvl-sb-turn-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11px; }\n.dvl-sb-turn-role { font-weight: 600; color: var(--dsw-alias-label-primary,inherit); }\n.dvl-sb-turn-ai .dvl-sb-turn-role { color: var(--dsw-alias-state-business-primary,#4d6bfe); }\n.dvl-sb-turn-time { color: var(--dsw-alias-label-caption,#81858c); }\n.dvl-sb-turn-text { font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-secondary,inherit); white-space: pre-wrap; word-break: break-word; }\n.dvl-sb-file { font-size: 11px; color: var(--dsw-alias-label-caption,#81858c); word-break: break-all; padding-top: 4px; border-top: 0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.12)); }\n.dvl-sb-list { display: flex; flex-direction: column; gap: 8px; }\n.dvl-sb-item { text-align: left; width: 100%; padding: 10px 12px; border-radius: var(--dsw-radius-md,10px); border: 0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18)); background: var(--dsw-specific-selector,rgba(128,128,128,.06)); color: inherit; cursor: pointer; display: flex; flex-direction: column; gap: 5px; transition: background-color .14s ease, border-color .14s ease; }\n.dvl-sb-item:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14)); border-color: var(--dsw-alias-state-business-primary,#4d6bfe); }\n.dvl-sb-item-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; }\n.dvl-sb-item-date { font-weight: 600; color: var(--dsw-alias-label-primary,inherit); }\n.dvl-sb-item-meta { color: var(--dsw-alias-label-caption,#81858c); flex: none; }\n.dvl-sb-item-summary { font-size: 12.5px; line-height: 17px; color: var(--dsw-alias-label-secondary,inherit); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }\n.dvl-sb-empty { font-size: 12.5px; color: var(--dsw-alias-label-caption,#81858c); padding: 12px 0; }\n.dvl-sb-error { font-size: 12px; color: var(--dsw-alias-state-error-primary,#ef4444); padding: 8px 10px; border-radius: 8px; background: rgba(239,68,68,.1); }";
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

var { phaseKeyOf, phaseLabelOf } = require('../store.js');
var { formatDuration } = require('../utils/format.js');

function createOverlayComponents(el, icons, rt) {
  function AmbientGlowOverlay() {
    var s = rt.useStore();
    var active = s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.phase === 'thinking';
    if (!active) return null;
    var pk = s.errorText ? 'error' : (s.userMuted && s.phase !== 'speaking' ? 'muted' : phaseKeyOf(s));
    return el('div', {
      className: 'dvl-global-ambient',
      ref: function (n) { rt.glow.refs.ambient = n; },
      'data-dvl-phase': pk,
      'aria-hidden': 'true',
    },
      el('div', { className: 'dvl-global-beam' }),
      el('div', { className: 'dvl-global-beam-2' }),
      s.glowStyle !== 'aurora' ? el('canvas', {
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
    return el('div', { className: 'dvl-float-pill', 'data-dvl-phase': pk },
      el('span', { className: 'dvl-orb dvl-orb-' + pk }),
      el('span', { className: 'dvl-float-label' },
        s.errorText ? s.errorText : (phaseLabelOf(s) + (s.liveActive ? ' · ' + formatDuration(s.callElapsedSec) : ''))
      ),
      s.liveActive ? el('button', {
        type: 'button',
        className: 'dvl-icon-btn dvl-btn-end',
        title: 'Завершить лайв-чат',
        onClick: rt.session.stopLive,
      }, icons.IconClose(12)) : el('button', {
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
  "packages/client/src/ui/LiveCallButton.js": {
    deps: {"../store.js":"packages/client/src/store.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { phaseKeyOf } = require('../store.js');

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
        if (!node || node.tagName !== 'BUTTON' || node === btn || node.classList.contains('dvl-call-btn')) return false;
        if (node.hasAttribute('aria-busy') || node.hasAttribute('data-sending')) return true;
        var al = (node.getAttribute('aria-label') || '').toLowerCase();
        return /отправ|останов|продолж|send|stop|continue/.test(al);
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
        btn.style.setProperty('order', '99', 'important');
        btn.style.setProperty('margin-left', '0', 'important');

        if (emptyDraft) {
          for (var hi = 0; hi < sendNodes.length; hi++) sendNodes[hi].style.setProperty('display', 'none', 'important');
          if (st.liveActive) btn.style.setProperty('display', 'none', 'important');
          else btn.style.removeProperty('display');
        } else {
          for (var ri = 0; ri < sendNodes.length; ri++) sendNodes[ri].style.removeProperty('display');
          btn.style.setProperty('display', 'none', 'important');
        }

        if (card) {
          if (st.liveActive || st.phase === 'speaking' || st.phase === 'connecting') {
            card.setAttribute('data-dvl-card-live', phaseKeyOf(st));
          } else {
            card.removeAttribute('data-dvl-card-live');
            card.style.removeProperty('--dvl-glow');
            card.style.removeProperty('--dvl-energy');
          }
        }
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
          card.style.removeProperty('--dvl-glow');
          card.style.removeProperty('--dvl-energy');
          if (rt.glow.refs.card === card) rt.glow.refs.card = null;
        }
      };
    }, []);

    var pk = phaseKeyOf(s);
    var active = s.liveActive;
    var connecting = s.phase === 'connecting';
    var tip = active
      ? ('Завершить лайв-чат' + (s.hotkey ? ' (' + s.hotkey + ')' : ''))
      : ('Начать голосовой лайв-чат' + (s.hotkey ? ' (' + s.hotkey + ')' : ''));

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
      onClick: function () { rt.session.toggleLive(sessionId); },
    }, content);
  };
}

module.exports = { createLiveCallButton: createLiveCallButton };
    }
  },
  "packages/client/src/ui/LiveVoiceDock.js": {
    deps: {"../store.js":"packages/client/src/store.js","../utils/format.js":"packages/client/src/utils/format.js","../transport/rpc.js":"packages/client/src/transport/rpc.js","./SpokenCaption.js":"packages/client/src/ui/SpokenCaption.js","./TtsSettingsSection.js":"packages/client/src/ui/TtsSettingsSection.js","./SttSettingsSection.js":"packages/client/src/ui/SttSettingsSection.js","./SpeedPopover.js":"packages/client/src/ui/SpeedPopover.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { phaseKeyOf, phaseLabelOf } = require('../store.js');
var { normalizeSpeechRate, formatSpeechRate, formatDuration } = require('../utils/format.js');
var { rpc } = require('../transport/rpc.js');
var { createSpokenCaption } = require('./SpokenCaption.js');
var { renderTtsSettingsSection } = require('./TtsSettingsSection.js');
var { renderSttSettingsSection } = require('./SttSettingsSection.js');
var { renderSpeedPopover } = require('./SpeedPopover.js');

function createLiveVoiceDock(React, el, icons, rt) {
  var SpokenCaption = createSpokenCaption(el);

  return function LiveVoiceDock(props) {
    var s = rt.useStore();
    var sessionId = props && props.sessionId ? String(props.sessionId) : '';
    var wrapRef = React.useRef(null);
    var speedPopRef = React.useRef(null);
    var speedBtnRef = React.useRef(null);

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

    React.useEffect(function () {
      rt.store.set({ dockCount: rt.store.get().dockCount + 1 });
      if (sessionId) rt.session.bindActiveSession(sessionId);
      return function () { rt.store.set({ dockCount: Math.max(0, rt.store.get().dockCount - 1) }); };
    }, [sessionId]);

    React.useEffect(function () {
      if (s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.phase === 'thinking') {
        rt.glow.ensureWaveformLoop();
      }
    }, [s.liveActive, s.phase]);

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
    });

    var visible = s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.drawerOpen || !!s.errorText || !!s.switchStatus;
    if (!visible) return null;

    var pk = phaseKeyOf(s);
    var label = phaseLabelOf(s);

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
          title: 'Остановить текущий шаг агента',
          onClick: function () {
            rpc('voice.agent.cancel', { id: sessionId || s.activeSessionId });
            rt.store.markLocal({ phase: s.userMuted ? 'ready' : 'listening', agentProgress: null, chatProgress: null });
            if (s.liveActive && !s.userMuted) rt.session.ensureSttListening();
          },
        }, 'Прервать')
      );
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
    },
      el('div', { className: 'dvl-dock-ambient', 'aria-hidden': 'true' }),
      renderSpeedPopover(el, rt, s, speedPopRef),
      el('div', { className: 'dvl-dock-panel' },
        el('div', { className: 'dvl-aurora', 'aria-hidden': 'true' }),
        el('div', { className: 'dvl-aurora-2', 'aria-hidden': 'true' }),
        el('div', { className: 'dvl-dock-head' },
          el('div', { className: 'dvl-status-group', onDoubleClick: rt.glow.toggleGlowStyle },
            el('span', { className: 'dvl-dots dvl-dots-' + pk, 'aria-hidden': 'true' },
              el('span', { key: 'a', className: 'dvl-dot-p' }),
              el('span', { key: 'b', className: 'dvl-dot-p' }),
              el('span', { key: 'c', className: 'dvl-dot-p' })
            ),
            el('span', { className: 'dvl-status-label' }, label),
            s.liveActive ? el('span', { className: 'dvl-timer' }, formatDuration(s.callElapsedSec)) : null
          ),
          el('div', { className: 'dvl-spacer', 'aria-hidden': 'true' }),
          el('div', { className: 'dvl-actions' },
            s.liveActive ? el('button', {
              type: 'button',
              className: 'dvl-icon-btn' + (s.userMuted ? ' dvl-icon-btn-muted' : ''),
              title: s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон',
              'aria-label': s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон',
              onClick: rt.session.toggleUserMute,
            }, s.userMuted ? icons.IconMicOff(14) : icons.IconMic(14)) : null,
            (s.liveActive || s.phase === 'speaking' || s.drawerOpen) ? el('button', {
              type: 'button',
              className: 'dvl-icon-btn' + (s.speakerMuted ? ' dvl-icon-btn-muted' : ''),
              title: s.speakerMuted ? 'Включить звук ответа' : 'Заглушить звук ответа',
              'aria-label': s.speakerMuted ? 'Включить звук ответа' : 'Заглушить звук ответа',
              'aria-pressed': s.speakerMuted ? 'true' : 'false',
              onClick: rt.session.toggleSpeakerMute,
            }, s.speakerMuted ? icons.IconVolumeOff(14) : icons.IconVolume(14)) : null,
            (s.liveActive || s.phase === 'speaking' || s.drawerOpen) ? el('button', {
              type: 'button',
              ref: speedBtnRef,
              className: 'dvl-icon-btn dvl-speed-btn' + ((s.speedOpen || normalizeSpeechRate(s.speechRate) !== 1) ? ' dvl-icon-btn-active' : ''),
              title: 'Скорость речи: ' + formatSpeechRate(s.speechRate),
              'aria-label': 'Скорость речи ' + formatSpeechRate(s.speechRate),
              'aria-expanded': s.speedOpen ? 'true' : 'false',
              onClick: function () { rt.store.set({ speedOpen: !rt.store.get().speedOpen }); },
            }, icons.IconSpeed(14), icons.IconChevronUp(s.speedOpen, 10)) : null,
            el('button', {
              type: 'button',
              className: 'dvl-icon-btn' + (s.drawerOpen ? ' dvl-icon-btn-active' : ''),
              title: 'Настройки',
              'aria-label': 'Настройки',
              onClick: function () {
                var next = !rt.store.get().drawerOpen;
                rt.store.set({ drawerOpen: next, speedOpen: false });
                if (next) rt.session.refreshThreads();
              },
            }, icons.IconSettings(14)),
            s.liveActive ? el('span', { className: 'dvl-vsep', 'aria-hidden': 'true' }) : null,
            s.liveActive ? el('button', {
              type: 'button',
              className: 'dvl-end-pill',
              title: 'Завершить лайв-чат',
              'aria-label': 'Завершить лайв-чат',
              onClick: rt.session.stopLive,
            }, icons.IconClose(12), el('span', null, 'Завершить')) : el('button', {
              type: 'button',
              className: 'dvl-icon-btn',
              title: 'Скрыть панель',
              'aria-label': 'Скрыть панель',
              onClick: function () { rt.store.set({ drawerOpen: false, errorText: '' }); },
            }, icons.IconClose(14))
          )
        ),
        captionNode,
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
        drawerNode
      )
    );
  };
}

module.exports = { createLiveVoiceDock: createLiveVoiceDock };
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
    var activeIdx = progress <= 0 ? 0 : Math.min(words.length - 1, Math.floor(progress * words.length));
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
    deps: {"../../../shared/catalog.js":"packages/shared/catalog.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { DEFAULT_GEMINI_STT_MODEL } = require('../../../shared/catalog.js');

function renderSttSettingsSection(el, rt, s) {
  var currentStt = (s.models && s.models.stt) || DEFAULT_GEMINI_STT_MODEL;
  var activeBackend = s.sttBackend;
  var sttInfo = s.sttStatus;
  var fwReady = !!(sttInfo && sttInfo.fasterWhisperInstalled);
  var statusKnown = !!sttInfo;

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

  var largeMs = modelStatus('large-v3');
  var autoAvailable = !statusKnown || (fwReady && largeMs && largeMs.installed);
  var backendLabel = '';
  if (activeBackend && activeBackend.active === 'whisper') {
    var wName = String(activeBackend.model || 'faster-whisper:large-v3').replace(/^faster-whisper:/i, '');
    backendLabel = 'Активно: Faster-Whisper (' + wName + ')' + (activeBackend.fallback ? ' · автопереключение' : '');
  } else if (activeBackend && activeBackend.active === 'gemini') {
    backendLabel = 'Активно: Gemini Live';
  } else if (currentStt === 'auto') {
    if (statusKnown && !fwReady) backendLabel = 'Авто: сейчас только Gemini (локальный резерв не установлен)';
    else if (statusKnown && largeMs && !largeMs.installed) backendLabel = 'Авто: скачайте Large v3 для локального резерва';
    else backendLabel = 'Режим авто: при сбое Gemini переключится на Faster-Whisper Large v3';
  } else if (currentStt.indexOf('faster-whisper:') === 0) {
    var selName = currentStt.slice('faster-whisper:'.length);
    var selMs = modelStatus(selName);
    if (statusKnown && !fwReady) backendLabel = 'Локальный Faster-Whisper не установлен';
    else if (statusKnown && selMs && !selMs.installed) backendLabel = 'Модель ' + selName + ' не скачана (' + (selMs.approxSize || '') + ')';
    else if (fwReady) backendLabel = 'Локально · ' + (sttInfo.cudaAvailable ? 'CUDA' : 'CPU') + (selMs && selMs.installed ? ' · установлено' : '');
    else backendLabel = 'Локально на GPU без облачных лимитов';
  }

  var installCmd = (sttInfo && sttInfo.installCommand) || 'pip install faster-whisper';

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
        el('option', { value: 'faster-whisper:tiny', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Tiny (локально, ультрабыстрая)', 'tiny'))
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
  GEMINI_VOICES,
  CARTESIA_FALLBACK_VOICES,
  normalizeTtsModel,
  isCartesiaModel,
} = require('../../../shared/catalog.js');
var { rpc } = require('../transport/rpc.js');
var { languageLabel, collectAvailableLanguages } = require('../utils/format.js');
var { applyVoiceFilters } = require('../services/catalog.js');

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
  var cartesiaCatalogVoices = buildCartesiaOptions(s.ttsVoices);
  var voiceCatalogReady = cartesiaCatalogVoices.length > 0;
  var cartesiaVoices = voiceCatalogReady ? cartesiaCatalogVoices : CARTESIA_FALLBACK_VOICES;
  var allVoices = isCartesia ? cartesiaVoices : GEMINI_VOICES;
  var genderFilter = s.ttsGenderFilter || 'all';
  var languageFilter = (s.models && s.models.language) || 'ru';
  var filteredVoices = applyVoiceFilters(allVoices, genderFilter, languageFilter, isCartesia, voiceCatalogReady);
  var currentVoice = (s.models && s.models.voice) || (allVoices[0] ? allVoices[0].value : 'Kore');
  var hasCurrent = filteredVoices.some(function (v) { return v.value === currentVoice; });
  var effectiveVoice = hasCurrent ? currentVoice : (filteredVoices[0] ? filteredVoices[0].value : '');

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
          var nextPool = nextIsCartesia ? cartesiaVoices : GEMINI_VOICES;
          var stNow = rt.store.get();
          var g = stNow.ttsGenderFilter || 'all';
          var langNow = (stNow.models && stNow.models.language) || 'ru';
          var nextFiltered = applyVoiceFilters(nextPool, g, langNow, nextIsCartesia, voiceCatalogReady);
          if (!nextFiltered.length) nextFiltered = nextPool;
          var nextVoice = (nextFiltered[0] && nextFiltered[0].value) || (nextPool[0] && nextPool[0].value) || 'Kore';
          var curVoice = (stNow.models && stNow.models.voice) || '';
          var keepVoice = nextPool.some(function (v) { return v.value === curVoice; });
          var patch = { ttsModel: val };
          var nextModels = Object.assign({}, stNow.models || {}, { tts: val });
          if (!keepVoice) { patch.voiceName = nextVoice; nextModels.voice = nextVoice; }
          rt.store.set({ models: nextModels });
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
        )
      )
    ),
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
            var nextList = applyVoiceFilters(allVoices, g, langNow, isCartesia, voiceCatalogReady);
            var cur = (stNow.models && stNow.models.voice) || 'Kore';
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
            rt.store.set({ models: nextModels });
            rt.catalog.switchVoiceConfig(patch, 'Применяю настройки озвучки…');
            if (isCartesia && !voiceCatalogReady) rt.catalog.loadTtsVoices(false);
          },
        },
          el('option', { value: 'auto' }, 'Авто (все голоса)'),
          collectAvailableLanguages(cartesiaCatalogVoices, languageFilter).map(function (code) {
            return el('option', { key: code, value: code }, languageLabel(code));
          })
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
          ? filteredVoices.map(function (v) { return el('option', { key: v.value, value: v.value }, v.label); })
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
    deps: {"../services/calls.js":"packages/client/src/services/calls.js","../transport/rpc.js":"packages/client/src/transport/rpc.js","../utils/format.js":"packages/client/src/utils/format.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { parseCallMarkerArgs } = require('../services/calls.js');
var { rpc } = require('../transport/rpc.js');
var { formatCallClock, formatCallDurationLabel } = require('../utils/format.js');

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

    var onOpen = function () {
      if (rt.calls.openVoiceSummaryInSidebar(cardSessionId, callId)) return;
      setFallbackOpen(!fallbackOpen);
      if (callId && (!cached || !Array.isArray(cached.entries) || !cached.entries.length)) {
        rpc('voice.calls.get', { id: callId }).then(function (res) {
          if (res && res.ok && res.call) rt.calls.cacheCallSummary(res.call);
        });
      }
    };

    var metaParts = [];
    if (count) metaParts.push(String(count) + ' репл.');
    if (startedAt && endedAt && endedAt >= startedAt) metaParts.push(formatCallDurationLabel(startedAt, endedAt));
    if (endedAt) metaParts.push(formatCallClock(endedAt));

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
        el('button', {
          type: 'button',
          className: 'dvl-text-btn dvl-chat-call-open',
          onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); onOpen(); },
        }, s.sidebarRightReady ? 'Открыть в боковой панели' : (fallbackOpen ? 'Скрыть текст' : 'Показать текст'))
      ),
      el('div', { className: 'dvl-chat-call-body' },
        summaryText ? summaryText : (isPending ? el('span', { className: 'dvl-shimmer' }, 'Готовлю итог разговора…') : 'Сводка голосового звонка')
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
  function svg(viewBox, size, kids, extraClass) {
    return el('svg', {
      viewBox: viewBox || '0 0 16 16',
      width: size || 16,
      height: size || 16,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      className: extraClass || undefined,
      'aria-hidden': 'true',
    }, kids);
  }

  return {
    IconWave: function (size) {
      return svg('0 0 16 16', size || 16, [
        el('path', { key: '1', d: 'M2 6.5v3' }),
        el('path', { key: '2', d: 'M5 4v8' }),
        el('path', { key: '3', d: 'M8 2.2v11.6' }),
        el('path', { key: '4', d: 'M11 4.5v7' }),
        el('path', { key: '5', d: 'M14 6.5v3' }),
      ]);
    },
    IconMic: function (size) {
      return svg('0 0 16 16', size || 15, [
        el('rect', { key: '1', x: 5.5, y: 2, width: 5, height: 8, rx: 2.5 }),
        el('path', { key: '2', d: 'M3.2 7.8a4.8 4.8 0 0 0 9.6 0' }),
        el('path', { key: '3', d: 'M8 12.6V14.5' }),
      ]);
    },
    IconMicOff: function (size) {
      return svg('0 0 16 16', size || 15, [
        el('path', { key: '1', d: 'M10.5 7.5V4.5a2.5 2.5 0 0 0-4.7-1.2' }),
        el('path', { key: '2', d: 'M5.5 6.8V7.5a2.5 2.5 0 0 0 4.3 1.7' }),
        el('path', { key: '3', d: 'M3.2 7.8a4.8 4.8 0 0 0 7.7 3.8' }),
        el('path', { key: '4', d: 'M12.8 7.8a4.7 4.7 0 0 1-.6 2.3' }),
        el('path', { key: '5', d: 'M8 12.6V14.5' }),
        el('path', { key: '6', d: 'M2.2 2.2l11.6 11.6' }),
      ]);
    },
    IconVolume: function (size) {
      return svg('0 0 16 16', size || 15, [
        el('path', { key: '1', d: 'M2.5 6.2H5L8.2 3.3v9.4L5 9.8H2.5z' }),
        el('path', { key: '2', d: 'M10.8 5.6a3.4 3.4 0 0 1 0 4.8' }),
        el('path', { key: '3', d: 'M12.6 3.9a5.8 5.8 0 0 1 0 8.2' }),
      ]);
    },
    IconVolumeOff: function (size) {
      return svg('0 0 16 16', size || 15, [
        el('path', { key: '1', d: 'M2.5 6.2H5L8.2 3.3v9.4L5 9.8H2.5z' }),
        el('path', { key: '2', d: 'M10.6 6l3.4 4' }),
        el('path', { key: '3', d: 'M14 6l-3.4 4' }),
      ]);
    },
    IconClose: function (size) {
      return svg('0 0 16 16', size || 14, [
        el('path', { key: '1', d: 'M4 4l8 8' }),
        el('path', { key: '2', d: 'M12 4l-8 8' }),
      ]);
    },
    IconSettings: function (size) {
      return svg('0 0 16 16', size || 14, [
        el('circle', { key: 'c', cx: 8, cy: 8, r: 2.2 }),
        el('path', { key: 'p', d: 'M6.8 2h2.4l.4 1.6a4.8 4.8 0 0 1 1.2.7l1.5-.6 1.2 2.1-1.2 1.1c.1.4.1.8 0 1.2l1.2 1.1-1.2 2.1-1.5-.6a4.8 4.8 0 0 1-1.2.7L9.2 14H6.8l-.4-1.6a4.8 4.8 0 0 1-1.2-.7l-1.5.6-1.2-2.1 1.2-1.1a4.8 4.8 0 0 1 0-1.2L2.5 6.8l1.2-2.1 1.5.6a4.8 4.8 0 0 1 1.2-.7L6.8 2z' }),
      ]);
    },
    IconVoiceDoc: function (props) {
      var size = (props && typeof props.size === 'number') ? props.size : (typeof props === 'number' ? props : 16);
      return svg('0 0 16 16', size, [
        el('path', { key: '1', d: 'M4 2.5h5.5L12.5 5.5v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z' }),
        el('path', { key: '2', d: 'M5.5 8.5v1.6' }),
        el('path', { key: '3', d: 'M7.8 7v4.6' }),
        el('path', { key: '4', d: 'M10.1 8.5v1.6' }),
      ]);
    },
    IconChevron: function (open, size) {
      return svg('0 0 16 16', size || 13, [
        el('path', { key: '1', d: 'M6 4l4 4-4 4' }),
      ], 'dvl-chev' + (open ? ' dvl-chev-open' : ''));
    },
    IconChevronUp: function (open, size) {
      return svg('0 0 16 16', size || 10, [
        el('path', { key: '1', d: open ? 'M4 6.5l4 4 4-4' : 'M4 9.5l4-4 4 4' }),
      ]);
    },
    IconSpeed: function (size) {
      return svg('0 0 16 16', size || 15, [
        el('path', { key: '1', d: 'M3.1 11.4a5.8 5.8 0 1 1 9.8 0' }),
        el('path', { key: '2', d: 'M8 9.2l2.7-2.9' }),
        el('circle', { key: '3', cx: 8, cy: 9.4, r: 1, fill: 'currentColor', stroke: 'none' }),
      ]);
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

function formatVoiceError(code, rawMessage) {
  var msg = String(rawMessage || code || '').trim();
  var lower = (String(code || '') + ' ' + msg).toLowerCase();
  if (/429|resource_exhausted|quota|rate.?limit|too many requests|per.?day|per.?minute|exceeded.*limit/.test(lower)) {
    return 'Достигнут лимит запросов или квоты модели Gemini. Подождите немного или смените TTS-модель в настройках.';
  }
  if (/token|credit|balance|billing|insufficient|payment|fund|depleted/.test(lower)) {
    return 'Закончились токены или квота аккаунта модели. Проверьте баланс/тариф API или выберите другую модель.';
  }
  if (/tts_auth|stt_auth|api[ _-]?key|unauthenticated|permission_denied|401|403/.test(lower)) {
    return 'Ошибка доступа к API (проверьте GEMINI_API_KEY / GOOGLE_API_KEY / CARTESIA_API_KEY).';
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
};
    }
  },
  "packages/shared/catalog.js": {
    deps: {},
    fn: function (module, exports, require, __dirname) {
'use strict';

var DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
var DEFAULT_GEMINI_STT_MODEL = 'gemini-transcribe-live-1';
var DEFAULT_GEMINI_VOICE = 'Kore';
var DEFAULT_CARTESIA_MODEL = 'sonic-3.6';
var DEFAULT_WHISPER_MODEL = 'large-v3';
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

var RETIRED_CARTESIA_MODELS = new Set(['sonic', 'sonic-2', 'sonic-turbo', 'sonic-latest']);

var GEMINI_VOICES = Object.freeze([
  Object.freeze({ value: 'Kore', label: 'Kore (женский)', gender: 'female' }),
  Object.freeze({ value: 'Aoede', label: 'Aoede (женский)', gender: 'female' }),
  Object.freeze({ value: 'Zephyr', label: 'Zephyr (женский)', gender: 'female' }),
  Object.freeze({ value: 'Puck', label: 'Puck (мужской)', gender: 'male' }),
  Object.freeze({ value: 'Charon', label: 'Charon (мужской)', gender: 'male' }),
  Object.freeze({ value: 'Fenrir', label: 'Fenrir (мужской)', gender: 'male' }),
]);

var SUPPORTED_GEMINI_VOICE_NAMES = Object.freeze(['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Zephyr']);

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
  return trimmed;
}

function normalizeSpeechRate(raw) {
  var n = typeof raw === 'number' ? raw : parseFloat(raw);
  if (!isFinite(n)) return 1;
  return Math.max(0.5, Math.min(2.5, Math.round(n * 100) / 100));
}

function parseWhisperModel(modelId, fallback) {
  var fb = fallback || DEFAULT_WHISPER_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('faster-whisper:') === 0) {
    return s.slice('faster-whisper:'.length).trim() || fb;
  }
  return s && s.toLowerCase() !== 'auto' ? s : fb;
}

module.exports = {
  DEFAULT_GEMINI_TTS_MODEL: DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_STT_MODEL: DEFAULT_GEMINI_STT_MODEL,
  DEFAULT_GEMINI_VOICE: DEFAULT_GEMINI_VOICE,
  DEFAULT_CARTESIA_MODEL: DEFAULT_CARTESIA_MODEL,
  DEFAULT_WHISPER_MODEL: DEFAULT_WHISPER_MODEL,
  CARTESIA_VOICES_VERSION: CARTESIA_VOICES_VERSION,
  CARTESIA_TTS_VERSION: CARTESIA_TTS_VERSION,
  DEFAULT_SAMPLE_RATE: DEFAULT_SAMPLE_RATE,
  GEMINI_TTS_MODELS: GEMINI_TTS_MODELS,
  CARTESIA_TTS_MODELS: CARTESIA_TTS_MODELS,
  RETIRED_CARTESIA_MODELS: RETIRED_CARTESIA_MODELS,
  GEMINI_VOICES: GEMINI_VOICES,
  SUPPORTED_GEMINI_VOICE_NAMES: SUPPORTED_GEMINI_VOICE_NAMES,
  GEMINI_VOICE_GENDERS: GEMINI_VOICE_GENDERS,
  CARTESIA_FALLBACK_VOICES: CARTESIA_FALLBACK_VOICES,
  FALLBACK_LANGUAGES: FALLBACK_LANGUAGES,
  isCartesiaModel: isCartesiaModel,
  normalizeCartesiaModelId: normalizeCartesiaModelId,
  normalizeTtsModel: normalizeTtsModel,
  normalizeSpeechRate: normalizeSpeechRate,
  parseWhisperModel: parseWhisperModel,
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
  SPEAK_CAP: 3,
  QUEUE_ABS_CAP: 20,
  THROTTLE_MS: 8000,
  CAPTIONS_MAX: 50,
  ROUTER_TIMEOUT_MS: 8000,
  VOICE_CHAT_TIMEOUT_MS: 12000,
  VOICE_CHAT_OUTPUT_TOKENS: 360,
  VOICE_CHAT_HISTORY_TURNS: 8,
  VOICE_CHAT_MAX_INPUT_CHARS: 4000,
  CARTESIA_VOICES_TTL_MS: 5 * 60 * 1000,
  STT_STATUS_TTL_MS: 60 * 1000,
  HELPER_READY_TIMEOUT_MS: 5000,
  REPLY_WATCH_MAX_MS: 20 * 60 * 1000,
  REPLY_MAX_CHARS: 1100,
  CALL_SUMMARY_TIMEOUT_MS: 15000,
  IDLE_WARN_MS: 5 * 60 * 1000,
  IDLE_DROP_MS: 2 * 60 * 1000,
  BARGE_IN_GRACE_MS: 350,
  BARGE_IN_HOLD_MS: 260,
  BARGE_IN_PREROLL_MAX: 7,
  BARGE_IN_VERIFY_MS: 1400,
});

var WHISPER_MODEL_SIZES = Object.freeze({
  'large-v3': '~3 ГБ',
  small: '~460 МБ',
  base: '~145 МБ',
  tiny: '~75 МБ',
});

var VOICE_DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'ptt',
  voiceName: 'Kore',
  ttsModel: 'gemini-3.8-flash-lite-tts',
  language: 'ru',
  ttsGenderFilter: 'all',
  speakerMuted: false,
  speechRate: 1,
  sttModel: 'gemini-transcribe-live-1',
  sttLanguage: undefined,
  vadSensitivity: 0.5,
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
  sttModel: { type: 'string', description: 'STT model: gemini-transcribe-live-1, auto, or faster-whisper:<size>' },
  sttLanguage: { type: 'string', description: 'Optional STT language hint' },
  vadSensitivity: { type: 'number', description: 'Voice activity detection sensitivity 0..1' },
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
  WHISPER_MODEL: 'DSH_WHISPER_MODEL',
  WHISPER_PYTHON: 'DSH_WHISPER_PYTHON',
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
var SESSION_CONTEXT_QUESTION_RE = /(?:на\s+ч[её]м\s+(?:мы\s+)?остановил|где\s+(?:мы\s+)?остановил|что\s+(?:мы\s+)?делал|какая\s+(?:была\s+)?(?:последн[а-яё]*\s+)?задач|продолжим|продолжить|напомни.*(?:задач|делал|говор|останов)|о\s+ч[её]м\s+(?:мы\s+)?говор|предыдущ[а-яё]*\s+(?:задач|переписк|разговор|сообщен)|истори[юяей]\s+(?:чата|разговора|переписки)|what\s+were\s+we\s+doing|where\s+did\s+we\s+leave\s+off|last\s+task|previous\s+(?:task|chat|conversation)|continue\s+where)/i;
var STT_RESET_RE = /the operation was aborted|\b1008\b/i;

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
  var t = transcript.trim().toLowerCase().replace(/[.!?,…]+$/g, '').trim();
  t = t.replace(/^(?:ну|ладно|окей|ок|хорошо|всё|все|спасибо)\s+/i, '').trim();
  return /^(?:пока|до\s+свидания|прощай|до\s+встречи|всего\s+доброго|увидимся|спокойной\s+ночи|отключайся|заверши(?:ть)?\s+(?:разговор|лайв(?:\s+чат)?|звонок)|выключи(?:ть)?\s+лайв(?:\s+чат)?|конец\s+связи|хватит\s+на\s+сегодня|bye|goodbye|see\s+you|end\s+(?:voice|call|live))$/.test(t);
}

function goodbyeReplyText(language) {
  var lang = typeof language === 'string' ? language.trim().toLowerCase().split('-')[0] : 'ru';
  if (lang === 'en') return 'Bye! Let me know whenever you need me.';
  return 'До связи! Если понадоблюсь — зови.';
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

  var stopRe = new RegExp('^' + polite + '?(?:stop|cancel|interrupt|halt|pause)(?:\\s+(?:the|this))?(?:\\s+(?:current|active))?(?:\\s+(?:thread|task|agent|work|session))?(?:\\s+(?:called|named|about))?(?:\\s+(.+?))?[.!?]*$', 'i');
  var stop = text.match(stopRe);
  if (stop && (/^(?:please\s+)?(?:stop|cancel|interrupt|halt|pause)[.!?]*$/i.test(text) || /\b(?:thread|task|agent|work|session)\b/i.test(text))) {
    return { verb: 'interrupt', threadTitle: isNonEmptyString(stop[1]) ? stop[1].trim() : undefined };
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
  if (/^(?:пожалуйста\s+)?(?:стоп|хватит|прерви|останови(?:ть)?)(?:\s+(?:текущую|активную|эту))?(?:\s+(?:задачу|тред|агента|сессию|работу))?[.!?]*$/i.test(text)) {
    return { verb: 'interrupt' };
  }
  if (/^(?:пожалуйста\s+)?(?:статус|какой\s+статус|что\s+(?:сейчас\s+)?(?:происходит|запущено|работает|идёт|идет)|есть\s+прогресс|как\s+дела\s+с\s+(?:задачей|тредом))[.!?]*$/i.test(text)) {
    return { verb: 'status' };
  }
  return null;
}

module.exports = {
  hasOwn: hasOwn,
  isNonEmptyString: isNonEmptyString,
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
