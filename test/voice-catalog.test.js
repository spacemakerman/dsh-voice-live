'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const client = fs.readFileSync(path.join(root, 'packages/client/lib/client.js'), 'utf8');
const host = fs.readFileSync(path.join(root, 'packages/orchestrator/host.js'), 'utf8');
const wrapper = fs.readFileSync(path.join(root, 'packages/orchestrator/plugin.cjs'), 'utf8');

test('client loads the full Cartesia voice catalog instead of the Russian-only hardcoded list', () => {
  assert.match(client, /function loadTtsVoices\(refresh\)/);
  assert.match(client, /rpc\('voice\.tts\.voices', \{\s*\n\s*provider: 'cartesia',\s*\n\s*model: \(store\.get\(\)\.models && store\.get\(\)\.models\.tts\) \|\| '',\s*\n\s*refresh: !!refresh,/);
  assert.match(client, /ttsVoices: null,/);
  assert.match(client, /ttsVoicesLoading: false,/);
  assert.match(client, /ttsVoicesError: '',/);
  assert.match(client, /Array\.isArray\(s\.ttsVoices\)/);
  assert.match(client, /var voiceCatalogReady = cartesiaCatalogVoices\.length > 0;/);
  assert.match(client, /var cartesiaVoices = voiceCatalogReady \? cartesiaCatalogVoices : cartesiaFallbackVoices;/);
  // Auto must not filter by language and expose all voices returned by the host.
  assert.match(client, /if \(isCartesia && lang !== 'auto' && voiceCatalogReady\)/);
  assert.match(client, /el\('option', \{ value: 'auto' \}, 'Авто \(все голоса\)'\)/);
  assert.match(client, /'Голосов: ' \+ filteredVoices\.length \+ ' из ' \+ allVoices\.length/);
  assert.match(client, /loadTtsVoices\(false\);/);
  // Provider availability reported by the host must reach the drawer store.
  assert.match(client, /providers: \(st\.providers && typeof st\.providers === 'object'\) \? st\.providers : cur\.providers/);
});

test('host catalog endpoint fetches all pages without a language filter and caches the result', () => {
  for (const source of [host, wrapper]) {
    assert.match(source, /CARTESIA_VOICES_TTL_MS = 5 \* 60 \* 1000/);
    assert.match(source, /CARTESIA_VOICES_VERSION = '2026-08-14'/);
    assert.match(source, /'voice\.tts\.voices': function \(args\)/);
    assert.match(source, /https:\/\/api\.cartesia\.ai\/voices\?limit=100/);
    assert.match(source, /starting_after=' \+ encodeURIComponent\(cursor\)/);
    assert.match(source, /body\.has_more && next && !seenCursors\[next\] && pages < 50/);
    assert.match(source, /normalizeCartesiaVoice\(data\[i\]\)/);
    assert.match(source, /language: cartesiaVoiceLanguage\(voice\)/);
    assert.match(source, /function normalizeCartesiaGender\(gender\)/);
    assert.match(source, /if \(g === 'feminine' \|\| g === 'female'\) return 'female';/);
    assert.match(source, /if \(g === 'masculine' \|\| g === 'male'\) return 'male';/);
    assert.doesNotMatch(source, /api\.cartesia\.ai\/voices\?limit=100[^'\n]*language/);
    assert.match(source, /if \(!refresh && state\.voiceCatalog && now - state\.voiceCatalog\.ts < CARTESIA_VOICES_TTL_MS\)/);
    assert.match(source, /voiceCatalog: null,/);
  }
});
