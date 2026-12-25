'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createStore, phaseKeyOf, phaseLabelOf } = require('../packages/client/src/store.js');
const {
  formatDuration,
  formatSpeechRate,
  speechRateIndex,
  formatVoiceError,
  isTransientSttResetMessage,
  languageLabel,
  collectAvailableLanguages,
} = require('../packages/client/src/utils/format.js');
const { applyVoiceFilters } = require('../packages/client/src/services/catalog.js');
const { parseCallMarkerArgs, parseCallIdFromAddress } = require('../packages/client/src/services/calls.js');
const { parseCombo } = require('../packages/client/src/call/hotkey.js');
const { floatToInt16, encodePcm16 } = require('../packages/client/src/audio/mic.js');

const root = path.resolve(__dirname, '..');

test('store notifies subscribers and derives phase labels accurately', () => {
  const store = createStore();
  let seen = 0;
  const unsub = store.subscribe(() => { seen += 1; });
  assert.equal(store.get().providers.gemini, false);
  store.set({ liveActive: true, phase: 'listening', userMuted: true });
  assert.equal(seen, 1);
  assert.equal(phaseKeyOf(store.get()), 'muted');
  assert.equal(phaseLabelOf(store.get()), 'Микрофон выкл.');
  store.set({ liveActive: false, userMuted: false, errorText: 'boom' });
  assert.equal(phaseKeyOf(store.get()), 'error');
  unsub();
  store.set({ partial: 'ignored' });
  assert.equal(seen, 2);
});

test('language helpers merge catalog languages, pin ru/en, and include fallback list', () => {
  const fromCatalog = collectAvailableLanguages([{ language: 'de' }, { language: 'ja' }, { language: 'de' }], 'zh');
  assert.deepEqual(fromCatalog.slice(0, 2), ['ru', 'en']);
  assert.ok(fromCatalog.includes('de'));
  assert.ok(fromCatalog.includes('ja'));
  assert.ok(fromCatalog.includes('zh'));
  assert.equal(new Set(fromCatalog).size, fromCatalog.length);
  assert.match(languageLabel('de'), /\(de\)$/);
  assert.equal(languageLabel('auto'), 'Авто (все голоса)');
  assert.ok(collectAvailableLanguages([], 'ru').length > 20);
});

test('voice error formatting distinguishes quotas, auth, and transient STT resets', () => {
  assert.equal(isTransientSttResetMessage('stt_net', 'WebSocket closed 1008'), true);
  assert.match(formatVoiceError('tts_proto', '429 RESOURCE_EXHAUSTED quota'), /лимит/i);
  assert.match(formatVoiceError('tts_proto', 'insufficient balance'), /токены|квота/i);
  assert.match(formatVoiceError('tts_auth', '401 invalid api key'), /API/i);
  assert.match(formatVoiceError('stt_net', 'the operation was aborted'), /Переподключаю/i);
});

test('applyVoiceFilters keeps all languages under auto and filters by gender and locale', () => {
  const pool = [
    { value: '1', language: 'ru', gender: 'female' },
    { value: '2', language: 'ru', gender: 'male' },
    { value: '3', language: 'en-us', gender: 'female' },
  ];
  assert.equal(applyVoiceFilters(pool, 'all', 'auto', true, true).length, 3);
  assert.deepEqual(applyVoiceFilters(pool, 'female', 'ru', true, true).map((v) => v.value), ['1']);
  assert.deepEqual(applyVoiceFilters(pool, 'female', 'en', true, true).map((v) => v.value), ['3']);
});

test('call helpers, hotkey matcher, speech rate helpers, and PCM encoder behave accurately', () => {
  assert.equal(formatDuration(125), '02:05');
  assert.equal(formatSpeechRate(1.5), '1.5×');
  assert.equal(speechRateIndex(1.5), 3);
  assert.deepEqual(parseCallMarkerArgs('{"callId":"c1"}'), { callId: 'c1' });
  assert.deepEqual(parseCallMarkerArgs('{bad'), {});
  assert.equal(parseCallIdFromAddress('sidebar://voice-call-summary/content/call%2D1'), 'call-1');
  assert.equal(parseCombo('Ctrl+Shift+V', { altKey: false, ctrlKey: true, shiftKey: true, metaKey: false, code: 'KeyV' }), true);
  assert.equal(parseCombo('Ctrl+Shift+V', { altKey: false, ctrlKey: false, shiftKey: true, metaKey: false, code: 'KeyV' }), false);

  const i16 = floatToInt16(new Float32Array([-1, 0, 1]));
  assert.equal(i16[0], -32768);
  assert.equal(i16[1], 0);
  assert.equal(i16[2], 32767);
  assert.equal(encodePcm16(new Float32Array(320), 32000).byteLength, 160 * 2);
});

test('dock stylesheet keeps neutral switch bar and red error bar strictly separated', () => {
  const dockCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/dock.css'), 'utf8');
  const switchRule = dockCss.match(/\.dvl-switch-bar\{[^}]*\}/);
  const errorRule = dockCss.match(/\.dvl-error-bar\{[^}]*\}/);
  assert.ok(switchRule, 'missing .dvl-switch-bar');
  assert.ok(errorRule, 'missing .dvl-error-bar');
  assert.doesNotMatch(switchRule[0], /danger|error|ef4444|239,\s*68,\s*68|red/i);
  assert.match(errorRule[0], /danger|error-primary/);
});
