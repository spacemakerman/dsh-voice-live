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

        var isOriginCard = !st.callSessionId || !sessionId || sessionId === st.callSessionId;
        if (emptyDraft) {
          for (var hi = 0; hi < sendNodes.length; hi++) sendNodes[hi].style.setProperty('display', 'none', 'important');
          if (st.liveActive && isOriginCard) btn.style.setProperty('display', 'none', 'important');
          else btn.style.removeProperty('display');
        } else {
          for (var ri = 0; ri < sendNodes.length; ri++) sendNodes[ri].style.removeProperty('display');
          btn.style.setProperty('display', 'none', 'important');
        }

        if (card) {
          if (isOriginCard && (st.liveActive || st.phase === 'speaking' || st.phase === 'connecting')) {
            card.setAttribute('data-dvl-card-live', phaseKeyOf(st));
            card.setAttribute('data-dvl-glow-mode', st.glowStyle || 'grid');
          } else {
            card.removeAttribute('data-dvl-card-live');
            card.removeAttribute('data-dvl-glow-mode');
            card.style.removeProperty('--dvl-glow');
            card.style.removeProperty('--dvl-glow-bright');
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
    var tip = isOtherChat
      ? 'Идёт лайв-чат в другом чате — вернуться'
      : (active
        ? ('Завершить лайв-чат' + (s.hotkey ? ' (' + s.hotkey + ')' : ''))
        : ('Начать голосовой лайв-чат' + (s.hotkey ? ' (' + s.hotkey + ')' : '')));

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

module.exports = { createLiveCallButton: createLiveCallButton };
