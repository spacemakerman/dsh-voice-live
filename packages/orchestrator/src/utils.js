'use strict';

var crypto = require('node:crypto');
var { isNonEmptyString } = require('../../shared/text-utils.js');

function copyJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function hexOf(n) {
  return Math.floor(n).toString(16);
}

function makeToken(state) {
  if (state && typeof state.tokenSeq === 'number') state.tokenSeq++;
  return crypto.randomBytes(16).toString('hex');
}

function tokenFromUrl(url) {
  var q = String(url || '').indexOf('?');
  if (q < 0) return null;
  var parts = String(url).slice(q + 1).split('&');
  for (var i = 0; i < parts.length; i++) {
    var eq = parts[i].indexOf('=');
    if (eq > 0 && parts[i].slice(0, eq) === 't') return parts[i].slice(eq + 1);
  }
  return null;
}

function isLoopbackAddress(value) {
  var address = String(value || '').toLowerCase();
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function isLoopbackHost(value) {
  var host = String(value || '').toLowerCase();
  return /^localhost(?::[0-9]+)?$/.test(host) ||
    /^127\.0\.0\.1(?::[0-9]+)?$/.test(host) ||
    /^\[::1\](?::[0-9]+)?$/.test(host);
}

function currentModel(svc) {
  var adm = svc && svc.agentDefaultModel;
  if (!adm) return {};
  try {
    var sel = adm.currentSelection();
    if (sel && isNonEmptyString(sel.provider) && isNonEmptyString(sel.model)) {
      return { provider: sel.provider, model: sel.model };
    }
  } catch (e) { /* fall through */ }
  return {};
}

function collectStream(stream) {
  var text = '';
  var streamErr = null;
  return Promise.resolve().then(function () {
    var iter = stream[Symbol.asyncIterator] ? stream[Symbol.asyncIterator]() : stream;
    function step() {
      return iter.next().then(function (r) {
        if (r.done) return;
        var chunk = r.value;
        if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        if (chunk && chunk.type === 'error') {
          streamErr = chunk.error || chunk.message || chunk;
          return;
        }
        if (chunk && chunk.type === 'finish') {
          var reason = chunk.reason;
          if (reason && (reason.kind === 'error' || reason === 'error')) {
            streamErr = reason.error || reason.message || reason;
          } else if (chunk.error) {
            streamErr = chunk.error;
          }
          return;
        }
        return step();
      });
    }
    return step();
  }).then(function () {
    if (streamErr) {
      var msg = typeof streamErr === 'string'
        ? streamErr
        : (streamErr && (streamErr.message || streamErr.code || (streamErr.error && streamErr.error.message)));
      if (!msg) {
        try { msg = JSON.stringify(streamErr); } catch (_) { msg = 'stream error'; }
      }
      var err = streamErr instanceof Error ? streamErr : new Error(String(msg || 'stream error'));
      if (streamErr && typeof streamErr === 'object') {
        ['status', 'statusCode', 'code', 'headers', 'retryAfter', 'retryAfterMs', 'cause', 'data'].forEach(function (k) {
          if (streamErr[k] !== undefined && err[k] === undefined) err[k] = streamErr[k];
        });
      }
      throw err;
    }
    return text;
  });
}

function defaultTitle(text) {
  if (!isNonEmptyString(text)) return 'Voice thread';
  var words = text.split(/\s+/).filter(Boolean).slice(0, 6).join(' ');
  return words.length > 40 ? words.slice(0, 40) : (words || 'Voice thread');
}

function assistantTextOf(ev) {
  var data = ev && ev.data;
  var msg = data && data.message;
  if (!msg || !Array.isArray(msg.content)) return null;
  var out = '';
  for (var i = 0; i < msg.content.length; i++) {
    var b = msg.content[i];
    if (b && b.type === 'text' && typeof b.text === 'string') out += b.text;
  }
  return out.length ? out : null;
}

function foldSessionText(snap) {
  var events = (snap && snap.events) || [];
  var out = [];
  var start = Math.max(0, events.length - 40);
  for (var i = start; i < events.length; i++) {
    var ev = events[i];
    if (!ev || typeof ev.type !== 'string') continue;
    if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue;
    var msg = (ev.data && ev.data.message) ? ev.data.message : (ev.data || ev.message);
    if (!msg || !Array.isArray(msg.content)) continue;
    for (var j = 0; j < msg.content.length; j++) {
      var block = msg.content[j];
      if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length) {
        out.push(block.text);
      }
    }
  }
  return out.join('\n');
}

function foldSessionContextLines(snap, maxLines, maxChars) {
  var events = (snap && Array.isArray(snap.events)) ? snap.events : [];
  var items = [];
  var limitLines = maxLines || 10;
  var limitChars = maxChars || 2400;
  for (var i = Math.max(0, events.length - 60); i < events.length; i++) {
    var ev = events[i];
    if (!ev || typeof ev.type !== 'string') continue;
    if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue;
    var msg = (ev.data && ev.data.message) ? ev.data.message : (ev.data || ev.message);
    if (!msg || !Array.isArray(msg.content)) continue;
    var txt = '';
    for (var j = 0; j < msg.content.length; j++) {
      var b = msg.content[j];
      if (b && b.type === 'text' && typeof b.text === 'string' && b.text.length) {
        txt += (txt ? ' ' : '') + b.text;
      }
    }
    txt = txt.replace(/\s+/g, ' ').trim();
    if (!txt) continue;
    if (txt.length > 340) txt = txt.slice(0, 340).trim() + '…';
    var role = ev.type === 'assistant/message' ? 'Ассистент' : 'Пользователь';
    items.push(role + ': ' + txt);
  }
  var picked = [];
  var used = 0;
  for (var k = items.length - 1; k >= 0 && picked.length < limitLines; k--) {
    var line = items[k];
    if (picked.length && used + line.length + 1 > limitChars) break;
    picked.unshift(line);
    used += line.length + 1;
  }
  return picked.join('\n');
}

function extractTypedUserMessage(ev) {
  if (!ev || ev.type !== 'user/message') return null;
  var udata = ev.data;
  var umsg = (udata && udata.message) ? udata.message : udata;
  if (!umsg || typeof umsg !== 'object') return null;
  var srcKind = umsg.source && typeof umsg.source.kind === 'string' ? umsg.source.kind : '';
  if (srcKind === 'plugin:voice' || srcKind === 'system') return null;
  if (umsg.role && umsg.role !== 'user') return null;
  var content = Array.isArray(umsg.content) ? umsg.content : [];
  var txt = '';
  for (var i = 0; i < content.length; i++) {
    var b = content[i];
    if (b && b.type === 'text' && typeof b.text === 'string' && b.text.length) {
      txt += (txt ? ' ' : '') + b.text;
    }
  }
  txt = txt.trim();
  if (!txt) return null;
  if (/^\s*<(?:system-reminder|context|voice|developer)/i.test(txt)) return null;
  return {
    id: typeof umsg.id === 'string' ? umsg.id : '',
    text: txt,
  };
}

function resolveContextSessionId(state) {
  if (!state) return null;
  if (isNonEmptyString(state.boundSessionId)) return state.boundSessionId;
  if (isNonEmptyString(state.conversationId)) return state.conversationId;
  if (state.threads && typeof state.threads.current === 'function') {
    try {
      var cur = state.threads.current();
      if (cur && isNonEmptyString(cur.id)) return cur.id;
    } catch (e) { /* ignore */ }
  }
  return null;
}

function liveAgent(state, id) {
  var agentsSvc = state && state.svc && state.svc.agents;
  if (agentsSvc) {
    try {
      var a = agentsSvc.get(id);
      if (a) return a;
    } catch (e) { /* fall through */ }
  }
  var handle = state && state.threads && state.threads.handles && state.threads.handles.get(id);
  if (handle && handle.agent) return handle.agent;
  return null;
}

function threadName(state, id) {
  var entry = state && state.threads && state.threads.registry && state.threads.registry.get(id);
  if (entry && entry.title) return entry.title;
  return String(id || '').slice(0, 12);
}

function resolveTarget(tm, hint) {
  if (isNonEmptyString(hint)) {
    if (tm.isLive(hint)) return { id: hint };
    var rows = tm.rows();
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].title === hint) return { id: rows[i].id };
      if (rows[i].title && rows[i].title.indexOf(hint) >= 0) return { id: rows[i].id };
    }
  }
  return tm.current();
}

module.exports = {
  copyJson: copyJson,
  hexOf: hexOf,
  makeToken: makeToken,
  tokenFromUrl: tokenFromUrl,
  isLoopbackAddress: isLoopbackAddress,
  isLoopbackHost: isLoopbackHost,
  currentModel: currentModel,
  collectStream: collectStream,
  defaultTitle: defaultTitle,
  assistantTextOf: assistantTextOf,
  foldSessionText: foldSessionText,
  foldSessionContextLines: foldSessionContextLines,
  extractTypedUserMessage: extractTypedUserMessage,
  resolveContextSessionId: resolveContextSessionId,
  liveAgent: liveAgent,
  threadName: threadName,
  resolveTarget: resolveTarget,
};
