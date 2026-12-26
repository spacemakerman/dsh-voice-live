'use strict';

var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');
var {
  VOICE_DEFAULTS,
  VOICE_TYPES,
  SETTINGS_FILE_NAME,
  LEGACY_SETTINGS_FILE_NAME,
  ENV_KEYS,
} = require('../../../shared/defaults.js');
var { normalizeTtsModel } = require('../../../shared/catalog.js');
var { hasOwn } = require('../../../shared/text-utils.js');
var { copyJson } = require('../utils.js');

function resolveExplicitSettingsOverride() {
  var env = (typeof process !== 'undefined' && process.env) ? process.env : {};
  if (env[ENV_KEYS.SETTINGS_PATH]) return String(env[ENV_KEYS.SETTINGS_PATH]);
  if (env[ENV_KEYS.LEGACY_SETTINGS_PATH]) return String(env[ENV_KEYS.LEGACY_SETTINGS_PATH]);
  return '';
}

function voiceSettingsFilePath() {
  try {
    var override = resolveExplicitSettingsOverride();
    if (override) return override;
    return path.join(os.homedir(), '.dsh', SETTINGS_FILE_NAME);
  } catch (e) {
    return '';
  }
}

function legacySettingsFilePath() {
  try {
    if (resolveExplicitSettingsOverride()) return '';
    return path.join(os.homedir(), '.dsh', LEGACY_SETTINGS_FILE_NAME);
  } catch (e) {
    return '';
  }
}

function makeSettingsSchema(defs) {
  var fn = function identityResolver(value) { return value; };
  fn.toJSON = function () {
    var props = {};
    for (var key of Object.keys(defs)) props[key] = defs[key];
    return { type: 'object', description: 'voice layer settings', properties: props };
  };
  return fn;
}

function readVoice(state) {
  var svc = state && state.svc && state.svc.settings;
  var base = {};
  for (var key of Object.keys(VOICE_DEFAULTS)) base[key] = VOICE_DEFAULTS[key];
  var v = null;
  if (svc && typeof svc.get === 'function') {
    try { v = svc.get('voice'); } catch (e) { v = null; }
  }
  var merged = base;
  if (v && typeof v === 'object') merged = Object.assign({}, base, v);
  if (state && state.voiceOverrides && typeof state.voiceOverrides === 'object') {
    merged = Object.assign({}, merged, state.voiceOverrides);
  }
  var out = {};
  for (var k of Object.keys(VOICE_DEFAULTS)) {
    var raw = merged[k];
    var def = VOICE_DEFAULTS[k];
    if (typeof def === 'boolean') out[k] = raw === true;
    else if (typeof def === 'number') out[k] = (typeof raw === 'number' && isFinite(raw)) ? raw : def;
    else out[k] = (typeof raw === 'string') ? raw : def;
  }
  out.ttsModel = normalizeTtsModel(out.ttsModel);
  return out;
}

function parseSettingsPayload(rawText) {
  var parsed = JSON.parse(rawText);
  var raw = (parsed && typeof parsed === 'object' && parsed.settings && typeof parsed.settings === 'object')
    ? parsed.settings : (parsed && typeof parsed === 'object' ? parsed : {});
  var out = {};
  for (var key of Object.keys(VOICE_DEFAULTS)) {
    if (hasOwn(raw, key) && raw[key] !== undefined) out[key] = raw[key];
  }
  return out;
}

function loadPersistedVoiceSettings(logger) {
  var log = logger || console;
  try {
    var primary = voiceSettingsFilePath();
    var target = primary;
    if (!target || !fs.existsSync(target)) {
      var legacy = legacySettingsFilePath();
      if (legacy && fs.existsSync(legacy)) {
        target = legacy;
        log.log('[dsh-voice-live] migrating settings from legacy ' + LEGACY_SETTINGS_FILE_NAME);
      } else {
        return {};
      }
    }
    var out = parseSettingsPayload(fs.readFileSync(target, 'utf8'));
    if (Object.keys(out).length) {
      log.log('[dsh-voice-live] persisted voice settings restored (' + Object.keys(out).length + ' fields)');
    }
    return out;
  } catch (err) {
    log.error('[dsh-voice-live] persisted settings read failed: ' + String(err && err.message || err));
    return {};
  }
}

function savePersistedVoiceSettings(state, logger) {
  var log = logger || console;
  try {
    var file = voiceSettingsFilePath();
    if (!file) return false;
    var voice = readVoice(state);
    var settings = {};
    for (var key of Object.keys(VOICE_DEFAULTS)) {
      if (typeof voice[key] !== 'undefined') settings[key] = voice[key];
    }
    var payload = JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      settings: settings,
    }, null, 2) + '\n';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    var tmp = file + '.tmp';
    fs.writeFileSync(tmp, payload, 'utf8');
    try {
      fs.renameSync(tmp, file);
    } catch (renameErr) {
      fs.writeFileSync(file, payload, 'utf8');
      try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
    }
    return true;
  } catch (err) {
    log.error('[dsh-voice-live] persisted settings write failed: ' + String(err && err.message || err));
    return false;
  }
}

function registerSettings(state, logger) {
  var log = logger || console;
  var svc = state && state.svc && state.svc.settings;
  if (!svc) {
    log.log('[dsh-voice-live] settings service absent');
    return;
  }
  if (typeof svc.register !== 'function') {
    state.settingsRegistered = false;
    return;
  }
  try {
    svc.register('voice', makeSettingsSchema(VOICE_TYPES), { base: copyJson(VOICE_DEFAULTS) });
    state.settingsRegistered = true;
  } catch (err) {
    log.error('[dsh-voice-live] settings register failed: ' + String(err && err.message || err));
    state.settingsRegistered = false;
  }
}

module.exports = {
  VOICE_DEFAULTS: VOICE_DEFAULTS,
  VOICE_TYPES: VOICE_TYPES,
  voiceSettingsFilePath: voiceSettingsFilePath,
  legacySettingsFilePath: legacySettingsFilePath,
  makeSettingsSchema: makeSettingsSchema,
  readVoice: readVoice,
  loadPersistedVoiceSettings: loadPersistedVoiceSettings,
  savePersistedVoiceSettings: savePersistedVoiceSettings,
  registerSettings: registerSettings,
};
