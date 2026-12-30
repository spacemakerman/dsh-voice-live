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
