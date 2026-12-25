'use strict';

var { SIDEBAR_TAB_KIND, SIDEBAR_CONTENT_PREFIX } = require('../../../shared/defaults.js');
var { rpc } = require('../transport/rpc.js');

function parseCallMarkerArgs(raw) {
  if (!raw || typeof raw !== 'string') return {};
  try {
    var obj = JSON.parse(raw);
    return (obj && typeof obj === 'object') ? obj : {};
  } catch (e) {
    return {};
  }
}

function parseCallIdFromAddress(address) {
  if (typeof address !== 'string') return '';
  if (address.indexOf(SIDEBAR_CONTENT_PREFIX) !== 0) return '';
  var tail = address.slice(SIDEBAR_CONTENT_PREFIX.length);
  try { return decodeURIComponent(tail); } catch (e) { return tail; }
}

function createCallsService(store) {
  var sidebarRightApi = null;
  var autoOpenedCallIds = {};

  function cacheCallSummary(summary) {
    if (!summary || typeof summary !== 'object' || !summary.id) return;
    var cur = store.get();
    var next = Object.assign({}, cur.callSummariesById || {});
    next[summary.id] = summary;
    var patch = {
      callSummariesById: next,
      lastCallSummary: summary,
      callsVersion: (cur.callsVersion || 0) + 1,
    };
    if (summary.sessionId) {
      var sid = String(summary.sessionId);
      var prevBySess = cur.callsBySession || {};
      var list = Array.isArray(prevBySess[sid]) ? prevBySess[sid].slice() : [];
      var idx = -1;
      for (var i = 0; i < list.length; i++) {
        if (list[i] && list[i].id === summary.id) { idx = i; break; }
      }
      if (idx >= 0) list[idx] = Object.assign({}, list[idx], summary);
      else list.unshift(summary);
      list.sort(function (a, b) { return ((b && b.endedAt) || 0) - ((a && a.endedAt) || 0); });
      var nextBySess = Object.assign({}, prevBySess);
      nextBySess[sid] = list;
      patch.callsBySession = nextBySess;
    }
    store.set(patch);
  }

  function loadCallsForSession(sessionId) {
    var sid = sessionId ? String(sessionId) : '';
    if (!sid) return Promise.resolve([]);
    return rpc('voice.calls.list', { sessionId: sid }).then(function (res) {
      if (!res || !res.ok || !Array.isArray(res.calls)) return [];
      var cur = store.get();
      var nextBySess = Object.assign({}, cur.callsBySession || {});
      nextBySess[sid] = res.calls;
      store.set({ callsBySession: nextBySess });
      return res.calls;
    }, function () {
      return [];
    });
  }

  function openVoiceSummaryInSidebar(sessionId, callId) {
    if (!sidebarRightApi) return false;
    var sid = sessionId || store.get().activeSessionId || '';
    var cid = callId ? String(callId) : '';
    try {
      if (cid && typeof sidebarRightApi.openContent === 'function' && (!sid || sid === store.get().activeSessionId)) {
        sidebarRightApi.openContent(SIDEBAR_TAB_KIND, { callId: cid, sessionId: sid }, { key: cid });
        return true;
      }
      if (typeof sidebarRightApi.openTabIn === 'function' && sid) {
        sidebarRightApi.openTabIn(sid, SIDEBAR_TAB_KIND, {
          params: cid ? { callId: cid, sessionId: sid } : { mode: 'list', sessionId: sid },
        });
        return true;
      }
      if (typeof sidebarRightApi.openTab === 'function') {
        sidebarRightApi.openTab(SIDEBAR_TAB_KIND, {
          params: cid ? { callId: cid, sessionId: sid } : { mode: 'list', sessionId: sid },
        });
        return true;
      }
    } catch (err) {
      console.warn('[dvl] failed to open sidebar summary tab:', err && err.message || err);
    }
    return false;
  }

  return {
    setSidebarApi: function (api) { sidebarRightApi = api; },
    getSidebarApi: function () { return sidebarRightApi; },
    hasAutoOpened: function (callId) { return !!autoOpenedCallIds[callId]; },
    markAutoOpened: function (callId) { autoOpenedCallIds[callId] = true; },
    cacheCallSummary: cacheCallSummary,
    loadCallsForSession: loadCallsForSession,
    openVoiceSummaryInSidebar: openVoiceSummaryInSidebar,
  };
}

module.exports = {
  parseCallMarkerArgs: parseCallMarkerArgs,
  parseCallIdFromAddress: parseCallIdFromAddress,
  createCallsService: createCallsService,
};
