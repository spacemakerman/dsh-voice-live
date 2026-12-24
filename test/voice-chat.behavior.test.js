'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function loadVoiceChat() {
  const code = fs.readFileSync(path.join(root, 'packages/orchestrator/host.js'), 'utf8');
  const coreStart = code.indexOf('/* VOICE_CHAT_CORE_START */');
  const coreEnd = code.indexOf('/* VOICE_CHAT_CORE_END */', coreStart) + '/* VOICE_CHAT_CORE_END */'.length;
  const core = code.slice(coreStart, coreEnd);
  const vcStart = code.indexOf('function VoiceChat(state) {');
  const vcEnd = code.indexOf('function resolveTarget(tm, hint)', vcStart);
  assert.ok(coreStart >= 0 && vcStart > coreEnd && vcEnd > vcStart, 'could not extract VoiceChat section');
  const voiceChat = code.slice(vcStart, vcEnd);
  const sandbox = {
    console: { log() {}, error() {} },
    VOICE_CHAT_TIMEOUT_MS: 12000,
    VOICE_CHAT_OUTPUT_TOKENS: 360,
    VOICE_CHAT_HISTORY_TURNS: 8,
    VOICE_CHAT_MAX_INPUT_CHARS: 4000,
    ROUTER_REASONING_EFFORT: 'low',
    isNonEmptyString: (v) => typeof v === 'string' && v.length > 0,
    currentModel: (svc) => (svc.agentDefaultModel && svc.agentDefaultModel.currentSelection()) || {},
    collectStream: async (stream) => {
      let text = '';
      for await (const chunk of stream) {
        if (chunk && chunk.type === 'text-delta') text += chunk.text;
        if (chunk && chunk.type === 'finish') break;
      }
      return text;
    },
    ctx: { timeout: () => new Promise(() => {}) },
    sanitizeSpeech: (t) => String(t || '').replace(/\s+/g, ' ').trim(),
    releaseThinking: () => {},
  };
  vm.runInNewContext(`${core}\n${voiceChat}\nthis.VoiceChat = VoiceChat;`, sandbox);
  return sandbox.VoiceChat;
}

const VoiceChat = loadVoiceChat();

function makeStream(reply) {
  return (async function* () {
    yield { type: 'text-delta', text: reply };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
}

function makeState(llmStream) {
  const pushes = [];
  const calls = [];
  const state = {
    voice: { enabled: true, fastChat: true },
    svc: {
      llm: { stream: (options) => { calls.push(options); return llmStream(options); } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock-fast' }) },
    },
    queue: { push: (text, priority) => { pushes.push({ text, priority }); return true; } },
    captions: { items: [], push(level, text) { this.items.push({ level, text }); } },
    chatProgress: null,
    chatDiag: null,
    router: {
      execute: async (text, parsed) => { state.delegated.push({ text, parsed }); return { ok: true, id: 'sess-1' }; },
    },
    delegated: [],
  };
  state.pushes = pushes;
  state.llmCalls = calls;
  return state;
}

test('VoiceChat answers through the fast lane and keeps bounded in-memory history', async () => {
  const state = makeState(() => makeStream('{"action":"answer","text":"Привет! Я на связи."}'));
  const vc = new VoiceChat(state);
  const started = Date.now();
  const result = await vc.respond('Привет, как дела?');
  assert.equal(result.ok, true);
  assert.equal(result.action, 'answer');
  assert.ok(Date.now() - started < 1000);
  assert.equal(state.llmCalls.length, 1);
  assert.equal(state.llmCalls[0].purpose, 'voice-chat');
  assert.equal(state.llmCalls[0].provider, 'mock');
  assert.equal(state.llmCalls[0].messages.length, 1);
  assert.equal(state.llmCalls[0].messages[0].role, 'user');
  assert.equal(state.llmCalls[0].messages[0].content[0].text, 'Привет, как дела?');
  assert.equal(state.pushes.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(state.pushes[0])), { text: 'Привет! Я на связи.', priority: 0 });
  assert.equal(state.chatProgress, null);
  assert.equal(state.chatDiag.kind, 'answer');
  assert.equal(state.delegated.length, 0);
  assert.equal(vc.history.length, 2);
  await vc.respond('А что ты умеешь?');
  assert.match(state.llmCalls[1].system, /Недавний разговор для контекста/);
  assert.match(state.llmCalls[1].system, /Пользователь: Привет, как дела\?/);
  assert.match(state.llmCalls[1].system, /Ассистент: Привет! Я на связи\./);
});

test('VoiceChat delegates explicit work with a quick acknowledgment', async () => {
  const state = makeState(() => makeStream('{"action":"delegate","ack":"Хорошо, передаю задачу рабочему агенту.","task":"Создай отчёт о тестах"}'));
  const vc = new VoiceChat(state);
  await Promise.resolve(vc.respond('Создай отчёт о тестах'));
  // the execute promise is dispatched in a microtask; let it run
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.chatDiag.kind, 'delegate');
  assert.equal(state.delegated.length, 1);
  assert.equal(state.delegated[0].text, 'Создай отчёт о тестах');
  assert.equal(state.delegated[0].parsed.verb, 'route_current');
  assert.deepEqual(JSON.parse(JSON.stringify(state.pushes.shift())), { text: 'Хорошо, передаю задачу рабочему агенту.', priority: 0 });
  assert.equal(vc.history.length, 0 + 2);
});

test('a newer voice utterance supersedes an in-flight fast reply', async () => {
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let call = 0;
  const state = makeState((options) => {
    call += 1;
    if (call === 1) {
      return (async function* () {
        await firstGate;
        yield { type: 'text-delta', text: '{"action":"answer","text":"Старый ответ"}' };
      })();
    }
    return makeStream('{"action":"answer","text":"Новый ответ"}');
  });
  const vc = new VoiceChat(state);
  const p1 = vc.respond('Первая реплика');
  const p2 = vc.respond('Вторая реплика');
  const r2 = await p2;
  assert.equal(r2.ok, true);
  assert.equal(state.pushes.length, 1);
  assert.equal(state.pushes[0].text, 'Новый ответ');
  releaseFirst();
  const r1 = await p1;
  assert.equal(r1.stale, true);
  assert.equal(state.pushes.length, 1, 'stale reply must not be queued');
  assert.equal(vc.history.length, 2);
});

test('fast-lane failure still produces an immediate spoken fallback and clears progress', async () => {
  const state = makeState(() => { throw new Error('boom'); });
  const vc = new VoiceChat(state);
  const result = await vc.respond('Ты меня слышишь?');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'model_error');
  assert.equal(state.chatProgress, null);
  assert.equal(state.pushes.length, 1);
  assert.match(state.pushes[0].text, /не получилось быстро ответить/i);
  assert.equal(state.chatDiag.kind, 'error');
  assert.equal(state.chatDiag.reason, 'model_error');
});

test('cancelled generation never speaks or pollutes history', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const state = makeState(() => (async function* () {
    await gate;
    yield { type: 'text-delta', text: '{"action":"answer","text":"Это не должно озвучиться"}' };
  })());
  const vc = new VoiceChat(state);
  const pending = vc.respond('Скажи что-нибудь');
  vc.cancel('user-interrupt');
  release();
  const result = await pending;
  assert.equal(result.stale, true);
  assert.equal(state.pushes.length, 0);
  assert.equal(vc.history.length, 0);
  assert.equal(state.chatProgress, null);
});

test('voice history is trimmed to the configured number of exchanges', async () => {
  const state = makeState(() => makeStream('{"action":"answer","text":"ок"}'));
  const vc = new VoiceChat(state);
  for (let i = 0; i < 12; i++) await vc.respond('реплика ' + i);
  assert.equal(vc.history.length, 16);
  assert.equal(vc.history[0].text, 'реплика 4');
  assert.equal(state.llmCalls[state.llmCalls.length - 1].messages[0].content[0].text, 'реплика 11');
  assert.match(state.llmCalls[state.llmCalls.length - 1].system, /реплика 10/);
  assert.doesNotMatch(state.llmCalls[state.llmCalls.length - 1].system, /реплика 11/);
});
