'use strict';

function createIcons(el) {
  function svg(viewBox, size, kids, extraClass) {
    return el('svg', {
      viewBox: viewBox || '0 0 16 16',
      width: size || 16,
      height: size || 16,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      className: extraClass || undefined,
      'aria-hidden': 'true',
    }, kids);
  }

  return {
    IconWave: function (size) {
      return svg('0 0 16 16', size || 16, [
        el('path', { key: '1', d: 'M2 6.5v3' }),
        el('path', { key: '2', d: 'M5 4v8' }),
        el('path', { key: '3', d: 'M8 2.2v11.6' }),
        el('path', { key: '4', d: 'M11 4.5v7' }),
        el('path', { key: '5', d: 'M14 6.5v3' }),
      ]);
    },
    IconMic: function (size) {
      return svg('0 0 16 16', size || 15, [
        el('rect', { key: '1', x: 5.5, y: 2, width: 5, height: 8, rx: 2.5 }),
        el('path', { key: '2', d: 'M3.2 7.8a4.8 4.8 0 0 0 9.6 0' }),
        el('path', { key: '3', d: 'M8 12.6V14.5' }),
      ]);
    },
    IconMicOff: function (size) {
      return svg('0 0 16 16', size || 15, [
        el('path', { key: '1', d: 'M10.5 7.5V4.5a2.5 2.5 0 0 0-4.7-1.2' }),
        el('path', { key: '2', d: 'M5.5 6.8V7.5a2.5 2.5 0 0 0 4.3 1.7' }),
        el('path', { key: '3', d: 'M3.2 7.8a4.8 4.8 0 0 0 7.7 3.8' }),
        el('path', { key: '4', d: 'M12.8 7.8a4.7 4.7 0 0 1-.6 2.3' }),
        el('path', { key: '5', d: 'M8 12.6V14.5' }),
        el('path', { key: '6', d: 'M2.2 2.2l11.6 11.6' }),
      ]);
    },
    IconVolume: function (size) {
      return svg('0 0 16 16', size || 15, [
        el('path', { key: '1', d: 'M2.5 6.2H5L8.2 3.3v9.4L5 9.8H2.5z' }),
        el('path', { key: '2', d: 'M10.8 5.6a3.4 3.4 0 0 1 0 4.8' }),
        el('path', { key: '3', d: 'M12.6 3.9a5.8 5.8 0 0 1 0 8.2' }),
      ]);
    },
    IconVolumeOff: function (size) {
      return svg('0 0 16 16', size || 15, [
        el('path', { key: '1', d: 'M2.5 6.2H5L8.2 3.3v9.4L5 9.8H2.5z' }),
        el('path', { key: '2', d: 'M10.6 6l3.4 4' }),
        el('path', { key: '3', d: 'M14 6l-3.4 4' }),
      ]);
    },
    IconClose: function (size) {
      return svg('0 0 16 16', size || 14, [
        el('path', { key: '1', d: 'M4 4l8 8' }),
        el('path', { key: '2', d: 'M12 4l-8 8' }),
      ]);
    },
    IconSettings: function (size) {
      return svg('0 0 16 16', size || 14, [
        el('circle', { key: 'c', cx: 8, cy: 8, r: 2.2 }),
        el('path', { key: 'p', d: 'M6.8 2h2.4l.4 1.6a4.8 4.8 0 0 1 1.2.7l1.5-.6 1.2 2.1-1.2 1.1c.1.4.1.8 0 1.2l1.2 1.1-1.2 2.1-1.5-.6a4.8 4.8 0 0 1-1.2.7L9.2 14H6.8l-.4-1.6a4.8 4.8 0 0 1-1.2-.7l-1.5.6-1.2-2.1 1.2-1.1a4.8 4.8 0 0 1 0-1.2L2.5 6.8l1.2-2.1 1.5.6a4.8 4.8 0 0 1 1.2-.7L6.8 2z' }),
      ]);
    },
    IconVoiceDoc: function (props) {
      var size = (props && typeof props.size === 'number') ? props.size : (typeof props === 'number' ? props : 16);
      return svg('0 0 16 16', size, [
        el('path', { key: '1', d: 'M4 2.5h5.5L12.5 5.5v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z' }),
        el('path', { key: '2', d: 'M5.5 8.5v1.6' }),
        el('path', { key: '3', d: 'M7.8 7v4.6' }),
        el('path', { key: '4', d: 'M10.1 8.5v1.6' }),
      ]);
    },
    IconChevron: function (open, size) {
      return svg('0 0 16 16', size || 13, [
        el('path', { key: '1', d: 'M6 4l4 4-4 4' }),
      ], 'dvl-chev' + (open ? ' dvl-chev-open' : ''));
    },
    IconChevronUp: function (open, size) {
      return svg('0 0 16 16', size || 10, [
        el('path', { key: '1', d: open ? 'M4 6.5l4 4 4-4' : 'M4 9.5l4-4 4 4' }),
      ]);
    },
    IconSpeed: function (size) {
      return svg('0 0 16 16', size || 15, [
        el('path', { key: '1', d: 'M3.1 11.4a5.8 5.8 0 1 1 9.8 0' }),
        el('path', { key: '2', d: 'M8 9.2l2.7-2.9' }),
        el('circle', { key: '3', cx: 8, cy: 9.4, r: 1, fill: 'currentColor', stroke: 'none' }),
      ]);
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
