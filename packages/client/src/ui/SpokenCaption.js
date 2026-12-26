'use strict';

function createSpokenCaption(el) {
  return function SpokenCaption(props) {
    var text = props.text || '';
    var progress = props.progress || 0;
    if (!text) return el('div', { className: 'dvl-caption dvl-caption-muted' }, 'Воспроизвожу ответ…');
    var words = text.split(/\s+/).filter(Boolean);
    var activeIdx = progress <= 0 ? -1 : Math.min(words.length - 1, Math.floor(progress * words.length));
    return el('div', { className: 'dvl-caption dvl-caption-speak' },
      words.map(function (w, i) {
        var cls = i < activeIdx ? 'dvl-word dvl-word-done' : (i === activeIdx ? 'dvl-word dvl-word-now' : 'dvl-word dvl-word-next');
        return el('span', { key: i, className: cls }, w + (i < words.length - 1 ? ' ' : ''));
      })
    );
  };
}

module.exports = { createSpokenCaption: createSpokenCaption };
