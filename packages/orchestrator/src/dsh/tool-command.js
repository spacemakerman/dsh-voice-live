'use strict';

var { clampInt, isNonEmptyString } = require('../../../shared/text-utils.js');
var { savePersistedVoiceSettings } = require('../config/settings.js');
var { applyPowerState } = require('../transport/helper-process.js');

function registerTool(state, ctx, logger) {
  var log = logger || console;
  function build() {
    return {
      name: 'voice_say',
      description: 'Queue a short spoken announcement (TTS). The orchestrator speaks it over the voice channel and mirrors it to captions.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The text to speak aloud (keep short)' },
          priority: { type: 'integer', description: '0 user reply, 1 ack, 2 status, 3 ambient (default 1)' },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            queued: { type: 'boolean' },
            id: { type: 'string' },
          },
        },
        render: function (_args, value) {
          return [{
            type: 'text',
            text: value.queued
              ? 'Announcement queued for voice.'
              : 'Voice is disabled / muted; announcement recorded to captions only.',
          }];
        },
      },
      execute: function (args) {
        if (!args || !isNonEmptyString(args.text)) return { queued: false, id: null };
        var queued = state.queue.push(args.text, clampInt(args.priority, 0, 3, 1));
        return { queued: queued, id: state.queue.active ? state.queue.active.id : null };
      },
    };
  }

  if (typeof globalThis.harness !== 'undefined' && globalThis.harness && typeof globalThis.harness.defineTool === 'function') {
    try {
      var tool = globalThis.harness.defineTool(build());
      var disposer = globalThis.harness.registerTool(ctx, tool);
      ctx.effect(function () { return disposer; });
    } catch (err) {
      log.error('[dsh-voice-live] tool register (dynamic) failed: ' + String(err && err.message || err));
    }
    return;
  }

  var toolsSvc = state.svc.tools;
  if (!toolsSvc || typeof toolsSvc.register !== 'function') {
    log.log('[dsh-voice-live] tools service absent; voice_say disabled');
    return;
  }
  try {
    var d2 = toolsSvc.register(build());
    if (typeof d2 === 'function') ctx.effect(function () { return d2; });
  } catch (err) {
    log.error('[dsh-voice-live] tool register (static) failed: ' + String(err && err.message || err));
  }
}

function registerCommand(state, ctx, pkgDir, snapshotState, logger) {
  var log = logger || console;
  var cmds = state.svc.commands;
  if (!cmds) { log.log('[dsh-voice-live] commands service absent'); return; }
  try {
    var disposer = cmds.register({
      name: 'voice',
      description: 'Control the voice layer: /voice on|off|status|say <text>',
      handler: function (invocation) {
        var input = (invocation && typeof invocation.rawInput === 'string' ? invocation.rawInput : '').trim();
        var space = input.indexOf(' ');
        var sub = (space < 0 ? input : input.slice(0, space)).toLowerCase();
        var rest = space < 0 ? '' : input.slice(space + 1).trim();
        if (sub === 'on' || sub === 'off') {
          var nextEnabled = sub === 'on';
          var svc = state.svc.settings;
          if (!state.settingsRegistered || !svc || typeof svc.update !== 'function') {
            state.voiceOverrides = Object.assign({}, state.voiceOverrides || {}, { enabled: nextEnabled });
            applyPowerState(state, ctx, pkgDir, log);
            savePersistedVoiceSettings(state, log);
            return { kind: 'success', text: 'voice ' + (nextEnabled ? 'enabled' : 'powered off') };
          }
          return svc.update('voice', { enabled: nextEnabled }).then(function () {
            state.voiceOverrides = Object.assign({}, state.voiceOverrides || {}, { enabled: nextEnabled });
            applyPowerState(state, ctx, pkgDir, log);
            savePersistedVoiceSettings(state, log);
            return { kind: 'success', text: 'voice ' + (nextEnabled ? 'enabled' : 'powered off') };
          }).catch(function (err) {
            return { kind: 'error', text: String(err && err.message || err) };
          });
        }
        if (sub === 'status') {
          var s = snapshotState(state);
          return {
            kind: 'success',
            text: 'voice ' + s.phase + (s.muted ? ' (muted)' : '') +
              ', helper ' + (s.helper.ready ? 'ready' : 'down') +
              ', ' + s.threads + ' thread(s)',
          };
        }
        if (sub === 'say') {
          if (!rest) return { kind: 'error', text: '/voice say needs text' };
          state.queue.push(rest, 1);
          return { kind: 'success', text: 'speaking: ' + rest.slice(0, 60) };
        }
        return { kind: 'error', text: 'usage: /voice on|off|status|say <text>' };
      },
    });
    if (typeof disposer === 'function') ctx.effect(function () { return disposer; });
  } catch (err) {
    log.error('[dsh-voice-live] command register failed: ' + String(err && err.message || err));
  }
}

module.exports = {
  registerTool: registerTool,
  registerCommand: registerCommand,
};
