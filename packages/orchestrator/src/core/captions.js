'use strict';

var { TIMING } = require('../../../shared/defaults.js');

function Captions(maxItems) {
  this.items = [];
  this.maxItems = maxItems || TIMING.CAPTIONS_MAX;
}

Captions.prototype.push = function (level, text) {
  this.items.push({ ts: Date.now(), level: level, text: text });
  if (this.items.length > this.maxItems) this.items.shift();
};

Captions.prototype.recent = function (n) {
  var k = (typeof n === 'number' && n > 0) ? n : 20;
  return this.items.slice(Math.max(0, this.items.length - k));
};

module.exports = { Captions: Captions };
