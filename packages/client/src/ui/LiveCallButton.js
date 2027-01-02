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
