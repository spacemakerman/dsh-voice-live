'use strict';

var { createTunnel } = require('./tunnel/framing.js');
var { Fsm } = require('./core/fsm.js');
var { Captions } = require('./core/captions.js');
var { SpeakQueue } = require('./core/speak-queue.js');
var { VoiceChat } = require('./core/voice-chat.js');
var { PendingTurns } = require('./core/pending-turns.js');
var { IdleWatchdog } = require('./core/idle-watchdog.js');
var { IntentRouter } = require('./core/intent-router.js');
var { TaskTracker } = require('./core/task-tracker.js');
var { ThreadManager } = require('./threads/thread-manager.js');
var { loadPersistedVoiceSettings, registerSettings, readVoice } = require('./config/settings.js');
var { loadCallSummariesFromDisk } = require('./calls/call-store.js');
var { startHelper, stopHelper, beginPendingGoodbye } = require('./transport/helper-process.js');
var { registerUpgrade } = require('./transport/ws-upgrade.js');
var { mountRpcTransports } = require('./transport/rpc-server.js');
var { registerEvents } = require('./dsh/events.js');
var { registerTool, registerCommand } = require('./dsh/tool-command.js');
var { snapshotState, createRpcHandlers } = require('./rpc/handlers.js');

function createInitialState(ctx, logger) {
  var state = {
    tokenSeq: 1,
    svc: {
      settings: ctx.get('settings'),
      credentials: ctx.get('credentials'),
      subprocess: ctx.get('subprocess'),
      webServer: ctx.get('webServer'),
      commands: ctx.get('commands'),
      llm: ctx.get('llm'),
      agentLoop: ctx.get('agentLoop'),
      tools: ctx.get('tools'),
      agents: ctx.get('agents'),
      sessions: ctx.get('sessions'),
      sessionQuery: ctx.get('sessionQuery'),
      subagents: ctx.get('subagents'),
      agentDefaultModel: ctx.get('agentDefaultModel'),
      agentPresets: ctx.get('agentPresets'),
      sandboxPolicy: ctx.get('sandboxPolicy'),
    },
    voice: {},
    voiceOverrides: {},
    settingsRegistered: false,
    tokens: new Map(),
    fsm: new Fsm(logger),
    captions: new Captions(),
    muted: false,
    listening: false,
    liveMode: false,
    lastPartial: '',
    lastError: '',
    lastIdleNotice: '',
    idleWarning: null,
    lastUserTurnText: '',
    boundSessionId: null,
    agentProgress: null,
    chatProgress: null,
    chatDiag: null,
    voiceCatalog: null,
    sttBackend: null,
    sttStatusCache: null,
    pendingGoodbye: false,
    goodbyeGen: 0,
    callGen: 0,
    callSession: null,
    lastCallSummary: null,
    callSummaries: [],
    conversationId: null,
    replyWatch: new Map(),
    taskTracker: null,
    conn: null,
    helper: {
      handle: null,
      pid: -1,
      alive: false,
      ready: false,
      failed: false,
      stopped: false,
      proto: 0,
      readyResolve: null,
      gen: 0,
    },
    queue: null,
    threads: null,
    router: null,
    voiceChat: null,
    pendingTurns: null,
    idleWatchdog: null,
    routeDiag: null,
    tunnel: null,
  };
  state.tunnel = createTunnel(state);
  return state;
}

module.exports = {
  inject: ['std:timer', 'settings', 'credentials', 'subprocess', 'webServer', 'commands'],
  apply: function apply(ctx) {
    var logger = console;
    var pkgDir = __dirname;
    var state = createInitialState(ctx, logger);

    var persisted = loadPersistedVoiceSettings(logger);
    if (persisted && Object.keys(persisted).length) state.voiceOverrides = persisted;
    registerSettings(state, logger);
    state.voice = readVoice(state);
    state.muted = !state.voice.enabled;

    state.queue = new SpeakQueue(state, { taskGapMs: 900 });
    state.taskTracker = new TaskTracker(state, ctx, logger);
    state.threads = new ThreadManager(state, ctx);
    state.threads.refresh().catch(function () {});
    state.router = new IntentRouter(state, ctx, logger);
    state.voiceChat = new VoiceChat(state, ctx, logger);
    state.pendingTurns = new PendingTurns(state, ctx, logger);
    state.idleWatchdog = new IdleWatchdog(state, ctx, logger);
    state.beginGoodbye = function (text) { return beginPendingGoodbye(state, ctx, text, logger); };
    loadCallSummariesFromDisk(state);

    var handlers = createRpcHandlers(state, ctx, pkgDir, logger);
    mountRpcTransports(state, ctx, handlers, logger);
    registerTool(state, ctx, logger);
    registerCommand(state, ctx, pkgDir, snapshotState, logger);
    registerUpgrade(state, ctx, logger);
    registerEvents(state, ctx, logger);

    ctx.effect(function () {
      startHelper(state, ctx, pkgDir, logger);
      return function () {
        if (state.idleWatchdog) state.idleWatchdog.stop();
        if (state.taskTracker && typeof state.taskTracker.dispose === 'function') state.taskTracker.dispose();
        stopHelper(state, logger);
      };
    });

    logger.log('[dsh-voice-live] orchestrator activated');
  },
};
