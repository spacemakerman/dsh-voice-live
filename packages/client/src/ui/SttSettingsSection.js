'use strict';

var { DEFAULT_GEMINI_STT_MODEL, OPENAI_STT_MODELS, isTinyAsrModel, isOpenAiSttModel, normalizeVadSensitivity, normalizeUtterancePauseMs } = require('../../../shared/catalog.js');
var { rpc } = require('../transport/rpc.js');

function renderSttSettingsSection(el, rt, s) {
  var currentStt = (s.models && s.models.stt) || DEFAULT_GEMINI_STT_MODEL;
  var activeBackend = s.sttBackend;
  var sttInfo = s.sttStatus;
  var fwReady = !!(sttInfo && sttInfo.fasterWhisperInstalled);
  var tinyAsrInfo = (sttInfo && sttInfo.tinyasr) || null;
  var tinyAsrEnRuUk = tinyAsrInfo && tinyAsrInfo.models && tinyAsrInfo.models['en-ru-uk'];
  var tinyAsrReady = !!(tinyAsrEnRuUk && tinyAsrEnRuUk.installed);
  var statusKnown = !!sttInfo;
  var selectedIsTinyAsr = isTinyAsrModel(currentStt);
  var selectedIsOpenAi = isOpenAiSttModel(currentStt);
  var openaiKeyReady = !!(s.providers && s.providers.openai);

  function modelStatus(name) {
    return (sttInfo && sttInfo.models && sttInfo.models[name]) || null;
  }

  function whisperOptionLabel(baseLabel, modelName) {
    if (!statusKnown) return baseLabel;
    if (!fwReady) return baseLabel + ' · не установлено';
    var ms = modelStatus(modelName);
    if (ms && ms.installed) return baseLabel + ' · установлено';
    return baseLabel + ' · не скачано' + (ms && ms.approxSize ? ', ' + ms.approxSize : '');
  }

  function tinyAsrOptionLabel(baseLabel, modelName) {
    if (!statusKnown) return baseLabel;
    var ms = tinyAsrInfo && tinyAsrInfo.models && tinyAsrInfo.models[modelName];
    if (ms && ms.installed) return baseLabel + ' · установлено';
    return baseLabel + ' · не скачано' + (ms && ms.approxSize ? ', ' + ms.approxSize : '');
  }

  var largeMs = modelStatus('large-v3');
  var autoAvailable = !statusKnown || (fwReady && largeMs && largeMs.installed);
  var backendLabel = '';
  if (activeBackend && activeBackend.active === 'whisper') {
    var wName = String(activeBackend.model || 'faster-whisper:large-v3').replace(/^faster-whisper:/i, '');
    backendLabel = 'Активно: Faster-Whisper (' + wName + ')' + (activeBackend.fallback ? ' · автопереключение' : '');
  } else if (activeBackend && activeBackend.active === 'tinyasr') {
    var taName = String(activeBackend.model || 'tinyasr:en-ru-uk').replace(/^tinyasr:/i, '');
    var taLang = activeBackend.language ? ' · ' + String(activeBackend.language).toUpperCase() : '';
    backendLabel = 'Активно: tinyasr (' + taName + taLang + ') · встроенный Silero VAD';
  } else if (activeBackend && activeBackend.active === 'openai') {
    var oaName = String(activeBackend.model || 'openai:gpt-live-transcribe').replace(/^openai:/i, '');
    backendLabel = 'Активно: OpenAI Realtime (' + oaName + ')';
  } else if (activeBackend && activeBackend.active === 'gemini') {
    backendLabel = 'Активно: Gemini Live';
  } else if (currentStt === 'auto') {
    if (statusKnown && !fwReady) backendLabel = 'Авто: сейчас только Gemini (локальный резерв не установлен)';
    else if (statusKnown && largeMs && !largeMs.installed) backendLabel = 'Авто: скачайте Large v3 для локального резерва';
    else backendLabel = 'Режим авто: при сбое Gemini переключится на Faster-Whisper Large v3';
  } else if (selectedIsOpenAi) {
    backendLabel = openaiKeyReady
      ? 'OpenAI Realtime WS (отдельно, без автопереключения)'
      : 'Добавьте OPENAI_API_KEY в ~/.dsh/.credentials.yaml';
  } else if (selectedIsTinyAsr) {
    var taSel = currentStt.slice('tinyasr:'.length);
    var taSelMs = tinyAsrInfo && tinyAsrInfo.models && tinyAsrInfo.models[taSel];
    if (statusKnown && (!taSelMs || !taSelMs.installed)) {
      backendLabel = 'Файлы tinyasr не найдены' + (tinyAsrInfo && tinyAsrInfo.dir ? ' в ' + tinyAsrInfo.dir : '');
    } else {
      backendLabel = 'Локально (WASM' + (tinyAsrInfo && tinyAsrInfo.wasmVariant === 'relaxed' ? ', relaxed SIMD' : '') + ') · встроенный Silero VAD + EOT · 1 язык на сессию';
    }
  } else if (currentStt.indexOf('faster-whisper:') === 0) {
    var selName = currentStt.slice('faster-whisper:'.length);
    var selMs = modelStatus(selName);
    if (statusKnown && !fwReady) backendLabel = 'Локальный Faster-Whisper не установлен';
    else if (statusKnown && selMs && !selMs.installed) backendLabel = 'Модель ' + selName + ' не скачана (' + (selMs.approxSize || '') + ')';
    else if (fwReady) backendLabel = 'Локально · ' + (sttInfo.cudaAvailable ? 'CUDA' : 'CPU') + (selMs && selMs.installed ? ' · установлено' : '');
    else backendLabel = 'Локально на GPU без облачных лимитов';
  }

  var installCmd = (sttInfo && sttInfo.installCommand) || 'pip install faster-whisper';
  var vadEngine = s.vadEngine === 'silero' ? 'silero' : (s.vadEngine === 'off' ? 'off' : 'energy');
  var vadSens = normalizeVadSensitivity(s.vadSensitivity);
  var vadSensPct = Math.round(vadSens * 100);
  var pauseMs = normalizeUtterancePauseMs(s.utterancePauseMs);
  var pauseSecLabel = (pauseMs / 1000).toFixed(1).replace('.', ',') + ' с';
  var sileroVadReady = !(sttInfo && sttInfo.sileroVadInstalled === false);
  var sileroVadInstallCmd = (sttInfo && sttInfo.sileroVadInstallCommand) || 'pip install silero-vad onnxruntime';

  return el('div', { className: 'dvl-acc-body' },
    el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label' }, 'Модель'),
      el('select', {
        className: 'dvl-model-select',
        value: currentStt,
        onChange: function (e) {
          var val = e.target && e.target.value;
          if (!val) return;
          var nextModels = Object.assign({}, rt.store.get().models || {}, { stt: val });
          rt.store.set({ models: nextModels, sttBackend: null });
          rt.catalog.switchVoiceConfig({ sttModel: val }, 'Переключаю распознавание речи…');
        },
      },
        el('option', { value: DEFAULT_GEMINI_STT_MODEL }, 'Gemini Live (облако, по умолчанию)'),
        el('option', { value: 'auto' }, autoAvailable ? 'Авто (Gemini → Faster-Whisper Large v3)' : 'Авто (Gemini, резерв не готов)'),
        el('option', { value: 'faster-whisper:large-v3', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Large v3 (локально, рекомендовано)', 'large-v3')),
        el('option', { value: 'faster-whisper:small', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Small (локально, быстрая)', 'small')),
        el('option', { value: 'faster-whisper:base', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Base (локально, лёгкая)', 'base')),
        el('option', { value: 'faster-whisper:tiny', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Tiny (локально, ультрабыстрая)', 'tiny')),
        el('option', { value: 'tinyasr:en-ru-uk', disabled: statusKnown && !tinyAsrReady }, tinyAsrOptionLabel('tinyasr EN/RU/UK (локально, WASM, ~34 МБ)', 'en-ru-uk')),
        OPENAI_STT_MODELS.map(function (m) {
          return el('option', { key: m.id, value: m.id, disabled: !openaiKeyReady }, openaiKeyReady ? m.label : (m.label + ' · нужен OPENAI_API_KEY'));
        })
      ),
      el('button', {
        type: 'button',
        className: 'dvl-text-btn',
        title: 'Проверить локальные модели',
        style: { padding: '3px 7px', flexShrink: '0' },
        onClick: function () { rt.catalog.loadSttStatus(true); },
      }, s.sttStatusLoading ? '…' : '↻')
    ),
    backendLabel ? el('div', { className: 'dvl-model-meta' }, backendLabel) : null,
    el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label dvl-label-with-help' },
        'VAD',
        el('span', { className: 'dvl-help-wrap', tabIndex: 0, 'aria-label': 'Что такое VAD?' },
          el('sup', { className: 'dvl-help-sup' }, '?'),
          el('span', { className: 'dvl-help-tip', role: 'tooltip' },
            'VAD (детектор голосовой активности) определяет начало и конец речи для локального распознавания и перебивания голосом. «Энергетический» реагирует на громкость — лёгкий, для тихой комнаты. «Silero VAD» точнее отличает голос от шума. «Отключено» полностью выключает локальный VAD и автоперебивание голосом (у Gemini Live остаётся облачное определение пауз).'
          )
        )
      ),
      el('select', {
        className: 'dvl-model-select',
        value: vadEngine,
        onChange: function (e) {
          var raw = e.target && e.target.value;
          var val = raw === 'silero' ? 'silero' : (raw === 'off' ? 'off' : 'energy');
          rt.store.markLocal({ vadEngine: val });
          rt.catalog.switchVoiceConfig({ vadEngine: val }, val === 'off' ? 'Отключаю детектор речи…' : 'Переключаю детектор речи…');
        },
      },
        el('option', { value: 'energy' }, 'Энергетический (RMS, по умолчанию)'),
        el('option', { value: 'silero', disabled: statusKnown && !sileroVadReady }, sileroVadReady ? 'Silero VAD (ONNX, точнее в шуме)' : 'Silero VAD (ONNX) · не установлено'),
        el('option', { value: 'off' }, 'Отключено (без локального VAD)')
      )
    ),
    (vadEngine !== 'off') ? el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label dvl-label-with-help' },
        'Порог',
        el('span', { className: 'dvl-help-wrap', tabIndex: 0, 'aria-label': 'Что такое порог перебивания?' },
          el('sup', { className: 'dvl-help-sup' }, '?'),
          el('span', { className: 'dvl-help-tip', role: 'tooltip' },
            'Чувствительность перебивания голосом (0–100%). Выше — легче перебить модель обычным или тихим голосом (по умолчанию 85%). Ниже — строже защита от эха колонок и фонового шума.'
          )
        )
      ),
      el('input', {
        type: 'range',
        className: 'dvl-sens-range',
        min: 0,
        max: 100,
        step: 5,
        value: vadSensPct,
        'aria-label': 'Чувствительность перебивания голосом',
        onChange: function (e) {
          var raw = e && e.target ? Number(e.target.value) : vadSensPct;
          if (!isFinite(raw)) return;
          var nextVal = normalizeVadSensitivity(raw / 100);
          rt.store.markLocal({ vadSensitivity: nextVal });
          rpc('voice.config.set', { patch: { vadSensitivity: nextVal } });
        },
      }),
      el('span', { className: 'dvl-sens-val' }, vadSensPct + '%')
    ) : null,
    el('div', { className: 'dvl-model-row' },
      el('span', { className: 'dvl-model-label dvl-label-with-help' },
        'Пауза',
        el('span', { className: 'dvl-help-wrap', tabIndex: 0, 'aria-label': 'Что такое пауза перед отправкой?' },
          el('sup', { className: 'dvl-help-sup' }, '?'),
          el('span', { className: 'dvl-help-tip', role: 'tooltip' },
            'Сколько секунд тишины ждать после вашей речи, прежде чем объединить все фрагменты и отправить запрос модели (1,0–5,0 с, по умолчанию 1,8 с). Больше — можно спокойно делать паузы, не боясь обрыва мысли.'
          )
        )
      ),
      el('input', {
        type: 'range',
        className: 'dvl-sens-range',
        min: 1000,
        max: 5000,
        step: 200,
        value: pauseMs,
        'aria-label': 'Пауза тишины перед отправкой запроса',
        onChange: function (e) {
          var raw = e && e.target ? Number(e.target.value) : pauseMs;
          if (!isFinite(raw)) return;
          var nextMs = normalizeUtterancePauseMs(raw);
          rt.store.markLocal({ utterancePauseMs: nextMs });
          rpc('voice.config.set', { patch: { utterancePauseMs: nextMs } });
        },
      }),
      el('span', { className: 'dvl-sens-val' }, pauseSecLabel)
    ),
    (selectedIsTinyAsr) ? el('div', { className: 'dvl-model-meta' },
      'Для tinyasr используется встроенный Silero VAD и определение конца фразы (выбор внешнего VAD ниже влияет только на перебивание и Faster-Whisper).'
    ) : null,
    (vadEngine === 'off') ? el('div', { className: 'dvl-model-meta' },
      'Локальный VAD и автоперебивание голосом отключены.'
    ) : null,
    (vadEngine === 'silero' && statusKnown && !sileroVadReady) ? el('div', { className: 'dvl-model-meta' },
      'Для Silero VAD: ' + sileroVadInstallCmd
    ) : null,
    (statusKnown && !fwReady) ? el('div', { className: 'dvl-model-meta', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
      el('span', null, 'Установка: ' + installCmd),
      el('button', {
        type: 'button',
        className: 'dvl-text-btn',
        onClick: function () {
          if (globalThis.navigator && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(installCmd).then(function () {
              rt.store.set({ sttCopyHint: 'Скопировано' });
              rt.ctx.timeout(function () { rt.store.set({ sttCopyHint: '' }); }, 2000);
            }).catch(function () {});
          }
        },
      }, s.sttCopyHint || 'Скопировать')
    ) : null
  );
}

module.exports = { renderSttSettingsSection: renderSttSettingsSection };
