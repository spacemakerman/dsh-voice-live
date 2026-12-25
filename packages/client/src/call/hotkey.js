'use strict';

function parseCombo(combo, e) {
  var parts = String(combo || '').split('+').map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean);
  if (!parts.length) return false;
  var needAlt = parts.indexOf('alt') >= 0;
  var needCtrl = parts.indexOf('ctrl') >= 0 || parts.indexOf('control') >= 0;
  var needShift = parts.indexOf('shift') >= 0;
  var needMeta = parts.indexOf('meta') >= 0 || parts.indexOf('cmd') >= 0;
  var codePart = parts.filter(function (p) { return ['alt', 'ctrl', 'control', 'shift', 'meta', 'cmd'].indexOf(p) < 0; })[0];
  if (!codePart) return false;
  var code = 'Key' + codePart.toUpperCase();
  if (code.length <= 4 && /^[0-9]$/.test(codePart)) code = 'Digit' + codePart;
  return e.altKey === needAlt && e.ctrlKey === needCtrl && e.shiftKey === needShift && e.metaKey === needMeta && e.code === code;
}

function createHotkeyController(rt) {
  var listeners = null;
  var installedCombo = '';

  function uninstall() {
    if (listeners && typeof document !== 'undefined') {
      document.removeEventListener('keydown', listeners.down);
    }
    listeners = null;
    installedCombo = '';
  }

  function install() {
    var combo = rt.store.get().hotkey;
    if (combo === installedCombo) return;
    uninstall();
    if (!combo || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    var onKey = function (e) {
      if (!parseCombo(combo, e)) return;
      e.preventDefault();
      if (e.repeat) return;
      rt.session.toggleLive(rt.store.get().activeSessionId);
    };
    document.addEventListener('keydown', onKey);
    listeners = { down: onKey };
    installedCombo = combo;
  }

  return { install: install, uninstall: uninstall };
}

module.exports = { parseCombo: parseCombo, createHotkeyController: createHotkeyController };
