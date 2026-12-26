'use strict';

var { TUNNEL_MAGIC, CONN_IDX } = require('../../../shared/protocol.js');

var enc = new TextEncoder();
var dec = new TextDecoder();

function TunnelEncoder() {}

TunnelEncoder.prototype.record = function (connIdx, payload) {
  var len = payload.length;
  var out = new Uint8Array(9 + len);
  var dv = new DataView(out.buffer);
  dv.setUint32(0, TUNNEL_MAGIC, false);
  dv.setUint8(4, connIdx & 0xFF);
  dv.setUint32(5, len, false);
  out.set(payload, 9);
  return out;
};

function StreamScanner() {
  this.buf = new Uint8Array(0);
}

StreamScanner.prototype.push = function (chunk) {
  var merged = new Uint8Array(this.buf.length + chunk.length);
  merged.set(this.buf, 0);
  merged.set(chunk, this.buf.length);
  this.buf = merged;
  this.scan();
};

StreamScanner.prototype.scan = function () {
  for (;;) {
    if (this.buf.length === 0) return;
    if (this.buf[0] === 0x7B) {
      var nl = -1;
      for (var i = 0; i < this.buf.length; i++) {
        if (this.buf[i] === 0x0A) { nl = i; break; }
      }
      if (nl < 0) return;
      var line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      var text = dec.decode(line);
      var obj = null;
      try { obj = JSON.parse(text); } catch (e) { obj = null; }
      if (obj && this.onControl) this.onControl(obj);
      else if (this.onError) this.onError('bad control line: ' + text.slice(0, 120));
      continue;
    }
    if (this.buf.length < 9) return;
    if (this.buf[0] !== 0x0D || this.buf[1] !== 0x51 || this.buf[2] !== 0x00 || this.buf[3] !== 0x01) {
      if (this.onError) this.onError('tunnel resync: expected magic');
      this.buf = this.buf.slice(1);
      continue;
    }
    var dv = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    var connIdx = dv.getUint8(4);
    var len = dv.getUint32(5, false);
    if (len > 64 * 1024 * 1024) {
      if (this.onError) this.onError('tunnel record too large: ' + len);
      this.buf = new Uint8Array(0);
      return;
    }
    if (this.buf.length < 9 + len) return;
    var payload = this.buf.slice(9, 9 + len);
    this.buf = this.buf.slice(9 + len);
    if (this.onRecord) this.onRecord(connIdx, payload);
  }
};

function wrapWsTextFrame(payload) {
  var len = payload.length;
  var header;
  if (len < 126) {
    header = new Uint8Array([0x81, len]);
  } else if (len < 65536) {
    header = new Uint8Array([0x81, 126, (len >> 8) & 0xFF, len & 0xFF]);
  } else {
    header = new Uint8Array([
      0x81, 127,
      0, 0, 0, 0,
      (len >>> 24) & 0xFF, (len >>> 16) & 0xFF,
      (len >>> 8) & 0xFF, len & 0xFF,
    ]);
  }
  var out = new Uint8Array(header.length + len);
  out.set(header, 0);
  out.set(payload, header.length);
  return out;
}

function relayBytes(payload) {
  if (payload.length > 0 && payload[0] === 0x7B) return wrapWsTextFrame(payload);
  return payload;
}

function createTunnel(state) {
  var encoder = new TunnelEncoder();
  return {
    encoder: encoder,
    write: function (connIdx, payload) {
      var h = state.helper.handle;
      if (!h || !h.stdin || !state.helper.alive) return false;
      try { h.stdin.write(encoder.record(connIdx, payload)); return true; }
      catch (e) { return false; }
    },
    sendJson: function (msg) {
      if (!state.conn || state.conn.closed) return false;
      return this.write(CONN_IDX, enc.encode(JSON.stringify(msg)));
    },
  };
}

function sendBrowserEvent(state, obj) {
  if (!state || !state.conn || state.conn.closed || !state.conn.socket) return false;
  try {
    state.conn.socket.write(wrapWsTextFrame(enc.encode(JSON.stringify(obj))));
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = {
  TunnelEncoder: TunnelEncoder,
  StreamScanner: StreamScanner,
  wrapWsTextFrame: wrapWsTextFrame,
  relayBytes: relayBytes,
  createTunnel: createTunnel,
  sendBrowserEvent: sendBrowserEvent,
};
