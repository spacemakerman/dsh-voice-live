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
