'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const root = path.resolve(__dirname, '..');
const hostSource = fs.readFileSync(path.join(root, 'packages/orchestrator/host.js'), 'utf8');
const realFetch = globalThis.fetch.bind(globalThis);

function makeTunnelRecord(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const out = Buffer.alloc(9 + body.length);
  out.writeUInt32BE(0x0D510001, 0);
  out.writeUInt8(1, 4);
  out.writeUInt32BE(body.length, 5);
  body.copy(out, 9);
  return out;
}

function textRecord(payload) {
  return Buffer.from(JSON.stringify(payload) + '\n', 'utf8');
}

class FakeSocket extends EventEmitter {
  constructor() { super(); this.written = []; }
  write(chunk) { this.written.push(Buffer.from(chunk)); return true; }
  end() {}
  destroy() {}
}

class FakeStdin extends EventEmitter {
  constructor() { super(); this.chunks = []; this.jsonMessages = []; this.pending = Buffer.alloc(0); }
  write(chunk) {
    const b = Buffer.from(chunk);
    this.chunks.push(b);
    this.pending = Buffer.concat([this.pending, b]);
    this._parse();
    return true;
  }
  _parse() {
    for (;;) {
      if (this.pending.length === 0) return;
      if (this.pending[0] === 0x7B) {
        const nl = this.pending.indexOf(0x0A);
        if (nl < 0) return;
        const line = this.pending.slice(0, nl).toString('utf8');
        this.pending = this.pending.slice(nl + 1);
        try { this.jsonMessages.push(JSON.parse(line)); } catch (e) {}
        continue;
      }
      if (this.pending.length < 9) return;
      if (this.pending.readUInt32BE(0) !== 0x0D510001) { this.pending = this.pending.slice(1); continue; }
      const len = this.pending.readUInt32BE(5);
      if (this.pending.length < 9 + len) return;
      const payload = this.pending.slice(9, 9 + len);
      this.pending = this.pending.slice(9 + len);
      try { this.jsonMessages.push(JSON.parse(payload.toString('utf8'))); } catch (e) {}
    }
  }
}

async function waitFor(fn, label, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for ' + label);
}

async function createHarness(replies) {
  // Never let a test write the real ~/.dsh/voice-mode-settings.json. Unless a
  // test explicitly supplies a path (the persistence/relaunch test does), give
  // every harness its own throwaway settings file.
  const explicitSettingsPath = process.env.DSH_VOICE_SETTINGS_PATH;
  const ownedSettingsPath = explicitSettingsPath === undefined
    ? path.join(os.tmpdir(), 'dsh-voice-settings-harness-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json')
    : null;
  if (ownedSettingsPath) process.env.DSH_VOICE_SETTINGS_PATH = ownedSettingsPath;
  const explicitCallsDir = process.env.DSH_VOICE_CALLS_DIR;
  const ownedCallsDir = explicitCallsDir === undefined
    ? path.join(os.tmpdir(), 'dsh-voice-calls-harness-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2))
    : null;
  if (ownedCallsDir) process.env.DSH_VOICE_CALLS_DIR = ownedCallsDir;
  const logs = [];
  const fakeConsole = { log: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) };
  const plugin = new Function('console', '__dirname', 'require', hostSource)(fakeConsole, path.join(root, 'packages/orchestrator'), require);

  const helpers = [];
  const subprocess = {
    spawn(spec) {
      const stdin = new FakeStdin();
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      stderr.setEncoding = () => {};
      let resolveDone;
      let rejectDone;
      const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
      const helper = {
        spec, stdin, stdout, stderr, done, resolveDone, rejectDone,
        terminated: false, terminateCalls: 0, pid: 5200 + helpers.length,
      };
      helper.handle = {
        pid: helper.pid, stdin, stdout, stderr, done,
        terminate() { helper.terminated = true; helper.terminateCalls += 1; },
      };
      helpers.push(helper);
      return helper.handle;
    },
  };

  const rpcRoute = { handler: null };
  let upgradeHandler = null;
  const webServer = {
    register(route) { rpcRoute.handler = route.handler; return () => {}; },
    registerUpgrade(route) { upgradeHandler = route.handler; return () => {}; },
  };

  const llmCalls = [];
  const llm = {
    stream(options) {
      llmCalls.push(options);
      const reply = replies.shift();
      if (typeof reply === 'function') return reply(options);
      return (async function* () {
        yield { type: 'text-delta', text: reply };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };

  const sentToAgent = [];
  const sessionEvents = [];
  const agent = {
    id: 'sess-1', status: 'idle',
    send(message, target, wake) { sentToAgent.push({ message, target, wake }); },
  };
  const mockSession = {
    id: 'sess-1',
    append(type, data) { sessionEvents.push({ type, data }); },
  };
  const sessionQuery = {
    async listSessions() { return [{ header: { id: 'sess-1', createdAt: Date.now(), cwd: 'D:\\Dev\\DeepSeekHarness', agentPreset: 'standard' } }]; },
    async readTitleSnapshots(ids) { return ids.map((sessionId) => ({ sessionId, status: 'fulfilled', value: { title: { title: 'Integration chat' } } })); },
  };
  const services = {
    subprocess,
    webServer,
    credentials: { async resolve(ref) { return ref === 'GOOGLE_API_KEY' ? { value: 'test-key' } : undefined; } },
    llm,
    agents: { get(id) { return id === 'sess-1' ? agent : undefined; }, list() { return [agent]; } },
    agentDefaultModel: { currentSelection() { return { provider: 'mock', model: 'mock-fast' }; } },
    sessionQuery,
    settings: undefined, commands: undefined, tools: undefined, agentLoop: undefined,
    sessions: { get(id) { return id === 'sess-1' ? mockSession : undefined; } },
    subagents: undefined, agentPresets: undefined, sandboxPolicy: undefined,
  };

  const events = new Map();
  const disposers = [];
  const ctx = {
    get(name) { return services[name]; },
    on(name, fn) { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); },
    timeout() { return new Promise(() => {}); },
  };

  plugin.apply(ctx);
  await waitFor(() => helpers.length >= 1, 'helper spawn');
  helpers[0].stdout.emit('data', textRecord({ type: 'ready', proto: 1 }));

  const server = http.createServer((req, res) => {
    if (rpcRoute.handler) return rpcRoute.handler(req, res);
    res.statusCode = 404; res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;

  async function rpc(method, args) {
    const response = await realFetch(base + '/__dsh-voice/rpc/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify(args === undefined ? {} : args),
    });
    const text = await response.text();
    try { return JSON.parse(text); } catch (e) { return { status: response.status, raw: text }; }
  }

  async function attachSocket() {
    const handshake = await rpc('voice.handshake');
    assert.equal(handshake.ok, true);
    const socket = new FakeSocket();
    upgradeHandler({
      url: '/__dsh-voice/ws?t=' + handshake.token,
      method: 'GET', httpVersion: '1.1',
      rawHeaders: ['Host', '127.0.0.1', 'Upgrade', 'websocket'],
      headers: { host: '127.0.0.1' },
    }, socket, Buffer.alloc(0));
    return socket;
  }

  const socket = await attachSocket();
  const listen = await rpc('voice.listen.start', { mode: 'live', commit: 'vad', sessionId: 'sess-1' });
  assert.equal(listen.ok, true);

  function latest() { return helpers[helpers.length - 1]; }
  function say(text) { latest().stdout.emit('data', makeTunnelRecord({ type: 'stt.committed', text })); }
  function ready(helper) { helper.stdout.emit('data', textRecord({ type: 'ready', proto: 1 })); }
  async function waitForJson(predicate, label) {
    return waitFor(() => latest().stdin.jsonMessages.find(predicate), label);
  }

  return {
    base, rpc, say, helpers, socket, sentToAgent, sessionEvents, llmCalls, waitForJson, ready, attachSocket, server, logs,
    async close() {
      for (const d of disposers) { try { d(); } catch (e) {} }
      await new Promise((resolve) => server.close(resolve));
      if (ownedSettingsPath) {
        if (explicitSettingsPath === undefined) delete process.env.DSH_VOICE_SETTINGS_PATH;
        else process.env.DSH_VOICE_SETTINGS_PATH = explicitSettingsPath;
        try { fs.unlinkSync(ownedSettingsPath); } catch (e) {}
      }
      if (ownedCallsDir) {
        if (explicitCallsDir === undefined) delete process.env.DSH_VOICE_CALLS_DIR;
        else process.env.DSH_VOICE_CALLS_DIR = explicitCallsDir;
        try { fs.rmSync(ownedCallsDir, { recursive: true, force: true }); } catch (e) {}
      }
    },
  };
}

test('live stt.committed goes through the fast model, not the working agent, and reaches tts.speak', async () => {
  const h = await createHarness(['{"action":"answer","text":"Привет! Это быстрый ответ."}']);
  try {
    h.say('Привет, как дела?');
    const ttsSpeak = await h.waitForJson((m) => m.type === 'tts.speak', 'tts.speak');
    assert.equal(ttsSpeak.text, 'Привет! Это быстрый ответ.');
    assert.equal(ttsSpeak.priority, 0);
    assert.equal(h.sentToAgent.length, 0, 'conversational turn must not reach the working agent');
    assert.equal(h.llmCalls.length, 1);
    assert.equal(h.llmCalls[0].purpose, 'voice-chat');
    assert.equal(h.llmCalls[0].provider, 'mock');
    assert.equal(h.llmCalls[0].model, 'mock-fast');
    assert.equal(h.llmCalls[0].reasoningEffort, 'low');
    assert.ok(!('tools' in h.llmCalls[0]), 'fast voice call must not expose tools');
    const state = await h.rpc('voice.state.get');
    assert.equal(state.state.chat.kind, 'answer');
    assert.equal(state.state.chatProgress, null);
    assert.equal(state.state.router.source, 'voice-chat');
    assert.equal(state.state.phase, 'speaking');
    assert.ok(h.socket.written.length > 0, 'helper output is relayed to the browser socket');
  } finally { await h.close(); }
});

test('explicit work request is acknowledged immediately and delegated to the agent path', async () => {
  const h = await createHarness(['{"action":"delegate","ack":"Хорошо, передаю задачу рабочему агенту.","task":"Создай отчёт о тестах"}']);
  try {
    h.say('Создай отчёт о тестах');
    const ttsSpeak = await h.waitForJson((m) => m.type === 'tts.speak', 'delegate ack tts.speak');
    assert.equal(ttsSpeak.text, 'Хорошо, передаю задачу рабочему агенту.');
    await waitFor(() => h.sentToAgent.length === 1, 'agent.send');
    assert.equal(h.sentToAgent[0].message.content[0].text, 'Создай отчёт о тестах');
    assert.equal(h.sentToAgent[0].target, 'next-step');
    assert.equal(h.sentToAgent[0].wake, true);
    assert.match(h.sentToAgent[0].message.id, /^vmsg-/);
    assert.equal(h.sentToAgent[0].message.source.kind, 'plugin:voice');
    const state = await h.rpc('voice.state.get');
    assert.equal(state.state.chat.kind, 'delegate');
    assert.equal(state.state.chatProgress, null);
  } finally { await h.close(); }
});

test('fast-lane model error still produces a tts.speak fallback and never strands thinking', async () => {
  const h = await createHarness([() => { throw new Error('model broke'); }]);
  try {
    h.say('Ты на связи?');
    const ttsSpeak = await h.waitForJson((m) => m.type === 'tts.speak', 'fallback tts.speak');
    assert.match(ttsSpeak.text, /не получилось быстро ответить/i);
    const state = await h.rpc('voice.state.get');
    assert.equal(state.state.chat.kind, 'error');
    assert.equal(state.state.chatProgress, null);
    assert.equal(state.state.phase, 'speaking');
    assert.equal(h.sentToAgent.length, 0);
  } finally { await h.close(); }
});

test('changing the TTS model restarts the helper without stale exit clobbering reconnect state', async () => {
  const h = await createHarness([]);
  try {
    assert.equal(h.helpers.length, 1);
    const first = h.helpers[0];
    assert.equal(first.spec.env.GEMINI_TTS_MODEL, undefined, 'initial helper uses the Gemini default');

    const changed = await h.rpc('voice.config.set', { patch: { ttsModel: 'cartesia:sonic-3.6', voiceName: '7a62541e-5492-410e-95ff-3abd096fce87' } });
    assert.equal(changed.ok, true);
    assert.equal(changed.config.ttsModel, 'cartesia:sonic-3.6');
    assert.equal(changed.config.voiceName, '7a62541e-5492-410e-95ff-3abd096fce87');

    await waitFor(() => h.helpers.length === 2, 'replacement helper spawn');
    assert.equal(first.terminated, true, 'the old helper is terminated');
    assert.ok(first.stdin.jsonMessages.some((m) => m.type === 'stop'), 'old helper receives the stop control before termination');
    const second = h.helpers[1];
    assert.equal(second.spec.env.GEMINI_TTS_MODEL, 'cartesia:sonic-3.6');
    assert.equal(second.spec.env.GEMINI_VOICE_NAME, '7a62541e-5492-410e-95ff-3abd096fce87');

    // Real race: the terminated child's done promise settles after the
    // replacement is already alive/ready. It must not clear the new helper's
    // alive/ready flags (otherwise every reconnect is refused as not ready).
    h.ready(second);
    first.resolveDone({ exitCode: 0, signal: null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    let state = await h.rpc('voice.state.get');
    assert.equal(state.state.helper.running, true);
    assert.equal(state.state.helper.ready, true);
    assert.equal(state.state.phase, 'disconnected');

    // The browser reconnects its WS to the replacement helper and re-arms
    // listening (what the client's auto-resume does).
    const replacementSocket = await h.attachSocket();
    state = await h.rpc('voice.state.get');
    assert.equal(state.state.phase, 'ready');
    assert.equal(state.state.helper.ready, true);
    const resumed = await h.rpc('voice.listen.start', { mode: 'live', commit: 'vad', sessionId: 'sess-1' });
    assert.equal(resumed.ok, true);
    state = await h.rpc('voice.state.get');
    assert.equal(state.state.phase, 'listening');
    assert.ok(second.stdin.jsonMessages.some((m) => m.type === 'listen.start'), 'replacement helper receives listen.start');
    assert.equal(h.helpers.length, 2, 'stale done callback must not trigger an extra helper spawn');
    assert.ok(replacementSocket, 'socket was attached');
  } finally { await h.close(); }
});

test('restarting the helper clears an in-flight speech queue', async () => {
  const h = await createHarness(['{"action":"answer","text":"Длинный ответ который ещё говорит."}']);
  try {
    h.say('Расскажи что-нибудь');
    const ttsSpeak = await h.waitForJson((m) => m.type === 'tts.speak', 'tts.speak');
    assert.ok(ttsSpeak.text.length > 5);
    let diag = await h.rpc('voice.diag.ping');
    assert.equal(diag.queue.active, true);
    await h.rpc('voice.config.set', { patch: { ttsModel: 'cartesia:sonic-3', voiceName: '7a62541e-5492-410e-95ff-3abd096fce87' } });
    await waitFor(() => h.helpers.length === 2, 'replacement helper spawn');
    diag = await h.rpc('voice.diag.ping');
    assert.equal(diag.queue.active, false);
    assert.equal(diag.queue.pending, 0);
    const state = await h.rpc('voice.state.get');
    assert.equal(state.state.phase, 'disconnected');
  } finally { await h.close(); }
});

test('retired Cartesia sonic-2 selection is migrated to the current sonic-3.6 model', async () => {
  const h = await createHarness([]);
  try {
    const changed = await h.rpc('voice.config.set', { patch: { ttsModel: 'cartesia:sonic-2', voiceName: '7a62541e-5492-410e-95ff-3abd096fce87' } });
    assert.equal(changed.ok, true);
    assert.equal(changed.config.ttsModel, 'cartesia:sonic-3.6');
    await waitFor(() => h.helpers.length === 2, 'replacement helper spawn');
    assert.equal(h.helpers[1].spec.env.GEMINI_TTS_MODEL, 'cartesia:sonic-3.6');
  } finally { await h.close(); }
});

test('changing the TTS language restarts the helper and is reported in state', async () => {
  const h = await createHarness([]);
  try {
    let state = await h.rpc('voice.state.get');
    assert.equal(state.state.models.language, 'ru');
    const changed = await h.rpc('voice.config.set', { patch: { language: 'en' } });
    assert.equal(changed.ok, true);
    assert.equal(changed.config.language, 'en');
    await waitFor(() => h.helpers.length === 2, 'replacement helper spawn');
    assert.equal(h.helpers[1].spec.env.GEMINI_TTS_LANGUAGE, 'en');
    state = await h.rpc('voice.state.get');
    assert.equal(state.state.models.language, 'en');
  } finally { await h.close(); }
});

test('Cartesia voice catalog follows pagination and returns every language (no language query)', async () => {
  const previousKey = process.env.CARTESIA_API_KEY;
  const previousFetch = globalThis.fetch;
  const h = await createHarness([]);
  const calls = [];
  try {
    process.env.CARTESIA_API_KEY = 'test-cartesia-key';
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      calls.push({ url: u, headers: init && init.headers });
      if (!u.startsWith('https://api.cartesia.ai/voices?')) throw new Error('unexpected URL ' + u);
      if (u.indexOf('language=') >= 0) throw new Error('voice catalog must not filter by language');
      if (init.headers['X-API-Key'] !== 'test-cartesia-key') throw new Error('missing API key header');
      let body;
      if (u.indexOf('starting_after=') < 0) {
        body = {
          data: [
            { id: 'v-ru', name: 'Natalia', language: 'ru', gender: 'feminine' },
            { id: 'v-en', name: 'Skylar', language: 'en', gender: 'feminine' },
            { id: 'v-en-2', name: 'Daniel', language: 'en', gender: 'masculine' },
          ],
          has_more: true,
          next_page: 'cursor-2',
        };
      } else {
        assert.ok(u.indexOf('starting_after=cursor-2') >= 0);
        body = {
          data: [
            { id: 'v-de', name: 'Anna', language: 'de', gender: 'feminine' },
            { id: 'v-pt', name: 'Camila', gender: 'feminine', accents: [{ locale: 'pt-BR' }] },
          ],
          has_more: false,
          next_page: null,
        };
      }
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    };

    const res = await h.rpc('voice.tts.voices', { provider: 'cartesia', model: 'cartesia:sonic-3.6' });
    assert.equal(res.ok, true);
    assert.equal(res.provider, 'cartesia');
    assert.equal(res.total, 5);
    assert.equal(res.cached, false);
    assert.equal(calls.length, 2, 'both catalog pages are fetched');
    assert.deepEqual(res.voices.map((v) => v.id), ['v-de', 'v-en-2', 'v-en', 'v-pt', 'v-ru']);
    assert.equal(res.voices.find((v) => v.id === 'v-pt').language, 'pt');
    assert.equal(res.voices.find((v) => v.id === 'v-en').gender, 'female');
    assert.equal(res.voices.find((v) => v.id === 'v-en-2').gender, 'male');

    const cached = await h.rpc('voice.tts.voices', { provider: 'cartesia' });
    assert.equal(cached.ok, true);
    assert.equal(cached.cached, true);
    assert.equal(cached.total, 5);
    assert.equal(calls.length, 2, 'voice catalog is cached between RPC calls');
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.CARTESIA_API_KEY;
    else process.env.CARTESIA_API_KEY = previousKey;
    await h.close();
  }
});

test('selected models and filters are persisted and restored into the next host start', async () => {
  const os = require('node:os');
  const tmpFile = path.join(os.tmpdir(), 'dsh-voice-settings-test-' + process.pid + '-' + Date.now() + '.json');
  const previousPath = process.env.DSH_VOICE_SETTINGS_PATH;
  process.env.DSH_VOICE_SETTINGS_PATH = tmpFile;
  let h = null;
  let h2 = null;
  const voiceId = '7a62541e-5492-410e-95ff-3abd096fce87';
  try {
    h = await createHarness([]);
    const changed = await h.rpc('voice.config.set', {
      patch: { ttsModel: 'cartesia:sonic-3.6', voiceName: voiceId, language: 'en', ttsGenderFilter: 'male' },
    });
    assert.equal(changed.ok, true);
    assert.equal(changed.config.ttsModel, 'cartesia:sonic-3.6');
    assert.equal(changed.config.voiceName, voiceId);
    assert.equal(changed.config.language, 'en');
    assert.equal(changed.config.ttsGenderFilter, 'male');
    await waitFor(() => h.helpers.length === 2, 'helper restart after persisted model change');

    assert.equal(fs.existsSync(tmpFile), true, 'settings JSON was written');
    let saved = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
    assert.equal(saved.version, 1);
    assert.equal(saved.settings.ttsModel, 'cartesia:sonic-3.6');
    assert.equal(saved.settings.voiceName, voiceId);
    assert.equal(saved.settings.language, 'en');
    assert.equal(saved.settings.ttsGenderFilter, 'male');

    // A filter-only update is persisted immediately and does not need a
    // helper restart (the filter is a UI choice, not a helper env setting).
    const filtered = await h.rpc('voice.config.set', { patch: { ttsGenderFilter: 'female' } });
    assert.equal(filtered.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.helpers.length, 2, 'gender filter change must not restart the helper');
    saved = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
    assert.equal(saved.settings.ttsGenderFilter, 'female');
    const stateBefore = await h.rpc('voice.state.get');
    assert.equal(stateBefore.state.filters.gender, 'female');

    await h.close();
    h = null;

    // Simulated application relaunch: a fresh host instance reads the file
    // before it spawns the helper and before any UI RPC arrives.
    h2 = await createHarness([]);
    assert.equal(h2.helpers.length, 1);
    const env = h2.helpers[0].spec.env || {};
    assert.equal(env.GEMINI_TTS_MODEL, 'cartesia:sonic-3.6');
    assert.equal(env.GEMINI_VOICE_NAME, voiceId);
    assert.equal(env.GEMINI_TTS_LANGUAGE, 'en');
    const restored = await h2.rpc('voice.state.get');
    assert.equal(restored.state.models.tts, 'cartesia:sonic-3.6');
    assert.equal(restored.state.models.voice, voiceId);
    assert.equal(restored.state.models.language, 'en');
    assert.equal(restored.state.filters.gender, 'female');
    const cfg = await h2.rpc('voice.config.get');
    assert.equal(cfg.config.ttsModel, 'cartesia:sonic-3.6');
    assert.equal(cfg.config.voiceName, voiceId);
    assert.equal(cfg.config.ttsGenderFilter, 'female');
  } finally {
    if (h) await h.close();
    if (h2) await h2.close();
    if (previousPath === undefined) delete process.env.DSH_VOICE_SETTINGS_PATH;
    else process.env.DSH_VOICE_SETTINGS_PATH = previousPath;
    try { fs.unlinkSync(tmpFile); } catch (e) {}
  }
});

test('client reconnection retries when a restarting helper is not ready yet and resumes live audio', () => {
  const client = fs.readFileSync(path.join(root, 'packages/client/lib/client.js'), 'utf8');
  assert.match(client, /function resumeLiveAfterReconnect\(socket\)/);
  assert.match(client, /net\.autoResume = true;\s*\n\s*connectWs\(\);/);
  assert.match(client, /scheduleReconnect\(\);\s*\n\s*\}\s*\n\s*\}\);\s*\n\s*\}, delay\);/);
  assert.match(client, /if \(net\.autoResume\) \{\s*\n\s*net\.autoResume = false;\s*\n\s*if \(store\.get\(\)\.liveActive\) resumeLiveAfterReconnect\(ws\);/);
  assert.match(client, /rpc\('voice\.listen\.start', \{\s*\n\s*mode: 'live',\s*\n\s*commit: 'vad',\s*\n\s*sessionId: store\.get\(\)\.activeSessionId \|\| '',\s*\n\s*\}\)\.then\(function \(res\) \{[\s\S]*?phase: 'listening', partial: '', errorText: ''/);
  assert.match(client, /if \(net\.reconnectPending\) return;/);
  assert.match(client, /if \(net\.ws !== ws\) return;/);
  assert.match(client, /value: 'cartesia:sonic-3\.6'/);
  assert.match(client, /value: 'cartesia:sonic-3\.5'/);
  assert.match(client, /rawCurrentModel === 'cartesia:sonic-2'/);
  const host = fs.readFileSync(path.join(root, 'packages/orchestrator/host.js'), 'utf8');
  assert.match(host, /if \(gen !== state\.helper\.gen\) return;/);
  assert.match(host, /if \(state\.helper\.handle !== handle\) return; \/\/ stale child from a previous restart/);
  assert.match(host, /needsRestart && \(state\.helper\.alive \|\| state\.helper\.starting\)/);
  assert.match(host, /state\.helper\.gen = \(state\.helper\.gen \|\| 0\) \+ 1;/);
});

test('ending a live call saves full markdown transcript and generates summary', async () => {
  const h = await createHarness([
    '{"action":"answer","text":"Привет! Чем помочь?"}',
    'Обсудили погоду и проверили голосовой режим.',
  ]);
  try {
    h.say('Привет!');
    await h.waitForJson((m) => m.type === 'tts.speak', 'assistant reply tts.speak');
    const stopRes = await h.rpc('voice.call.stop');
    assert.equal(stopRes.ok, true);

    const ready = await waitFor(async () => {
      const list = await h.rpc('voice.calls.list');
      if (list && list.ok && list.calls.length && list.calls[0].status === 'ready') return list.calls[0];
      return null;
    }, 'call summary ready');

    assert.equal(ready.count, 2);
    assert.equal(ready.summary, 'Обсудили погоду и проверили голосовой режим.');
    assert.ok(ready.filePath && fs.existsSync(ready.filePath), 'markdown transcript written to disk');
    const md = fs.readFileSync(ready.filePath, 'utf8');
    assert.match(md, /## Суммаризация/);
    assert.match(md, /Обсудили погоду и проверили голосовой режим\./);
    assert.match(md, /## Транскрибация/);
    assert.match(md, /Привет!/);
    assert.match(md, /Привет! Чем помочь\?/);

    const diag = await h.rpc('voice.diag.ping');
    assert.equal(diag.ok, true);
    assert.ok(Array.isArray(diag.activeThreads));
    assert.ok(Array.isArray(diag.recentCaptions));
    assert.equal(diag.lastCallSummary.id, ready.id);

    const dismissed = await h.rpc('voice.calls.dismiss');
    assert.equal(dismissed.ok, true);
    const st = await h.rpc('voice.state.get');
    assert.equal(st.state.lastCallSummary, null);

    // Pinned in the originating session's durable command log.
    const runEv = h.sessionEvents.find((e) => e.type === 'command/run' && e.data.name === 'voice-call');
    const doneEv = h.sessionEvents.find((e) => e.type === 'command/done' && runEv && e.data.commandId === runEv.data.commandId);
    assert.ok(runEv, 'command/run appended to bound session');
    assert.ok(doneEv, 'command/done appended to bound session');
    const markerArgs = JSON.parse(runEv.data.args);
    assert.equal(markerArgs.callId, ready.id);
    assert.equal(markerArgs.sessionId, 'sess-1');
    assert.equal(doneEv.data.kind, 'success');
    assert.equal(doneEv.data.text, 'Обсудили погоду и проверили голосовой режим.');

    // Strictly scoped per sessionId.
    const mine = await h.rpc('voice.calls.list', { sessionId: 'sess-1' });
    assert.equal(mine.calls.length, 1);
    assert.equal(mine.calls[0].id, ready.id);
    const other = await h.rpc('voice.calls.list', { sessionId: 'sess-other' });
    assert.equal(other.calls.length, 0);
  } finally {
    await h.close();
  }
});

test('call summaries reload from disk on a cold host restart and stay scoped to their session', async () => {
  const prevDir = process.env.DSH_VOICE_CALLS_DIR;
  const tmpDir = path.join(os.tmpdir(), 'dsh-voice-calls-persist-' + process.pid + '-' + Date.now());
  fs.mkdirSync(tmpDir, { recursive: true });
  process.env.DSH_VOICE_CALLS_DIR = tmpDir;
  let h1;
  let h2;
  try {
    h1 = await createHarness([
      '{"action":"answer","text":"Да, сохраняю."}',
      'Закрепили сводку за исходным чатом.',
    ]);
    h1.say('Сохрани сводку');
    await h1.waitForJson((m) => m.type === 'tts.speak', 'assistant reply');
    await h1.rpc('voice.call.stop');
    const ready = await waitFor(async () => {
      const list = await h1.rpc('voice.calls.list', { sessionId: 'sess-1' });
      return list.ok && list.calls.length && list.calls[0].status === 'ready' ? list.calls[0] : null;
    }, 'summary persisted');
    await h1.close();
    h1 = null;

    h2 = await createHarness([]);
    const listMine = await h2.rpc('voice.calls.list', { sessionId: 'sess-1' });
    assert.equal(listMine.ok, true);
    assert.equal(listMine.calls.length, 1);
    assert.equal(listMine.calls[0].id, ready.id);
    assert.equal(listMine.calls[0].summary, 'Закрепили сводку за исходным чатом.');

    const listOther = await h2.rpc('voice.calls.list', { sessionId: 'sess-2' });
    assert.equal(listOther.ok, true);
    assert.equal(listOther.calls.length, 0);

    const fetched = await h2.rpc('voice.calls.get', { id: ready.id });
    assert.equal(fetched.ok, true);
    assert.equal(fetched.call.entries.length, 2);
  } finally {
    if (h1) await h1.close();
    if (h2) await h2.close();
    if (prevDir === undefined) delete process.env.DSH_VOICE_CALLS_DIR;
    else process.env.DSH_VOICE_CALLS_DIR = prevDir;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  }
});
