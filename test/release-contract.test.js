'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

test('host source and shipped wrapper preserve initial thread delivery', () => {
  for (const file of ['packages/orchestrator/host.js', 'packages/orchestrator/plugin.cjs']) {
    const code = read(file);
    const createStart = code.indexOf('ThreadManager.prototype.create =');
    const messageStart = code.indexOf('ThreadManager.prototype.message =', createStart);
    assert.notEqual(createStart, -1, `${file}: missing create method`);
    assert.notEqual(messageStart, -1, `${file}: missing message method`);

    const createMethod = code.slice(createStart, messageStart);
    assert.match(createMethod, /var wake = self\.makeUserMessage\(text\);/);
    assert.doesNotMatch(createMethod, /var wake = this\.makeUserMessage\(text\);/);
  }
});

test('HTTP RPC accepts Electron-forwarded loopback requests but still requires same-origin JSON otherwise', () => {
  for (const file of ['packages/orchestrator/host.js', 'packages/orchestrator/plugin.cjs']) {
    const code = read(file);
    assert.match(code, /code: 'origin_denied'/);
    assert.match(code, /code: 'loopback_required'/);
    assert.match(code, /code: 'loopback_host_required'/);
    assert.match(code, /function isLoopbackHost\(value\)/);
    assert.match(code, /var electronForwarded = !origin && !fetchSite;/);
    assert.match(code, /if \(!electronForwarded && \(!origin \|\|/);
    assert.match(code, /fetchSite !== 'same-origin'/);
    assert.match(code, /contentType\.indexOf\('application\/json'\) !== 0/);
  }
});

test('desktop client uses the injected DSH transport host for its voice WebSocket', () => {
  const code = read('packages/client/lib/client.js');
  assert.match(code, /globalThis\.__DSH_TRANSPORT__/);
  assert.match(code, /transport\.streamBaseUrl/);
  assert.match(code, /new WebSocket\(voiceWsUrl\(res\.token\)\)/);
});

test('browser bundle loads and exports the Cordis client face', () => {
  let registration;
  const oldWindow = global.window;
  global.window = { __ModuleLoader__: { load(value) { registration = value; } } };
  try {
    const filename = path.join(root, 'packages/client/lib/client.js');
    delete require.cache[filename];
    require(filename);
    assert.equal(registration.id, 'deepseek-voice-mode');
    const exported = registration.factory((name) => {
      if (name === 'react') return {};
      throw new Error(`unexpected client dependency: ${name}`);
    });
    assert.equal(typeof exported.apply, 'function');
    assert.deepEqual(exported.inject, ['slots', 'timer']);
  } finally {
    global.window = oldWindow;
  }
});

test('TTS playback suppresses microphone input and remains cancellable until playback ends', () => {
  const code = read('packages/client/lib/client.js');
  assert.match(code, /case 'tts\.start':\s*mic\.suppress = true;/);
  assert.match(code, /function finishPlayback\(id\)/);
  assert.match(code, /src\.onended = function \(\) \{[\s\S]*?finishPlayback\(id\);/);
  assert.doesNotMatch(code, /chain\.then\(function \(\) \{\s*delete play\.utts\[id\];/);
  assert.match(code, /if \(!b64 && !done\) return;/);
  assert.doesNotMatch(code, /if \(!b64\) \{ if \(done\) cancelPlayback\(id\); return; \}/);
  assert.match(code, /resetPlayback\(\);/);
  assert.match(code, /if \(play\.utts\[id\] !== u\) return;/);
});

test('helper path is derived from the installed plugin in both host artifacts', () => {
  for (const file of ['packages/orchestrator/host.js', 'packages/orchestrator/plugin.cjs']) {
    const code = read(file);
    assert.match(code, /return __dirname \+ '\/\.\.\/\.\.\/voice-link\/entry\.js';/);
    assert.doesNotMatch(code, /\/Users\/yanki\/Desktop\/personal\/seeker/);
    assert.doesNotMatch(code, /helperPath: \{ type: 'string'/);
  }
});

test('persisted voice-off state prevents helper startup on cold boot', () => {
  for (const file of ['packages/orchestrator/host.js', 'packages/orchestrator/plugin.cjs']) {
    const code = read(file);
    const start = code.indexOf('function startHelper(state)');
    const stop = code.indexOf('function stopHelper(state)', start);
    const startHelper = code.slice(start, stop);
    assert.match(startHelper, /state\.voice = readVoice\(state\);/);
    assert.match(startHelper, /if \(!state\.voice\.enabled\) \{\s*state\.helper\.stopped = true;\s*return;/);

    const register = code.indexOf('registerSettings(state);', code.indexOf('var batchDisposers = []'));
    const initialRead = code.indexOf('state.voice = readVoice(state);', code.indexOf('var batchDisposers = []'));
    assert.ok(register < initialRead, `${file}: settings must register before initial voice read`);
  }
});

test('Gemini provider defaults and credential name are identical in source and shipped wrapper', () => {
  for (const file of ['packages/orchestrator/host.js', 'packages/orchestrator/plugin.cjs']) {
    const code = read(file);
    assert.match(code, /var REF_KEY = 'GEMINI_API_KEY';/);
    assert.match(code, /var REF_KEY_FALLBACK = 'GOOGLE_API_KEY';/);
    assert.match(code, /credentials\.resolve\(REF_KEY_FALLBACK\)/);
    assert.match(code, /voiceName: 'Kore'/);
    assert.match(code, /ttsModel: 'gemini-3\.8-flash-lite-tts'/);
    assert.match(code, /sttModel: 'gemini-transcribe-live-1'/);
    assert.match(code, /helperEnv\.GEMINI_VOICE_NAME/);
    assert.match(code, /helperEnv\.GEMINI_TTS_MODEL/);
    assert.match(code, /helperEnv\.GEMINI_STT_MODEL/);
    assert.doesNotMatch(code, /REF_KEY = 'elevenlabs/);
    assert.match(code, /CARTESIA_API_KEY/);
  }
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.name, 'deepseek-voice-mode');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.exports['.'], './packages/orchestrator/plugin.cjs');
  assert.equal(pkg.exports['./client'], './packages/client/lib/client.js');
});

test('route_current prefers a titled live thread over an untitled resumed shell', () => {
  for (const file of ['packages/orchestrator/host.js', 'packages/orchestrator/plugin.cjs']) {
    const code = read(file);
    const match = code.match(/ThreadManager\.prototype\.current = function \(\) \{([\s\S]*?)\n    \};/);
    assert.ok(match, `${file}: missing ThreadManager.current`);
    const sandbox = { isNonEmptyString: (v) => typeof v === 'string' && v.trim().length > 0 };
    vm.runInNewContext(`this.current = function () {${match[1]}\n};`, sandbox);
    const rows = [
      { id: 'blank-newest', title: '', lastActivity: 300 },
      { id: 'real-chat', title: 'Work', lastActivity: 200 },
    ];
    const live = (id) => id !== 'offline';
    const picked = sandbox.current.call({ rows: () => rows, isLive: live });
    assert.equal(picked.id, 'real-chat');
    const onlyBlank = sandbox.current.call({ rows: () => [rows[0]], isLive: live });
    assert.equal(onlyBlank.id, 'blank-newest', 'untitled live fallback still works');
  }
});

test('Antigravity live UI uses native DSH composer dock, trailing call button, and host live controls', () => {
  const clientCode = read('packages/client/lib/client.js');
  assert.match(clientCode, /slots\.inject\('conversation\.input\.dock'/);
  assert.match(clientCode, /id: 'dsh-voice-dock'/);
  assert.match(clientCode, /slots\.inject\('conversation\.input\.right'/);
  assert.match(clientCode, /id: 'dsh-voice-call'/);
  assert.match(clientCode, /var\(--dsw-specific-menu/);
  assert.match(clientCode, /var\(--dsw-alias-label-primary/);
  assert.match(clientCode, /voice\.listen\.start/);
  assert.match(clientCode, /voice\.call\.stop/);
  assert.match(clientCode, /voice\.session\.bind/);
  assert.match(clientCode, /case 'stt\.error':/);
  assert.match(clientCode, /case 'call\.ended':/);
  assert.match(clientCode, /function SpokenCaption/);
  assert.match(clientCode, /function formatVoiceError/);
  assert.match(clientCode, /voice\.listen\.pause/);
  assert.match(clientCode, /Вы ещё здесь\? Если нет, я отключусь через пару минут\./);
  assert.doesNotMatch(clientCode, /sidebar\.footer\.action/);
  assert.match(clientCode, /createAnalyser\(\)/);

  for (const file of ['packages/orchestrator/host.js', 'packages/orchestrator/plugin.cjs']) {
    const hostCode = read(file);
    assert.match(hostCode, /'voice\.call\.stop':/);
    assert.match(hostCode, /'voice\.listen\.pause':/);
    assert.match(hostCode, /'voice\.agent\.cancel':/);
    assert.match(hostCode, /'voice\.session\.bind':/);
    assert.match(hostCode, /'voice\.error\.clear':/);
    assert.match(hostCode, /function releaseThinking\(/);
    assert.match(hostCode, /ev\.type === 'tool\/call'/);
    assert.match(hostCode, /function isGoodbyePhrase\(transcript\)/);
    assert.match(hostCode, /state\.liveMode = !\(args && args\.mode === 'ptt'\)/);
    assert.match(hostCode, /if \(!st\.liveMode\) st\.queue\.push\('Got it\.', 1\);/);
    assert.match(hostCode, /if \(st\.liveMode && st\.voiceChat && st\.voice\.fastChat !== false\) \{[\s\S]*?recordRoute\(st, 'voice-chat', 'voice_chat'/);
    assert.match(hostCode, /return st\.voiceChat\.respond\(transcript\);/);
    assert.match(hostCode, /purpose: 'voice-chat'/);
  }
});

test('host uses DSH format v4 producer-owned message source and valid RFC6455 64-bit WS frame headers', () => {
  for (const file of ['packages/orchestrator/host.js', 'packages/orchestrator/plugin.cjs']) {
    const code = read(file);
    assert.match(code, /source:\s*\{\s*kind:\s*'plugin:voice'\s*\}/);
    assert.doesNotMatch(code, /source:\s*\{\s*kind:\s*'plugin',\s*plugin:\s*'voice'\s*\}/);

    const match = code.match(/function wrapWsTextFrame\(payload\) \{([\s\S]*?)\n    \}/);
    assert.ok(match, `${file}: missing wrapWsTextFrame`);
    const sandbox = { Uint8Array };
    vm.runInNewContext(`this.wrap = function (payload) {${match[1]}\n};`, sandbox);
    const bigLen = 233840; // typical gemini-3.8-flash-lite-tts WAV base64 size
    const bigPayload = new Uint8Array(bigLen);
    bigPayload[0] = 0x7b;
    const frame = sandbox.wrap(bigPayload);
    assert.equal(frame.length, 10 + bigLen, `${file}: 64-bit frame header must be 10 bytes`);
    assert.equal(frame[0], 0x81);
    assert.equal(frame[1], 127);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    assert.equal(view.getUint32(2, false), 0);
    assert.equal(view.getUint32(6, false), bigLen);
  }
});
