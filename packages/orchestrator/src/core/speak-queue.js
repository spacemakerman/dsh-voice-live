'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { clampInt, isNonEmptyString } = require('../../../shared/text-utils.js');

function SpeakQueue(state) {
  this.state = state;
  this.pending = [];
  this.active = null;
  this.seq = 0;
  this.lastPeerAck = null;
}

SpeakQueue.prototype.count = function () {
  return this.pending.length + (this.active ? 1 : 0);
};

SpeakQueue.prototype.push = function (text, priority) {
  var st = this.state;
  if (!isNonEmptyString(text)) return false;
  var p = clampInt(priority, 0, 3, 1);
  st.captions.push('tts', text);
  if (!st.voice.enabled) return false;
  if (st.muted) return false;
  if (p >= 2 && this.count() > TIMING.SPEAK_CAP) {
    st.captions.push('status', 'announcement dropped (queue full)');
    return false;
  }
  if (this.count() >= TIMING.QUEUE_ABS_CAP) return false;
  var now = Date.now();
  if (this.active && p < this.active.priority) {
    st.tunnel.sendJson({ type: 'tts.cancel', id: this.active.id });
    this.active = null;
    this.pending.unshift({ id: this.mint(), text: text, priority: p, ts: now });
    this.pump();
    return true;
  }
  if (this.active && this.active.priority === p && now - this.active.ts < TIMING.COALESCE_WINDOW_MS) {
    this.active.text = text;
    this.active.ts = now;
    return true;
  }
  if (this.pending.length && this.pending[0].priority === p && now - this.pending[0].ts < TIMING.COALESCE_WINDOW_MS) {
    this.pending[0].text = text;
    this.pending[0].ts = now;
    this.pump();
    return true;
  }
  var entry = { id: this.mint(), text: text, priority: p, ts: now };
  var idx = this.pending.length;
  for (var i = 0; i < this.pending.length; i++) {
    if (this.pending[i].priority >= p) { idx = i; break; }
  }
  this.pending.splice(idx, 0, entry);
  this.pump();
  return true;
};

SpeakQueue.prototype.mint = function () {
  this.seq += 1;
  return 'q' + this.seq;
};

SpeakQueue.prototype.pump = function () {
  var st = this.state;
  if (!st.conn || !st.helper.ready) return;
  if (this.active) return;
  if (this.pending.length === 0) return;
  var entry = this.pending.shift();
  this.active = entry;
  st.fsm.transition('speaking', 'queue');
  st.tunnel.sendJson({ type: 'tts.speak', id: entry.id, text: entry.text, priority: entry.priority });
};

SpeakQueue.prototype.finish = function (id) {
  if (this.active && this.active.id === id) {
    this.active = null;
    this.state.fsm.transition((this.state.listening || this.state.liveMode) ? 'listening' : 'ready', 'tts-end');
    this.pump();
  }
};

SpeakQueue.prototype.cancelAll = function () {
  this.pending.length = 0;
  if (this.active) {
    var activeId = this.active.id;
    this.active = null;
    this.state.tunnel.sendJson({ type: 'tts.cancel', id: activeId });
  }
};

module.exports = { SpeakQueue: SpeakQueue };
