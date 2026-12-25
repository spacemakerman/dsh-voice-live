'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { CARTESIA_VOICES_VERSION } = require('../../../shared/catalog.js');
var { readCartesiaApiKey } = require('../config/credentials.js');

function normalizeCartesiaGender(gender) {
  var g = typeof gender === 'string' ? gender.trim().toLowerCase() : '';
  if (g === 'feminine' || g === 'female') return 'female';
  if (g === 'masculine' || g === 'male') return 'male';
  if (g === 'gender_neutral' || g === 'neutral') return 'neutral';
  return '';
}

function cartesiaVoiceLanguage(voice) {
  if (voice && typeof voice.language === 'string' && voice.language.trim()) {
    return voice.language.trim().toLowerCase();
  }
  if (voice && Array.isArray(voice.accents)) {
    for (var i = 0; i < voice.accents.length; i++) {
      var a = voice.accents[i];
      if (a && typeof a.locale === 'string' && a.locale.length) {
        return a.locale.split('-')[0].toLowerCase();
      }
    }
  }
  return '';
}

function normalizeCartesiaVoice(voice) {
  if (!voice || typeof voice !== 'object' || typeof voice.id !== 'string' || !voice.id) return null;
  var name = (typeof voice.name === 'string' && voice.name.trim()) ? voice.name.trim() : voice.id;
  return {
    id: voice.id,
    name: name,
    language: cartesiaVoiceLanguage(voice),
    gender: normalizeCartesiaGender(voice.gender),
  };
}

function fetchCartesiaVoices(state, refresh, deps) {
  var now = Date.now();
  if (!refresh && state.voiceCatalog && now - state.voiceCatalog.ts < TIMING.CARTESIA_VOICES_TTL_MS) {
    return Promise.resolve({ voices: state.voiceCatalog.voices, cached: true });
  }
  var key = (deps && deps.apiKey) || readCartesiaApiKey(state && state.svc && state.svc.credentials);
  if (!key) return Promise.reject(new Error('CARTESIA_API_KEY is not configured'));
  var fetchFn = (deps && deps.fetchFn) || (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) return Promise.reject(new Error('fetch is not available'));

  var items = [];
  var seen = {};
  var seenCursors = {};
  var pages = 0;

  function fetchPage(cursor) {
    pages += 1;
    var url = 'https://api.cartesia.ai/voices?limit=100' +
      (cursor ? '&starting_after=' + encodeURIComponent(cursor) : '');
    return fetchFn(url, {
      method: 'GET',
      headers: { 'X-API-Key': key, 'Cartesia-Version': CARTESIA_VOICES_VERSION },
    }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (txt) {
          throw new Error('Cartesia voices HTTP ' + res.status + ': ' + String(txt || '').slice(0, 240));
        });
      }
      return res.json();
    }).then(function (body) {
      var data = Array.isArray(body) ? body : (body && Array.isArray(body.data) ? body.data : []);
      for (var i = 0; i < data.length; i++) {
        var v = normalizeCartesiaVoice(data[i]);
        if (v && !seen[v.id]) {
          seen[v.id] = true;
          items.push(v);
        }
      }
      var next = body && typeof body.next_page === 'string' ? body.next_page : '';
      if (body && body.has_more && next && !seenCursors[next] && pages < 50) {
        seenCursors[next] = true;
        return fetchPage(next);
      }
      items.sort(function (a, b) {
        var la = a.language || 'zz';
        var lb = b.language || 'zz';
        if (la !== lb) return la < lb ? -1 : 1;
        var na = a.name.toLowerCase();
        var nb = b.name.toLowerCase();
        if (na === nb) return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
        return na < nb ? -1 : 1;
      });
      state.voiceCatalog = { ts: Date.now(), voices: items };
      return { voices: items, cached: false };
    });
  }
  return fetchPage(null);
}

module.exports = {
  normalizeCartesiaGender: normalizeCartesiaGender,
  cartesiaVoiceLanguage: cartesiaVoiceLanguage,
  normalizeCartesiaVoice: normalizeCartesiaVoice,
  fetchCartesiaVoices: fetchCartesiaVoices,
};
