'use strict';

function createIcons(el) {
  function svg(viewBox, size, kids, extraClass, strokeWidth) {
    var s = size || 16;
    return el('svg', {
      viewBox: viewBox || '0 0 24 24',
      width: s,
      height: s,
      preserveAspectRatio: 'xMidYMid meet',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: strokeWidth || 1.9,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      className: extraClass || undefined,
      style: { width: s + 'px', height: s + 'px', flex: 'none', display: 'block' },
      'aria-hidden': 'true',
    }, kids);
  }

  return {
    IconWave: function (size) {
      return svg('0 0 24 24', size || 16, [
        el('path', { key: '1', d: 'M3 10v4' }),
        el('path', { key: '2', d: 'M7.5 6v12' }),
        el('path', { key: '3', d: 'M12 3v18' }),
        el('path', { key: '4', d: 'M16.5 6v12' }),
        el('path', { key: '5', d: 'M21 10v4' }),
      ], undefined, 2.0);
    },
    IconMic: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: '1', d: 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z' }),
        el('path', { key: '2', d: 'M19 10v2a7 7 0 0 1-14 0v-2' }),
        el('line', { key: '3', x1: 12, y1: 19, x2: 12, y2: 22 }),
      ], undefined, 1.9);
    },
    IconMicOff: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('line', { key: '1', x1: 2, y1: 2, x2: 22, y2: 22 }),
        el('path', { key: '2', d: 'M18.89 13.23A7.12 7.12 0 0 0 19 12v-2' }),
        el('path', { key: '3', d: 'M5 10v2a7 7 0 0 0 12 5' }),
        el('path', { key: '4', d: 'M15 9.34V5a3 3 0 0 0-5.68-1.33' }),
        el('path', { key: '5', d: 'M9 9v3a3 3 0 0 0 5.12 2.12' }),
        el('line', { key: '6', x1: 12, y1: 19, x2: 12, y2: 22 }),
      ], undefined, 1.9);
    },
    IconVolume: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: '1', d: 'M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z' }),
        el('path', { key: '2', d: 'M16 9a5 5 0 0 1 0 6' }),
        el('path', { key: '3', d: 'M19.364 18.364a9 9 0 0 0 0-12.728' }),
      ], undefined, 1.9);
    },
    IconVolumeOff: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: '1', d: 'M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z' }),
        el('line', { key: '2', x1: 22, y1: 9, x2: 16, y2: 15 }),
        el('line', { key: '3', x1: 16, y1: 9, x2: 22, y2: 15 }),
      ], undefined, 1.9);
    },
    IconClose: function (size) {
      return svg('0 0 24 24', size || 14, [
        el('path', { key: '1', d: 'M18 6 6 18' }),
        el('path', { key: '2', d: 'm6 6 12 12' }),
      ], undefined, 2.2);
    },
    IconPencil: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: '1', d: 'M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z' }),
        el('path', { key: '2', d: 'm15 5 4 4' }),
      ], undefined, 1.9);
    },
    IconSendUp: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: '1', d: 'M12 19V5' }),
        el('path', { key: '2', d: 'm6 11 6-6 6 6' }),
      ], undefined, 2.1);
    },
    IconSettings: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: 'p', d: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z' }),
        el('circle', { key: 'c', cx: 12, cy: 12, r: 3 }),
      ], undefined, 1.9);
    },
    IconVoiceDoc: function (props) {
      var size = (props && typeof props.size === 'number') ? props.size : (typeof props === 'number' ? props : 16);
      return svg('0 0 24 24', size, [
        el('path', { key: '1', d: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z' }),
        el('path', { key: '2', d: 'M14 2v4a2 2 0 0 0 2 2h4' }),
        el('path', { key: '3', d: 'M9 13v2.5' }),
        el('path', { key: '4', d: 'M12 11v6' }),
        el('path', { key: '5', d: 'M15 13v2.5' }),
      ], undefined, 1.9);
    },
    IconChevron: function (open, size) {
      return svg('0 0 24 24', size || 13, [
        el('path', { key: '1', d: 'm9 18 6-6-6-6' }),
      ], 'dvl-chev' + (open ? ' dvl-chev-open' : ''), 2.2);
    },
    IconChevronUp: function (open, size) {
      return svg('0 0 24 24', size || 11, [
        el('path', { key: '1', d: open ? 'm6 9 6 6 6-6' : 'm18 15-6-6-6 6' }),
      ], undefined, 2.4);
    },
    IconSpeed: function (size) {
      return svg('0 0 24 24', size || 15, [
        el('path', { key: '1', d: 'm12 14 4-4' }),
        el('path', { key: '2', d: 'M3.34 19a10 10 0 1 1 17.32 0' }),
      ], undefined, 1.9);
    },
    IconSpinner: function (size) {
      return el('svg', {
        viewBox: '0 0 16 16',
        width: size || 16,
        height: size || 16,
        fill: 'none',
        className: 'dvl-spin',
        style: { width: (size || 16) + 'px', height: (size || 16) + 'px', flex: 'none' },
        'aria-hidden': 'true',
      }, [
        el('circle', { key: 'bg', cx: 8, cy: 8, r: 5.5, fill: 'none', stroke: 'currentColor', strokeOpacity: 0.28, strokeWidth: 1.8 }),
        el('path', { key: 'arc', d: 'M8 2.5a5.5 5.5 0 0 1 5.5 5.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
      ]);
    },
  };
}

module.exports = { createIcons: createIcons };
