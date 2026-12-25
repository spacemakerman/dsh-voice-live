'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const artifacts = ['packages/orchestrator/host.js', 'packages/orchestrator/plugin.cjs'];

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function chatCore(relativePath) {
  const code = read(relativePath);
  const startMarker = '/* VOICE_CHAT_CORE_START */';
  const endMarker = '/* VOICE_CHAT_CORE_END */';
  const start = code.indexOf(startMarker);
  const end = code.indexOf(endMarker, start);
  assert.notEqual(start, -1, `${relativePath}: missing voice chat core start`);
  assert.notEqual(end, -1, `${relativePath}: missing voice chat core end`);
  return code.slice(start, end + endMarker.length);
}

function loadParser(relativePath) {
  const sandbox = {
    isNonEmptyString(value) { return typeof value === 'string' && value.trim().length > 0; },
  };
  vm.runInNewContext(`${chatCore(relativePath)}\nthis.parse = parseVoiceChatReply; this.system = VOICE_CHAT_SYSTEM;`, sandbox);
  return sandbox;
}

test('host source and shipped wrapper contain identical fast voice-chat core', () => {
  assert.equal(chatCore(artifacts[0]), chatCore(artifacts[1]));
});

for (const artifact of artifacts) {
  test(`${artifact}: parses answer and delegate contracts`, () => {
    const { parse, system } = loadParser(artifact);
    assert.match(system, /голосовой ассистент/i);
    assert.match(system, /action "answer"/);
    assert.match(system, /action "delegate"/);

    assert.deepEqual(JSON.parse(JSON.stringify(parse('{"action":"answer","text":"Привет! Я на связи."}'))), {
      action: 'answer',
      text: 'Привет! Я на связи.',
    });
    assert.deepEqual(JSON.parse(JSON.stringify(parse('```json\n{"action":"answer","text":"Да, конечно."}\n```'))), {
      action: 'answer',
      text: 'Да, конечно.',
    });
    const delegate = JSON.parse(JSON.stringify(parse('{"action":"delegate","ack":"Передаю агенту.","task":"Создай отчёт о тестах"}')));
    assert.equal(delegate.action, 'delegate');
    assert.equal(delegate.task, 'Создай отчёт о тестах');
    assert.equal(delegate.ack, 'Передаю агенту.');
    const defaultAck = JSON.parse(JSON.stringify(parse('{"action":"delegate","task":"Проверь сборку"}')));
    assert.match(defaultAck.ack, /займусь этим/i);
    assert.doesNotMatch(defaultAck.ack, /передаю задачу рабочему агенту/i);
  });

  test(`${artifact}: tolerates plain-text replies and rejects unusable ones`, () => {
    const { parse } = loadParser(artifact);
    assert.deepEqual(JSON.parse(JSON.stringify(parse('Привет! Всё работает.'))), {
      action: 'answer',
      text: 'Привет! Всё работает.',
    });
    assert.equal(parse(''), null);
    assert.equal(parse('{"action":"answer","text":"   "}'), null);
    assert.equal(parse('{"action":"delegate","ack":"ок"}'), null);
    assert.equal(parse('{"action":"unknown","text":"x"}'), null);
  });
}

test('fast voice-chat flow is wired in both host artifacts', () => {
  for (const artifact of artifacts) {
    const code = read(artifact);
    assert.match(code, /var VOICE_CHAT_TIMEOUT_MS = 12000;/);
    assert.match(code, /var VOICE_CHAT_HISTORY_TURNS = 8;/);
    assert.match(code, /function VoiceChat\(state\)/);
    assert.match(code, /VoiceChat\.prototype\.respond = function \(transcript\)/);
    assert.match(code, /purpose: 'voice-chat'/);
    assert.match(code, /reasoningEffort: ROUTER_REASONING_EFFORT/);
    assert.match(code, /messages: \[\{ role: 'user', content: \[\{ type: 'text', text: text \}\] \}\],/);
    assert.match(code, /st\.router\.execute\(task, \{ verb: 'route_current', text: task \}\)/);
    assert.match(code, /st\.captions\.push\('status', 'voice-chat: answer in ' \+ latencyMs \+ 'ms'\)/);
    assert.match(code, /st\.captions\.push\('status', 'voice-chat: delegate in ' \+ latencyMs \+ 'ms'\)/);
    assert.match(code, /if \(st\.liveMode && st\.voiceChat && st\.voice\.fastChat !== false\)/);
    assert.match(code, /state\.voiceChat = new VoiceChat\(state\);/);
    assert.match(code, /chatProgress: state\.chatProgress \|\| null/);
    assert.match(code, /fastChat: true,/);
    assert.doesNotMatch(code, /recordRoute\(st, 'live-direct', 'route_current'/);
  }
  const client = read('packages/client/lib/client.js');
  assert.match(client, /chatProgress: null/);
  assert.match(client, /chatProgress: \(st\.chatProgress && typeof st\.chatProgress === 'object'\) \? st\.chatProgress : null/);
  assert.match(client, /\(s\.chatProgress && s\.chatProgress\.text\)/);
});
