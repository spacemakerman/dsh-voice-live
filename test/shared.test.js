'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { catalog, defaults, protocol, textUtils } = require('../packages/shared/index.js');

test('catalog migrates retired Cartesia aliases and preserves valid models', () => {
  assert.equal(catalog.normalizeCartesiaModelId('sonic-2'), 'sonic-3.6');
  assert.equal(catalog.normalizeCartesiaModelId('sonic-latest'), 'sonic-3.6');
  assert.equal(catalog.normalizeCartesiaModelId('sonic-turbo'), 'sonic-3.6');
  assert.equal(catalog.normalizeCartesiaModelId('sonic'), 'sonic-3.6');
  assert.equal(catalog.normalizeCartesiaModelId('sonic-3.5'), 'sonic-3.5');
  assert.equal(catalog.normalizeTtsModel('cartesia:sonic-2'), 'cartesia:sonic-3.6');
  assert.equal(catalog.normalizeTtsModel('gemini-3.8-flash-tts'), 'gemini-3.8-flash-tts');
  assert.equal(catalog.normalizeTtsModel(''), defaults.VOICE_DEFAULTS.ttsModel);
  assert.equal(catalog.isCartesiaModel('cartesia:sonic-3.6'), true);
  assert.equal(catalog.isCartesiaModel('gemini-3.8-flash-lite-tts'), false);
});

test('catalog normalizes speech rate and Whisper model ids', () => {
  assert.equal(catalog.normalizeSpeechRate(0.1), 0.5);
  assert.equal(catalog.normalizeSpeechRate(5), 2.5);
  assert.equal(catalog.normalizeSpeechRate('1.25'), 1.25);
  assert.equal(catalog.normalizeSpeechRate(NaN), 1);
  assert.equal(catalog.parseWhisperModel('faster-whisper:small'), 'small');
  assert.equal(catalog.parseWhisperModel('auto'), 'large-v3');
});

test('catalog sets Aoede as default Gemini voice and provides diverse non-repeating preview phrases', () => {
  assert.equal(catalog.DEFAULT_GEMINI_VOICE, 'Aoede');
  assert.equal(defaults.VOICE_DEFAULTS.voiceName, 'Aoede');
  assert.equal(catalog.GEMINI_VOICES[0].value, 'Aoede');
  assert.ok(catalog.VOICE_PREVIEW_PHRASES_RU.length >= 15);
  assert.ok(catalog.VOICE_PREVIEW_PHRASES_EN.length >= 10);
  assert.equal(new Set(catalog.VOICE_PREVIEW_PHRASES_RU).size, catalog.VOICE_PREVIEW_PHRASES_RU.length);
  const first = catalog.pickVoicePreviewPhrase(-1, 'ru', () => 0);
  const second = catalog.pickVoicePreviewPhrase(first.index, 'ru', () => 0);
  assert.notEqual(second.index, first.index);
  assert.equal(catalog.pickVoicePreviewPhrase(-1, 'en', () => 0).text, catalog.VOICE_PREVIEW_PHRASES_EN[0]);
});

test('defaults and protocol expose single-source plugin constants', () => {
  assert.equal(defaults.PLUGIN_ID, 'dsh-voice-live');
  assert.equal(defaults.CALL_COMMAND_NAME, 'voice-call');
  assert.equal(defaults.SETTINGS_FILE_NAME, 'voice-live-settings.json');
  assert.equal(defaults.LEGACY_SETTINGS_FILE_NAME, 'voice-mode-settings.json');
  assert.equal(protocol.RPC_BASE, '/__dsh-voice-live/rpc');
  assert.equal(protocol.WS_PATH, '/__dsh-voice-live/ws');
});

test('deterministic router handles explicit lifecycle commands and leaves ordinary chat alone', () => {
  assert.equal(textUtils.deterministicRoute('start a thread called Fixes to check bugs').verb, 'create_thread');
  assert.equal(textUtils.deterministicRoute('start a thread called Fixes to check bugs').threadTitle, 'Fixes');
  assert.equal(textUtils.deterministicRoute('stop').verb, 'interrupt');
  assert.equal(textUtils.deterministicRoute('стоп задачу').verb, 'interrupt');
  assert.equal(textUtils.deterministicRoute('какой статус?').verb, 'status');
  assert.equal(textUtils.deterministicRoute('What is running?').verb, 'status');
  assert.equal(textUtils.deterministicRoute('Привет, расскажи анекдот'), null);
  assert.equal(textUtils.deterministicRoute('Проверь тесты в проекте'), null);
});

test('VoiceChat and router JSON parsers handle fences, plain-text fallback, and invalid output', () => {
  assert.deepEqual(
    textUtils.parseVoiceChatReply('```json\n{"action":"answer","text":"Привет!"}\n```'),
    { action: 'answer', text: 'Привет!' }
  );
  assert.deepEqual(
    textUtils.parseVoiceChatReply('{"action":"delegate","ack":"Сейчас проверю.","task":"Проверь сборку"}'),
    { action: 'delegate', ack: 'Сейчас проверю.', task: 'Проверь сборку' }
  );
  assert.deepEqual(
    textUtils.parseVoiceChatReply('{"action":"interrupt","ack":"Останавливаю."}'),
    { action: 'interrupt', ack: 'Останавливаю.' }
  );
  assert.deepEqual(textUtils.deterministicRoute('отмени задачу'), { verb: 'interrupt', explicit: true });
  assert.deepEqual(textUtils.deterministicRoute('останови, пожалуйста'), { verb: 'interrupt' });
  assert.deepEqual(textUtils.deterministicRoute('перестань выполнять работу'), { verb: 'interrupt', explicit: true });
  assert.deepEqual(
    textUtils.parseVoiceChatReply('Просто текстовый ответ'),
    { action: 'answer', text: 'Просто текстовый ответ' }
  );
  assert.equal(textUtils.parseVoiceChatReply('{"broken":'), null);
  assert.equal(textUtils.parseRouterJson('{"verb":"unknown"}'), null);
  assert.deepEqual(textUtils.parseRouterJson('{"verb":"status"}'), { verb: 'status', threadTitle: undefined, text: undefined });
});

test('persona instruction enforces grammatical gender for Russian and other languages', () => {
  assert.equal(textUtils.resolveVoiceGender({ voice: { ttsGenderFilter: 'female', voiceName: 'Puck' } }), 'female');
  assert.equal(textUtils.resolveVoiceGender({ voice: { ttsGenderFilter: 'all', voiceName: 'Kore' } }), 'female');
  assert.equal(textUtils.resolveVoiceGender({ voice: { ttsGenderFilter: 'all', voiceName: 'Charon' } }), 'male');
  assert.equal(
    textUtils.resolveVoiceGender({
      voice: { ttsGenderFilter: 'all', voiceName: 'v1' },
      voiceCatalog: { voices: [{ id: 'v1', gender: 'female' }] },
    }),
    'female'
  );

  const ruFemale = textUtils.buildVoicePersonaInstruction({ voice: { language: 'ru', ttsGenderFilter: 'female' } });
  assert.match(ruFemale, /русский \(ru\)/i);
  assert.match(ruFemale, /женском роде/i);

  const ruMale = textUtils.buildVoicePersonaInstruction({ voice: { language: 'ru', ttsGenderFilter: 'male' } });
  assert.match(ruMale, /мужском роде/i);

  const frFemale = textUtils.buildVoicePersonaInstruction({ voice: { language: 'fr', ttsGenderFilter: 'female' } });
  assert.match(frFemale, /feminine/i);
});

test('speech summarization helpers strip hashes, paths, and function signatures', () => {
  assert.equal(textUtils.needsSpeechSummary('Готово, всё включила.'), false);
  assert.equal(textUtils.needsSpeechSummary('HEAD deac66e, коммиты c6aef75.'), true);
  assert.equal(textUtils.needsSpeechSummary('А'.repeat(250)), true);

  const compacted = textUtils.compactSpeechFallback(
    'Обновил HANDOFF.md — коммиты c6aef75, 3ca0a63. Путь C:\\Users\\example\\project\\host.js. Функции loadSettings() и saveSettings().'
  );
  assert.doesNotMatch(compacted, /c6aef75|3ca0a63/);
  assert.doesNotMatch(compacted, /C:\\Users/);
  assert.doesNotMatch(compacted, /loadSettings\(\)/);
  assert.ok(compacted.length <= 265);
});

test('goodbye and non-speech classifiers distinguish farewell, sneeze, noise, and speech', () => {
  assert.equal(textUtils.isGoodbyePhrase('пока'), true);
  assert.equal(textUtils.isGoodbyePhrase('ладно до свидания!'), true);
  assert.equal(textUtils.isGoodbyePhrase('Ладно, пока.'), true);
  assert.equal(textUtils.isGoodbyePhrase('Ну ладно, пока!'), true);
  assert.equal(textUtils.isGoodbyePhrase('Ок, спасибо, до встречи.'), true);
  assert.equal(textUtils.isGoodbyePhrase('Пока, спасибо!'), true);
  assert.equal(textUtils.isGoodbyePhrase('Всё, отбой.'), true);
  assert.equal(textUtils.isGoodbyePhrase('Хорошо, закругляемся'), true);
  assert.equal(textUtils.isGoodbyePhrase('Спасибо, до завтра!'), true);
  assert.equal(textUtils.isGoodbyePhrase('Можешь отключаться'), true);
  assert.equal(textUtils.isGoodbyePhrase('На сегодня всё, пока-пока'), true);
  assert.equal(textUtils.isGoodbyePhrase('Alright, goodbye!'), true);
  assert.equal(textUtils.isGoodbyePhrase('Thanks, see you later'), true);
  assert.equal(textUtils.isGoodbyePhrase('Ладно, пока не делай этого'), false);
  assert.equal(textUtils.isGoodbyePhrase('Хорошо, пока подождём'), false);
  assert.equal(textUtils.isGoodbyePhrase('Расскажи про погоду'), false);
  assert.deepEqual(
    textUtils.parseVoiceChatReply('{"action":"goodbye","text":"До связи!"}'),
    { action: 'goodbye', text: 'До связи!' }
  );
  assert.equal(textUtils.classifyNonSpeech('апчхи!'), 'sneeze');
  assert.equal(textUtils.classifyNonSpeech('[кашель]'), 'noise');
  assert.equal(textUtils.classifyNonSpeech('...'), 'noise');
  assert.equal(textUtils.classifyNonSpeech('Привет'), null);
  assert.equal(textUtils.blessYouText('ru'), 'Будьте здоровы!');
  assert.equal(textUtils.blessYouText('en'), 'Bless you!');
  assert.equal(textUtils.isSessionContextQuestion('Пожалуйста, выполни задачу, как в прошлый раз на 60 секунд.'), true);
  assert.equal(textUtils.isSessionContextQuestion('Выполни аналогичную задачу'), true);
  assert.equal(textUtils.isSessionContextQuestion('Повтори такую же задачу'), true);
  assert.equal(textUtils.isSessionContextQuestion('Расскажи анекдот'), false);
});
