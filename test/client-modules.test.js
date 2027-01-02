'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  ONBOARD_HINT_KEYS,
  getActiveHintStep,
  areHintsActive,
  createStore,
  phaseKeyOf,
  phaseLabelOf,
  GLOW_MODES,
  normalizeGlowStyle,
  normalizeGlowBrightness,
} = require('../packages/client/src/store.js');
const {
  formatCallReasonLabel,
  formatDuration,
  formatSpeechRate,
  speechRateIndex,
  formatVoiceError,
  isTransientSttResetMessage,
  languageLabel,
  collectAvailableLanguages,
  formatPendingStatus,
} = require('../packages/client/src/utils/format.js');
const { applyVoiceFilters } = require('../packages/client/src/services/catalog.js');
const { parseCallMarkerArgs, parseCallIdFromAddress } = require('../packages/client/src/services/calls.js');
const { parseCombo } = require('../packages/client/src/call/hotkey.js');
const { floatToInt16, encodePcm16 } = require('../packages/client/src/audio/mic.js');

const root = path.resolve(__dirname, '..');

test('store notifies subscribers and derives phase labels accurately', () => {
  const store = createStore();
  let seen = 0;
  const unsub = store.subscribe(() => { seen += 1; });
  assert.equal(store.get().providers.gemini, false);
  store.set({ liveActive: true, phase: 'listening', userMuted: true });
  assert.equal(seen, 1);
  assert.equal(phaseKeyOf(store.get()), 'muted');
  assert.equal(phaseLabelOf(store.get()), 'Микрофон выкл.');
  store.set({ liveActive: false, userMuted: false, errorText: 'boom' });
  assert.equal(phaseKeyOf(store.get()), 'error');
  unsub();
  store.set({ partial: 'ignored' });
  assert.equal(seen, 2);
});

test('language helpers merge catalog languages, pin ru/en, and include fallback list', () => {
  const fromCatalog = collectAvailableLanguages([{ language: 'de' }, { language: 'ja' }, { language: 'de' }], 'zh');
  assert.deepEqual(fromCatalog.slice(0, 2), ['ru', 'en']);
  assert.ok(fromCatalog.includes('de'));
  assert.ok(fromCatalog.includes('ja'));
  assert.ok(fromCatalog.includes('zh'));
  assert.equal(new Set(fromCatalog).size, fromCatalog.length);
  assert.match(languageLabel('de'), /\(de\)$/);
  assert.equal(languageLabel('auto'), 'Авто (все голоса)');
  assert.ok(collectAvailableLanguages([], 'ru').length > 20);
});

test('voice error formatting distinguishes quotas, auth, providers, and transient STT resets', () => {
  assert.equal(isTransientSttResetMessage('stt_net', 'WebSocket closed 1008'), true);
  assert.equal(isTransientSttResetMessage('stt_net', 'STT socket closed unexpectedly (1011: This model is currently experiencing high demand.)'), true);
  assert.match(formatVoiceError('tts_proto', '429 RESOURCE_EXHAUSTED quota'), /лимит/i);
  assert.match(formatVoiceError('tts_proto', 'insufficient balance'), /токены|квота/i);
  assert.match(formatVoiceError('tts_auth', '401 invalid api key'), /API/i);
  assert.match(formatVoiceError('stt_net', 'the operation was aborted'), /Переподключаю/i);

  const edgeErr = formatVoiceError(
    'tts_net',
    'ConnectionClosedBeforeAudio: The service closed the connection before sending any audio (close code 1006). Possible rate limiting.',
    'edge'
  );
  assert.match(edgeErr, /Edge TTS/i);
  assert.doesNotMatch(edgeErr, /Gemini/i);
  assert.match(formatVoiceError('tts_auth', 'MISSING_EDGE_TTS: pip install edge-tts>=7.3.0', 'edge'), /pip install/i);
  const cartesiaErr = formatVoiceError('tts_proto', 'Cartesia HTTP 429 quota exceeded', 'cartesia');
  assert.match(cartesiaErr, /Cartesia/i);
  assert.doesNotMatch(cartesiaErr, /Gemini/i);
  const sttErr = formatVoiceError('stt_net', 'WebSocket close code 1006');
  assert.doesNotMatch(sttErr, /Edge TTS/i);
  const sileroErr = formatVoiceError('tts_auth', 'MISSING_SILERO: install torch', 'silero');
  assert.match(sileroErr, /PyTorch/i);
  assert.doesNotMatch(sileroErr, /Gemini/i);
});

test('applyVoiceFilters keeps all languages under auto and filters by gender and locale', () => {
  const pool = [
    { value: '1', language: 'ru', gender: 'female' },
    { value: '2', language: 'ru', gender: 'male' },
    { value: '3', language: 'en-us', gender: 'female' },
  ];
  assert.equal(applyVoiceFilters(pool, 'all', 'auto', true, true).length, 3);
  assert.deepEqual(applyVoiceFilters(pool, 'female', 'ru', true, true).map((v) => v.value), ['1']);
  assert.deepEqual(applyVoiceFilters(pool, 'female', 'en', true, true).map((v) => v.value), ['3']);
});

test('call helpers, hotkey matcher, speech rate helpers, and PCM encoder behave accurately', () => {
  assert.equal(formatDuration(125), '02:05');
  assert.equal(formatSpeechRate(1.5), '1.5×');
  assert.equal(speechRateIndex(1.5), 3);
  assert.deepEqual(parseCallMarkerArgs('{"callId":"c1"}'), { callId: 'c1' });
  assert.deepEqual(parseCallMarkerArgs('{bad'), {});
  assert.equal(parseCallIdFromAddress('sidebar://voice-call-summary/content/call%2D1'), 'call-1');
  assert.equal(parseCombo('Ctrl+Shift+V', { altKey: false, ctrlKey: true, shiftKey: true, metaKey: false, code: 'KeyV' }), true);
  assert.equal(parseCombo('Ctrl+Shift+V', { altKey: false, ctrlKey: false, shiftKey: true, metaKey: false, code: 'KeyV' }), false);

  const i16 = floatToInt16(new Float32Array([-1, 0, 1]));
  assert.equal(i16[0], -32768);
  assert.equal(i16[1], 0);
  assert.equal(i16[2], 32767);
  assert.equal(encodePcm16(new Float32Array(320), 32000).byteLength, 160 * 2);
});

test('glow mode and brightness helpers support all four modes and clamp range', () => {
  assert.deepEqual(GLOW_MODES, ['off', 'aurora', 'grid', 'hybrid']);
  assert.equal(normalizeGlowStyle('off'), 'off');
  assert.equal(normalizeGlowStyle('aurora'), 'aurora');
  assert.equal(normalizeGlowStyle('grid'), 'grid');
  assert.equal(normalizeGlowStyle('hybrid'), 'hybrid');
  assert.equal(normalizeGlowStyle('unknown'), 'grid');
  assert.equal(createStore().get().glowStyle, 'grid');
  assert.equal(createStore().get().glowBrightness, 0.6);
  assert.equal(normalizeGlowBrightness(-0.5), 0);
  assert.equal(normalizeGlowBrightness(1.8), 1);
  assert.equal(normalizeGlowBrightness('0.35'), 0.35);
  assert.equal(normalizeGlowBrightness('bad'), 0.6);

  const dockCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/dock.css'), 'utf8');
  assert.match(dockCss, /\.dvl-glow-group \.dvl-speed-track\s*\{[^}]*flex:\s*none[^}]*height:\s*6px/);
});

test('glow grid centers dot row in gap between dock and composer and stops rAF when off', () => {
  const { computeGapMidY, computeGridOffset, createGlowController } = require('../packages/client/src/effects/glow.js');
  const mid = computeGapMidY({ bottom: 682, height: 100 }, { top: 694, height: 120 });
  assert.equal(mid, 688);
  const oy = computeGridOffset(mid, 10);
  assert.equal(oy, 3);
  // Every row center k*10 + oy + 5 hits 688 exactly
  assert.equal((mid - (oy + 5)) % 10, 0);
  assert.equal(computeGapMidY({ bottom: 700, height: 100 }, { top: 690, height: 120 }), null);

  const origRaf = globalThis.requestAnimationFrame;
  const origCancel = globalThis.cancelAnimationFrame;
  const scheduled = [];
  globalThis.requestAnimationFrame = (cb) => { scheduled.push(cb); return scheduled.length; };
  globalThis.cancelAnimationFrame = () => {};
  try {
    const store = createStore();
    store.set({ liveActive: true, phase: 'listening', glowStyle: 'off', glowBrightness: 0.6 });
    const glow = createGlowController({
      store,
      mic: { state: {} },
      playback: { state: {}, speakSync: { active: false } },
      ctx: { timeout() {} },
    });
    glow.ensureWaveformLoop();
    assert.equal(scheduled.length, 1);
    scheduled.shift()(16);
    assert.equal(scheduled.length, 0, 'loop must stop immediately when glow is off and not speaking');
    store.set({ glowStyle: 'hybrid', glowSuspended: true });
    glow.ensureWaveformLoop();
    scheduled.shift()(32);
    assert.equal(scheduled.length, 0, 'popover suspension should stop visual frames');
    store.set({ glowSuspended: false });
    glow.refreshGlow();
    assert.equal(scheduled.length, 1, 'return must restart the renderer');
    glow.stop();
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
  }
});

test('dock stylesheet keeps neutral switch bar and red error bar strictly separated', () => {
  const dockCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/dock.css'), 'utf8');
  const switchRule = dockCss.match(/\.dvl-switch-bar\{[^}]*\}/);
  const errorRule = dockCss.match(/\.dvl-error-bar\{[^}]*\}/);
  const beforeRule = dockCss.match(/\.dvl-dock-panel::before\s*\{[^}]*\}/);
  assert.ok(switchRule, 'missing .dvl-switch-bar');
  assert.ok(errorRule, 'missing .dvl-error-bar');
  assert.ok(beforeRule, 'missing .dvl-dock-panel::before');
  assert.doesNotMatch(switchRule[0], /danger|error|ef4444|239,\s*68,\s*68|red/i);
  assert.match(errorRule[0], /danger|error-primary/);
  assert.doesNotMatch(beforeRule[0], /backdrop-filter\s*:/i, 'avoid GPU compositor blur behind animated dock canvas');
});

test('glow controller caps canvas DPR, uses dirty-rect clearRect, throttles grid-only rAF and freezes quiet cache', (t) => {
  const { createGlowController } = require('../packages/client/src/effects/glow.js');
  const prevRaf = global.requestAnimationFrame;
  const prevCancel = global.cancelAnimationFrame;
  const prevDpr = global.devicePixelRatio;
  t.after(() => {
    if (prevRaf) global.requestAnimationFrame = prevRaf; else delete global.requestAnimationFrame;
    if (prevCancel) global.cancelAnimationFrame = prevCancel; else delete global.cancelAnimationFrame;
    if (prevDpr !== undefined) global.devicePixelRatio = prevDpr; else delete global.devicePixelRatio;
  });
  let frame = null;
  global.devicePixelRatio = 2;
  global.requestAnimationFrame = (fn) => { frame = fn; return 1; };
  global.cancelAnimationFrame = () => { frame = null; };
  const tick = (ts) => { const fn = frame; frame = null; if (fn) fn(ts); };

  const clears = [];
  let fills = 0;
  const fakeCtx = {
    setTransform() {},
    clearRect(x, y, w, h) { clears.push({ x, y, w, h }); },
    beginPath() {},
    moveTo() {},
    arc() {},
    fill() { fills += 1; },
  };
  const canvas = {
    clientWidth: 1000,
    clientHeight: 800,
    width: 0,
    height: 0,
    getContext: (kind) => (kind === '2d' ? fakeCtx : null),
  };

  const store = createStore();
  store.set({ liveActive: true, dockCount: 1, phase: 'listening', glowStyle: 'grid', glowBrightness: 0.6, userMuted: false, level: 0.5 });
  const glow = createGlowController({
    store,
    mic: { state: {} },
    playback: { state: {}, speakSync: { active: false } },
    ctx: { timeout() {} },
  });
  glow.refs.glowTarget = { isConnected: true, style: { setProperty() {} }, getBoundingClientRect: () => ({ left: 200, top: 620, right: 800, bottom: 720, width: 600, height: 100 }) };
  glow.refs.ambient = { style: { setProperty() {} } };
  glow.refs.dotsCanvas = canvas;

  glow.ensureWaveformLoop();
  tick(100);
  assert.equal(canvas.width, 1250, 'canvas DPR must be capped at 1.25');
  assert.equal(canvas.height, 1000);
  assert.equal(clears.length, 1);
  assert.deepEqual(clears[0], { x: 0, y: 0, w: 1000, h: 800 });
  assert.ok(fills > 0);
  const fillsAfterFirst = fills;

  // Frame 16ms later in grid-only mode must skip canvas & heavy work completely
  tick(116);
  assert.equal(clears.length, 1, 'grid-only mode should throttle ticks under 50ms');
  assert.equal(fills, fillsAfterFirst);

  // Frame 60ms later with voice level change uses dirty-rect clear smaller than full viewport
  store.set({ level: 0.9 });
  tick(160);
  assert.equal(clears.length, 2);
  assert.ok(clears[1].w < 1000 && clears[1].h < 800, 'subsequent clearRect must use bounded dirty rect');
  const dirtyRedrawFills = fills;

  // When muted, energy fades smoothly to 0 and wavePhase freezes so settled 60ms frames hit key cache with zero redraws
  store.set({ userMuted: true, level: 0 });
  for (let ts = 220; ts <= 2500; ts += 60) tick(ts);
  const settledFills = fills;
  const settledClears = clears.length;
  assert.ok(settledFills >= dirtyRedrawFills);
  tick(2560);
  tick(2620);
  assert.equal(fills, settledFills, 'settled muted idle state should skip redundant canvas redraws');
  assert.equal(clears.length, settledClears);
  glow.stop();
});

test('AmbientGlowOverlay and FallbackPill scope active call UI to origin chat and render return/mute/end capsule', () => {
  const { createOverlayComponents } = require('../packages/client/src/ui/AmbientGlowOverlay.js');
  const calls = [];
  const store = createStore();
  store.set({
    liveActive: true,
    callSessionId: 'session-origin',
    activeSessionId: 'session-other',
    phase: 'listening',
    dockCount: 0,
    glowStyle: 'hybrid',
  });
  const el = (type, props, ...children) => ({ type, props: props || {}, children });
  const icons = {
    IconWave: () => 'wave',
    IconSpinner: () => 'spin',
    IconMic: () => 'mic',
    IconMicOff: () => 'mic-off',
    IconClose: () => 'close',
    IconPencil: () => 'pencil',
    IconSendUp: () => 'send-up',
  };
  const rt = {
    useStore: () => store.get(),
    glow: { refs: {} },
    session: {
      returnToCallSession: () => calls.push('return'),
      toggleUserMute: () => calls.push('mute'),
      stopLive: () => calls.push('stop'),
      dismissError: () => calls.push('dismiss'),
      toggleQuickCompose: () => calls.push('compose-toggle'),
      closeQuickCompose: () => calls.push('compose-close'),
      setQuickComposeText: (v) => calls.push('compose-text:' + v),
      sendQuickCompose: () => calls.push('compose-send'),
      retryPendingTurn: () => calls.push('pending-retry'),
      dismissPendingTurn: () => calls.push('pending-dismiss'),
      takePendingToCompose: () => calls.push('pending-take'),
    },
  };
  const overlays = createOverlayComponents(el, icons, rt);

  assert.equal(overlays.AmbientGlowOverlay(), null, 'no ambient glow in a different chat');
  const shell = overlays.FallbackPill();
  assert.ok(shell, 'floating shell rendered when viewing another chat');
  assert.equal(shell.props.className, 'dvl-float-shell');
  assert.equal(shell.children[0], null, 'pending cooldown bar hidden by default');
  assert.equal(shell.children[1], null, 'quick compose popover hidden by default');
  const row = shell.children[2];
  assert.equal(row.props.className, 'dvl-float-row');
  const composeBtn = row.children[0];
  const capsule = row.children[1];
  assert.match(composeBtn.props.className, /^dvl-capsule-compose-btn\b/);
  assert.doesNotMatch(composeBtn.props.className, /dvl-onboard-glow/, 'no onboarding glow on floating compose button');
  assert.equal(capsule.props.className, 'dvl-float-capsule');
  assert.equal(capsule.children.length, 3);
  composeBtn.props.onClick();
  capsule.children[0].props.onClick();
  capsule.children[1].props.onClick();
  capsule.children[2].props.onClick();
  assert.deepEqual(calls, ['compose-toggle', 'return', 'mute', 'stop']);

  store.set({ quickComposeOpen: true, quickComposeText: 'Привет тихо' });
  const shellOpen = overlays.FallbackPill();
  const popover = shellOpen.children[1];
  assert.ok(popover && popover.props.className === 'dvl-quick-compose', 'quick compose popover shown when opened');
  const bar = popover.children[0];
  const input = bar.children[0];
  const sendBtn = bar.children[1];
  input.props.onChange({ target: { value: 'Новый текст' } });
  input.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
  input.props.onKeyDown({ key: 'Escape', preventDefault() {} });
  sendBtn.props.onClick();
  assert.deepEqual(calls.slice(4), ['compose-text:Новый текст', 'compose-send', 'compose-close', 'compose-send']);

  store.set({
    quickComposeOpen: false,
    pendingTurn: {
      id: 'pt-1',
      status: 'waiting',
      kind: 'rate_limit',
      count: 2,
      text: 'Длинный важный вопрос',
      retryAt: Date.now() + 18000,
    },
  });
  const shellPending = overlays.FallbackPill();
  const pendingBar = shellPending.children[0];
  assert.ok(pendingBar && /dvl-pending-bar/.test(pendingBar.props.className), 'neutral pending bar rendered');
  assert.match(shellPending.children[2].children[1].children[0].props.className, /dvl-capsule-orb-cooldown/);
  assert.equal(shellPending.children[2].children[1].children[1].props.disabled, true, 'mic button locked while working model is unavailable');
  assert.equal(phaseLabelOf(store.get()), 'Ввод на паузе');
  pendingBar.children[0].children[2].props.onClick();
  pendingBar.children[2].children[0].props.onClick();
  pendingBar.children[2].children[1].props.onClick();
  assert.deepEqual(calls.slice(8), ['pending-dismiss', 'pending-retry', 'pending-take']);
  assert.match(formatPendingStatus({ status: 'waiting', kind: 'rate_limit', count: 2, retryAt: 10000 + 18000 }, 10000), /жду в фоне/i);
  assert.match(formatPendingStatus({ status: 'waiting', kind: 'model_error', count: 1, failedProbes: 2 }), /проверка #2 не пройдена/i);
  assert.match(formatPendingStatus({ status: 'waiting_passive', kind: 'rate_limit', count: 1 }), /жду ответа модели в фоне/i);
  assert.match(formatPendingStatus({ status: 'exhausted', kind: 'quota_daily', count: 1 }), /исчерпан/i);

  store.set({ activeSessionId: 'session-origin', dockCount: 1 });
  assert.ok(overlays.AmbientGlowOverlay(), 'ambient glow shown in origin chat');
  assert.equal(overlays.FallbackPill(), null, 'capsule hidden while origin dock is visible');
});

test('pending cooldown stylesheet stays neutral without red danger tokens', () => {
  const dockCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/dock.css'), 'utf8');
  const baseCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/base.css'), 'utf8');
  const pendingRule = dockCss.match(/\.dvl-pending-bar\s*\{[^}]*\}/);
  const reconnectRule = dockCss.match(/\.dvl-pending-reconnecting\s*\{[^}]*\}/);
  assert.ok(pendingRule, 'missing .dvl-pending-bar');
  assert.ok(reconnectRule, 'missing .dvl-pending-reconnecting');
  assert.doesNotMatch(pendingRule[0], /danger|error|ef4444|239,\s*68,\s*68|red/i);
  assert.doesNotMatch(reconnectRule[0], /danger|error|ef4444|239,\s*68,\s*68|red/i);
  assert.match(dockCss, /@keyframes dvlReconnectSlide/);
  assert.match(baseCss, /prefers-reduced-motion:\s*reduce[\s\S]*?\.dvl-reconnect-fill/);
  assert.equal(formatPendingStatus({ status: 'reconnecting', kind: 'timeout', count: 1 }), 'Переподключаюсь к рабочей модели…');
  const st = createStore();
  st.set({ liveActive: true, phase: 'ready', pendingTurn: { id: 'pt-r', status: 'reconnecting', kind: 'timeout', count: 1 } });
  assert.equal(phaseKeyOf(st.get()), 'connecting');
  assert.equal(phaseLabelOf(st.get()), 'Переподключаюсь…');
});

test('floating capsule blue button pulses distinctly only when AI is speaking and honors reduced motion', () => {
  const dockCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/dock.css'), 'utf8');
  const baseCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/base.css'), 'utf8');

  const baseOrbRule = dockCss.match(/\.dvl-capsule-orb-btn\s*\{[^}]*\}/);
  const speakOrbRule = dockCss.match(/\.dvl-capsule-orb-speaking\s*\{[^}]*\}/);
  assert.ok(baseOrbRule, 'missing .dvl-capsule-orb-btn');
  assert.ok(speakOrbRule, 'missing .dvl-capsule-orb-speaking');
  assert.match(baseOrbRule[0], /animation:\s*none/);
  assert.match(speakOrbRule[0], /animation:\s*dvlCapsuleSpeakPulse\b/);
  assert.match(dockCss, /@keyframes dvlCapsuleSpeakPulse\s*\{[\s\S]*?transform:\s*scale\(1\.09\)/);
  assert.match(dockCss, /\.dvl-capsule-orb-speaking svg path\s*\{[^}]*animation:\s*dvlWaveBar\b/);
  assert.match(baseCss, /prefers-reduced-motion:\s*reduce[\s\S]*?\.dvl-capsule-orb-speaking/);
});

test('spoken caption sweeps smoothly from muted gray to primary reading color without blue word highlight', () => {
  const dockCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/dock.css'), 'utf8');
  const activeWordRule = dockCss.match(/\.dvl-word-done,\s*\.dvl-word-now\s*\{[^}]*\}/);
  assert.ok(activeWordRule, 'missing combined .dvl-word-done, .dvl-word-now rule');
  assert.match(activeWordRule[0], /--dsw-alias-label-primary/);
  assert.doesNotMatch(activeWordRule[0], /4d6bfe|state-business-primary/i);
});

test('settings gear button exposes clear pressed state and tooltip when drawer is open', () => {
  const baseCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/base.css'), 'utf8');
  const dockSrc = fs.readFileSync(path.join(root, 'packages/client/src/ui/LiveVoiceDock.js'), 'utf8');
  assert.match(dockSrc, /dvl-settings-btn-open/);
  assert.match(dockSrc, /Свернуть настройки/);
  assert.match(dockSrc, /'aria-expanded':\s*s\.drawerOpen/);
  assert.match(baseCss, /\.dvl-settings-btn-open\s*\{[^}]*box-shadow:/);
  assert.match(baseCss, /\.dvl-settings-btn-open svg\s*\{[^}]*rotate\(35deg\)/);
});

test('ending a voice call caches summary without auto-opening the right sidebar', () => {
  const sessionSrc = fs.readFileSync(path.join(root, 'packages/client/src/call/session.js'), 'utf8');
  const summaryBlock = sessionSrc.match(/case 'call\.summary':[\s\S]*?break;/);
  assert.ok(summaryBlock, 'missing call.summary handler');
  assert.match(summaryBlock[0], /cacheCallSummary/);
  assert.doesNotMatch(summaryBlock[0], /openVoiceSummaryInSidebar/);
});

test('sidebar transcript uses messenger-style left/right bubbles with adaptive widths', () => {
  const sidebarCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/sidebar.css'), 'utf8');
  assert.match(sidebarCss, /\.dvl-sb-turn\s*\{[^}]*max-width:\s*82%[^}]*width:\s*fit-content/);
  assert.match(sidebarCss, /\.dvl-sb-turn-ai\s*\{[^}]*align-self:\s*flex-start/);
  assert.match(sidebarCss, /\.dvl-sb-turn-user\s*\{[^}]*align-self:\s*flex-end/);
});

test('onboarding hints follow strict sequential order with no extra highlights', () => {
  const baseCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/base.css'), 'utf8');
  const dockCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/dock.css'), 'utf8');
  const cardSrc = fs.readFileSync(path.join(root, 'packages/client/src/ui/VoiceCallCard.js'), 'utf8');
  const dockSrc = fs.readFileSync(path.join(root, 'packages/client/src/ui/LiveVoiceDock.js'), 'utf8');
  const overlaySrc = fs.readFileSync(path.join(root, 'packages/client/src/ui/AmbientGlowOverlay.js'), 'utf8');

  assert.deepEqual(ONBOARD_HINT_KEYS, ['settings_open', 'settings_close', 'glow', 'hint_reset', 'summary', 'stop_long_press']);
  assert.equal(getActiveHintStep({ liveActive: true, drawerOpen: false, seenHints: {} }), 'settings_open');
  assert.equal(getActiveHintStep({ liveActive: true, drawerOpen: true, seenHints: { settings_open: true } }), 'settings_close');
  // Edge case: restarting a live call with closed drawer after opening once does not deadlock.
  assert.equal(getActiveHintStep({ liveActive: true, drawerOpen: false, seenHints: { settings_open: true } }), 'settings_open');
  assert.equal(getActiveHintStep({ liveActive: true, drawerOpen: false, seenHints: { settings_open: true, settings_close: true } }), 'glow');
  assert.equal(getActiveHintStep({ liveActive: true, drawerOpen: false, seenHints: { settings_open: true, settings_close: true, glow: true } }), 'hint_reset');
  assert.equal(getActiveHintStep({ liveActive: true, drawerOpen: false, seenHints: { settings_open: true, settings_close: true, glow: true, hint_reset: true } }), null);
  assert.equal(getActiveHintStep({ liveActive: false, seenHints: { settings_open: true, settings_close: true, glow: true, hint_reset: true } }), 'summary');
  assert.equal(getActiveHintStep({ liveActive: false, seenHints: { settings_open: true, settings_close: true, glow: true, hint_reset: true, summary: true } }), null);

  assert.equal(areHintsActive({ liveActive: true, seenHints: { settings_open: true, settings_close: true, glow: true } }), true);
  assert.equal(areHintsActive({ liveActive: true, seenHints: { settings_open: true, settings_close: true, glow: true, hint_reset: true } }), false);
  assert.equal(areHintsActive({ liveActive: false, seenHints: { settings_open: true, settings_close: true, glow: true, hint_reset: true } }), true);
  assert.equal(areHintsActive({ liveActive: false, seenHints: { settings_open: true, settings_close: true, glow: true, hint_reset: true, summary: true } }), false);

  assert.match(baseCss, /@keyframes dvlOnboardGlow/);
  assert.match(baseCss, /\.dvl-onboard-tip-left/);
  assert.match(baseCss, /prefers-reduced-motion:\s*reduce[\s\S]*?\.dvl-onboard-glow[\s\S]*?\.dvl-hint-reset-corner-active/);
  assert.match(dockCss, /\.dvl-hint-reset-corner-active/);
  assert.match(dockSrc, /markHintSeen\('settings_open'\)/);
  assert.match(dockSrc, /markHintSeen\('settings_close'\)/);
  assert.match(dockSrc, /markHintSeen\('glow'\)/);
  assert.match(dockSrc, /markHintSeen\('hint_reset'\)/);
  assert.match(dockSrc, /toggleHints/);
  assert.match(dockSrc, /dvl-hint-reset-corner-active/);
  assert.match(cardSrc, /!s\.liveActive && getActiveHintStep\(s\) === 'summary'/);
  assert.match(cardSrc, /markHintSeen\('summary'\)/);
  assert.doesNotMatch(cardSrc, /showHeaderHint/, 'header summary button must not show onboarding highlight');
  assert.doesNotMatch(overlaySrc, /dvl-onboard-/, 'floating capsule must not show onboarding highlight');

  const panelRule = dockCss.match(/\.dvl-dock-panel\s*\{[^}]*\}/);
  const bgRule = dockCss.match(/\.dvl-dock-bg\s*\{[^}]*\}/);
  assert.ok(panelRule, 'missing .dvl-dock-panel');
  assert.doesNotMatch(panelRule[0], /overflow:\s*hidden/, 'dock panel must not clip upward onboarding tips');
  assert.ok(bgRule, 'missing .dvl-dock-bg');
  assert.match(bgRule[0], /overflow:\s*hidden/);
  assert.match(bgRule[0], /border-radius:\s*inherit/);
  assert.match(dockSrc, /dvl-dock-bg[\s\S]*?dvl-dock-dots-canvas[\s\S]*?dvl-aurora/);
  assert.match(baseCss, /\.dvl-stop-hold/);
  assert.match(baseCss, /@keyframes dvlStopHold/);
  assert.match(baseCss, /prefers-reduced-motion:\s*reduce[\s\S]*?\.dvl-stop-hold/);
});

test('LiveCallButton recognizes native square Stop button for long-press voice restart without hijacking Send', () => {
  const { isStopActionButton, shouldShowStopCapsule, STOP_HOLD_MS } = require('../packages/client/src/ui/LiveCallButton.js');
  const { TIMING } = require('../packages/shared/defaults.js');
  assert.ok(STOP_HOLD_MS >= 450 && STOP_HOLD_MS <= 800);
  assert.ok(TIMING.BARGE_IN_VERIFY_MS >= 2500);

  function fakeBtn({ label = '', disabled = false, busy = false, sending = false, hasRect = false, isSelf = false } = {}) {
    return {
      tagName: 'BUTTON',
      disabled,
      classList: { contains: (c) => isSelf && c === 'dvl-call-btn' },
      hasAttribute: (name) => (name === 'aria-busy' && busy) || (name === 'data-sending' && sending),
      getAttribute: (name) => (name === 'aria-label' ? label : null),
      querySelector: (sel) => (sel === 'svg rect' && hasRect ? {} : null),
    };
  }

  const selfBtn = fakeBtn({ isSelf: true, label: 'Stop' });
  assert.equal(isStopActionButton(selfBtn, selfBtn), false);
  assert.equal(isStopActionButton(fakeBtn({ label: 'Остановить', disabled: false }), selfBtn), true);
  assert.equal(isStopActionButton(fakeBtn({ label: 'Stop generating', disabled: false }), selfBtn), true);
  assert.equal(isStopActionButton(fakeBtn({ label: 'Остановить', disabled: true }), selfBtn), false);
  assert.equal(isStopActionButton(fakeBtn({ busy: true, hasRect: true }), selfBtn), true);
  assert.equal(isStopActionButton(fakeBtn({ label: 'Отправить', sending: false }), selfBtn), false);
  assert.equal(isStopActionButton(fakeBtn({ label: 'Send message', hasRect: true }), selfBtn), false);
  assert.equal(isStopActionButton(fakeBtn({ label: 'Продолжить' }), selfBtn), false);

  assert.equal(shouldShowStopCapsule(true, false, true), true);
  assert.equal(shouldShowStopCapsule(true, true, true), false);
  assert.equal(shouldShowStopCapsule(true, true, false), true);
  assert.equal(shouldShowStopCapsule(false, false, true), false);

  const btnSrc = fs.readFileSync(path.join(root, 'packages/client/src/ui/LiveCallButton.js'), 'utf8');
  assert.match(btnSrc, /Удерживайте «Стоп», чтобы начать голосовой чат/);
  assert.match(btnSrc, /markHintSeen\('stop_long_press'\)/);
  assert.match(btnSrc, /rt\.session\.startLive\(sessionId\)/);
  assert.match(btnSrc, /stopImmediatePropagation/);
  assert.match(btnSrc, /dvl-call-stop-capsule/);
  const baseCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/base.css'), 'utf8');
  assert.match(baseCss, /@keyframes dvlSlideCapsuleOut/);
  assert.match(baseCss, /prefers-reduced-motion:\s*reduce[\s\S]*?\.dvl-call-stop-capsule/);
});

test('dismissing or taking a pending turn resumes listening only when call is live, unmuted, and silent', async () => {
  const { createCallSession } = require('../packages/client/src/call/session.js');
  const prevFetch = globalThis.fetch;
  const rpcCalls = [];
  let micStarts = 0;
  let nextRpcOk = true;
  let nextRpcText = 'Сохранённая фраза';

  globalThis.fetch = async (url, opts) => {
    const method = String(url).split('/').pop();
    const body = opts && opts.body ? JSON.parse(opts.body) : {};
    rpcCalls.push({ method, body });
    if (!nextRpcOk) return { ok: true, json: async () => ({ ok: false }) };
    if (method === 'voice.pending.take') return { ok: true, json: async () => ({ ok: true, text: nextRpcText }) };
    return { ok: true, json: async () => ({ ok: true }) };
  };

  try {
    const store = createStore();
    const rt = {
      ctx: { interval: () => () => {}, timeout: () => () => {} },
      store,
      mic: {
        state: { stream: null, previewMute: false, suppress: false, ttsStartedAt: 0, vadVoiceMs: 0, vadPreRoll: [] },
        startMic: async () => { micStarts += 1; return true; },
        stopMic: () => { rt.mic.state.stream = null; },
      },
      playback: {
        state: { activeCount: 0 },
        speakSync: { active: false, duration: 0 },
        seedPlayCtx: () => {},
        applySpeakerGain: () => {},
        applyPlaybackRate: () => {},
        resetPlayback: () => {},
      },
    };
    const session = createCallSession(rt);

    // 1. Live, unmuted, no TTS -> dismiss resumes listening and restarts mic + STT with ifNeeded: true.
    store.set({ liveActive: true, activeSessionId: 's1', userMuted: false, phase: 'ready', pendingTurn: { id: 'p1', status: 'reconnecting', text: 'Привет' } });
    await session.dismissPendingTurn();
    await new Promise((r) => setImmediate(r));
    assert.equal(store.get().pendingTurn, null);
    assert.equal(store.get().phase, 'listening');
    assert.equal(micStarts, 1);
    const listenCall = rpcCalls.find((c) => c.method === 'voice.listen.start');
    assert.ok(listenCall && listenCall.body.ifNeeded === true);

    // 2. User muted -> dismiss clears pending without restarting mic/STT.
    rpcCalls.length = 0;
    micStarts = 0;
    store.set({ userMuted: true, phase: 'ready', pendingTurn: { id: 'p2', status: 'waiting', text: 'Тест' } });
    await session.dismissPendingTurn();
    await new Promise((r) => setImmediate(r));
    assert.equal(store.get().pendingTurn, null);
    assert.equal(store.get().phase, 'ready');
    assert.equal(micStarts, 0);
    assert.equal(rpcCalls.some((c) => c.method === 'voice.listen.start'), false);

    // 3. Active TTS playback -> take clears pending and populates compose without interrupting playback.
    rpcCalls.length = 0;
    store.set({ userMuted: false, dockCount: 0, phase: 'speaking', pendingTurn: { id: 'p3', status: 'waiting', text: 'Фраза' } });
    rt.playback.state.activeCount = 1;
    const taken = await session.takePendingToCompose();
    await new Promise((r) => setImmediate(r));
    assert.equal(taken, 'Сохранённая фраза');
    assert.equal(store.get().pendingTurn, null);
    assert.equal(store.get().phase, 'speaking');
    assert.equal(micStarts, 0);

    // 4. Silent live call -> take clears pending and resumes listening.
    rpcCalls.length = 0;
    rt.playback.state.activeCount = 0;
    store.set({ phase: 'ready', pendingTurn: { id: 'p4', status: 'waiting', text: 'Ещё раз' } });
    await session.takePendingToCompose();
    await new Promise((r) => setImmediate(r));
    assert.equal(store.get().pendingTurn, null);
    assert.equal(store.get().phase, 'listening');
    assert.equal(micStarts, 1);

    // 5. Failed RPC -> pendingTurn is kept untouched and mic is not restarted.
    micStarts = 0;
    nextRpcOk = false;
    store.set({ phase: 'ready', pendingTurn: { id: 'p5', status: 'waiting', text: 'Не удалять' } });
    await session.dismissPendingTurn();
    assert.ok(store.get().pendingTurn && store.get().pendingTurn.id === 'p5');
    assert.equal(micStarts, 0);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('VAD settings expose off option to disable local VAD and client barge-in', () => {
  const { renderSttSettingsSection } = require('../packages/client/src/ui/SttSettingsSection.js');
  const micSrc = fs.readFileSync(path.join(root, 'packages/client/src/audio/mic.js'), 'utf8');
  const whisperPy = fs.readFileSync(path.join(root, 'voice-link/providers/stt/whisper_stt.py'), 'utf8');
  const el = (type, props, ...children) => ({ type, props: props || {}, children });
  const rt = { store: createStore(), catalog: { switchVoiceConfig: () => {}, loadSttStatus: () => {} }, ctx: { timeout: () => () => {} } };
  const tree = renderSttSettingsSection(el, rt, Object.assign({}, rt.store.get(), { vadEngine: 'off' }));
  const vadRow = tree.children.find((n) => n && n.props && n.props.className === 'dvl-model-row' && n.children.some((c) => c && c.type === 'select' && c.props.value === 'off'));
  assert.ok(vadRow, 'VAD select supports value="off"');
  const vadSelect = vadRow.children.find((c) => c && c.type === 'select');
  assert.ok(vadSelect.children.some((o) => o && o.props && o.props.value === 'off'));
  assert.match(micSrc, /stNow\.vadEngine !== 'off'/);
  assert.match(whisperPy, /choices=\("off", "energy", "silero"\)/);
});

test('barge-in sensitivity slider defaults to 85%, hides when VAD is off, and scales threshold', () => {
  const { normalizeVadSensitivity, computeBargeInThreshold } = require('../packages/shared/catalog.js');
  const { renderSttSettingsSection } = require('../packages/client/src/ui/SttSettingsSection.js');
  assert.equal(normalizeVadSensitivity(undefined), 0.85);
  assert.equal(normalizeVadSensitivity(-0.2), 0);
  assert.equal(normalizeVadSensitivity(1.4), 1);
  assert.ok(computeBargeInThreshold(0.4, false, 0.85) < computeBargeInThreshold(0.4, false, 0.5));
  assert.ok(computeBargeInThreshold(0.4, false, 0.5) < computeBargeInThreshold(0.4, false, 0));
  assert.ok(computeBargeInThreshold(0.4, false, 0.85) < 0.045, 'default threshold should be easy to interrupt with normal voice');
  assert.ok(computeBargeInThreshold(0.8, false, 0.85) < 0.05, 'loud playback must still allow normal-voice barge-in at default sensitivity');

  const el = (type, props, ...children) => ({ type, props: props || {}, children });
  function findNodes(node, pred, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (pred(node)) out.push(node);
    for (const c of (node.children || [])) findNodes(c, pred, out);
    return out;
  }
  const rt = { store: createStore(), catalog: { switchVoiceConfig: () => {}, loadSttStatus: () => {} }, ctx: { timeout: () => () => {} } };
  const onTree = renderSttSettingsSection(el, rt, Object.assign({}, rt.store.get(), { vadEngine: 'energy', vadSensitivity: 0.85, utterancePauseMs: 1800 }));
  const rangeOn = findNodes(onTree, (n) => n.type === 'input' && n.props && n.props.type === 'range' && /Чувствительность/.test(n.props['aria-label'] || ''));
  assert.equal(rangeOn.length, 1);
  assert.equal(rangeOn[0].props.value, 85);
  const pauseOn = findNodes(onTree, (n) => n.type === 'input' && n.props && n.props.type === 'range' && /Пауза/.test(n.props['aria-label'] || ''));
  assert.equal(pauseOn.length, 1);
  assert.equal(pauseOn[0].props.value, 1800);

  const offTree = renderSttSettingsSection(el, rt, Object.assign({}, rt.store.get(), { vadEngine: 'off', vadSensitivity: 0.85, utterancePauseMs: 1800 }));
  const rangeOff = findNodes(offTree, (n) => n.type === 'input' && n.props && n.props.type === 'range' && /Чувствительность/.test(n.props['aria-label'] || ''));
  assert.equal(rangeOff.length, 0);

  const glowCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/glow.css'), 'utf8');
  assert.doesNotMatch(glowCss, /filter:\s*blur\(/i, 'glow must not use full-screen CSS blur filters');
  assert.match(glowCss, /translate3d\(/, 'glow beams must move via GPU-composited translate3d');
  assert.doesNotMatch(glowCss, /body\[data-ds-dark-theme\]\s*\[data-dvl-card-live\]\s*\{/, 'dark theme card glow must be scoped to aurora/hybrid modes');
  assert.doesNotMatch(glowCss, /body:not\(\[data-ds-dark-theme\]\)\s*\[data-dvl-card-live\]\s*\{/, 'light theme card glow must be scoped to aurora/hybrid modes');
  assert.match(glowCss, /\[data-dvl-glow-mode="grid"\]\s*\.dvl-aurora-2\s*\{\s*display:\s*none\s*!important/);
});

test('playback serializes overlapping utterances, deduplicates repeated text, and keeps spoken text until user speaks', () => {
  const { createPlaybackEngine } = require('../packages/client/src/audio/playback.js');
  const { createCallSession } = require('../packages/client/src/call/session.js');
  const origAudio = globalThis.Audio;
  const origBlob = globalThis.Blob;
  const origUrl = globalThis.URL;
  const startedUrls = [];
  const audios = [];
  globalThis.Audio = function FakeAudio(url) {
    this.url = url;
    this.paused = false;
    this.muted = false;
    this.volume = 1;
    this.playbackRate = 1;
    this.play = () => { startedUrls.push(url); return Promise.resolve(); };
    this.pause = () => { this.paused = true; };
    audios.push(this);
  };
  globalThis.Blob = function FakeBlob(parts, opts) { this.parts = parts; this.type = opts && opts.type; };
  function FakeUrl() {}
  FakeUrl.createObjectURL = () => 'blob:fake-' + (audios.length + 1);
  FakeUrl.revokeObjectURL = () => {};
  globalThis.URL = FakeUrl;
  try {
    const store = createStore();
    store.set({ liveActive: true, phase: 'listening', userMuted: false });
    const rt = {
      store,
      mic: { state: { suppress: false, previewMute: false, ttsStartedAt: 0, vadVoiceMs: 0, vadPreRoll: [] }, clearBargePauseTimer() {}, startMic: () => Promise.resolve(true) },
      glow: { ensureWaveformLoop() {} },
      ws: { sendJson() {} },
      ctx: { interval: () => () => {}, timeout: () => () => {} },
      calls: { cacheCallSummary() {} },
    };
    const pb = createPlaybackEngine(rt);
    rt.playback = pb;
    const session = createCallSession(rt);
    rt.session = session;

    const wavB64 = Buffer.from('RIFFtest').toString('base64');
    // q1 starts playing
    pb.setUtteranceText('q1', 'Первый ответ');
    pb.playChunk('q1', wavB64, true, 'audio/wav', false);
    assert.equal(startedUrls.length, 1);
    assert.equal(store.get().speakingText, 'Первый ответ');

    // Duplicate text q1-dup within 3.5s is suppressed (no second Audio created)
    pb.setUtteranceText('q1-dup', 'Первый ответ');
    pb.playChunk('q1-dup', wavB64, true, 'audio/wav', false);
    assert.equal(startedUrls.length, 1, 'duplicate utterance must not overlap');

    // Distinct q2 queues behind q1 instead of playing simultaneously
    pb.setUtteranceText('q2', 'Второй ответ');
    pb.playChunk('q2', wavB64, true, 'audio/wav', false);
    assert.equal(startedUrls.length, 1, 'q2 must wait for q1 to finish');

    // q1 ends -> q2 starts automatically
    audios[0].onended();
    assert.equal(startedUrls.length, 2, 'q2 starts after q1 ends');
    assert.equal(store.get().speakingText, 'Второй ответ');

    // q2 ends -> text stays visible while listening
    audios[1].onended();
    assert.equal(store.get().phase, 'listening');
    assert.equal(store.get().speakingText, 'Второй ответ', 'text must remain visible after model stops speaking');

    // User starts speaking -> text clears immediately and stays in 'listening' while buffering commits
    session.handleServer({ type: 'stt.partial', text: 'Привет' });
    assert.equal(store.get().speakingText, '', 'text clears as soon as user speaks');
    assert.equal(store.get().partial, 'Привет');
    session.handleServer({ type: 'stt.committed', text: 'Привет,' });
    assert.equal(store.get().phase, 'listening', 'must NOT show thinking before host flushes full turn');
    assert.equal(store.get().partial, 'Привет,', 'buffered text remains visible while waiting for pause');
    session.handleServer({ type: 'stt.partial', text: 'как дела?' });
    assert.equal(store.get().partial, 'Привет, как дела?', 'next clause appends to buffered text');
    session.handleServer({ type: 'stt.committed', text: 'как дела?' });
    assert.equal(store.get().partial, 'Привет, как дела?');
    assert.equal(store.get().phase, 'listening');
    session.handleServer({ type: 'turn.sending', text: 'Привет, как дела?' });
    assert.equal(store.get().phase, 'thinking', 'thinking starts only when host emits turn.sending');
    assert.equal(store.get().lastCommitted, 'Привет, как дела?');
    assert.equal(store.get().partial, '');
    // Continuing speech during thinking receives turn.merged and keeps full sentence visible with no flicker
    session.handleServer({ type: 'turn.merged', text: 'Привет, как дела?' });
    assert.equal(store.get().phase, 'listening');
    assert.equal(store.get().partial, 'Привет, как дела?');
    session.handleServer({ type: 'stt.partial', text: 'Ещё вопрос.' });
    assert.equal(store.get().partial, 'Привет, как дела? Ещё вопрос.');
  } finally {
    globalThis.Audio = origAudio;
    globalThis.Blob = origBlob;
    globalThis.URL = origUrl;
  }
});

test('refreshState avoids redundant re-renders and skips voice.config.get when hotkey is included', async () => {
  const { createCallSession } = require('../packages/client/src/call/session.js');
  const prevFetch = globalThis.fetch;
  const calls = [];
  const statePayload = () => ({
    ok: true,
    state: {
      enabled: true,
      phase: 'ready',
      muted: false,
      hotkey: 'Alt+V',
      helper: { running: true, ready: true },
      captions: [{ kind: 'status', text: 'ok' }],
      models: { stt: 'gemini-transcribe-live-1', tts: 'gemini-3.8-flash-lite-tts', voice: 'Aoede', language: 'ru' },
      providers: { gemini: true, cartesia: false },
      filters: { gender: 'all' },
      speakerMuted: false,
      bargeInEnabled: true,
      vadEngine: 'energy',
      speechRate: 1,
      lastCallSummary: null,
      agentProgress: null,
      chatProgress: null,
      pendingTurn: null,
    },
  });
  globalThis.fetch = async (url) => {
    calls.push(String(url).split('/').pop());
    return { ok: true, json: async () => statePayload() };
  };
  try {
    const store = createStore();
    let notifications = 0;
    store.subscribe(() => { notifications += 1; });
    const session = createCallSession({
      ctx: { interval: () => () => {}, timeout: () => () => {} },
      store,
      mic: { state: { stream: null, previewMute: false, suppress: false, ttsStartedAt: 0, vadVoiceMs: 0, vadPreRoll: [] }, stopMic: () => {} },
      playback: { state: { activeCount: 0 }, applySpeakerGain: () => {}, applyPlaybackRate: () => {} },
    });
    await session.refreshState();
    assert.equal(notifications, 1);
    assert.equal(store.get().hotkey, 'Alt+V');
    assert.deepEqual(calls, ['voice.state.get']);

    await session.refreshState();
    assert.equal(notifications, 1, 'identical polled state must not trigger React re-renders');
    assert.deepEqual(calls, ['voice.state.get', 'voice.state.get']);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('switchVoiceConfig clears switchStatus immediately when host reports restarted=false', async () => {
  const { createCatalogService } = require('../packages/client/src/services/catalog.js');
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, restarted: false }) });
  try {
    const store = createStore();
    store.set({ liveActive: true });
    const catalog = createCatalogService(store);
    await catalog.switchVoiceConfig({ vadEngine: 'off' }, 'Отключаю детектор речи…');
    assert.equal(store.get().switchStatus, '');
    assert.equal(store.get().errorText, '');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('TtsSettingsSection memoizes voice options and language list across repeated renders for all providers', () => {
  const { renderTtsSettingsSection } = require('../packages/client/src/ui/TtsSettingsSection.js');
  const el = (type, props, ...children) => ({ type, props: props || {}, children });
  const rt = { store: createStore(), catalog: { switchVoiceConfig: () => {}, loadTtsVoices: () => {} }, session: { playVoicePreview: () => {} } };
  const bigCatalog = [
    { id: 'v1', name: 'Daria', language: 'ru', gender: 'female' },
    { id: 'v2', name: 'Daniel', language: 'en', gender: 'male' },
  ];
  const stCartesia = Object.assign({}, rt.store.get(), {
    ttsVoices: bigCatalog,
    ttsGenderFilter: 'all',
    models: { stt: 'gemini-transcribe-live-1', tts: 'cartesia:sonic-3.6', voice: 'v1', language: 'ru' },
  });
  const first = renderTtsSettingsSection(el, rt, stCartesia);
  const second = renderTtsSettingsSection(el, rt, stCartesia);
  const getVoiceOpts = (tree) => tree.children[tree.children.length - 1].children[1].children[0];
  const getLangOpts = (tree) => tree.children[tree.children.length - 2].children[1].children[1].children[1];
  assert.equal(getVoiceOpts(first), getVoiceOpts(second), 'reuses cached Cartesia voice <option> nodes');
  assert.equal(getLangOpts(first), getLangOpts(second), 'reuses cached language <option> nodes');

  const stGemini = Object.assign({}, stCartesia, {
    models: { stt: 'gemini-transcribe-live-1', tts: 'gemini-3.8-flash-lite-tts', voice: 'Aoede', language: 'ru' },
  });
  const g1 = renderTtsSettingsSection(el, rt, stGemini);
  const g2 = renderTtsSettingsSection(el, rt, stGemini);
  assert.equal(getVoiceOpts(g1), getVoiceOpts(g2), 'reuses cached Gemini voice <option> nodes');
  assert.equal(getLangOpts(g1), getLangOpts(g2), 'reuses cached language <option> nodes across providers');
});

test('client handles idle warning, idle disconnect, noise filtering, and host-ended reconciliation safely', async () => {
  const { createCallSession } = require('../packages/client/src/call/session.js');
  assert.equal(formatCallReasonLabel('idle'), 'по неактивности');

  const prevFetch = globalThis.fetch;
  let hostState = {
    enabled: true,
    liveMode: false,
    phase: 'ready',
    lastIdleNotice: 'Связь автоматически завершена из-за отсутствия активности.',
    helper: { running: true, ready: true },
    captions: [],
    models: { stt: 'gemini-transcribe-live-1', tts: 'gemini-3.8-flash-lite-tts', voice: 'Aoede', language: 'ru' },
    providers: { gemini: true, cartesia: false },
    hotkey: '',
  };
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, state: hostState }) });

  try {
    const store = createStore();
    const rt = {
      ctx: { interval: () => () => {}, timeout: () => () => {} },
      store,
      getLiveGen: () => 1,
      bumpLiveGen: () => 2,
      ws: { resetReconnectFlags: () => {} },
      mic: {
        state: { stream: null, previewMute: false, suppress: false, bargePaused: false, ttsStartedAt: 0, vadVoiceMs: 0, vadPreRoll: [] },
        stopMic: () => {},
        clearBargePauseTimer: () => {},
        resumePlaybackAfterBargeNoise: () => {},
      },
      playback: {
        state: { activeCount: 0 },
        speakSync: { active: false, duration: 0 },
        applySpeakerGain: () => {},
        applyPlaybackRate: () => {},
        resetPlayback: () => {},
        bargeIn: () => {},
      },
    };
    const session = createCallSession(rt);

    // 1. call.idle.warning shows warning visibly in dock; noise does not clear it; real speech clears it.
    store.set({ liveActive: true, phase: 'listening' });
    session.handleServer({ type: 'call.idle.warning', text: 'Вы ещё здесь? Отключусь через пару минут.' });
    assert.equal(store.get().switchStatus, 'Вы ещё здесь? Отключусь через пару минут.');
    assert.equal(store.get().speakingText, 'Вы ещё здесь? Отключусь через пару минут.');

    session.handleServer({ type: 'stt.partial', text: '   ' });
    session.handleServer({ type: 'stt.partial', text: '[кашель]' });
    assert.equal(store.get().switchStatus, 'Вы ещё здесь? Отключусь через пару минут.');

    session.handleServer({ type: 'stt.partial', text: 'Я тут' });
    assert.equal(store.get().switchStatus, '');

    // 2. call.ended with reason=idle ends call and shows explanation.
    session.handleServer({ type: 'call.ended', reason: 'idle', message: 'Связь автоматически завершена из-за отсутствия активности.' });
    assert.equal(store.get().liveActive, false);
    assert.equal(store.get().errorText, 'Связь автоматически завершена из-за отсутствия активности.');

    // 3. refreshState reconciles host-ended call after WS drop, but never kills a call still connecting.
    store.set({ liveActive: true, phase: 'connecting', errorText: '' });
    await session.refreshState();
    assert.equal(store.get().liveActive, true, 'must not kill call while still connecting');

    store.set({ liveActive: true, phase: 'listening', errorText: '' });
    await session.refreshState();
    assert.equal(store.get().liveActive, false);
    assert.equal(store.get().errorText, 'Связь автоматически завершена из-за отсутствия активности.');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('call.ended with reason=goodbye waits for active farewell playback to finish before tearing down', async () => {
  const { createCallSession } = require('../packages/client/src/call/session.js');
  const prevFetch = globalThis.fetch;
  let resetCalls = 0;
  let micStops = 0;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      ok: true,
      state: {
        enabled: true,
        liveMode: false,
        phase: 'ready',
        helper: { running: true, ready: true },
        captions: [],
        models: { stt: 'gemini-transcribe-live-1', tts: 'cartesia:sonic-3.6', voice: 'v1', language: 'ru' },
        providers: { gemini: true, cartesia: true },
        hotkey: '',
      },
    }),
  });
  try {
    const store = createStore();
    const rt = {
      ctx: { interval: () => () => {}, timeout: () => () => {} },
      store,
      getLiveGen: () => 1,
      bumpLiveGen: () => 2,
      ws: { resetReconnectFlags: () => {} },
      mic: {
        state: { stream: null, previewMute: false, suppress: true, bargePaused: false, ttsStartedAt: 0, vadVoiceMs: 0, vadPreRoll: [] },
        stopMic: () => { micStops += 1; },
        clearBargePauseTimer: () => {},
        resumePlaybackAfterBargeNoise: () => {},
      },
      playback: {
        state: { activeCount: 1 },
        speakSync: { active: true, duration: 3 },
        applySpeakerGain: () => {},
        applyPlaybackRate: () => {},
        resetPlayback: () => { resetCalls += 1; },
        bargeIn: () => {},
      },
    };
    const session = createCallSession(rt);
    store.set({ liveActive: true, phase: 'speaking', speakingText: 'До связи! Если понадоблюсь — зови.' });

    session.handleServer({ type: 'call.ended', reason: 'goodbye' });
    assert.equal(micStops, 1, 'stops mic immediately on goodbye');
    assert.equal(resetCalls, 0, 'must NOT cut off playing farewell audio');
    assert.equal(store.get().liveActive, true, 'keeps call UI open while farewell plays');

    // Poll while farewell is still playing must not cut playback short.
    await session.refreshState();
    assert.equal(resetCalls, 0);
    assert.equal(store.get().liveActive, true);

    // Once audio ends, playback calls resumeListeningAfterSpeech() -> finishes teardown cleanly.
    rt.playback.state.activeCount = 0;
    session.resumeListeningAfterSpeech(true);
    assert.equal(store.get().liveActive, false);
    assert.equal(resetCalls, 1);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

function glowExitFixture(mountDock = false) {
  const { watchDockVisibility } = require('../packages/client/src/ui/LiveVoiceDock.js');
  const store = createStore();
  store.set({ liveActive: true, glowPopOpen: true, glowStyle: 'hybrid', glowBrightness: 0.73 });
  let mutation, refreshes = 0;
  const win = Object.assign(new EventTarget(), {
    MutationObserver: class {
      constructor(fn) { mutation = fn; }
      observe() {}
      disconnect() { mutation = null; }
    },
  });
  const doc = Object.assign(new EventTarget(), {
    hasFocus: () => true,
    querySelector(selector) {
      assert.match(selector, /data-global-panel/);
      assert.match(selector, /data-shortcut-modal/);
      assert.match(selector, /aria-modal/);
      return this.settings || this.globalPanel || this.modal;
    },
  });
  const rt = { store, glow: { refreshGlow() { refreshes++; } } };
  const dispose = mountDock ? null : watchDockVisibility(rt, { current: { contains: () => doc.inside } }, {}, win, doc);
  return { win, doc, rt, dispose, state: store.get(), mutate: () => mutation(), count: () => refreshes };
}

test('outside pointerdown closes glow before DSH settings mount and focus alone cannot resume it', () => {
  const f = glowExitFixture();
  f.doc.dispatchEvent(new Event('pointerdown'));
  assert.equal(f.state.glowPopOpen, false);
  f.doc.dispatchEvent(new Event('pointerup'));
  f.doc.settings = true;
  f.mutate();
  f.win.dispatchEvent(new Event('blur'));
  f.win.dispatchEvent(new Event('focus'));
  assert.equal(f.state.glowSuspended, true);
  f.doc.settings = false;
  f.mutate();
  assert.equal(f.state.glowSuspended, false);
  assert.equal(f.state.glowPopOpen, false);
  assert.equal(f.state.liveActive, true);
  assert.equal(f.state.glowStyle, 'hybrid');
  assert.equal(f.state.glowBrightness, 0.73);
  assert.equal(f.count(), 1);
  f.dispose();
});

test('blur closes glow controls and waits for document visibility', () => {
  const f = glowExitFixture();
  f.win.dispatchEvent(new Event('blur'));
  assert.equal(f.state.glowPopOpen, false);
  f.doc.hidden = true;
  f.win.dispatchEvent(new Event('focus'));
  assert.equal(f.state.glowSuspended, true);
  f.doc.hidden = false;
  f.doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.count(), 1);
  f.dispose();
});

test('slider stays open and later modal still suspends glow after dismissal', () => {
  const f = glowExitFixture();
  f.doc.inside = true;
  f.doc.dispatchEvent(new Event('pointerdown'));
  assert.equal(f.state.glowPopOpen, true);
  f.doc.inside = false;
  f.doc.dispatchEvent(new Event('pointerdown'));
  f.doc.dispatchEvent(new Event('pointerup'));
  assert.equal(f.state.glowPopOpen, false);
  assert.equal(f.state.glowSuspended, false);
  f.rt.store.set({ speedOpen: true });
  f.doc.modal = true;
  f.mutate();
  assert.equal(f.state.speedOpen, false);
  assert.equal(f.state.glowSuspended, true);
  f.doc.modal = false;
  f.mutate();
  assert.equal(f.state.glowSuspended, false);
  f.dispose();
});

test('Automation directly and via Plugins with unchanged session IDs, then return to the call', (t) => {
  const { createLiveVoiceDock } = require('../packages/client/src/ui/LiveVoiceDock.js');
  const { createOverlayComponents } = require('../packages/client/src/ui/AmbientGlowOverlay.js');
  const f = glowExitFixture(true);
  const { rt, state, doc } = f;
  const previous = { window: global.window, document: global.document };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete global[key];
      else global[key] = value;
    }
  });
  global.window = f.win;
  global.document = doc;
  rt.store.set({ callSessionId: 'origin', activeSessionId: 'origin', phase: 'listening', glowStyle: 'grid' });
  rt.useStore = rt.store.get;
  rt.session = { bindActiveSession() {} };
  rt.glow.ensureWaveformLoop = () => {};
  rt.catalog = { loadSttStatus() {} };
  const effects = [];
  const React = { useRef: current => ({ current }), useEffect: fn => effects.push(fn) };
  const el = (type, props, ...children) => ({ type, props, children });
  const icons = new Proxy({}, { get: () => () => null });
  const Dock = createLiveVoiceDock(React, el, icons, rt);
  const { AmbientGlowOverlay, FallbackPill } = createOverlayComponents(el, icons, rt);
  function mount() {
    Dock({ sessionId: 'origin' });
    const cleanup = effects.splice(0).map(fn => fn()).filter(Boolean);
    return () => cleanup.forEach(fn => fn());
  }
  for (const drawerOpen of [false, true]) {
    for (const glowPopOpen of [true, false]) {
      for (const route of [['automation'], ['plugins', 'automation']]) {
        rt.store.set({ drawerOpen, glowPopOpen });
        const leave = mount();
        assert.equal(FallbackPill(), null);
        assert.ok(AmbientGlowOverlay());
        if (route.length > 1) {
          doc.dispatchEvent(new Event('pointerdown'));
          assert.equal(state.glowPopOpen, false);
          doc.globalPanel = true;
          f.mutate();
          assert.equal(state.glowSuspended, true);
        }
        leave(); // Direct route unmounts before any mutation callback.
        for (const section of route) {
          assert.equal(state.activeSessionId, state.callSessionId);
          assert.equal(state.glowPopOpen, false);
          assert.equal(AmbientGlowOverlay(), null, section);
          assert.equal(FallbackPill().props.className, 'dvl-float-shell');
        }
        doc.globalPanel = false;
        const leaveNormally = mount();
        assert.equal(state.glowSuspended, false);
        assert.equal(state.glowPopOpen, false);
        assert.equal(state.drawerOpen, drawerOpen);
        assert.equal(state.glowStyle, 'grid');
        assert.equal(state.glowBrightness, 0.73);
        assert.ok(AmbientGlowOverlay());
        assert.equal(FallbackPill(), null);
        leaveNormally();
        assert.equal(state.liveActive, true);
        rt.store.set({ glowPopOpen: true });
        doc.dispatchEvent(new Event('pointerdown'));
        assert.equal(state.glowPopOpen, true, 'unmounted dock released pointer listeners');
        rt.store.set({ glowPopOpen: false });
      }
    }
  }
});

test('renderer requires real dock geometry, resumes at the new location and preserves speech timing', (t) => {
  const { createGlowController } = require('../packages/client/src/effects/glow.js');
  const prev = global.requestAnimationFrame;
  t.after(() => { if (prev) global.requestAnimationFrame = prev; else delete global.requestAnimationFrame; });
  let frame;
  global.requestAnimationFrame = fn => { frame = fn; return 1; };
  function tick(ts) { const fn = frame; frame = null; fn(ts); }
  const store = createStore();
  const speakSync = { active: false };
  const glow = createGlowController({ store, mic: { state: {} }, playback: { state: {}, speakSync } });
  const vars = {};
  glow.refs.ambient = { style: { setProperty(k, v) { vars[k] = v; } } };
  const rect = left => ({ left, top: 400, right: left + 300, bottom: 480, width: 300, height: 80 });
  glow.refs.card = { getBoundingClientRect: () => rect(50) };
  for (const mode of ['grid', 'aurora', 'hybrid', 'off']) {
    store.set({ liveActive: true, phase: 'listening', dockCount: 0, glowStyle: mode });
    glow.ensureWaveformLoop();
    tick(100);
    assert.equal(frame, null);
    assert.equal(vars['--dvl-ambient-visibility'], 'hidden');
  }
  glow.refs.card = null;
  store.set({ dockCount: 1, glowStyle: 'hybrid' });
  glow.refs.glowTarget = { getBoundingClientRect: () => rect(100) };
  glow.ensureWaveformLoop();
  tick(200);
  assert.equal(vars['--dvl-ambient-visibility'], 'visible');
  assert.ok(parseFloat(vars['--dvl-ax-flow']) < 400);
  glow.refs.glowTarget = null;
  tick(216);
  assert.equal(vars['--dvl-ambient-visibility'], 'hidden');
  assert.equal(frame, null);
  store.set({ phase: 'speaking' });
  Object.assign(speakSync, { active: true, audioEl: { duration: 10, currentTime: 5 } });
  glow.ensureWaveformLoop();
  tick(300);
  assert.equal(store.get().speakProgress, 0.5);
  speakSync.active = false;
  glow.refs.glowTarget = { getBoundingClientRect: () => ({ width: 0, height: 0 }) };
  tick(320);
  assert.equal(vars['--dvl-ambient-visibility'], 'hidden');
  assert.equal(frame, null);
  glow.refs.glowTarget = { getBoundingClientRect: () => rect(700) };
  glow.refreshGlow();
  tick(340);
  assert.equal(vars['--dvl-ambient-visibility'], 'visible');
  assert.ok(parseFloat(vars['--dvl-ax-flow']) >= 700);
});

test('hidden document alone suspends a dock with both popovers closed', () => {
  const f = glowExitFixture();
  f.rt.store.set({ glowPopOpen: false, speedOpen: false });
  f.doc.hidden = true;
  f.doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.state.glowSuspended, true);
  f.doc.hidden = false;
  f.doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.state.glowSuspended, false);
  assert.equal(f.count(), 1);
  f.dispose();
});
