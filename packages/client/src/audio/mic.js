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
