'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Fsm, releaseThinking } = require('../packages/orchestrator/src/core/fsm.js');
const { Captions } = require('../packages/orchestrator/src/core/captions.js');
const { VoiceChat } = require('../packages/orchestrator/src/core/voice-chat.js');
const { ThreadManager } = require('../packages/orchestrator/src/threads/thread-manager.js');
const { formatCallMarkdown, parseCallMarkdown } = require('../packages/orchestrator/src/calls/call-store.js');
const { fetchCartesiaVoices } = require('../packages/orchestrator/src/catalog/cartesia-voices.js');
const { wrapWsTextFrame } = require('../packages/orchestrator/src/tunnel/framing.js');
const { loadPersistedVoiceSettings, savePersistedVoiceSettings, readVoice } = require('../packages/orchestrator/src/config/settings.js');
const { detectLocalSttStatus } = require('../packages/orchestrator/src/stt/local-status.js');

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
  assert.match(failState.pushes[0].text, /не получилось быстро ответить/i);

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
  const first = await detectLocalSttStatus(state, false, { candidates: ['python'], execFile: fakeExec });
  assert.equal(first.fasterWhisperInstalled, true);
  assert.equal(first.cudaAvailable, true);
  assert.equal(calls, 1);
  const second = await detectLocalSttStatus(state, false, { candidates: ['python'], execFile: fakeExec });
  assert.equal(second.python, 'python');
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
