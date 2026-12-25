'use strict';

var { RPC_BASE } = require('../../../shared/protocol.js');
var { isLoopbackAddress, isLoopbackHost } = require('../utils.js');

function handleRpcHttp(req, res, handlers) {
  var urlPath = String(req.url || '');
  var qIdx = urlPath.indexOf('?');
  if (qIdx >= 0) urlPath = urlPath.slice(0, qIdx);
  var methodName = urlPath.slice(RPC_BASE.length).replace(/^\/+/, '');

  function reply(status, obj) {
    try {
      var bodyText = JSON.stringify(obj);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyText) });
      res.end(bodyText);
    } catch (e) { try { res.end(); } catch (e2) { /* ignore */ } }
  }

  if (req.method !== 'POST') {
    reply(405, { ok: false, error: { code: 'method_not_allowed', message: 'POST expected' } });
    return;
  }
  var headers = req.headers || {};
  if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) {
    reply(403, { ok: false, error: { code: 'loopback_required', message: 'voice RPC is local-only' } });
    return;
  }
  var host = String(headers.host || '');
  if (!isLoopbackHost(host)) {
    reply(403, { ok: false, error: { code: 'loopback_host_required', message: 'localhost host required' } });
    return;
  }
  var origin = String(headers.origin || '');
  var fetchSite = String(headers['sec-fetch-site'] || '').toLowerCase();
  var electronForwarded = !origin && !fetchSite;
  if (!electronForwarded && (!origin || (origin !== 'http://' + host && origin !== 'https://' + host))) {
    reply(403, { ok: false, error: { code: 'origin_denied', message: 'same-origin request required' } });
    return;
  }
  if (fetchSite && fetchSite !== 'same-origin') {
    reply(403, { ok: false, error: { code: 'origin_denied', message: 'cross-site request denied' } });
    return;
  }
  var contentType = String(headers['content-type'] || '').toLowerCase();
  if (contentType.indexOf('application/json') !== 0) {
    reply(415, { ok: false, error: { code: 'content_type_required', message: 'application/json expected' } });
    return;
  }
  var fn = handlers[methodName];
  if (!fn) {
    reply(404, { ok: false, error: { code: 'no_such_method', message: methodName || '(empty)' } });
    return;
  }

  var chunks = [];
  var total = 0;
  var done = false;
  req.on('data', function (c) {
    total += c.length;
    if (total > 1048576) {
      if (!done) {
        done = true;
        reply(413, { ok: false, error: { code: 'too_large', message: 'body > 1MiB' } });
        req.destroy();
      }
      return;
    }
    chunks.push(c);
  });
  req.on('end', function () {
    if (done) return;
    done = true;
    var args = null;
    var raw = Buffer.concat(chunks).toString('utf8');
    if (raw.length) {
      try { args = JSON.parse(raw); }
      catch (e) {
        reply(400, { ok: false, error: { code: 'bad_json', message: String(e && e.message || e) } });
        return;
      }
    }
    Promise.resolve().then(function () { return fn(args); }).then(function (value) {
      reply(200, value === undefined ? { ok: true } : value);
    }, function (err) {
      reply(200, { ok: false, error: { code: 'handler_error', message: String(err && err.message || err) } });
    });
  });
  req.on('error', function () {
    if (!done) { done = true; try { res.destroy(); } catch (e) { /* ignore */ } }
  });
}

function mountRpcTransports(state, ctx, handlers, logger) {
  var log = logger || console;
  var wsSvc = state.svc.webServer;
  if (wsSvc && typeof wsSvc.register === 'function') {
    try {
      var disposer = wsSvc.register({
        kind: 'prefix',
        path: RPC_BASE,
        handler: function (req, res) { return handleRpcHttp(req, res, handlers); },
      });
      if (typeof disposer === 'function') ctx.effect(function () { return disposer; });
    } catch (err) {
      log.error('[dsh-voice-live] rpc http route failed: ' + String(err && err.message || err));
    }
  }
  var batchDisposers = [];
  if (typeof globalThis.harness !== 'undefined' && globalThis.harness && typeof globalThis.harness.handle === 'function') {
    var names = Object.keys(handlers);
    ctx.effect(function () {
      for (var i = 0; i < names.length; i++) {
        (function (name) {
          var d = globalThis.harness.handle(name, function (args) {
            return Promise.resolve().then(function () { return handlers[name](args); }).catch(function (err) {
              return { ok: false, error: { code: 'handler_error', message: String(err && err.message || err) } };
            });
          });
          batchDisposers.push(d);
        })(names[i]);
      }
      return function () {
        for (var j = 0; j < batchDisposers.length; j++) {
          try { if (batchDisposers[j]) batchDisposers[j](); } catch (e) { /* ignore */ }
        }
        batchDisposers.length = 0;
      };
    });
  }
}

module.exports = {
  handleRpcHttp: handleRpcHttp,
  mountRpcTransports: mountRpcTransports,
};
