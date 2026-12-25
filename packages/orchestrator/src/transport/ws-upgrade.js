'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { WS_PATH, CONN_IDX, CONN_NAME } = require('../../../shared/protocol.js');
var { makeToken, tokenFromUrl } = require('../utils.js');
var { writeCtrl } = require('./helper-process.js');

var enc = new TextEncoder();

function pruneTokens(state) {
  var now = Date.now();
  for (var entry of state.tokens) {
    if (entry[1] < now) state.tokens.delete(entry[0]);
  }
}

function mintToken(state) {
  pruneTokens(state);
  var token = makeToken(state);
  state.tokens.set(token, Date.now() + TIMING.TOKEN_TTL_MS);
  return token;
}

function consumeToken(state, token) {
  var expires = state.tokens.get(token);
  if (expires === undefined) return false;
  state.tokens.delete(token);
  return Date.now() < expires;
}

function refuseSocket(socket, reason, logger) {
  try {
    var body = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
    socket.write(enc.encode(body));
    socket.end();
    socket.destroy();
  } catch (e) { try { socket.destroy(); } catch (e2) { /* ignore */ } }
  (logger || console).log('[dsh-voice-live] refused ws: ' + reason);
}

function buildRequestBytes(req, head) {
  var parts = [];
  parts.push(enc.encode(String(req.method || 'GET') + ' ' + String(req.url || '/') + ' HTTP/' + String(req.httpVersion || '1.1') + '\r\n'));
  var raw = req.rawHeaders || [];
  var line = '';
  for (var i = 0; i + 1 < raw.length; i += 2) {
    line += String(raw[i]) + ': ' + String(raw[i + 1]) + '\r\n';
  }
  parts.push(enc.encode(line + '\r\n'));
  if (head && head.length) parts.push(head);
  var total = 0;
  for (var j = 0; j < parts.length; j++) total += parts[j].length;
  var out = new Uint8Array(total);
  var off = 0;
  for (var k = 0; k < parts.length; k++) { out.set(parts[k], off); off += parts[k].length; }
  return out;
}

function onUpgrade(state, req, socket, head, logger) {
  var log = logger || console;
  try {
    var token = tokenFromUrl(req.url || '');
    if (!token || !consumeToken(state, token)) { refuseSocket(socket, 'invalid or expired token', log); return; }
    if (!state.helper.alive || !state.helper.ready) { refuseSocket(socket, 'helper not ready', log); return; }
    if (state.conn && !state.conn.closed) { refuseSocket(socket, 'one connection at a time', log); return; }

    state.conn = { idx: CONN_IDX, socket: socket, closed: false };
    writeCtrl(state, { type: 'socket.attach', connId: CONN_NAME, url: req.url || WS_PATH }, log);
    state.tunnel.write(CONN_IDX, buildRequestBytes(req, head));
    socket.on('data', function (chunk) {
      if (state.conn && state.conn.socket === socket && !state.conn.closed) {
        state.tunnel.write(CONN_IDX, chunk);
      }
    });
    socket.on('error', function (e) {
      log.error('[dsh-voice-live] socket error: ' + String(e && e.message || e));
    });
    socket.on('close', function () {
      if (state.conn && state.conn.socket === socket && !state.conn.closed) {
        state.conn.closed = true;
        writeCtrl(state, { type: 'socket.detach', connId: CONN_NAME }, log);
        state.conn = null;
        state.fsm.transition('disconnected', 'socket-close');
      }
    });
    state.fsm.transition('ready', 'connect');
  } catch (err) {
    log.error('[dsh-voice-live] upgrade handler failed: ' + String(err && err.message || err));
    refuseSocket(socket, 'internal error', log);
  }
}

function registerUpgrade(state, ctx, logger) {
  var log = logger || console;
  var ws = state.svc.webServer;
  if (!ws) { log.log('[dsh-voice-live] webServer absent; ws route disabled'); return; }
  try {
    var disposer = ws.registerUpgrade({
      path: WS_PATH,
      handler: function (req, socket, head) { return onUpgrade(state, req, socket, head, log); },
    });
    if (typeof disposer === 'function') ctx.effect(function () { return disposer; });
  } catch (err) {
    log.error('[dsh-voice-live] upgrade route failed: ' + String(err && err.message || err));
  }
}

module.exports = {
  mintToken: mintToken,
  consumeToken: consumeToken,
  onUpgrade: onUpgrade,
  registerUpgrade: registerUpgrade,
};
