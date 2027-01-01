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
