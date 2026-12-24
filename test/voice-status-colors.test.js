'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const client = fs.readFileSync(path.join(root, 'packages/client/lib/client.js'), 'utf8');
const host = fs.readFileSync(path.join(root, 'packages/orchestrator/host.js'), 'utf8');

function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = client.match(new RegExp(escaped + '\\{[^}]*\\}'));
  assert.ok(match, `missing CSS rule ${selector}`);
  return match[0];
}

test('model switch reconnect uses a neutral switch bar, never the red error style', () => {
  const bar = rule('.dsvm-switch-bar');
  assert.match(bar, /background:var\(--dsw-alias-interactive-bg-hover,/);
  assert.match(bar, /color:var\(--dsw-alias-label-secondary,/);
  assert.doesNotMatch(bar, /danger|error|ef4444|239,\s*68,\s*68|red/i);

  assert.match(client, /switchStatus: ''/);
  assert.match(client, /function switchVoiceConfig\(patch, notice\)/);
  assert.match(client, /markLocal\(\{ errorText: '', switchStatus: notice \|\| 'Переключаю модель…' \}\)/);
  assert.match(client, /switchVoiceConfig\(patch, 'Переключаю модель…'\)/);
  assert.match(client, /s\.switchStatus && !s\.errorText \? el\('div', \{ className: 'dsvm-switch-bar'/);
  assert.match(client, /el\('span', \{ className: 'dsvm-switch-text' \}, s\.switchStatus\)/);

  // While switching, the expected WebSocket drop is not written into errorText.
  assert.match(client, /if \(store\.get\(\)\.switchStatus\) \{\s*\n\s*store\.set\(\{ phase: 'connecting', errorText: '' \}\);\s*\n\s*\} else \{\s*\n\s*store\.set\(\{ phase: 'connecting', errorText: 'Связь прервалась, переподключаюсь…' \}\);/);
  // Successful reconnect clears the neutral status and the transient phase.
  assert.match(client, /markLocal\(\{ phase: 'listening', partial: '', errorText: '', switchStatus: '' \}\);/);
  // A stale lastError from the host must not flash the old red strip during switch.
  assert.match(client, /!cur\.errorText && !cur\.userMuted && !cur\.switchStatus/);
  assert.match(host, /state\.lastError = '';\s*\n\s*var prevVoice = readVoice\(state\);/);
});

test('error and quota-exhaustion states keep the red danger bar', () => {
  const errorBar = rule('.dsvm-error-bar');
  assert.match(errorBar, /background:var\(--dsw-alias-interactive-bg-hover-danger,/);
  assert.match(errorBar, /color:var\(--dsw-alias-state-error-primary,/);

  // TTS/STT errors still feed errorText, which renders this red bar.
  assert.match(client, /s\.errorText \? el\('div', \{ className: 'dsvm-error-bar'/);
  assert.match(client, /case 'tts\.error':[\s\S]*?store\.set\(\{ errorText: 'Озвучка недоступна: ' \+ friendlyTts \}\);/);
  assert.match(client, /case 'stt\.error':[\s\S]*?store\.set\(\{ errorText: friendlyStt \}\);/);
  assert.match(client, /case 'error':[\s\S]*?store\.set\(\{ errorText: formatVoiceError\(msg\.code, msg\.message\) \}\);/);

  // Quota/rate-limit and token/credit endings remain errorText -> red bar.
  assert.match(client, /Достигнут лимит запросов или квоты модели Gemini/);
  assert.match(client, /Закончились токены или квота аккаунта модели/);
  assert.match(client, /if \(typeof st\.lastError === 'string' && st\.lastError && !cur\.errorText/);
});
