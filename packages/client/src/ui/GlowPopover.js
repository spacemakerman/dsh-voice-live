'use strict';

var {
  GLOW_MODES,
  GLOW_MODE_LABELS,
  normalizeGlowStyle,
  normalizeGlowBrightness,
} = require('../store.js');

var GLOW_SHORT_LABELS = Object.freeze({
  off: 'Выкл',
  aurora: 'Свет',
  grid: 'Сетка',
  hybrid: 'Оба',
});

function renderGlowPopover(el, rt, s, glowPopRef) {
  if (!(s.glowPopOpen && (s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.drawerOpen))) return null;
  var mode = normalizeGlowStyle(s.glowStyle);
  var modeIdx = Math.max(0, GLOW_MODES.indexOf(mode));
  var modeFrac = GLOW_MODES.length > 1 ? (modeIdx / (GLOW_MODES.length - 1)) : 0;
  var brightness = normalizeGlowBrightness(s.glowBrightness);
  var pct = Math.round(brightness * 100);

  return el('div', {
    className: 'dvl-speed-pop dvl-glow-pop',
    ref: glowPopRef,
    role: 'dialog',
    'aria-label': 'Настройки подсветки',
  },
    el('div', { className: 'dvl-glow-group' },
      el('div', { className: 'dvl-glow-head' },
        el('span', { className: 'dvl-speed-title' }, 'Режим подсветки'),
        el('span', { className: 'dvl-glow-val' }, GLOW_MODE_LABELS[mode] || mode)
      ),
      el('div', { className: 'dvl-speed-track' },
        el('div', {
          className: 'dvl-speed-fill',
          style: { width: 'calc(7px + (100% - 14px) * ' + modeFrac + ')' },
        }),
        el('div', { className: 'dvl-speed-dots', 'aria-hidden': 'true' },
          GLOW_MODES.map(function (m, idx) {
            return el('span', { key: m, className: 'dvl-speed-dot' + (idx <= modeIdx ? ' dvl-speed-dot-on' : '') });
          })
        ),
        el('div', {
          className: 'dvl-speed-thumb',
          style: { left: 'calc(7px + (100% - 14px) * ' + modeFrac + ')' },
          'aria-hidden': 'true',
        }),
        el('input', {
          type: 'range',
          min: 0,
          max: GLOW_MODES.length - 1,
          step: 1,
          value: modeIdx,
          className: 'dvl-speed-range',
          'aria-label': 'Режим подсветки',
          onChange: function (e) {
            var i = parseInt(e.target && e.target.value, 10);
            if (isFinite(i) && GLOW_MODES[i] !== undefined) rt.glow.setGlowStyle(GLOW_MODES[i], true);
          },
        })
      ),
      el('div', { className: 'dvl-glow-marks' },
        GLOW_MODES.map(function (m) {
          return el('button', {
            key: m,
            type: 'button',
            className: 'dvl-glow-mark' + (m === mode ? ' dvl-glow-mark-on' : ''),
            onClick: function () { rt.glow.setGlowStyle(m, true); },
          }, GLOW_SHORT_LABELS[m] || m);
        })
      )
    ),
    el('div', { className: 'dvl-glow-group' + (mode === 'off' ? ' dvl-glow-group-dim' : '') },
      el('div', { className: 'dvl-glow-head' },
        el('span', { className: 'dvl-speed-title' }, 'Яркость свечения'),
        el('span', { className: 'dvl-speed-val' }, pct + '%')
      ),
      el('div', { className: 'dvl-speed-track' },
        el('div', {
          className: 'dvl-speed-fill',
          style: { width: 'calc(7px + (100% - 14px) * ' + brightness + ')' },
        }),
        el('div', {
          className: 'dvl-speed-thumb',
          style: { left: 'calc(7px + (100% - 14px) * ' + brightness + ')' },
          'aria-hidden': 'true',
        }),
        el('input', {
          type: 'range',
          min: 0,
          max: 100,
          step: 1,
          value: pct,
          className: 'dvl-speed-range',
          'aria-label': 'Яркость свечения',
          onChange: function (e) {
            var v = parseInt(e.target && e.target.value, 10);
            if (isFinite(v)) rt.glow.setGlowBrightness(v / 100);
          },
        })
      )
    )
  );
}

module.exports = { renderGlowPopover: renderGlowPopover };
