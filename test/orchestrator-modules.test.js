'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Fsm, releaseThinking } = require('../packages/orchestrator/src/core/fsm.js');
const { SpeakQueue } = require('../packages/orchestrator/src/core/speak-queue.js');
const { Captions } = require('../packages/orchestrator/src/core/captions.js');
const { VoiceChat } = require('../packages/orchestrator/src/core/voice-chat.js');
const { ThreadManager } = require('../packages/orchestrator/src/threads/thread-manager.js');
const {
  formatCallMarkdown,
  parseCallMarkdown,
  isSessionBlank,
  buildVoiceSessionTitle,
  finalizeCallSession,
} = require('../packages/orchestrator/src/calls/call-store.js');
const { fetchCartesiaVoices } = require('../packages/orchestrator/src/catalog/cartesia-voices.js');
const { wrapWsTextFrame } = require('../packages/orchestrator/src/tunnel/framing.js');
const { loadPersistedVoiceSettings, savePersistedVoiceSettings, readVoice } = require('../packages/orchestrator/src/config/settings.js');
const { detectLocalSttStatus } = require('../packages/orchestrator/src/stt/local-status.js');
const { createRpcHandlers } = require('../packages/orchestrator/src/rpc/handlers.js');
const { classifyModelPause, parseRetryAfterMs, PendingTurns } = require('../packages/orchestrator/src/core/pending-turns.js');
const { IdleWatchdog } = require('../packages/orchestrator/src/core/idle-watchdog.js');
const { peekWsFrame } = require('../packages/orchestrator/src/transport/helper-process.js');
const { collectStream } = require('../packages/orchestrator/src/utils.js');

const silentLogger = { log() {}, error() {}, warn() {} };
const neverTimeout = { timeout: () => new Promise(() => {}) };

function makeStream(reply) {
  return (async function* () {
    yield { type: 'text-delta', text: reply };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
}

function makeChatState(llmStream) {
  const pushes = [];
  const calls = [];
  const delegated = [];
  return {
    pushes,
    llmCalls: calls,
    delegated,
    voice: { enabled: true, fastChat: true, language: 'ru' },
    svc: {
      llm: { stream: (opts) => { calls.push(opts); return llmStream(opts); } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock-fast' }) },
    },
    queue: { push: (text, priority) => { pushes.push({ text, priority }); return true; } },
    captions: new Captions(),
    chatProgress: null,
    chatDiag: null,
    router: {
      execute: async (text, parsed) => { delegated.push({ text, parsed }); return { ok: true, id: 'sess-1' }; },
    },
  };
}

test('SpeakQueue arbitrates chat vs task completions without overlap or duplicates', () => {
  const sent = [];
  const state = {
    voice: { enabled: true, language: 'ru' },
    muted: false,
    conn: { closed: false },
    helper: { ready: true },
    listening: true,
    liveMode: true,
    voiceChat: { pending: null },
    fsm: new Fsm(silentLogger),
    captions: new Captions(),
    tunnel: { sendJson: (obj) => sent.push(obj) },
  };
  state.fsm.transition('ready', 'open');
  state.fsm.transition('listening', 'start');
  const q = new SpeakQueue(state);

  // 1. Active chat reply is never overwritten silently within coalescing window.
  assert.equal(q.push('Первый ответ в диалоге.', 0, { source: 'chat' }), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'tts.speak');
  assert.equal(sent[0].text, 'Первый ответ в диалоге.');
  const firstId = sent[0].id;

  // 2. Task completion arriving while chat is active is deferred with a courteous lead-in.
  assert.equal(q.push('Тесты прошли успешно.', 1, { source: 'task', taskId: 'sess-1' }), true);
  assert.equal(q.active.text, 'Первый ответ в диалоге.', 'active chat text must not be mutated');
  assert.equal(sent.length, 1, 'task must wait until active chat finishes');

  // 3. Duplicate task completion is dropped (never spoken twice).
  assert.equal(q.push('Тесты прошли успешно.', 1, { source: 'task', taskId: 'sess-1' }), false);
  assert.equal(q.pending.length, 1);

  // 4. Finishing chat releases the deferred task summary with transition phrase.
  q.finish(firstId);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /Кстати, задача уже выполнена/);
  assert.match(sent[1].text, /Тесты прошли успешно\./);
  q.finish(sent[1].id);

  // 5. Task arriving while VoiceChat is thinking waits for chat reply to speak first.
  state.voiceChat.pending = { gen: 1 };
  assert.equal(q.push('Вторая задача готова.', 1, { source: 'task', taskId: 'sess-2' }), true);
  assert.equal(sent.length, 2, 'task must wait while voiceChat is thinking');

  state.voiceChat.pending = null;
  assert.equal(q.push('Отвечаю на твой вопрос.', 0, { source: 'chat' }), true);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].text, 'Отвечаю на твой вопрос.');
  q.finish(sent[2].id);
  assert.equal(sent.length, 4);
  assert.match(sent[3].text, /Кстати, задача уже выполнена/);
  assert.match(sent[3].text, /Вторая задача готова\./);
  q.finish(sent[3].id);

  // 6. Canceling a pending VoiceChat turn unblocks any waiting task immediately.
  state.voiceChat.pending = { gen: 2 };
  state.queue = q;
  assert.equal(q.push('Третья задача готова.', 1, { source: 'task', taskId: 'sess-3' }), true);
  assert.equal(sent.length, 4);
  const vc = new VoiceChat(state, neverTimeout, silentLogger);
  vc.pending = state.voiceChat.pending;
  state.voiceChat = vc;
  vc.cancel('test');
  assert.equal(sent.length, 5);
  assert.match(sent[4].text, /Третья задача готова\./);
});

test('Fsm enforces legal transitions and releaseThinking returns to listening in liveMode', () => {
  const fsm = new Fsm(silentLogger);
  assert.equal(fsm.phase, 'disconnected');
  fsm.transition('speaking', 'illegal');
  assert.equal(fsm.phase, 'disconnected');
  fsm.transition('ready', 'open');
  fsm.transition('listening', 'start');
  fsm.transition('thinking', 'commit');
  const st = { fsm, liveMode: true, listening: true, agentProgress: { sessionId: 's1' } };
  releaseThinking(st, 's1', 'empty');
  assert.equal(fsm.phase, 'listening');
  assert.equal(st.agentProgress, null);
});

test('VoiceChat answers fast, keeps bounded history, delegates work, cancels, and supersedes stale replies', async () => {
  const state = makeChatState(() => makeStream('{"action":"answer","text":"Привет! Я на связи."}'));
  const vc = new VoiceChat(state, neverTimeout, silentLogger);
  const res = await vc.respond('Привет, как дела?');
  assert.equal(res.ok, true);
  assert.equal(res.action, 'answer');
  assert.equal(state.llmCalls[0].purpose, 'voice-chat');
  assert.deepEqual(state.pushes[0], { text: 'Привет! Я на связи.', priority: 0 });
  assert.equal(state.delegated.length, 0);

  await vc.respond('Что дальше?');
  assert.match(state.llmCalls[1].system, /Недавний разговор для контекста/);

  for (let i = 0; i < 12; i += 1) await vc.respond('msg ' + i);
  assert.equal(vc.history.length, 16);

  const delState = makeChatState(() => makeStream('{"action":"delegate","ack":"Сейчас посмотрю.","task":"Проверь тесты"}'));
  const delVc = new VoiceChat(delState, neverTimeout, silentLogger);
  await delVc.respond('Проверь тесты');
  await new Promise((r) => setImmediate(r));
  assert.equal(delState.chatDiag.kind, 'delegate');
  assert.equal(delState.delegated[0].text, 'Проверь тесты');

  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  let n = 0;
  const raceState = makeChatState(() => {
    n += 1;
    if (n === 1) {
      return (async function* () {
        await gate;
        yield { type: 'text-delta', text: '{"action":"answer","text":"Старый"}' };
      })();
    }
    return makeStream('{"action":"answer","text":"Новый"}');
  });
  const raceVc = new VoiceChat(raceState, neverTimeout, silentLogger);
  const p1 = raceVc.respond('Один');
  const p2 = raceVc.respond('Два');
  assert.equal((await p2).ok, true);
  releaseFirst();
  assert.equal((await p1).stale, true);
  assert.equal(raceState.pushes.length, 1);
  assert.equal(raceState.pushes[0].text, 'Новый');

  const failState = makeChatState(() => { throw new Error('boom'); });
  const failVc = new VoiceChat(failState, neverTimeout, silentLogger);
  const failRes = await failVc.respond('Ты тут?');
  assert.equal(failRes.ok, false);
  assert.equal(failRes.code, 'model_error');
  assert.equal(failState.chatProgress, null);
  assert.match(failState.pushes[0].text, /не смогла ответить/i);

  let releaseCancel;
  const cancelGate = new Promise((r) => { releaseCancel = r; });
  const cancelState = makeChatState(() => (async function* () {
    await cancelGate;
    yield { type: 'text-delta', text: '{"action":"answer","text":"Нет"}' };
  })());
  const cancelVc = new VoiceChat(cancelState, neverTimeout, silentLogger);
  const pending = cancelVc.respond('Отмени');
  cancelVc.cancel('interrupt');
  releaseCancel();
  assert.equal((await pending).stale, true);
  assert.equal(cancelState.pushes.length, 0);
});

test('VoiceChat loads bound session history on resume-and-confirm questions', async () => {
  const state = makeChatState(() => makeStream('{"action":"answer","text":"Остановились на тестах. Продолжить?"}'));
  state.boundSessionId = 'sess-history';
  state.svc.sessionQuery = {
    async readSession(sid) {
      assert.equal(sid, 'sess-history');
      return {
        events: [
          { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Проверь тесты' }] } },
          { type: 'assistant/message', data: { message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Запускаю проверку' }] } } },
        ],
      };
    },
  };
  const vc = new VoiceChat(state, neverTimeout, silentLogger);
  await vc.respond('На чём мы остановились?');
  assert.match(state.llmCalls[0].system, /Предыдущая переписка и задачи в текущем чате/);
  assert.match(state.llmCalls[0].system, /Проверь тесты/);

  await vc.respond('Выполни такую же задачу, как в прошлый раз');
  assert.match(state.llmCalls[1].system, /НЕ переспрашивай/);
  assert.match(state.llmCalls[1].system, /Проверь тесты/);
});

test('ThreadManager prefers titled live thread and claims DSH v4 user/message shape', () => {
  const state = { svc: { agents: { get: (id) => (id !== 'offline' ? {} : null) } }, replyWatch: new Map() };
  const tm = new ThreadManager(state, neverTimeout);
  tm.registry.set('blank-new', { title: '', status: 'idle', lastActivity: 300, watching: true });
  tm.registry.set('real-chat', { title: 'Work', status: 'idle', lastActivity: 200, watching: true });
  assert.equal(tm.current().id, 'real-chat');

  tm.armReply('real-chat', 'vmsg-1');
  tm.touchReply('real-chat', { type: 'user/message', data: { id: 'vmsg-1', role: 'user', source: { kind: 'plugin:voice' } } });
  assert.equal(state.replyWatch.get('real-chat').claimed, true);
  tm.touchReply('real-chat', { type: 'assistant/message', data: { step: 2, message: { content: [{ type: 'text', text: 'Готово!' }] } } });
  assert.deepEqual(state.replyWatch.get('real-chat').texts, ['Готово!']);
});

test('parseCallMarkdown round-trips formatted summaries with sessionId and entries', () => {
  const record = {
    id: 'call-1000-abcde',
    startedAt: Date.parse('2026-12-25T03:00:00.000Z'),
    endedAt: Date.parse('2026-12-25T03:02:00.000Z'),
    reason: 'goodbye',
    sessionId: 'sess-42',
    summary: 'Проверили архитектуру.',
    entries: [
      { ts: Date.parse('2026-12-25T03:00:10.000Z'), role: 'user', kind: 'voice', text: 'Привет' },
      { ts: Date.parse('2026-12-25T03:00:15.000Z'), role: 'assistant', kind: 'voice', text: 'Привет! Слушаю.' },
    ],
  };
  const parsed = parseCallMarkdown(formatCallMarkdown(record), 'call.md', '/tmp/call.md');
  assert.equal(parsed.id, record.id);
  assert.equal(parsed.status, 'ready');
  assert.equal(parsed.sessionId, 'sess-42');
  assert.equal(parsed.count, 2);
  assert.equal(parsed.summary, 'Проверили архитектуру.');
  assert.equal(parsed.entries[1].role, 'assistant');
});

test('fetchCartesiaVoices follows pagination without language filter and caches', async () => {
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    assert.ok(!url.includes('language='));
    const body = url.includes('starting_after=c2')
      ? { data: [{ id: 'v2', name: 'Daniel', language: 'en', gender: 'masculine' }], has_more: false }
      : { data: [{ id: 'v1', name: 'Natalia', language: 'ru', gender: 'feminine' }], has_more: true, next_page: 'c2' };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const state = { voiceCatalog: null, svc: {} };
  const first = await fetchCartesiaVoices(state, false, { apiKey: 'test', fetchFn: fakeFetch });
  assert.equal(first.cached, false);
  assert.equal(first.voices.length, 2);
  assert.equal(calls.length, 2);
  const second = await fetchCartesiaVoices(state, false, { apiKey: 'test', fetchFn: fakeFetch });
  assert.equal(second.cached, true);
  assert.equal(calls.length, 2);
});

test('settings persist atomically, migrate retired sonic-2, and merge overrides', () => {
  const prev = process.env.DSH_VOICE_LIVE_SETTINGS_PATH;
  const tmpFile = path.join(os.tmpdir(), 'dvl-settings-unit-' + process.pid + '-' + Date.now() + '.json');
  process.env.DSH_VOICE_LIVE_SETTINGS_PATH = tmpFile;
  try {
    const state = { svc: {}, voiceOverrides: { ttsModel: 'cartesia:sonic-2', language: 'en', ttsGenderFilter: 'female' } };
    assert.equal(readVoice(state).ttsModel, 'cartesia:sonic-3.6');
    assert.equal(savePersistedVoiceSettings(state, silentLogger), true);
    const loaded = loadPersistedVoiceSettings(silentLogger);
    assert.equal(loaded.ttsModel, 'cartesia:sonic-3.6');
    assert.equal(loaded.language, 'en');
    assert.equal(loaded.ttsGenderFilter, 'female');
  } finally {
    if (prev === undefined) delete process.env.DSH_VOICE_LIVE_SETTINGS_PATH;
    else process.env.DSH_VOICE_LIVE_SETTINGS_PATH = prev;
    try { fs.unlinkSync(tmpFile); } catch (_) {}
  }
});

test('detectLocalSttStatus probes python asynchronously and caches result', async () => {
  let calls = 0;
  const fakeExec = (_py, _args, _opts, cb) => {
    calls += 1;
    setImmediate(() => cb(null, '{"fw": true, "cuda": true}\n'));
  };
  const state = { sttStatusCache: null };
  const py = process.execPath;
  const rejected = await detectLocalSttStatus(state, false, { candidates: ['python'], execFile: fakeExec });
  assert.equal(rejected.pythonFound, false);
  assert.equal(calls, 0);
  const first = await detectLocalSttStatus(state, true, { candidates: [py], execFile: fakeExec });
  assert.equal(first.fasterWhisperInstalled, true);
  assert.equal(first.cudaAvailable, true);
  assert.equal(calls, 1);
  const second = await detectLocalSttStatus(state, false, { candidates: [py], execFile: fakeExec });
  assert.equal(second.python, py);
  assert.equal(calls, 1);
});

test('wrapWsTextFrame emits valid RFC6455 64-bit length headers for payloads >= 64 KiB', () => {
  const bigLen = 233840;
  const bigPayload = new Uint8Array(bigLen);
  bigPayload[0] = 0x7b;
  const frame = wrapWsTextFrame(bigPayload);
  assert.equal(frame.length, 10 + bigLen);
  assert.equal(frame[0], 0x81);
  assert.equal(frame[1], 127);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  assert.equal(view.getUint32(2, false), 0);
  assert.equal(view.getUint32(6, false), bigLen);
});

test('voice.chat.send validates active call, cancels speech, records typed entry, and routes message', async () => {
  const routed = [];
  let canceled = 0;
  const fsm = new Fsm();
  fsm.transition('ready', 'test');
  fsm.transition('speaking', 'test');
  const state = {
    liveMode: false,
    pendingGoodbye: false,
    lastPartial: 'черновик',
    lastError: 'старая ошибка',
    boundSessionId: 'sess-9',
    conversationId: 'sess-9',
    conn: { closed: false },
    fsm,
    captions: new Captions(),
    queue: { cancelAll() { canceled += 1; } },
    router: { route(text) { routed.push(text); return Promise.resolve({ ok: true }); } },
    svc: {},
    callSession: null,
  };
  const handlers = createRpcHandlers(state, {}, '', silentLogger);

  assert.equal(handlers['voice.chat.send']({ text: '   ' }).error.code, 'bad_args');
  assert.equal(handlers['voice.chat.send']({ text: 'Привет' }).error.code, 'no_call');

  state.liveMode = true;
  const res = handlers['voice.chat.send']({ text: '  Тихое   сообщение  ' });
  await new Promise((r) => setImmediate(r));

  assert.equal(res.ok, true);
  assert.equal(canceled, 1);
  assert.equal(state.lastPartial, '');
  assert.equal(state.lastError, '');
  assert.equal(state.fsm.phase, 'thinking');
  assert.deepEqual(routed, ['Тихое сообщение']);
  assert.equal(state.callSession.entries.length, 1);
  assert.equal(state.callSession.entries[0].kind, 'typed');
  assert.equal(state.callSession.entries[0].text, 'Тихое сообщение');
  assert.equal(state.captions.recent(1)[0].text, 'Тихое сообщение');

  // voice.listen.start is rejected while working model is paused.
  state.pendingTurns = { hasActivePause: () => true, checkModelSwitch: () => false };
  state.voiceOverrides = { enabled: true };
  assert.equal(handlers['voice.listen.start']({ mode: 'live' }).error.code, 'model_paused');

  // voice.agent.cancel clears pending retries, stale progress, and queued chatter while keeping thread interrupt targeted.
  let pendingCleared = '';
  let interruptedId = '';
  state.pendingTurns = { clear(r) { pendingCleared = r; }, hasActivePause: () => false, checkModelSwitch: () => false };
  state.chatProgress = { text: 'old' };
  state.agentProgress = { sessionId: 'sess-target', busy: true, text: 'running' };
  state.threads = { interrupt: async (id) => { interruptedId = id; return { ok: true, id }; } };
  const cancelRes = await handlers['voice.agent.cancel']({});
  assert.equal(cancelRes.ok, true);
  assert.equal(pendingCleared, 'agent-cancel');
  assert.equal(interruptedId, 'sess-target');
  assert.equal(state.chatProgress, null);
  assert.equal(state.agentProgress, null);
  assert.equal(canceled, 2);
});

test('voice.config.set skips helper restart when switching vadEngine on cloud Gemini Live', async () => {
  const prevSettingsPath = process.env.DSH_VOICE_LIVE_SETTINGS_PATH;
  const tmpFile = path.join(os.tmpdir(), 'dvl-vad-restart-' + process.pid + '-' + Date.now() + '.json');
  process.env.DSH_VOICE_LIVE_SETTINGS_PATH = tmpFile;
  let closed = 0;
  try {
    const state = {
      liveMode: true,
      lastError: '',
      helper: { alive: true, starting: false, ready: true, gen: 1, handle: { terminate() { closed += 1; } } },
      conn: { closed: false, end() { closed += 1; } },
      svc: {},
      voiceOverrides: { enabled: true, sttModel: 'gemini-transcribe-live-1', vadEngine: 'energy' },
      settingsRegistered: false,
      captions: new Captions(),
      queue: { pending: [], active: null, cancelAll() {} },
    };
    const handlers = createRpcHandlers(state, { timeout: () => Promise.resolve() }, '', silentLogger);
    const cloudRes = await handlers['voice.config.set']({ patch: { vadEngine: 'off' } });
    assert.equal(cloudRes.ok, true);
    assert.equal(cloudRes.restarted, false);
    assert.equal(cloudRes.config.vadEngine, 'off');
    assert.equal(closed, 0, 'must not drop cloud Gemini Live call on vadEngine switch');

    state.voiceOverrides.sttModel = 'faster-whisper:large-v3';
    state.helper.alive = false;
    state.helper.starting = false;
    const localRes = await handlers['voice.config.set']({ patch: { vadEngine: 'silero' } });
    assert.equal(localRes.ok, true);
    assert.equal(localRes.restarted, true, 'must restart local Whisper worker on vadEngine switch');
    assert.equal(localRes.config.vadEngine, 'silero');
  } finally {
    if (prevSettingsPath === undefined) delete process.env.DSH_VOICE_LIVE_SETTINGS_PATH;
    else process.env.DSH_VOICE_LIVE_SETTINGS_PATH = prevSettingsPath;
    try { fs.unlinkSync(tmpFile); } catch (_) {}
  }
});

test('PendingTurns classifies limits, preserves queued speech, handles daily quota without auto-switching', async () => {
  assert.equal(classifyModelPause('model_error', { status: 429, message: 'RESOURCE_EXHAUSTED retry in 12s' }).kind, 'rate_limit');
  assert.equal(parseRetryAfterMs({ headers: { 'retry-after': '22' } }, ''), 22000);
  assert.equal(classifyModelPause('model_error', { message: 'Daily limit exceeded per day' }).kind, 'quota_daily');
  assert.equal(classifyModelPause('timeout', null).kind, 'timeout');
  assert.equal(classifyModelPause('model_error', { status: 401, message: 'invalid api key' }), null);
  assert.equal(classifyModelPause('invalid_reply', null), null);

  const spoken = [];
  const routed = [];
  const state = {
    liveMode: true,
    voice: { language: 'ru', ttsGenderFilter: 'female' },
    captions: new Captions(),
    queue: { push(text) { spoken.push(text); return true; } },
    fsm: new Fsm(silentLogger),
    router: { route(text) { routed.push(text); return Promise.resolve({ ok: true }); } },
  };
  state.fsm.transition('ready', 'test');
  const pending = new PendingTurns(state, neverTimeout, silentLogger);

  const snap = pending.schedulePause('Длинный вопрос про проект', { kind: 'rate_limit', retryAfterMs: 18000, detail: '429' }, { source: 'voice' });
  assert.equal(snap.status, 'reconnecting');
  assert.ok(snap.graceUntil >= Date.now() + 4000, 'default silent reconnect grace is ~5s');
  assert.equal(snap.count, 1);
  assert.equal(pending.hasActivePause(), true);
  assert.equal(spoken.length, 0, 'stays silent during 5s reconnect grace window');

  const escalatedSnap = pending._escalateFromGrace();
  assert.equal(escalatedSnap.status, 'waiting');
  assert.equal(spoken.length, 1);
  assert.match(spoken[0], /сохранен|записал/i);

  const queued = pending.enqueue('И ещё уточнение', { source: 'voice' });
  assert.equal(queued.count, 2);
  assert.equal(spoken.length, 2);

  await pending.retryNow();
  assert.deepEqual(routed, ['Длинный вопрос про проект\nИ ещё уточнение']);
  assert.equal(pending.snapshot().status, 'retrying');

  pending.markDelivered();
  assert.equal(pending.snapshot(), null);

  const daily = pending.schedulePause('Новый вопрос', { kind: 'quota_daily', retryAfterMs: null, detail: 'daily' }, { source: 'voice' });
  assert.equal(daily.status, 'exhausted');
  assert.equal(daily.retryAt, 0);
  const taken = pending.takeText();
  assert.equal(taken, 'Новый вопрос');
  assert.equal(pending.snapshot(), null);

  // Passive waiting: after 3 quick retries, stays on same model and keeps checking silently.
  const passiveSpoken = [];
  const passiveState = {
    liveMode: true,
    voice: { language: 'ru', ttsGenderFilter: 'female' },
    captions: new Captions(),
    queue: { push(text) { passiveSpoken.push(text); return true; } },
    fsm: new Fsm(silentLogger),
    router: { route() { return Promise.resolve({ ok: true }); } },
  };
  const passive = new PendingTurns(passiveState, neverTimeout, silentLogger);
  passive.schedulePause('Жду бесплатную модель', { kind: 'rate_limit', retryAfterMs: 15000, detail: '429' }, { source: 'voice', graceMs: 0 });
  passive.schedulePause('Жду бесплатную модель', { kind: 'rate_limit', retryAfterMs: 30000, detail: '429' }, { source: 'voice', graceMs: 0 });
  passive.schedulePause('Жду бесплатную модель', { kind: 'rate_limit', retryAfterMs: 60000, detail: '429' }, { source: 'voice', graceMs: 0 });
  const passiveSnap = passive.schedulePause('Жду бесплатную модель', { kind: 'rate_limit', retryAfterMs: null, detail: '429' }, { source: 'voice', graceMs: 0 });
  assert.equal(passiveSnap.status, 'waiting_passive');
  assert.ok(passiveSnap.retryAt > Date.now());
  assert.equal(passiveSnap.text, 'Жду бесплатную модель');
  assert.equal(passiveSpoken.length, 1, 'announces only once per pause cycle — never nags on retries');
  assert.match(passiveSpoken[0], /не принимаю голосовые команды/i);
  assert.match(passiveSpoken[0], /другую модель/i);
  assert.match(passiveSpoken[0], /в фоне/i);
  passive.clear('test-end');

  // model_error also locks listening, warns that voice commands are paused, and waits silently.
  const errSpoken = [];
  const errTunnel = [];
  let activeModel = { provider: 'openrouter', model: 'nemotron-free' };
  let probedOnSwitch = 0;
  const errState = {
    liveMode: true,
    listening: true,
    lastPartial: 'обрывок',
    conn: { closed: false },
    tunnel: { sendJson: (obj) => errTunnel.push(obj) },
    svc: { agentDefaultModel: { currentSelection: () => activeModel } },
    voiceChat: { respond: () => { probedOnSwitch += 1; return Promise.resolve({ ok: true }); } },
    voice: { language: 'ru', ttsGenderFilter: 'female' },
    captions: new Captions(),
    queue: { push(text) { errSpoken.push(text); return true; } },
    fsm: new Fsm(silentLogger),
    router: { route() { return Promise.resolve({ ok: true }); } },
  };
  errState.fsm.transition('ready', 'test');
  errState.fsm.transition('listening', 'test');
  const errPending = new PendingTurns(errState, neverTimeout, silentLogger);
  const errGraceSnap = errPending.schedulePause('Запрос к Nemotron', { kind: 'model_error', retryAfterMs: 30000, detail: 'invalid_reply' }, { source: 'voice' });
  assert.equal(errGraceSnap.status, 'reconnecting');
  assert.equal(errState.listening, false, 'stops listening when working model is unavailable');
  assert.equal(errState.lastPartial, '', 'clears partial transcript on pause');
  assert.equal(errState.fsm.phase, 'ready', 'leaves listening phase while paused');
  assert.deepEqual(errTunnel, [{ type: 'listen.stop' }]);
  assert.equal(errSpoken.length, 0, 'does not speak long alert during 5s reconnect grace');
  const errSnap = errPending._escalateFromGrace();
  assert.equal(errSnap.status, 'waiting');
  assert.ok(errSnap.retryAt > Date.now());
  assert.match(errSpoken[0], /не принимаю голосовые команды/i);
  assert.match(errSpoken[0], /другую модель внизу чата/i);
  assert.equal(errSpoken.length, 1);
  const probeSnap = errPending.schedulePause('Запрос к Nemotron', { kind: 'model_error', retryAfterMs: 60000, detail: 'invalid_reply' }, { source: 'probe', silent: true });
  assert.equal(errSpoken.length, 1, 'silent background probe never repeats the voice alert');
  assert.equal(probeSnap.failedProbes, 1, 'tracks failed silent probe count for UI indicator');
  errPending.schedulePause('Запрос к Nemotron', { kind: 'model_unavailable', retryAfterMs: null, detail: 'model_unavailable' }, { source: 'probe', silent: true });
  assert.equal(errSpoken.length, 1, 'even hardStop from a silent probe never repeats the voice alert');

  // Switching the chat model immediately triggers a silent probe on the new model.
  activeModel = { provider: 'anthropic', model: 'claude-sonnet' };
  assert.equal(errPending.checkModelSwitch(), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(probedOnSwitch, 1);
  errPending.clear('test-end');
});

test('VoiceChat pauses via pendingTurns on 429 error instead of dropping the message', async () => {
  const failingStream = () => (async function* () {
    throw Object.assign(new Error('429 RESOURCE_EXHAUSTED: retry in 20s'), { status: 429 });
  })();
  const spoken = [];
  const state = makeChatState(failingStream);
  state.liveMode = true;
  state.conn = { closed: false };
  state.voice = { language: 'ru', ttsGenderFilter: 'female' };
  state.queue = { push(text) { spoken.push(text); return true; }, pump() {} };
  state.pendingTurns = new PendingTurns(state, neverTimeout, silentLogger);
  state.fsm = new Fsm(silentLogger);
  state.fsm.transition('ready', 'test');
  state.fsm.transition('listening', 'test');
  state.fsm.transition('thinking', 'test');
  const chat = new VoiceChat(state, neverTimeout, silentLogger);

  const res = await chat.respond('Большое наговорённое сообщение');
  assert.equal(res.paused, true);
  assert.equal(res.pauseKind, 'rate_limit');
  assert.equal(state.fsm.phase, 'ready', 'voice input stays locked instead of returning to listening');
  assert.equal(state.pendingTurns.snapshot().text, 'Большое наговорённое сообщение');
  assert.equal(state.pendingTurns.snapshot().status, 'reconnecting');
  assert.equal(spoken.length, 0, 'silent during 5s reconnect grace window');
  state.pendingTurns._escalateFromGrace();
  assert.equal(spoken.length, 1);
  assert.match(spoken[0], /сохранен/i);
  assert.doesNotMatch(spoken[0], /попробуй ещё раз/i);
  state.pendingTurns.clear('test-end');
});

test('collectStream surfaces error and finish-error chunks instead of returning empty text', async () => {
  const errChunkStream = (async function* () {
    yield { type: 'error', error: { status: 429, message: 'Rate limit exceeded, retry after 15s' } };
  })();
  await assert.rejects(() => collectStream(errChunkStream), (err) => err && err.status === 429 && /429|Rate limit/i.test(err.message));

  const finishErrStream = (async function* () {
    yield { type: 'finish', reason: { kind: 'error', error: { message: 'RESOURCE_EXHAUSTED quota' } } };
  })();
  await assert.rejects(() => collectStream(finishErrStream), /RESOURCE_EXHAUSTED/);
});

test('VoiceChat does not reset pendingTurns or re-announce when a silent probe returns invalid_reply', async () => {
  const emptyStream = () => (async function* () {
    yield { type: 'text-delta', text: '   ' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
  const spoken = [];
  const state = makeChatState(emptyStream);
  state.liveMode = true;
  state.voice = { language: 'ru', ttsGenderFilter: 'female' };
  state.queue = { push(text) { spoken.push(text); return true; }, pump() {} };
  state.pendingTurns = new PendingTurns(state, neverTimeout, silentLogger);
  state.fsm = new Fsm(silentLogger);
  state.fsm.transition('ready', 'test');
  state.fsm.transition('listening', 'test');
  state.fsm.transition('thinking', 'test');
  const chat = new VoiceChat(state, neverTimeout, silentLogger);

  const first = await chat.respond('Тестовый вопрос');
  assert.equal(first.paused, true);
  assert.equal(state.pendingTurns.snapshot().status, 'reconnecting');
  assert.equal(spoken.length, 0, 'silent during reconnect grace window');
  state.pendingTurns._escalateFromGrace();
  assert.equal(spoken.length, 1, 'announces once after reconnect grace expires');

  const second = await chat.respond('Тестовый вопрос', { silent: true });
  assert.equal(second.paused, true);
  assert.equal(spoken.length, 1, 'silent probe with invalid_reply must NOT reset announcedCycle or speak again');
  assert.equal(state.pendingTurns.snapshot().failedProbes, 1);
  assert.equal(state.pendingTurns.snapshot().attempts, 2);
  state.pendingTurns.clear('test-end');
});

test('PendingTurns recovers silently inside reconnect grace timer and speaks once if grace expires', async () => {
  const spoken = [];
  const state = {
    liveMode: true,
    voice: { language: 'ru', ttsGenderFilter: 'female' },
    captions: new Captions(),
    queue: { push(text) { spoken.push(text); return true; } },
    fsm: new Fsm(silentLogger),
    router: { route() { return Promise.resolve({ ok: true }); } },
  };
  state.fsm.transition('ready', 'test');
  const pending = new PendingTurns(state, neverTimeout, silentLogger);

  const grace = pending.schedulePause('Краткий сбой', { kind: 'timeout', retryAfterMs: null, detail: 'timeout' }, { source: 'voice', graceMs: 60 });
  assert.equal(grace.status, 'reconnecting');
  assert.equal(spoken.length, 0);

  // If the model recovers before grace expires, zero alert is ever spoken.
  pending.markDelivered();
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(spoken.length, 0);
  assert.equal(pending.snapshot(), null);

  // If the model stays unavailable until grace expires, escalate and announce once.
  pending.schedulePause('Длинный сбой', { kind: 'model_error', retryAfterMs: null, detail: '503' }, { source: 'voice', graceMs: 60 });
  assert.equal(spoken.length, 0);
  await new Promise((r) => setTimeout(r, 95));
  assert.equal(pending.snapshot().status, 'waiting');
  assert.equal(spoken.length, 1);
  assert.match(spoken[0], /недоступна/i);
  pending.clear('test-end');
});

test('SpeakQueue defers task summaries while user is speaking and adds a breathing gap after dialog', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sent = [];
  const state = {
    voice: { enabled: true, language: 'ru' },
    muted: false,
    conn: { closed: false },
    helper: { ready: true },
    listening: true,
    liveMode: true,
    lastPartial: 'Подожди, я ещё договариваю',
    voiceChat: { pending: null },
    fsm: new Fsm(silentLogger),
    captions: new Captions(),
    tunnel: { sendJson: (obj) => sent.push(obj) },
  };
  state.fsm.transition('ready', 'open');
  state.fsm.transition('listening', 'start');
  const q = new SpeakQueue(state, { taskGapMs: 80 });

  assert.equal(q.push('Сборка завершилась.', 1, { source: 'task', taskId: 't1' }), true);
  assert.equal(sent.length, 0, 'task must wait while user is speaking');

  state.lastPartial = '';
  assert.equal(q.push('Отвечаю коротко.', 0, { source: 'chat' }), true);
  assert.equal(sent.length, 1);
  q.finish(sent[0].id);
  assert.equal(sent.length, 1, 'task must observe breathing gap right after chat ends');

  t.mock.timers.tick(79);
  assert.equal(sent.length, 1, 'task must remain deferred until breathing gap elapses');
  t.mock.timers.tick(1);
  assert.equal(sent.length, 2, 'deferred task plays after breathing gap');
  assert.match(sent[1].text, /Кстати, задача уже выполнена/);
  q.cancelAll();
});

test('SpeakQueue plays task reply right after delegation ack without misleading taskLeadIn', () => {
  const sent = [];
  const state = {
    voice: { enabled: true, language: 'ru' },
    muted: false,
    conn: { closed: false },
    helper: { ready: true },
    listening: true,
    liveMode: true,
    lastPartial: '',
    voiceChat: { pending: null },
    fsm: new Fsm(silentLogger),
    captions: new Captions(),
    tunnel: { sendJson: (obj) => sent.push(obj) },
  };
  state.fsm.transition('ready', 'open');
  state.fsm.transition('listening', 'start');
  const q = new SpeakQueue(state, { taskGapMs: 80 });

  assert.equal(q.push('Хорошо, сейчас запущу задачу.', 0, { source: 'ack' }), true);
  assert.equal(q.push('Сигналы проверены.', 1, { source: 'task', taskId: 't2' }), true);
  assert.equal(sent.length, 1);

  q.finish(sent[0].id);
  assert.equal(sent.length, 2, 'task reply plays immediately after ack finishes');
  assert.doesNotMatch(sent[1].text, /Кстати, задача уже выполнена/);
  assert.equal(sent[1].text, 'Сигналы проверены.');
  q.cancelAll();
});

test('VoiceChat includes live agentProgress and handles interrupt action cleanly on Russian', async () => {
  let interrupted = null;
  let cancelOpts = null;
  const state = makeChatState(() => makeStream('{"action":"interrupt","ack":"Хорошо, останавливаю текущую задачу."}'));
  state.liveMode = true;
  state.conn = { closed: false };
  state.voice = { language: 'ru', ttsGenderFilter: 'female' };
  state.boundSessionId = 'sess-live';
  state.replyWatch = new Map();
  state.agentProgress = { sessionId: 'sess-live', step: 4, tool: 'read_file', text: 'Вызываю инструмент: read_file', busy: true, updatedAt: Date.now() };
  state.fsm = new Fsm(silentLogger);
  state.fsm.transition('ready', 'test');
  state.fsm.transition('listening', 'test');
  state.fsm.transition('thinking', 'test');
  state.svc.agents = {
    get: (id) => (id === 'sess-live' ? { cancel: (_reason, opts) => { interrupted = id; cancelOpts = opts; } } : null),
  };
  state.threads = new ThreadManager(state, neverTimeout);
  state.threads.registry.set('sess-live', { title: 'Основная задача', status: 'running', lastActivity: Date.now(), watching: true });

  const vc = new VoiceChat(state, neverTimeout, silentLogger);
  const sys = vc.buildSystem(false);
  assert.match(sys, /Текущее состояние выполнения задачи/);
  assert.match(sys, /read_file/);
  assert.match(sys, /шаг 4/);

  const statusText = state.threads.statusSummary();
  assert.match(statusText, /read_file/);

  const res = await vc.respond('Всё, останови это');
  await new Promise((r) => setImmediate(r));
  assert.equal(res.action, 'interrupt');
  assert.equal(interrupted, 'sess-live');
  assert.deepEqual(cancelOpts, { keepInbox: false });
  assert.equal(state.pushes.length, 1, 'no double-speak on interrupt');
  assert.match(state.pushes[0].text, /останавливаю/i);

  // Direct ThreadManager.interrupt speaks Russian and clears thinking.
  state.pushes.length = 0;
  state.fsm.transition('thinking', 'test-2');
  await state.threads.interrupt('sess-live');
  assert.equal(state.fsm.phase, 'listening');
  assert.match(state.pushes[0].text, /Останавливаю текущую задачу/);
});

test('finalizeCallSession materializes blank sessions with turn 1 and title, leaves active chats untouched', async () => {
  const prevCallsDir = process.env.DSH_VOICE_LIVE_CALLS_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dvl-blank-call-'));
  process.env.DSH_VOICE_LIVE_CALLS_DIR = tmpDir;
  try {
    assert.equal(buildVoiceSessionTitle({ entries: [] }), 'Голосовой звонок');
    assert.equal(buildVoiceSessionTitle({ entries: [{ role: 'user', text: 'Привет, проверим связь' }] }), 'Голосовой звонок · Привет, проверим связь');
    assert.match(
      buildVoiceSessionTitle({ entries: [{ role: 'user', text: 'Очень длинная первая реплика пользователя для проверки аккуратной обрезки заголовка чата' }] }),
      /^Голосовой звонок · .+…$/
    );

    const blankAppends = [];
    const renamed = [];
    const blankSession = {
      id: 'sess-blank',
      events: [],
      append(type, data) { blankAppends.push({ type, data }); },
    };
    assert.equal(isSessionBlank({ svc: {} }, {}, blankSession), true);
    assert.equal(isSessionBlank({ svc: {} }, {}, { events: [{ type: 'turn/start', data: { turn: 1 } }] }), false);
    assert.equal(isSessionBlank({ svc: {} }, {}, { id: 'opaque' }), false);

    const blankState = {
      svc: {
        sessions: { get: (id) => (id === 'sess-blank' ? blankSession : null) },
        sessionQuery: { getListMetadata: (s) => ({ blank: s.id === 'sess-blank', lastPromptAt: null }) },
        sessionTitle: { get: () => undefined, rename: (_s, title) => renamed.push(title) },
      },
      captions: new Captions(),
      callSummaries: [],
      lastCallSummary: null,
      boundSessionId: 'sess-blank',
      conversationId: 'sess-blank',
      callSession: {
        id: 'call-blank-1',
        startedAt: Date.now() - 5000,
        endedAt: 0,
        sessionId: 'sess-blank',
        entries: [
          { ts: Date.now() - 4000, role: 'user', kind: 'voice', text: 'Расскажи короткую историю' },
          { ts: Date.now() - 2000, role: 'assistant', kind: 'voice', text: 'Жил-был мастер.' },
        ],
      },
    };
    finalizeCallSession(blankState, neverTimeout, 'stop', silentLogger);
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(
      blankAppends.map((e) => e.type),
      ['turn/start', 'command/run', 'turn/end', 'command/done'],
      'blank session receives turn/start(1), command/run, turn/end(1), and command/done'
    );
    assert.deepEqual(blankAppends[0].data, { turn: 1 });
    assert.equal(blankAppends[1].data.name, 'voice-call');
    assert.deepEqual(blankAppends[2].data, { turn: 1, reason: { kind: 'completed' } });
    assert.equal(blankAppends[3].data.commandId, 'vcall-call-blank-1');
    assert.deepEqual(renamed, ['Голосовой звонок · Расскажи короткую историю']);

    // Already-active session must NOT get extra turn/start, turn/end, or rename.
    const activeAppends = [];
    const activeRenamed = [];
    const activeSession = {
      id: 'sess-active',
      append(type, data) { activeAppends.push({ type, data }); },
    };
    const activeState = {
      svc: {
        sessions: { get: () => activeSession },
        sessionQuery: { getListMetadata: () => ({ blank: false, lastPromptAt: Date.now() }) },
        sessionTitle: { get: () => ({ title: 'Существующий чат' }), rename: (_s, title) => activeRenamed.push(title) },
      },
      captions: new Captions(),
      callSummaries: [],
      lastCallSummary: null,
      boundSessionId: 'sess-active',
      conversationId: 'sess-active',
      callSession: {
        id: 'call-active-1',
        startedAt: Date.now() - 3000,
        endedAt: 0,
        sessionId: 'sess-active',
        entries: [{ ts: Date.now() - 1000, role: 'user', kind: 'voice', text: 'Ещё вопрос' }],
      },
    };
    finalizeCallSession(activeState, neverTimeout, 'stop', silentLogger);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(activeAppends.map((e) => e.type), ['command/run', 'command/done']);
    assert.deepEqual(activeRenamed, []);

    // Explicit empty sessionId in voice.listen.start clears stale boundSessionId.
    const listenState = {
      liveMode: false,
      listening: false,
      lastPartial: '',
      lastError: '',
      boundSessionId: 'sess-old',
      conversationId: 'sess-old',
      conn: { closed: false },
      voiceOverrides: { enabled: true },
      fsm: new Fsm(silentLogger),
      tunnel: { sendJson() {} },
      svc: {},
      captions: new Captions(),
      callSession: null,
    };
    listenState.fsm.transition('ready', 'test');
    const handlers = createRpcHandlers(listenState, neverTimeout, '', silentLogger);
    handlers['voice.listen.start']({ mode: 'live', sessionId: '' });
    assert.equal(listenState.boundSessionId, null);
    assert.equal(listenState.conversationId, null);
  } finally {
    if (prevCallsDir === undefined) delete process.env.DSH_VOICE_LIVE_CALLS_DIR;
    else process.env.DSH_VOICE_LIVE_CALLS_DIR = prevCallsDir;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

test('IdleWatchdog warns at idle threshold even while muted, falls back without models, and pins idle disconnect in chat', async () => {
  const prevCallsDir = process.env.DSH_VOICE_LIVE_CALLS_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dvl-idle-test-'));
  process.env.DSH_VOICE_LIVE_CALLS_DIR = tmpDir;
  try {
    let now = 1000000;
    const browserEvents = [];
    const sessionAppends = [];
    const queuedSpeech = [];
    const session = {
      id: 'sess-idle',
      events: [{ type: 'turn/start', data: { turn: 1 } }],
      append(type, data) { sessionAppends.push({ type, data }); },
    };
    const socket = {
      write(bytes) {
        const buf = Buffer.from(bytes);
        const len = buf[1] & 0x7f;
        const json = buf.slice(len === 126 ? 4 : (len === 127 ? 10 : 2)).toString('utf8');
        try { browserEvents.push(JSON.parse(json)); } catch (_) {}
      },
    };
    const state = {
      liveMode: true,
      listening: false, // muted
      lastPartial: '',
      lastError: '',
      lastIdleNotice: '',
      idleWarning: null,
      boundSessionId: 'sess-idle',
      conversationId: 'sess-idle',
      voice: { enabled: true, language: 'ru', fastChat: true },
      conn: { closed: false, socket },
      tunnel: { sendJson() {} },
      fsm: new Fsm(silentLogger),
      captions: new Captions(),
      queue: {
        pending: [],
        active: null,
        push(text) { queuedSpeech.push(text); return false; }, // simulate TTS failure/mute
        cancelAll() {},
      },
      voiceChat: {
        async idleCheckIn(fallback) { return fallback; },
        cancel() {},
      },
      pendingTurns: {
        hasActivePause: () => true, // simulate all working models down
        clear() {},
      },
      svc: {
        sessions: { get: (id) => (id === 'sess-idle' ? session : null) },
      },
      callSession: {
        id: 'call-idle-1',
        startedAt: now,
        endedAt: 0,
        sessionId: 'sess-idle',
        entries: [],
      },
      callSummaries: [],
      lastCallSummary: null,
    };
    state.fsm.transition('ready', 'muted');

    const wd = new IdleWatchdog(state, neverTimeout, silentLogger, {
      warnMs: 5000,
      dropMs: 2000,
      nowFn: () => now,
      setIntervalFn: () => 1,
      clearIntervalFn: () => {},
    });
    wd.start();

    // Before threshold: nothing happens.
    now += 4000;
    wd.tick();
    assert.equal(browserEvents.length, 0);
    assert.equal(state.liveMode, true);

    // At 5s (5m equivalent): warning triggers even while listening=false and models are paused.
    now += 1500;
    wd.tick();
    await new Promise((r) => setImmediate(r));
    assert.equal(browserEvents.length, 1);
    assert.equal(browserEvents[0].type, 'call.idle.warning');
    assert.match(browserEvents[0].text, /Вы ещё здесь/);
    assert.equal(queuedSpeech.length, 1);
    assert.equal(state.callSession.entries.length, 1);
    assert.equal(state.callSession.entries[0].kind, 'idle-warn');

    // Real activity cancels the pending disconnect countdown.
    now += 1000;
    wd.touchActivity();
    assert.equal(state.idleWarning, null);
    now += 1500;
    wd.tick();
    assert.equal(state.liveMode, true);

    // Let warning + drop run to completion with zero user turns.
    now += 5000;
    wd.tick();
    await new Promise((r) => setImmediate(r));
    assert.equal(browserEvents.filter((e) => e.type === 'call.idle.warning').length, 2);
    now += 2100;
    wd.tick();

    assert.equal(state.liveMode, false);
    const ended = browserEvents.find((e) => e.type === 'call.ended');
    assert.ok(ended);
    assert.equal(ended.reason, 'idle');
    assert.match(ended.message, /отсутствия активности/i);
    assert.equal(state.lastCallSummary.reason, 'idle');
    assert.equal(state.lastCallSummary.status, 'ready');
    assert.match(state.lastCallSummary.summary, /отсутствия активности/i);

    const runEv = sessionAppends.find((e) => e.type === 'command/run' && e.data.name === 'voice-call');
    const doneEv = sessionAppends.find((e) => e.type === 'command/done' && runEv && e.data.commandId === runEv.data.commandId);
    assert.ok(runEv, 'idle call card pinned in chat even with zero user messages');
    assert.ok(doneEv, 'command/done written immediately without waiting for dead LLM');
    assert.equal(JSON.parse(runEv.data.args).reason, 'idle');
    assert.match(doneEv.data.text, /отсутствия активности/i);
  } finally {
    if (prevCallsDir === undefined) delete process.env.DSH_VOICE_LIVE_CALLS_DIR;
    else process.env.DSH_VOICE_LIVE_CALLS_DIR = prevCallsDir;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

test('IdleWatchdog uses VoiceChat.idleCheckIn when available and ignores non-speech STT noise', async () => {
  let checkIns = 0;
  let touches = 0;
  const events = [];
  const state = {
    liveMode: true,
    listening: true,
    lastPartial: '',
    lastError: '',
    lastIdleNotice: '',
    idleWarning: null,
    voice: { enabled: true, language: 'ru', fastChat: true },
    conn: {
      closed: false,
      socket: {
        write(bytes) {
          const buf = Buffer.from(bytes);
          const len = buf[1] & 0x7f;
          try { events.push(JSON.parse(buf.slice(len === 126 ? 4 : 2).toString('utf8'))); } catch (_) {}
        },
      },
    },
    fsm: new Fsm(silentLogger),
    captions: new Captions(),
    queue: { push: () => true },
    router: { route: () => Promise.resolve({ ok: true }) },
    voiceChat: {
      async idleCheckIn() { checkIns += 1; return 'Ты ещё тут? Через пару минут завершу звонок.'; },
      cancel() {},
    },
    idleWatchdog: { touchActivity() { touches += 1; } },
  };
  state.fsm.transition('ready', 'test');
  state.fsm.transition('listening', 'test');

  const enc = new TextEncoder();
  peekWsFrame(state, neverTimeout, enc.encode(JSON.stringify({ type: 'stt.partial', text: '   ' })), silentLogger);
  peekWsFrame(state, neverTimeout, enc.encode(JSON.stringify({ type: 'stt.partial', text: '[кашель]' })), silentLogger);
  peekWsFrame(state, neverTimeout, enc.encode(JSON.stringify({ type: 'stt.committed', text: 'апчхи!' })), silentLogger);
  assert.equal(touches, 0, 'empty/noise/sneeze must not reset idle timer');

  peekWsFrame(state, neverTimeout, enc.encode(JSON.stringify({ type: 'stt.partial', text: 'Привет' })), silentLogger);
  peekWsFrame(state, neverTimeout, enc.encode(JSON.stringify({ type: 'stt.committed', text: 'Привет' })), silentLogger);
  assert.equal(touches, 2, 'real speech resets idle timer');

  const routed = [];
  const timers = [];
  const fakeCtx = {
    timeout(ms) {
      return new Promise((resolve) => { timers.push({ ms, resolve }); });
    },
  };
  const { cancelPendingUtterance, extendPendingUtterance } = require('../packages/orchestrator/src/transport/helper-process.js');
  const bufState = Object.assign({}, state, {
    pendingUtterance: null,
    router: { route: (t) => { routed.push(t); return Promise.resolve({ ok: true }); } },
  });
  peekWsFrame(bufState, fakeCtx, enc.encode(JSON.stringify({ type: 'stt.committed', text: 'Первая часть' })), silentLogger);
  assert.equal(routed.length, 0, 'first fragment waits for pause window');
  assert.equal(bufState.lastPartial, 'Первая часть');
  peekWsFrame(bufState, fakeCtx, enc.encode(JSON.stringify({ type: 'stt.partial', text: 'вторая' })), silentLogger);
  assert.equal(bufState.lastPartial, 'Первая часть вторая');
  peekWsFrame(bufState, fakeCtx, enc.encode(JSON.stringify({ type: 'stt.committed', text: 'вторая часть.' })), silentLogger);
  assert.equal(routed.length, 0, 'second fragment resets pause window');
  // Firing older timers must do nothing
  timers[0].resolve();
  timers[1].resolve();
  await Promise.resolve();
  assert.equal(routed.length, 0);
  // Active mic voice prevents premature flush even if timer fires
  extendPendingUtterance(bufState, fakeCtx, silentLogger);
  timers[2].resolve();
  await Promise.resolve();
  assert.equal(routed.length, 0, 'timer extended when mic hears speech');
  // Once silence has lasted past quiet window, latest timer flushes combined utterance once
  bufState.pendingUtterance.lastSpeechAt = Date.now() - 4000;
  timers[timers.length - 1].resolve();
  await Promise.resolve();
  assert.deepEqual(routed, ['Первая часть вторая часть.']);
  // If user keeps speaking while fast-chat is still thinking, cancel premature turn and merge
  let canceledReason = '';
  bufState.voiceChat = Object.assign({}, bufState.voiceChat, {
    pending: { text: 'Начало задачи' },
    cancel(r) { canceledReason = r; this.pending = null; },
  });
  peekWsFrame(bufState, fakeCtx, enc.encode(JSON.stringify({ type: 'stt.committed', text: 'и её конец.' })), silentLogger);
  assert.equal(canceledReason, 'user-continued');
  bufState.pendingUtterance.lastSpeechAt = Date.now() - 4000;
  timers[timers.length - 1].resolve();
  await Promise.resolve();
  assert.deepEqual(routed, ['Первая часть вторая часть.', 'Начало задачи и её конец.']);
  // Cancel clears buffered fragments cleanly
  peekWsFrame(bufState, fakeCtx, enc.encode(JSON.stringify({ type: 'stt.committed', text: 'Лишнее' })), silentLogger);
  cancelPendingUtterance(bufState);
  timers[timers.length - 1].resolve();
  await Promise.resolve();
  assert.deepEqual(routed, ['Первая часть вторая часть.', 'Начало задачи и её конец.']);

  let now = 500000;
  const wd = new IdleWatchdog(state, neverTimeout, silentLogger, {
    warnMs: 1000,
    dropMs: 1000,
    nowFn: () => now,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  wd.start();
  now += 1000;
  await wd._triggerWarning(now);
  assert.equal(checkIns, 1);
  const warnEv = events.find((e) => e.type === 'call.idle.warning');
  assert.ok(warnEv, 'expected call.idle.warning event');
  assert.equal(warnEv.text, 'Ты ещё тут? Через пару минут завершу звонок.');
  assert.ok(events.some((e) => e.type === 'turn.sending' && e.text === 'Первая часть вторая часть.'), 'expected turn.sending event on flush');
  wd.stop();
});

test('PendingTurns preserves agent progress on rate limit and resumes same thread after model switch', async () => {
  const { PendingTurns, buildAgentResumePrompt } = require('../packages/orchestrator/src/core/pending-turns.js');
  const sent = [];
  let activeModel = { provider: 'mock', model: 'model-a' };
  const state = {
    liveMode: true,
    voice: { language: 'ru', ttsGenderFilter: 'female' },
    svc: { agentDefaultModel: { currentSelection: () => activeModel } },
    fsm: new Fsm(silentLogger),
    captions: new Captions(),
    queue: { push: () => true },
    threads: {
      message: (id, text) => { sent.push({ id, text }); return Promise.resolve({ ok: true, id }); },
    },
    agentProgress: { sessionId: 'sess-9', step: 7, tool: 'edit_file', text: 'Вызываю инструмент: edit_file', busy: true },
  };
  state.fsm.transition('ready', 'test');
  state.fsm.transition('thinking', 'test');
  const pt = new PendingTurns(state, { timeout: () => new Promise(() => {}) }, silentLogger);
  state.pendingTurns = pt;

  pt.schedulePause('Почини баг в модуле', { kind: 'quota_daily', detail: '429 daily limit' }, {
    source: 'agent',
    agentContext: { sessionId: 'sess-9', step: 7, tool: 'edit_file', progressText: 'Вызываю инструмент: edit_file', originalText: 'Почини баг в модуле' },
  });
  releaseThinking(state, 'sess-9', 'agent-error');
  assert.ok(state.agentProgress, 'agentProgress must be preserved while paused');
  assert.equal(state.agentProgress.paused, true);
  assert.equal(state.agentProgress.step, 7);
  assert.equal(state.agentProgress.tool, 'edit_file');

  // Switch model at bottom of chat -> resumes exact same thread with continuation prompt
  activeModel = { provider: 'mock', model: 'model-b' };
  const switched = pt.checkModelSwitch();
  assert.equal(switched, true);
  await Promise.resolve();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 'sess-9');
  assert.match(sent[0].text, /шаг 7/);
  assert.match(sent[0].text, /edit_file/);
  assert.match(sent[0].text, /Почини баг в модуле/);
  assert.match(buildAgentResumePrompt({ text: 'Fix', agentContext: { step: 2, tool: 'read' } }, 'en'), /step 2, tool read/);
});

test('VoiceChat action goodbye triggers beginGoodbye with spoken farewell', async () => {
  const goodbyes = [];
  const state = makeChatState(() => makeStream('{"action":"goodbye","text":"До связи, хорошего дня!"}'));
  state.liveMode = true;
  state.voice = { enabled: true, fastChat: true, language: 'ru' };
  state.beginGoodbye = (text) => { goodbyes.push(text); return true; };
  const vc = new VoiceChat(state, neverTimeout, silentLogger);
  const res = await vc.respond('Ладно, пойду пообедаю, попозже поговорим');
  assert.equal(res.ok, true);
  assert.equal(res.action, 'goodbye');
  assert.deepEqual(goodbyes, ['До связи, хорошего дня!']);
});
