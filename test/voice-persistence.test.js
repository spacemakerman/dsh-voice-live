'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const client = fs.readFileSync(path.join(root, 'packages/client/lib/client.js'), 'utf8');
const host = fs.readFileSync(path.join(root, 'packages/orchestrator/host.js'), 'utf8');
const wrapper = fs.readFileSync(path.join(root, 'packages/orchestrator/plugin.cjs'), 'utf8');

test('voice model, voice, language and filter selections are written to durable settings', () => {
  for (const source of [host, wrapper]) {
    assert.match(source, /ttsGenderFilter: 'all',/);
    assert.match(source, /function loadPersistedVoiceSettings\(\)/);
    assert.match(source, /function savePersistedVoiceSettings\(state\)/);
    assert.match(source, /voice-mode-settings\.json/);
    assert.match(source, /DSH_VOICE_SETTINGS_PATH/);
    assert.match(source, /var persistedVoice = loadPersistedVoiceSettings\(\);\s*\n\s*if \(persistedVoice && Object\.keys\(persistedVoice\)\.length\) state\.voiceOverrides = persistedVoice;\s*\n\s*registerSettings\(state\);/);
    // readVoice must merge restored overrides even when a legacy settings
    // namespace also exists (defaults < legacy settings < persisted overrides).
    assert.match(source, /if \(v && typeof v === 'object'\) merged = Object\.assign\(\{\}, base, v\);/);
    assert.match(source, /if \(state\.voiceOverrides && typeof state\.voiceOverrides === 'object'\) \{\s*\n\s*merged = Object\.assign\(\{\}, merged, state\.voiceOverrides\);/);
    assert.match(source, /applyPowerState\(state\);\s*\n\s*savePersistedVoiceSettings\(state\);/);
    assert.match(source, /state\.voiceOverrides = Object\.assign\(\{\}, state\.voiceOverrides \|\| \{\}, args\.patch\);\s*\n\s*if \(needsRestart/);
    assert.match(source, /filters: \{\s*\n\s*gender: v\.ttsGenderFilter \|\| VOICE_DEFAULTS\.ttsGenderFilter,/);
  }
});

test('client persists gender filter and restores it from host state refresh', () => {
  assert.match(client, /if \(st\.filters && typeof st\.filters\.gender === 'string'\) patch\.ttsGenderFilter = st\.filters\.gender;/);
  assert.match(client, /switchVoiceConfig\(\{ voiceName: nextList\[0\]\.value, ttsGenderFilter: g \}, 'Применяю настройки озвучки…'\);/);
  assert.match(client, /rpc\('voice\.config\.set', \{ patch: \{ ttsGenderFilter: g \} \}\);/);
  // The language filter is part of models.language and already travels through
  // switchVoiceConfig({language}) -> voice.config.set -> persisted settings.
  assert.match(client, /switchVoiceConfig\(patch, 'Применяю настройки озвучки…'\);/);
});
