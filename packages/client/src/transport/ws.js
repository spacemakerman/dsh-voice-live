'use strict';

var { WS_PATH } = require('../../../shared/protocol.js');
var { rpc } = require('./rpc.js');

function voiceWsUrl(token) {
  var transport = globalThis.__DSH_TRANSPORT__;
  if (transport && typeof transport.streamBaseUrl === 'string' && transport.streamBaseUrl) {
    try {
      var base = new URL(transport.streamBaseUrl);
      var scheme = base.protocol === 'https:' ? 'wss:' : 'ws:';
      return scheme + '//' + base.host + WS_PATH + '?t=' + encodeURIComponent(token);
    } catch (e) { /* fall back to location */ }
  }
  var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  return proto + location.host + WS_PATH + '?t=' + encodeURIComponent(token);
}

function createWsClient(rt) {
  var net = {
    ws: null, backoffMs: 500, closedByUs: false, pingDisposer: null,
    waiters: [], helloToken: '', autoResume: false, reconnectPending: false,
  };

  function sendJson(obj) {
    if (net.ws && net.ws.readyState === 1) {
      try { net.ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ }
    }
  }

  function sendBinary(buf) {
    if (net.ws && net.ws.readyState === 1) {
      try { net.ws.send(buf); } catch (e) { /* ignore */ }
    }
  }

  function sendBinaryBatch(buffers) {
    if (!(net.ws && net.ws.readyState === 1)) return;
    for (var i = 0; i < buffers.length; i++) {
      try { net.ws.send(buffers[i]); } catch (e) { /* ignore */ }
    }
  }

  function resolveWaiters(ok) {
    var w = net.waiters;
    net.waiters = [];
    for (var i = 0; i < w.length; i++) {
      try { w[i](ok); } catch (e) { /* ignore */ }
    }
  }

  function scheduleReconnect() {
    if (!rt.store.get().liveActive) rt.store.set({ phase: 'disconnected' });
    if (net.reconnectPending) return;
    net.reconnectPending = true;
    var delay = net.backoffMs;
    net.backoffMs = Math.min(net.backoffMs * 2, 8000);
    var myGen = rt.getLiveGen();
    rt.ctx.timeout(function () {
      net.reconnectPending = false;
      if (myGen !== rt.getLiveGen() || !rt.store.get().liveActive || net.closedByUs) return;
      if (net.ws && (net.ws.readyState === 0 || net.ws.readyState === 1)) return;
      rt.session.refreshState().then(function (st) {
        if (myGen !== rt.getLiveGen() || !rt.store.get().liveActive || net.closedByUs) return;
        if (net.ws && (net.ws.readyState === 0 || net.ws.readyState === 1)) return;
        if (st && st.helperReady) {
          net.autoResume = true;
          connectWs();
        } else {
          scheduleReconnect();
        }
      });
    }, delay);
  }

  function resumeLiveAfterReconnect(socket) {
    var myGen = rt.getLiveGen();
    if (!rt.store.get().liveActive) return;
    if (rt.store.get().userMuted) {
      rt.store.markLocal({ phase: 'ready', errorText: '', switchStatus: '' });
      return;
    }
    rt.store.markLocal({ phase: 'connecting' });
    rt.mic.startMic().then(function (okMic) {
      if (myGen !== rt.getLiveGen() || net.ws !== socket) return;
      if (!okMic) {
        if (rt.store.get().liveActive) {
          rt.store.markLocal({
            phase: 'connecting',
            errorText: 'Не удалось снова включить микрофон после переподключения.',
            switchStatus: '',
          });
        }
        return;
      }
      return rpc('voice.listen.start', {
        mode: 'live',
        commit: 'vad',
        resume: true,
        sessionId: rt.store.get().activeSessionId || '',
      }).then(function (res) {
        if (myGen !== rt.getLiveGen() || net.ws !== socket) return;
        if (!res || !res.ok) {
          var errMsg = (res && res.error && res.error.message) || 'Не удалось возобновить прослушивание';
          rt.store.markLocal({ phase: 'connecting', errorText: errMsg, switchStatus: '' });
          try { socket.close(1011, 'resume failed'); } catch (e) {}
          return;
        }
        rt.store.markLocal({ phase: 'listening', partial: '', errorText: '', switchStatus: '' });
        rt.session.refreshThreads();
      });
    });
  }

  function connectWs() {
    var problems = rt.probe();
    if (problems.length || typeof WebSocket !== 'function') {
      resolveWaiters(false);
      return;
    }
    if (net.ws && (net.ws.readyState === 0 || net.ws.readyState === 1)) return;
    net.closedByUs = false;
    rpc('voice.handshake').then(function (res) {
      if (!res || !res.ok || !res.token) { scheduleReconnect(); return; }
      var ws;
      try { ws = new WebSocket(voiceWsUrl(res.token)); }
      catch (e) { scheduleReconnect(); return; }
      net.ws = ws;
      net.helloToken = res.token;
      ws.onopen = function () {
        net.backoffMs = 500;
        if (!rt.store.get().liveActive && rt.store.get().phase === 'disconnected') {
          rt.store.set({ phase: 'ready' });
        }
        sendJson({ type: 'hello', proto: 1, token: net.helloToken });
        sendJson({ type: 'ping', ts: Date.now() });
        resolveWaiters(true);
        if (net.pingDisposer) net.pingDisposer();
        net.pingDisposer = rt.ctx.interval(function () {
          sendJson({ type: 'ping', ts: Date.now() });
        }, 10000);
        if (net.autoResume) {
          net.autoResume = false;
          if (rt.store.get().liveActive) resumeLiveAfterReconnect(ws);
        }
      };
      ws.onmessage = function (ev) {
        var msg = null;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        rt.session.handleServer(msg);
      };
      ws.onclose = function () {
        if (net.ws !== ws) return;
        if (net.pingDisposer) { net.pingDisposer(); net.pingDisposer = null; }
        net.ws = null;
        rt.mic.stopMic();
        rt.playback.resetPlayback();
        if (!net.closedByUs) {
          if (rt.store.get().liveActive) {
            if (rt.store.get().switchStatus) {
              rt.store.set({ phase: 'connecting', errorText: '' });
            } else {
              rt.store.set({ phase: 'connecting', errorText: 'Связь прервалась, переподключаюсь…' });
            }
          }
          scheduleReconnect();
        } else {
          rt.session.refreshState();
        }
      };
      ws.onerror = function () {};
    });
  }

  function wsReady(timeoutMs) {
    if (net.ws && net.ws.readyState === 1) return Promise.resolve(true);
    var wait = timeoutMs || 5000;
    return new Promise(function (resolve) {
      net.waiters.push(resolve);
      connectWs();
      rt.ctx.timeout(function () {
        var i = net.waiters.indexOf(resolve);
        if (i >= 0) { net.waiters.splice(i, 1); resolve(false); }
      }, wait);
    });
  }

  function disconnectWs() {
    net.closedByUs = true;
    net.autoResume = false;
    net.reconnectPending = false;
    resolveWaiters(false);
    if (net.pingDisposer) { net.pingDisposer(); net.pingDisposer = null; }
    if (net.ws) { try { net.ws.close(1000, 'power off'); } catch (e) {} net.ws = null; }
    rt.mic.stopMic();
    rt.playback.resetPlayback();
  }

  function resetReconnectFlags() {
    net.autoResume = false;
    net.reconnectPending = false;
  }

  return {
    net: net,
    sendJson: sendJson,
    sendBinary: sendBinary,
    sendBinaryBatch: sendBinaryBatch,
    connectWs: connectWs,
    wsReady: wsReady,
    disconnectWs: disconnectWs,
    scheduleReconnect: scheduleReconnect,
    resetReconnectFlags: resetReconnectFlags,
  };
}

module.exports = {
  voiceWsUrl: voiceWsUrl,
  createWsClient: createWsClient,
};
