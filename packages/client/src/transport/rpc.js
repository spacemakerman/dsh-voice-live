'use strict';

var { RPC_BASE } = require('../../../shared/protocol.js');

function rpc(method, args) {
  if (typeof fetch !== 'function') {
    return Promise.resolve({ ok: false, error: { code: 'no_fetch', message: 'fetch недоступен' } });
  }
  return fetch(RPC_BASE + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: args === undefined ? '{}' : JSON.stringify(args),
  }).then(function (r) { return r.json(); }).catch(function (e) {
    return { ok: false, error: { code: 'network', message: String(e && e.message || e) } };
  });
}

function insertCss(cssText) {
  if (typeof document === 'undefined') return;
  var prev = document.querySelector('style[data-dvl]');
  if (prev) prev.remove();
  var tag = document.createElement('style');
  tag.setAttribute('data-dvl', '1');
  tag.textContent = cssText;
  document.head.appendChild(tag);
}

module.exports = {
  rpc: rpc,
  insertCss: insertCss,
};
