'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const client = fs.readFileSync(path.join(root, 'packages/client/lib/client.js'), 'utf8');
const host = fs.readFileSync(path.join(root, 'packages/orchestrator/host.js'), 'utf8');
const wrapper = fs.readFileSync(path.join(root, 'packages/orchestrator/plugin.cjs'), 'utf8');

function loadPersonaHelpers(source) {
  const start = source.indexOf('/* VOICE_CHAT_CORE_START */');
  const end = source.indexOf('/* VOICE_CHAT_CORE_END */', start) + '/* VOICE_CHAT_CORE_END */'.length;
  assert.ok(start >= 0 && end > start, 'missing VOICE_CHAT_CORE markers');
  const sandbox = {
    isNonEmptyString: (v) => typeof v === 'string' && v.trim().length > 0,
  };
  vm.runInNewContext(
    `${source.slice(start, end)}\nthis.resolveVoiceGender = resolveVoiceGender;\nthis.buildVoicePersonaInstruction = buildVoicePersonaInstruction;`,
    sandbox
  );
  return sandbox;
}

test('language selector builds options from all catalog languages plus fallback list', () => {
  assert.match(client, /var FALLBACK_LANGUAGES = \[/);
  assert.match(client, /function languageLabel\(code\)/);
  assert.match(client, /new Intl\.DisplayNames\(\['ru'\], \{ type: 'language' \}\)/);
  assert.match(client, /function collectAvailableLanguages\(catalogVoices, currentLang\)/);
  assert.match(client, /collectAvailableLanguages\(cartesiaCatalogVoices, languageFilter\)\.map/);
  assert.match(client, /el\('option', \{ value: 'auto' \}, 'Авто \(все голоса\)'\)/);
  assert.doesNotMatch(client, /el\('option', \{ value: 'en' \}, 'English \(en\)'\)/);

  // Execute the real language helpers in a sandbox to verify dynamic catalog merging.
  const start = client.indexOf('var FALLBACK_LANGUAGES = [');
  const end = client.indexOf('/* ============ phase metadata ============ */', start);
  assert.ok(start >= 0 && end > start, 'missing language helpers block');
  const sandbox = { Intl };
  vm.runInNewContext(
    `${client.slice(start, end)}\nthis.languageLabel = languageLabel;\nthis.collectAvailableLanguages = collectAvailableLanguages;`,
    sandbox
  );
  const fromCatalog = Array.from(sandbox.collectAvailableLanguages([
    { language: 'de' },
    { language: 'ja' },
    { language: 'fr' },
    { language: 'de' },
  ], 'zh'));
  assert.ok(fromCatalog.includes('ru'));
  assert.ok(fromCatalog.includes('en'));
  assert.ok(fromCatalog.includes('de'));
  assert.ok(fromCatalog.includes('ja'));
  assert.ok(fromCatalog.includes('fr'));
  assert.ok(fromCatalog.includes('zh'));
  assert.equal(new Set(fromCatalog).size, fromCatalog.length);
  assert.match(sandbox.languageLabel('de'), /\(de\)$/);
  assert.equal(sandbox.languageLabel('auto'), 'Авто (все голоса)');

  const fallback = Array.from(sandbox.collectAvailableLanguages([], 'ru'));
  assert.ok(fallback.length > 20, 'fallback should expose broad language list');
  assert.ok(fallback.includes('de') && fallback.includes('ja') && fallback.includes('fr'));
});

test('VoiceChat persona instruction enforces grammatical gender for Russian and other languages', () => {
  for (const source of [host, wrapper]) {
    const { resolveVoiceGender, buildVoicePersonaInstruction } = loadPersonaHelpers(source);

    assert.equal(resolveVoiceGender({ voice: { ttsGenderFilter: 'female', voiceName: 'Puck' } }), 'female');
    assert.equal(resolveVoiceGender({ voice: { ttsGenderFilter: 'male', voiceName: 'Kore' } }), 'male');
    assert.equal(resolveVoiceGender({ voice: { ttsGenderFilter: 'all', voiceName: 'Kore' } }), 'female');
    assert.equal(resolveVoiceGender({ voice: { ttsGenderFilter: 'all', voiceName: 'Charon' } }), 'male');
    assert.equal(resolveVoiceGender({
      voice: { ttsGenderFilter: 'all', voiceName: 'voice-1' },
      voiceCatalog: { voices: [{ id: 'voice-1', gender: 'female' }] },
    }), 'female');
    assert.equal(resolveVoiceGender({ voice: { ttsGenderFilter: 'all', voiceName: 'unknown-id' } }), '');

    const ruFemale = buildVoicePersonaInstruction({ voice: { language: 'ru', ttsGenderFilter: 'female' } });
    assert.match(ruFemale, /русский \(ru\)/i);
    assert.match(ruFemale, /женском роде/i);
    assert.match(ruFemale, /я сделала/i);
    assert.match(ruFemale, /я запомнила/i);

    const ruMale = buildVoicePersonaInstruction({ voice: { language: 'ru', ttsGenderFilter: 'male' } });
    assert.match(ruMale, /русский \(ru\)/i);
    assert.match(ruMale, /мужском роде/i);
    assert.match(ruMale, /я сделал/i);
    assert.match(ruMale, /я запомнил/i);

    const autoFemale = buildVoicePersonaInstruction({ voice: { language: 'auto', ttsGenderFilter: 'female' } });
    assert.match(autoFemale, /женском роде/i);
    assert.doesNotMatch(autoFemale, /Язык ответа: auto/i);

    const frFemale = buildVoicePersonaInstruction({ voice: { language: 'fr', ttsGenderFilter: 'female' } });
    assert.match(frFemale, /Язык ответа: fr/);
    assert.match(frFemale, /женском роде \(feminine\)/i);

    const autoUnknown = buildVoicePersonaInstruction({ voice: { language: 'auto', ttsGenderFilter: 'all', voiceName: 'custom' } });
    assert.equal(autoUnknown, '');
  }
});

test('speaker mute button and GainNode control are wired in client and persisted in host', () => {
  assert.match(client, /speakerMuted: false,/);
  assert.match(client, /function toggleSpeakerMute\(\)/);
  assert.match(client, /function applySpeakerGain\(muted\)/);
  assert.match(client, /play\.ctxP\.createGain\(\)/);
  assert.match(client, /function IconVolume\(size\)/);
  assert.match(client, /function IconVolumeOff\(size\)/);
  assert.match(client, /title: s\.speakerMuted \? 'Включить звук ответа' : 'Заглушить звук ответа'/);
  assert.match(client, /onClick: toggleSpeakerMute/);
  assert.match(client, /rpc\('voice\.config\.set', \{ patch: \{ speakerMuted: next \} \}\);/);
  assert.match(client, /if \(!withinLocalGuard && typeof st\.speakerMuted === 'boolean'\)/);

  for (const source of [host, wrapper]) {
    assert.match(source, /speakerMuted: false,/);
    assert.match(source, /speakerMuted: v\.speakerMuted === true,/);
  }
});

test('transient Gemini Live 1008/aborted reset uses neutral status and clears on listening', () => {
  for (const source of [host, wrapper]) {
    assert.match(source, /function isTransientSttReset\(text\)/);
    assert.match(source, /if \(!isTransientSttReset\(sttRaw\)\) \{\s*\n\s*state\.lastError = sttRaw;/);
    assert.match(source, /if \(isTransientSttReset\(state\.lastError\)\) state\.lastError = '';/);
  }
  assert.match(client, /STT_RESET_RE = \/the operation was aborted\|\\b1008\\b\/i/);
  assert.match(client, /if \(msg\.code === 'stt_net' && isTransientSttResetMessage\(msg\.code, msg\.message\)\) \{\s*\n\s*store\.set\(\{ switchStatus: friendlyStt, errorText: '' \}\);/);
  assert.match(client, /if \(store\.get\(\)\.switchStatus === STT_RECONNECT_NOTICE\) clearRec\.switchStatus = '';/);
  assert.match(client, /if \(st\.phase !== 'listening'\) patch\.switchStatus = formatVoiceError\('', st\.lastError\);/);
});

test('unified persona avoids delegating wording and summarizes technical reports for speech', () => {
  for (const source of [host, wrapper]) {
    const start = source.indexOf('/* VOICE_CHAT_CORE_START */');
    const end = source.indexOf('/* VOICE_CHAT_CORE_END */', start) + '/* VOICE_CHAT_CORE_END */'.length;
    const sandbox = {
      isNonEmptyString: (v) => typeof v === 'string' && v.trim().length > 0,
    };
    vm.runInNewContext(
      `${source.slice(start, end)}\nthis.system = VOICE_CHAT_SYSTEM;\nthis.summarySystem = VOICE_SUMMARY_SYSTEM;\nthis.needsSpeechSummary = needsSpeechSummary;\nthis.compactSpeechFallback = compactSpeechFallback;`,
      sandbox
    );
    assert.match(sandbox.system, /единое целое/i);
    assert.match(sandbox.system, /Хорошо, сейчас займусь этим/i);
    assert.match(sandbox.system, /5 минутах тишины/i);
    assert.match(sandbox.system, /7 минут без активности/i);
    assert.match(sandbox.summarySystem, /хэши коммитов/i);
    assert.match(sandbox.summarySystem, /первого лица/i);

    assert.equal(sandbox.needsSpeechSummary('Готово, всё включила.'), false);
    assert.equal(sandbox.needsSpeechSummary('Обновила HANDOFF.md. HEAD deac66e, коммиты c6aef75, 3ca0a63.'), true);
    assert.equal(sandbox.needsSpeechSummary('Изменила loadPersistedVoiceSettings() и savePersistedVoiceSettings().'), true);
    assert.equal(sandbox.needsSpeechSummary('А'.repeat(250)), true);

    const compacted = sandbox.compactSpeechFallback(
      'Обновил HANDOFF.md — коммиты c6aef75, 3ca0a63, 1632271. Путь C:\\Users\\andry\\projects\\dsh-voice-gemini\\host.js. Функции loadPersistedVoiceSettings() и savePersistedVoiceSettings().'
    );
    assert.doesNotMatch(compacted, /c6aef75|3ca0a63|1632271/);
    assert.doesNotMatch(compacted, /C:\\Users/);
    assert.doesNotMatch(compacted, /loadPersistedVoiceSettings\(\)/);
    assert.ok(compacted.length <= 265);
  }
});

test('VoiceChat loads bound session history for resume-and-confirm questions', async () => {
  for (const source of [host, wrapper]) {
    const start = source.indexOf('/* VOICE_CHAT_CORE_START */');
    const end = source.indexOf('/* VOICE_CHAT_CORE_END */', start) + '/* VOICE_CHAT_CORE_END */'.length;
    const vcStart = source.indexOf('function VoiceChat(state) {');
    const vcEnd = source.indexOf('function resolveTarget(tm, hint)', vcStart);
    const llmCalls = [];
    const sandbox = {
      console: { log() {}, error() {} },
      VOICE_CHAT_TIMEOUT_MS: 12000,
      VOICE_CHAT_OUTPUT_TOKENS: 360,
      VOICE_CHAT_HISTORY_TURNS: 8,
      VOICE_CHAT_MAX_INPUT_CHARS: 4000,
      ROUTER_REASONING_EFFORT: 'low',
      isNonEmptyString: (v) => typeof v === 'string' && v.trim().length > 0,
      currentModel: () => ({ provider: 'mock', model: 'mock-fast' }),
      collectStream: async (stream) => {
        let text = '';
        for await (const chunk of stream) {
          if (chunk && chunk.type === 'text-delta') text += chunk.text;
        }
        return text;
      },
      ctx: { timeout: () => new Promise(() => {}) },
      sanitizeSpeech: (t) => String(t || '').replace(/\s+/g, ' ').trim(),
      releaseThinking: () => {},
    };
    vm.runInNewContext(
      `${source.slice(start, end)}\n${source.slice(vcStart, vcEnd)}\nthis.VoiceChat = VoiceChat;\nthis.isSessionContextQuestion = isSessionContextQuestion;\nthis.foldSessionContextLines = foldSessionContextLines;`,
      sandbox
    );
    assert.equal(sandbox.isSessionContextQuestion('На чём мы остановились?'), true);
    assert.equal(sandbox.isSessionContextQuestion('Какая была последняя задача?'), true);
    assert.equal(sandbox.isSessionContextQuestion('Where did we leave off?'), true);
    assert.equal(sandbox.isSessionContextQuestion('Какая погода?'), false);

    const formatted = sandbox.foldSessionContextLines({
      events: [
        { type: 'user/message', data: { id: 'vmsg-1', role: 'user', content: [{ type: 'text', text: 'Добавь кнопку отключения звука' }], source: { kind: 'plugin:voice' } } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Сделала кнопку, осталось перезапустить приложение.' }] } } },
      ],
    }, 10, 2400);
    assert.match(formatted, /Пользователь: Добавь кнопку отключения звука/);
    assert.match(formatted, /Ассистент: Сделала кнопку, осталось перезапустить приложение\./);

    const reads = [];
    const state = {
      boundSessionId: 'sess-resume',
      voice: { language: 'ru', ttsGenderFilter: 'female' },
      svc: {
        sessionQuery: {
          readSession: async (id) => {
            reads.push(id);
            return {
              events: [
                { type: 'user/message', data: { message: { content: [{ type: 'text', text: 'Почини баннер переподключения' }] } } },
                { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Исправила баннер, осталось проверить после перезапуска.' }] } } },
              ],
            };
          },
        },
        llm: {
          stream: (opts) => {
            llmCalls.push(opts);
            return (async function* () {
              yield { type: 'text-delta', text: '{"action":"answer","text":"Мы остановились на проверке баннера. Продолжить с этого момента?"}' };
            })();
          },
        },
      },
      queue: { push: () => true },
      captions: { push: () => {} },
      chatProgress: null,
      chatDiag: null,
      router: { execute: async () => ({ ok: true }) },
    };
    const vc = new sandbox.VoiceChat(state);
    // Regular voice turns must NOT load or mix in working text-chat history.
    await vc.respond('Какой сегодня день недели?');
    await vc.respond('Расскажи анекдот');
    await vc.respond('А ты помнишь, какой я вопрос тебе задавал до рассказа анекдота?');
    assert.equal(reads.length, 0, 'normal voice turns must not read working chat history');
    assert.doesNotMatch(llmCalls[2].system, /Предыдущая переписка и задачи в текущем чате:/);
    assert.doesNotMatch(llmCalls[2].system, /Почини баннер переподключения/);
    assert.match(llmCalls[2].system, /Недавний разговор для контекста/);
    assert.match(llmCalls[2].system, /Какой сегодня день недели\?/);

    // Explicit resume/context questions DO load working chat history.
    const res = await vc.respond('На чём мы остановились?');
    assert.equal(res.ok, true);
    assert.equal(reads[0], 'sess-resume');
    const resumeSys = llmCalls[3].system;
    assert.match(resumeSys, /Предыдущая переписка и задачи в текущем чате/);
    assert.match(resumeSys, /Почини баннер переподключения/);
    assert.match(resumeSys, /Продолжить с этого момента\?/);
    assert.ok(resumeSys.indexOf('Недавний разговор для контекста') < resumeSys.indexOf('Предыдущая переписка и задачи в текущем чате'));

    // One follow-up confirmation turn keeps the loaded text-chat context, then stops injecting it.
    await vc.respond('Да, продолжай');
    assert.match(llmCalls[4].system, /Почини баннер переподключения/);
    await vc.respond('Спасибо, теперь расскажи ещё анекдот');
    assert.doesNotMatch(llmCalls[5].system, /Почини баннер переподключения/);
  }
});

test('voice speed button opens slider popover, persists speechRate, and Stop button is red', () => {
  assert.match(client, /var SPEECH_RATES = \[0\.75, 1, 1\.25, 1\.5, 1\.75, 2\];/);
  assert.match(client, /function toggleSpeedPopover\(\)/);
  assert.match(client, /function setSpeechRate\(rate\)/);
  assert.match(client, /function applyPlaybackRate\(rate\)/);
  assert.match(client, /className: 'dsvm-speed-pop'/);
  assert.match(client, /className: 'dsvm-speed-range'/);
  assert.match(client, /IconSpeed\(14\)/);
  assert.match(client, /onClick: toggleSpeedPopover/);
  assert.match(client, /rpc\('voice\.config\.set', \{ patch: \{ speechRate: next \} \}\);/);
  assert.match(client, /src\.playbackRate\.value = rate/);
  assert.match(client, /audio\.preservesPitch = true/);
  assert.match(client, /audio\.playbackRate = rateNow/);
  assert.match(client, /\.dsvm-end-pill\{[^}]*background:#a8383b/);
  assert.match(client, /\.dsvm-icon-btn-muted\{[^}]*background:#a8383b/);

  for (const source of [host, wrapper]) {
    assert.match(source, /speechRate: 1,/);
    assert.match(source, /speechRate: \(typeof v\.speechRate === 'number' && isFinite\(v\.speechRate\)\)/);
  }
});

test('touchReply claims replyWatch on DSH v4 user/message shape (ev.data is the message)', () => {
  for (const source of [host, wrapper]) {
    assert.match(source, /var umsg = \(udata && udata\.message\) \? udata\.message : udata;/);
    assert.match(source, /var msg = \(ev\.data && ev\.data\.message\) \? ev\.data\.message : \(ev\.data \|\| ev\.message\);/);
  }
});

test('STT drawer exposes Gemini, Auto failover, and Faster-Whisper options with neutral fallback notice', () => {
  assert.match(client, /Голосовой ввод \(STT\)/);
  assert.match(client, /value: 'gemini-transcribe-live-1'/);
  assert.match(client, /Авто \(Gemini → Faster-Whisper Large v3\)/);
  assert.match(client, /whisperOptionLabel\('Faster-Whisper Large v3 \(локально, рекомендовано\)', 'large-v3'\)/);
  assert.match(client, /value: 'faster-whisper:small'/);
  assert.match(client, /function loadSttStatus\(refresh\)/);
  assert.match(client, /rpc\('voice\.stt\.status', \{ refresh: !!refresh \}\)/);
  assert.match(client, /Авто: сейчас только Gemini \(локальный резерв не установлен\)/);
  assert.match(client, /case 'stt\.fallback':/);
  assert.match(client, /case 'stt\.backend':/);
  assert.match(client, /switchVoiceConfig\(\{ sttModel: val \}/);

  for (const source of [host, wrapper]) {
    assert.match(source, /if \(type === 'stt\.fallback'\)/);
    assert.match(source, /if \(type === 'stt\.backend'\)/);
    assert.match(source, /sttBackend: state\.sttBackend \|\| null/);
    assert.match(source, /function detectLocalSttStatus\(state, refresh\)/);
    assert.match(source, /'voice\.stt\.status': function \(args\)/);
  }
});

test('spoken goodbye waits for farewell TTS and typed messages trigger voice replies during live call', () => {
  for (const source of [host, wrapper]) {
    assert.match(source, /function goodbyeReplyText\(state\)/);
    assert.match(source, /function finishPendingGoodbye\(state, delayMs\)/);
    assert.match(source, /state\.pendingGoodbye = true;/);
    assert.match(source, /state\.queue\.push\(gbText, 0\)/);
    assert.match(source, /if \(state\.pendingGoodbye && !state\.queue\.active\) finishPendingGoodbye\(state, 900\);/);
    assert.match(source, /function extractTypedUserMessage\(ev\)/);
    assert.match(source, /<\\?\(system-reminder|system-reminder\|context/);
    assert.match(source, /var typed = extractTypedUserMessage\(event\);/);
    assert.match(source, /Вижу сообщение, сейчас посмотрю\./);
  }
});

test('composer hides Call during live call and still shows Send while typing', () => {
  assert.match(client, /if \(emptyDraft\) \{[\s\S]*?if \(st\.liveActive\) btn\.style\.setProperty\('display', 'none', 'important'\);[\s\S]*?else btn\.style\.removeProperty\('display'\);[\s\S]*?\} else \{[\s\S]*?sendNodes\[ri\]\.style\.removeProperty\('display'\);[\s\S]*?btn\.style\.setProperty\('display', 'none', 'important'\);/);
});

test('interrupt clears host TTS queue, resets mic suppression, ensures STT, and supports local VAD barge-in', () => {
  assert.match(client, /function ensureSttListening\(\)/);
  assert.match(client, /ifNeeded: true/);
  assert.match(client, /function bargeIn\(\) \{[\s\S]*?rpc\('voice\.tts\.cancel'\);[\s\S]*?mic\.suppress = false;/);
  assert.match(client, /function interruptSpeech\(\) \{[\s\S]*?resumeListeningAfterSpeech\(true\);/);
  assert.match(client, /BARGE_IN_GRACE_MS/);
  assert.match(client, /BARGE_IN_HOLD_MS/);
  assert.match(client, /mic\.vadPreRoll\.push\(pcmBuf\)/);
  assert.doesNotMatch(client, /Перебивать голосом \(barge-in\)/);
  assert.match(client, /if \(!mic\.previewMute && stNow\.liveActive && stNow\.phase === 'speaking'\)/);
  assert.match(client, /function IconSettings\(size\)/);
  assert.match(client, /IconSettings\(14\)/);
  assert.match(client, /title: 'Настройки'/);
  assert.match(client, /autoGainControl: true/);

  for (const source of [host, wrapper]) {
    assert.match(source, /bargeInEnabled: true,/);
    assert.match(source, /if \(args && args\.ifNeeded\) msg\.ifNeeded = true;/);
    assert.match(source, /'voice\.tts\.cancel': function \(\)/);
    assert.match(source, /bargeInEnabled: v\.bargeInEnabled !== false,/);
  }
});

test('voice preview mutes mic and pauses STT before playing sample during a live call', () => {
  assert.match(client, /function playVoicePreview\(\) \{[\s\S]*?mic\.suppress = true;[\s\S]*?mic\.previewMute = true;[\s\S]*?markLocal\(\{ userMuted: true, level: 0, partial: '' \}\);[\s\S]*?rpc\('voice\.listen\.pause'\)[\s\S]*?\.then\(function \(\) \{[\s\S]*?rpc\('voice\.tts\.say'/);
  assert.match(client, /var restoreAfterPreview = mic\.previewMute === true;[\s\S]*?if \(restoreAfterPreview\) patch\.userMuted = false;/);
  assert.match(client, /if \(!mic\.previewMute && stNow\.liveActive && stNow\.phase === 'speaking'/);
  assert.match(client, /onClick: playVoicePreview,/);
});

test('settings drawer removes threads and history sections, dock hides floating summary card, and summary lives in chat + right sidebar', () => {
  assert.doesNotMatch(client, /accordionHead\('Активные треды'/);
  assert.doesNotMatch(client, /accordionHead\('История диалога'/);
  assert.doesNotMatch(client, /className: 'dsvm-summary-card'/);
  assert.doesNotMatch(client, /\|\| !!s\.lastCallSummary;/);
  assert.match(client, /case 'call\.summary':/);
  assert.match(client, /callSummariesById/);
  assert.match(client, /slots\.inject\('conversation\.chat\.commandview'/);
  assert.match(client, /key: 'voice-call'/);
  assert.match(client, /function VoiceCallCommandCard/);
  assert.doesNotMatch(client, /function SessionCallSummariesStrip/);
  assert.doesNotMatch(client, /id: 'dsh-voice-session-calls'/);
  assert.match(client, /function SessionCallsHeaderButton/);
  assert.match(client, /slots\.inject\('conversation\.session\.header\.actions'/);
  assert.match(client, /callsBySession/);
  assert.match(client, /dsvm-chat-call-clickable/);
  assert.match(client, /Открыть в боковой панели/);
  assert.match(client, /ctx\.inject\(\['sidebarRight', 'sidebarRightTabs'\]/);
  assert.match(client, /kind: VOICE_SUMMARY_TAB_KIND/);
  assert.match(client, /sidebar\.right\.pane\.tab/);
  assert.match(client, /sidebar\.right\.pane\.tab\.title/);
  assert.match(client, /Сводки звонков/);
  assert.match(client, /openContent\(VOICE_SUMMARY_TAB_KIND/);
  assert.match(client, /Итог звонка/);

  for (const source of [host, wrapper]) {
    assert.match(source, /function parseCallMarkdown\(raw, fileName, filePath\)/);
    assert.match(source, /function loadCallSummariesFromDisk\(state\)/);
    assert.match(source, /function appendCallHistoryStart\(state, record\)/);
    assert.match(source, /function appendCallHistoryDone\(state, sessionId, commandId, summaryText\)/);
    assert.match(source, /'command\/run'/);
    assert.match(source, /'command\/done'/);
    assert.match(source, /name: 'voice-call'/);
    assert.match(source, /c\.sessionId === filterSid/);
  }
});

test('parseCallMarkdown round-trips saved call summaries with sessionId and transcript entries', () => {
  for (const source of [host, wrapper]) {
    const start = source.indexOf('function parseCallMarkdown(raw, fileName, filePath)');
    const end = source.indexOf('function upsertCallSummary(state, record)', start);
    assert.ok(start > 0 && end > start, 'missing parseCallMarkdown');
    const sandbox = {
      isNonEmptyString: (v) => typeof v === 'string' && v.trim().length > 0,
    };
    vm.runInNewContext(`${source.slice(start, end)}\nthis.parseCallMarkdown = parseCallMarkdown;`, sandbox);
    const md = [
      '# Итог голосового звонка',
      '',
      '- **ID:** `call-12345-abcde`',
      '- **Начало:** 2026-12-24T20:09:16.787Z',
      '- **Завершение:** 2026-12-24T20:14:49.529Z (333 с)',
      '- **Причина завершения:** stop',
      '- **Сессия:** `session-abc`',
      '',
      '## Суммаризация',
      '',
      'Обсудили открытие сводки в боковой панели.',
      '',
      '## Транскрибация',
      '',
      '- **[03:09:26] Пользователь:** Привет!',
      '- **[03:09:29] Ассистент:** Привет, я здесь.',
      '- **[03:10:00] Пользователь (текст):** Проверь сводку.',
      '',
    ].join('\n');
    const rec = sandbox.parseCallMarkdown(md, 'call-test.md', 'C:/tmp/call-test.md');
    assert.equal(rec.id, 'call-12345-abcde');
    assert.equal(rec.sessionId, 'session-abc');
    assert.equal(rec.status, 'ready');
    assert.equal(rec.reason, 'stop');
    assert.equal(rec.summary, 'Обсудили открытие сводки в боковой панели.');
    assert.equal(rec.count, 3);
    assert.equal(rec.entries[0].role, 'user');
    assert.equal(rec.entries[0].kind, 'voice');
    assert.equal(rec.entries[0].timeLabel, '03:09:26');
    assert.equal(rec.entries[1].role, 'assistant');
    assert.equal(rec.entries[2].role, 'user');
    assert.equal(rec.entries[2].kind, 'typed');
    assert.equal(rec.fileName, 'call-test.md');
  }
});

test('non-speech sounds are filtered cleanly and soft barge-in pauses before cancelling', () => {
  assert.match(client, /var BARGE_IN_VERIFY_MS = 1400;/);
  assert.match(client, /function pausePlaybackForBargeIn\(\)/);
  assert.match(client, /function resumePlaybackAfterBargeNoise\(\)/);
  assert.match(client, /function isNonSpeechText\(text\)/);
  assert.match(client, /if \(pausePlaybackForBargeIn\(\)\)/);

  for (const source of [host, wrapper]) {
    const start = source.indexOf('function classifyNonSpeech(text)');
    const end = source.indexOf('function sendBrowserEvent(state, obj)');
    assert.ok(start > 0 && end > start, 'classifyNonSpeech helper present');
    const sandbox = { isNonEmptyString: (v) => typeof v === 'string' && v.trim().length > 0 };
    vm.runInNewContext(`${source.slice(start, end)}\nthis.classifyNonSpeech = classifyNonSpeech;\nthis.blessYouText = blessYouText;`, sandbox);
    assert.equal(sandbox.classifyNonSpeech('Апчхи!'), 'sneeze');
    assert.equal(sandbox.classifyNonSpeech('[sneeze]'), 'sneeze');
    assert.equal(sandbox.classifyNonSpeech('[cough]'), 'noise');
    assert.equal(sandbox.classifyNonSpeech('кхм'), 'noise');
    assert.equal(sandbox.classifyNonSpeech('...'), 'noise');
    assert.equal(sandbox.classifyNonSpeech('Расскажи анекдот'), null);
    assert.equal(sandbox.classifyNonSpeech('Да, продолжай'), null);
    assert.equal(sandbox.blessYouText({ voice: { language: 'ru' } }), 'Будьте здоровы!');
    assert.equal(sandbox.blessYouText({ voice: { language: 'en' } }), 'Bless you!');
    assert.match(source, /Будьте здоровы!/);
  }
});

test('hybrid PixelWhale halftone dot-matrix glow supports hidden toggle back to aurora', () => {
  assert.match(client, /function drawHalftoneDots\(canvas, phaseKey, energy, phaseTime, anchor\)/);
  assert.match(client, /function getGlowAnchor\(w, h\)/);
  assert.match(client, /function syncDockAlignment\(\)/);
  assert.match(client, /dsvm-dots-canvas/);
  assert.match(client, /dsvm\.glowStyle/);
  assert.match(client, /function toggleGlowStyle\(\)/);
  assert.match(client, /onDoubleClick: toggleGlowStyle/);
  assert.match(client, /__dsvmSetGlowStyle = setGlowStyle/);
  assert.match(client, /prefers-reduced-motion: reduce/);
});
