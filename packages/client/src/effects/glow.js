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
