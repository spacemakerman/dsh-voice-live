'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');

const root = path.resolve(__dirname, '..');
const hostSource = fs.readFileSync(path.join(root, 'packages/orchestrator/host.js'), 'utf8');

function makeTunnelRecord(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const out = Buffer.alloc(9 + body.length);
  out.writeUInt32BE(0x0D510001, 0);
  out.writeUInt8(1, 4);
  out.writeUInt32BE(body.length, 5);
  body.copy(out, 9);
  return out;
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
  const logs = [];
  const fakeConsole = { log: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) };
  const plugin = new Function('console', '__dirname', hostSource)(fakeConsole, path.join(root, 'packages/orchestrator'));

  const stdin = new FakeStdin();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  stderr.setEncoding = () => {};
  let spawned = null;
  const subprocess = {
    spawn(spec) {
      spawned = spec;
      return {
        pid: 4242,
        stdin,
        stdout,
        stderr,
        done: new Promise(() => {}),
        terminate() {},
      };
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
  const agent = {
    id: 'sess-1', status: 'idle',
    send(message, target, wake) { sentToAgent.push({ message, target, wake }); },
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
    sessions: undefined, subagents: undefined, agentPresets: undefined, sandboxPolicy: undefined,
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
  await waitFor(() => spawned, 'helper spawn');
  stdout.emit('data', Buffer.from(JSON.stringify({ type: 'ready', proto: 1 }) + '\n'));

  const server = http.createServer((req, res) => {
    if (rpcRoute.handler) return rpcRoute.handler(req, res);
    res.statusCode = 404; res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;

  async function rpc(method, args) {
    const response = await fetch(base + '/__dsh-voice/rpc/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify(args === undefined ? {} : args),
    });
    const text = await response.text();
    try { return JSON.parse(text); } catch (e) { return { status: response.status, raw: text }; }
  }

  const handshake = await rpc('voice.handshake');
  assert.equal(handshake.ok, true);
  const socket = new FakeSocket();
  upgradeHandler({
    url: '/__dsh-voice/ws?t=' + handshake.token,
    method: 'GET', httpVersion: '1.1',
    rawHeaders: ['Host', '127.0.0.1', 'Upgrade', 'websocket'],
    headers: { host: '127.0.0.1' },
  }, socket, Buffer.alloc(0));
  const listen = await rpc('voice.listen.start', { mode: 'live', commit: 'vad', sessionId: 'sess-1' });
  assert.equal(listen.ok, true);

  function say(text) { stdout.emit('data', makeTunnelRecord({ type: 'stt.committed', text })); }
  async function waitForJson(predicate, label) {
    return waitFor(() => stdin.jsonMessages.find(predicate), label);
  }

  return { base, rpc, say, stdin, socket, sentToAgent, llmCalls, waitForJson, server, logs,
    async close() { for (const d of disposers) { try { d(); } catch (e) {} } await new Promise((resolve) => server.close(resolve)); } };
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
