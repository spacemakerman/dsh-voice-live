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
