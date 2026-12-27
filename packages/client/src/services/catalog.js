'use strict';

var { isCartesiaModel } = require('../../../shared/catalog.js');
var { rpc } = require('../transport/rpc.js');

function applyVoiceFilters(pool, genderFilter, languageFilter, isCartesia, catalogReady) {
  var langPool = pool;
  if (isCartesia && languageFilter !== 'auto' && catalogReady) {
    langPool = pool.filter(function (v) {
      var l = String(v.language || '').toLowerCase();
      return !l || l === languageFilter || l.indexOf(languageFilter + '-') === 0;
    });
  }
  return genderFilter === 'all' ? langPool : langPool.filter(function (v) { return v.gender === genderFilter; });
}

function createCatalogService(store) {
  function switchVoiceConfig(patch, notice) {
    if (store.get().liveActive) {
      store.markLocal({ errorText: '', switchStatus: notice || 'Переключаю модель…' });
      rpc('voice.error.clear');
    }
    return rpc('voice.config.set', { patch: patch }).then(function (res) {
      if (!res || !res.ok) {
        var message = (res && res.error && res.error.message) || 'Не удалось применить настройки озвучки.';
        store.set({ switchStatus: '', errorText: message });
        return res;
      }
      if (res.restarted === false && store.get().switchStatus) {
        store.set({ switchStatus: '' });
      }
      return res;
    }, function (err) {
      var message = 'Не удалось применить настройки озвучки: ' + String(err && err.message || err);
      store.set({ switchStatus: '', errorText: message });
      return { ok: false, error: { message: message } };
    });
  }

  function loadSttStatus(refresh) {
    if (store.get().sttStatusLoading) return Promise.resolve(null);
    store.set({ sttStatusLoading: true });
    return rpc('voice.stt.status', { refresh: !!refresh }).then(function (res) {
      if (res && res.ok) {
        store.set({ sttStatus: res, sttStatusLoading: false });
        return res;
      }
      store.set({ sttStatusLoading: false });
      return null;
    }, function () {
      store.set({ sttStatusLoading: false });
      return null;
    });
  }

  function loadTtsVoices(refresh) {
    if (store.get().ttsVoicesLoading) return Promise.resolve(null);
    store.set({ ttsVoicesLoading: true, ttsVoicesError: '' });
    return rpc('voice.tts.voices', {
      provider: 'cartesia',
      model: (store.get().models && store.get().models.tts) || '',
      refresh: !!refresh,
    }).then(function (res) {
      if (!res || !res.ok) {
        var message = (res && res.error && res.error.message) || 'Не удалось загрузить голоса Cartesia.';
        store.set({ ttsVoicesLoading: false, ttsVoicesError: message });
        return null;
      }
      var voices = Array.isArray(res.voices) ? res.voices.filter(function (v) {
        return v && typeof v.id === 'string' && v.id.length;
      }).map(function (v) {
        return {
          id: v.id,
          name: (typeof v.name === 'string' && v.name.trim()) ? v.name.trim() : v.id,
          language: typeof v.language === 'string' ? v.language : '',
          gender: typeof v.gender === 'string' ? v.gender : '',
        };
      }) : [];
      store.set({ ttsVoicesLoading: false, ttsVoices: voices, ttsVoicesError: '' });
      var stNow = store.get();
      var curModel = (stNow.models && stNow.models.tts) || '';
      if (voices.length && isCartesiaModel(curModel)) {
        var langNow = (stNow.models && stNow.models.language) || 'ru';
        var gNow = stNow.ttsGenderFilter || 'all';
        var pool = applyVoiceFilters(voices, gNow, langNow, true, true);
        var curVoice = (stNow.models && stNow.models.voice) || '';
        var hasVoice = pool.some(function (v) { return v.id === curVoice; });
        if (!hasVoice && pool.length) {
          var picked = pool[0].id;
          store.set({ models: Object.assign({}, stNow.models || {}, { voice: picked }) });
          switchVoiceConfig({ voiceName: picked }, 'Применяю настройки озвучки…');
        }
      }
      return voices;
    });
  }

  return {
    switchVoiceConfig: switchVoiceConfig,
    loadSttStatus: loadSttStatus,
    loadTtsVoices: loadTtsVoices,
  };
}

module.exports = {
  applyVoiceFilters: applyVoiceFilters,
  createCatalogService: createCatalogService,
};
