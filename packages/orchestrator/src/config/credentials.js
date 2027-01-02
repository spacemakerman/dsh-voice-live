'use strict';

var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');
var { REF_KEY_PRIMARY, REF_KEY_FALLBACK, REF_KEY_CARTESIA, REF_KEY_OPENAI } = require('../../../shared/protocol.js');
var { isNonEmptyString } = require('../../../shared/text-utils.js');

function credentialsYamlPath() {
  return path.join(os.homedir(), '.dsh', '.credentials.yaml');
}

function readCredentialsYamlText() {
  try {
    var cp = credentialsYamlPath();
    if (fs.existsSync(cp)) return fs.readFileSync(cp, 'utf8');
  } catch (e) { /* ignore */ }
  return '';
}

function readKeyFromYaml(credText, keyName) {
  if (!credText || !keyName) return '';
  var re = new RegExp('^\\s*' + keyName + '\\s*:\\s*["\']?([^"\'\\r\\n]+)["\']?', 'm');
  var m = credText.match(re);
  return m && m[1] ? m[1].trim() : '';
}

function readEnvKey(keyName) {
  try {
    if (typeof process !== 'undefined' && process.env && process.env[keyName]) {
      return String(process.env[keyName]).trim();
    }
  } catch (e) { /* ignore */ }
  return '';
}

function readCartesiaApiKey(credSvc) {
  var envKey = readEnvKey(REF_KEY_CARTESIA);
  if (envKey) return envKey;
  if (credSvc && typeof credSvc.resolve === 'function') {
    // Async resolve is handled separately where awaited; synchronous callers fall back to YAML.
  }
  return readKeyFromYaml(readCredentialsYamlText(), REF_KEY_CARTESIA);
}

function readOpenAiApiKey(credSvc) {
  var envKey = readEnvKey(REF_KEY_OPENAI);
  if (envKey) return envKey;
  if (credSvc && typeof credSvc.resolve === 'function') {
    // Async resolve is handled separately where awaited; synchronous callers fall back to YAML.
  }
  return readKeyFromYaml(readCredentialsYamlText(), REF_KEY_OPENAI);
}

function resolveGeminiKey(credSvc, logger) {
  if (!credSvc || typeof credSvc.resolve !== 'function') {
    return Promise.resolve(undefined);
  }
  return credSvc.resolve(REF_KEY_PRIMARY).catch(function () { return undefined; })
    .then(function (resolved) {
      if (resolved && isNonEmptyString(resolved.value)) return resolved;
      return credSvc.resolve(REF_KEY_FALLBACK).catch(function () { return undefined; })
        .then(function (fallback) {
          if (fallback && isNonEmptyString(fallback.value) && logger) {
            logger.log('[dsh-voice-live] using GOOGLE_API_KEY credential for Gemini voice');
          }
          return fallback;
        });
    });
}

function detectProviders() {
  var credText = readCredentialsYamlText();
  function hasAny(names) {
    for (var i = 0; i < names.length; i++) {
      var n = names[i];
      if (readEnvKey(n)) return true;
      if (readKeyFromYaml(credText, n)) return true;
    }
    return false;
  }
  return {
    gemini: hasAny([REF_KEY_PRIMARY, REF_KEY_FALLBACK]),
    cartesia: hasAny([REF_KEY_CARTESIA]),
    openai: hasAny([REF_KEY_OPENAI]),
    edge: true,
  };
}

module.exports = {
  credentialsYamlPath: credentialsYamlPath,
  readCredentialsYamlText: readCredentialsYamlText,
  readKeyFromYaml: readKeyFromYaml,
  readCartesiaApiKey: readCartesiaApiKey,
  readOpenAiApiKey: readOpenAiApiKey,
  resolveGeminiKey: resolveGeminiKey,
  detectProviders: detectProviders,
};
