'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

test('package manifests and cordis patch match dsh-voice-live identity', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-voice-live');
  assert.equal(pkg.icon, './icon.svg');
  assert.ok(fs.existsSync(path.join(root, 'icon.svg')), 'plugin icon.svg must exist');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.exports['.'], './packages/orchestrator/plugin.cjs');
  assert.equal(pkg.exports['./client'], './packages/client/lib/client.js');

  const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /id:\s*dsh-voice-live/);
  assert.match(patch, /name:\s*dsh-voice-live/);
});

test('built orchestrator bundle exports static Cordis plugin object directly', () => {
  const filename = path.join(root, 'packages/orchestrator/plugin.cjs');
  delete require.cache[filename];
  const plugin = require(filename);
  assert.equal(typeof plugin, 'object');
  assert.equal(typeof plugin.apply, 'function');
  assert.deepEqual(plugin.inject, ['std:timer', 'settings', 'credentials', 'subprocess', 'webServer', 'commands']);
});

test('built client bundle registers dsh-voice-live with Cordis loader and omits ElevenLabs stub', () => {
  let registration;
  const oldWindow = global.window;
  global.window = { __ModuleLoader__: { load(value) { registration = value; } } };
  try {
    const filename = path.join(root, 'packages/client/lib/client.js');
    delete require.cache[filename];
    require(filename);
    assert.equal(registration.id, 'dsh-voice-live');
    const exported = registration.factory((name) => {
      if (name === 'react') return {};
      throw new Error(`unexpected client dependency: ${name}`);
    });
    assert.equal(typeof exported.apply, 'function');
    assert.deepEqual(exported.inject, ['slots', 'std:timer']);

    const clientSrc = fs.readFileSync(filename, 'utf8');
    assert.doesNotMatch(clientSrc, /elevenlabs:eleven_multilingual_v2/);
    assert.doesNotMatch(clientSrc, /require\(['"]node:/);
  } finally {
    global.window = oldWindow;
  }
});
