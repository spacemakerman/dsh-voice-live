'use strict';

var { SPEECH_RATES } = require('../../../shared/defaults.js');
var { speechRateIndex, formatSpeechRate } = require('../utils/format.js');

function renderSpeedPopover(el, rt, s, speedPopRef) {
  if (!(s.speedOpen && (s.liveActive || s.phase === 'speaking' || s.drawerOpen))) return null;
  var speedIdx = speechRateIndex(s.speechRate);
  var speedFrac = SPEECH_RATES.length > 1 ? (speedIdx / (SPEECH_RATES.length - 1)) : 0;
  return el('div', {
    className: 'dvl-speed-pop',
    ref: speedPopRef,
    role: 'dialog',
    'aria-label': 'Скорость речи',
  },
    el('div', { className: 'dvl-speed-title' }, 'Скорость речи'),
    el('div', { className: 'dvl-speed-row' },
      el('div', { className: 'dvl-speed-track' },
        el('div', {
          className: 'dvl-speed-fill',
          style: { width: 'calc(28px + (100% - 28px) * ' + speedFrac + ')' },
        }),
        el('div', { className: 'dvl-speed-dots', 'aria-hidden': 'true' },
          SPEECH_RATES.map(function (r, idx) {
            return el('span', { key: r, className: 'dvl-speed-dot' + (idx <= speedIdx ? ' dvl-speed-dot-on' : '') });
          })
        ),
        el('div', {
          className: 'dvl-speed-thumb',
          style: { left: 'calc(14px + (100% - 28px) * ' + speedFrac + ')' },
          'aria-hidden': 'true',
        }),
        el('input', {
          type: 'range',
          min: 0,
          max: SPEECH_RATES.length - 1,
          step: 1,
          value: speedIdx,
          className: 'dvl-speed-range',
          'aria-label': 'Скорость речи',
          onChange: function (e) {
            var i = parseInt(e.target && e.target.value, 10);
            if (isFinite(i) && SPEECH_RATES[i] !== undefined) rt.session.setSpeechRate(SPEECH_RATES[i]);
          },
        })
      ),
      el('span', { className: 'dvl-speed-val' }, formatSpeechRate(s.speechRate))
    )
  );
}

module.exports = { renderSpeedPopover: renderSpeedPopover };
