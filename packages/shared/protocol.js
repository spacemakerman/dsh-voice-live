'use strict';

var TUNNEL_MAGIC = 0x0D510001;
var CONN_IDX = 1;
var CONN_NAME = 'c1';

var RPC_BASE = '/__dsh-voice-live/rpc';
var WS_PATH = '/__dsh-voice-live/ws';
var LEGACY_WS_PATH = '/__dsh-voice/ws';

var REF_KEY_PRIMARY = 'GEMINI_API_KEY';
var REF_KEY_FALLBACK = 'GOOGLE_API_KEY';
var REF_KEY_CARTESIA = 'CARTESIA_API_KEY';
var REF_KEY_OPENAI = 'OPENAI_API_KEY';

var ROUTER_REASONING_EFFORT = 'low';
var VOICE_AGENT_REASONING_EFFORT = 'low';

var VERBS = Object.freeze([
  'create_thread',
  'message_thread',
  'status',
  'interrupt',
  'summarize',
  'speak_only',
  'route_current',
]);

var FSM_LEGAL = Object.freeze({
  disconnected: ['ready', 'disconnected'],
  ready: ['listening', 'speaking', 'disconnected'],
  listening: ['thinking', 'disconnected', 'ready', 'speaking'],
  thinking: ['speaking', 'listening', 'disconnected', 'ready'],
  speaking: ['ready', 'listening', 'disconnected', 'thinking'],
});

module.exports = {
  TUNNEL_MAGIC: TUNNEL_MAGIC,
  CONN_IDX: CONN_IDX,
  CONN_NAME: CONN_NAME,
  RPC_BASE: RPC_BASE,
  WS_PATH: WS_PATH,
  LEGACY_WS_PATH: LEGACY_WS_PATH,
  REF_KEY_PRIMARY: REF_KEY_PRIMARY,
  REF_KEY_FALLBACK: REF_KEY_FALLBACK,
  REF_KEY_CARTESIA: REF_KEY_CARTESIA,
  REF_KEY_OPENAI: REF_KEY_OPENAI,
  ROUTER_REASONING_EFFORT: ROUTER_REASONING_EFFORT,
  VOICE_AGENT_REASONING_EFFORT: VOICE_AGENT_REASONING_EFFORT,
  VERBS: VERBS,
  FSM_LEGAL: FSM_LEGAL,
};
