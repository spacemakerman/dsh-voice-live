'use strict';

var {
  GEMINI_TTS_MODELS,
  CARTESIA_TTS_MODELS,
  GEMINI_VOICES,
  CARTESIA_FALLBACK_VOICES,
  normalizeTtsModel,
  isCartesiaModel,
} = require('../../../shared/catalog.js');
var { rpc } = require('../transport/rpc.js');
var { languageLabel, collectAvailableLanguages } = require('../utils/format.js');
var { applyVoiceFilters } = require('../services/catalog.js');

function buildCartesiaOptions(ttsVoices) {
  var out = [];
  if (!Array.isArray(ttsVoices)) return out;
  for (var i = 0; i < ttsVoices.length; i++) {
    var cv = ttsVoices[i];
    if (!cv || typeof cv.id !== 'string' || !cv.id) continue;
    var cl = String(cv.language || '').toLowerCase();
    var cg = cv.gender === 'female' ? 'женский' : (cv.gender === 'male' ? 'мужской' : (cv.gender === 'neutral' ? 'нейтральный' : ''));
    var meta = [];
    if (cl) meta.push(cl.toUpperCase());
    if (cg) meta.push(cg);
    out.push({
      value: cv.id,
      label: ((typeof cv.name === 'string' && cv.name) ? cv.name : cv.id) + (meta.length ? ' (' + meta.join(', ') + ')' : ''),
      gender: cv.gender || '',
      language: cl,
    });
  }
  return out;
}

function renderTtsSettingsSection(el, rt, s) {
  var currentModel = normalizeTtsModel((s.models && s.models.tts) || GEMINI_TTS_MODELS[0].id);
  var isCartesia = isCartesiaModel(currentModel);
  var cartesiaCatalogVoices = buildCartesiaOptions(s.ttsVoices);
  var voiceCatalogReady = cartesiaCatalogVoices.length > 0;
  var cartesiaVoices = voiceCatalogReady ? cartesiaCatalogVoices : CARTESIA_FALLBACK_VOICES;
  var allVoices = isCartesia ? cartesiaVoices : GEMINI_VOICES;
  var genderFilter = s.ttsGenderFilter || 'all';
  var languageFilter = (s.models && s.models.language) || 'ru';
  var filteredVoices = applyVoiceFilters(allVoices, genderFilter, languageFilter, isCartesia, voiceCatalogReady);
  var currentVoice = (s.models && s.models.voice) || (allVoices[0] ? allVoices[0].value : 'Kore');
  var hasCurrent = filteredVoices.some(function (v) { return v.value === currentVoice; });
  var effectiveVoice = hasCurrent ? currentVoice : (filteredVoices[0] ? filteredVoices[0].value : '');

  return el('div', { className: 'dvl-acc-body' },
    el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label' }, 'Модель'),
      el('select', {
        className: 'dvl-model-select',
        value: currentModel,
        onChange: function (e) {
          var val = e.target && e.target.value;
          if (!val) return;
          var nextIsCartesia = isCartesiaModel(val);
          var nextPool = nextIsCartesia ? cartesiaVoices : GEMINI_VOICES;
          var stNow = rt.store.get();
          var g = stNow.ttsGenderFilter || 'all';
          var langNow = (stNow.models && stNow.models.language) || 'ru';
          var nextFiltered = applyVoiceFilters(nextPool, g, langNow, nextIsCartesia, voiceCatalogReady);
          if (!nextFiltered.length) nextFiltered = nextPool;
          var nextVoice = (nextFiltered[0] && nextFiltered[0].value) || (nextPool[0] && nextPool[0].value) || 'Kore';
          var curVoice = (stNow.models && stNow.models.voice) || '';
          var keepVoice = nextPool.some(function (v) { return v.value === curVoice; });
          var patch = { ttsModel: val };
          var nextModels = Object.assign({}, stNow.models || {}, { tts: val });
          if (!keepVoice) { patch.voiceName = nextVoice; nextModels.voice = nextVoice; }
          rt.store.set({ models: nextModels });
          rt.catalog.switchVoiceConfig(patch, 'Переключаю модель…');
          if (nextIsCartesia && !voiceCatalogReady) rt.catalog.loadTtsVoices(false);
        },
      },
        GEMINI_TTS_MODELS.map(function (m) {
          return el('option', { key: m.id, value: m.id }, m.label);
        }).concat(
          (s.providers && s.providers.cartesia)
            ? CARTESIA_TTS_MODELS.map(function (m) { return el('option', { key: m.id, value: m.id }, m.label); })
            : []
        )
      )
    ),
    isCartesia && s.ttsVoicesLoading ? el('div', { className: 'dvl-model-meta' }, 'Загружаю все голоса Cartesia…') : null,
    isCartesia && s.ttsVoicesError ? el('div', { className: 'dvl-model-meta' },
      'Не удалось загрузить голоса: ' + String(s.ttsVoicesError).slice(0, 180) + ' ',
      el('button', {
        type: 'button',
        className: 'dvl-text-btn',
        onClick: function () { rt.catalog.loadTtsVoices(true); },
      }, 'Повторить')
    ) : null,
    isCartesia && voiceCatalogReady ? el('div', { className: 'dvl-model-meta' },
      'Голосов: ' + filteredVoices.length + ' из ' + allVoices.length + ' · ' +
      (languageFilter === 'auto' ? 'все языки' : String(languageFilter).toUpperCase())
    ) : null,
    el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label' }, 'Фильтр'),
      el('div', { style: { display: 'flex', gap: '6px', flex: '1', minWidth: '0' } },
        el('select', {
          className: 'dvl-model-select',
          style: { flex: '1', minWidth: '0' },
          value: genderFilter,
          onChange: function (e) {
            var g = (e.target && e.target.value) || 'all';
            var stNow = rt.store.get();
            var langNow = (stNow.models && stNow.models.language) || 'ru';
            var nextList = applyVoiceFilters(allVoices, g, langNow, isCartesia, voiceCatalogReady);
            var cur = (stNow.models && stNow.models.voice) || 'Kore';
            var keep = nextList.some(function (v) { return v.value === cur; });
            if (!keep && nextList[0]) {
              rt.store.set({
                ttsGenderFilter: g,
                models: Object.assign({}, rt.store.get().models || {}, { voice: nextList[0].value }),
              });
              rt.catalog.switchVoiceConfig({ voiceName: nextList[0].value, ttsGenderFilter: g }, 'Применяю настройки озвучки…');
            } else {
              rt.store.set({ ttsGenderFilter: g });
              rpc('voice.config.set', { patch: { ttsGenderFilter: g } });
            }
          },
        },
          el('option', { value: 'all' }, 'Все'),
          el('option', { value: 'female' }, 'Женский'),
          el('option', { value: 'male' }, 'Мужской')
        ),
        el('select', {
          className: 'dvl-model-select',
          style: { flex: '1', minWidth: '0' },
          value: languageFilter,
          onChange: function (e) {
            var val = e.target && e.target.value;
            if (!val) return;
            var stNow = rt.store.get();
            var nextModels = Object.assign({}, stNow.models || {}, { language: val });
            var patch = { language: val };
            if (isCartesia && voiceCatalogReady) {
              var nextList = applyVoiceFilters(allVoices, stNow.ttsGenderFilter || 'all', val, true, true);
              var cur = nextModels.voice || '';
              if (!nextList.some(function (v) { return v.value === cur; }) && nextList[0]) {
                nextModels.voice = nextList[0].value;
                patch.voiceName = nextList[0].value;
              }
            }
            rt.store.set({ models: nextModels });
            rt.catalog.switchVoiceConfig(patch, 'Применяю настройки озвучки…');
            if (isCartesia && !voiceCatalogReady) rt.catalog.loadTtsVoices(false);
          },
        },
          el('option', { value: 'auto' }, 'Авто (все голоса)'),
          collectAvailableLanguages(cartesiaCatalogVoices, languageFilter).map(function (code) {
            return el('option', { key: code, value: code }, languageLabel(code));
          })
        )
      )
    ),
    el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label' }, 'Голос'),
      el('select', {
        className: 'dvl-model-select',
        value: effectiveVoice,
        onChange: function (e) {
          var val = e.target && e.target.value;
          if (!val) return;
          rt.store.set({ models: Object.assign({}, rt.store.get().models || {}, { voice: val }) });
          rt.catalog.switchVoiceConfig({ voiceName: val }, 'Применяю настройки озвучки…');
        },
      },
        filteredVoices.length
          ? filteredVoices.map(function (v) { return el('option', { key: v.value, value: v.value }, v.label); })
          : el('option', { value: '' }, 'Нет голосов под фильтр')
      ),
      el('button', {
        type: 'button',
        className: 'dvl-text-btn',
        title: 'Проиграть пример голоса',
        style: { padding: '3px 8px', flexShrink: '0' },
        onClick: rt.session.playVoicePreview,
      }, '▶')
    )
  );
}

module.exports = { renderTtsSettingsSection: renderTtsSettingsSection };
