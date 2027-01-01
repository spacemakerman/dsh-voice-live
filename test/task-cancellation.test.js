'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TaskTracker } = require('../packages/orchestrator/src/core/task-tracker.js');
const { ThreadManager } = require('../packages/orchestrator/src/threads/thread-manager.js');
const { Fsm } = require('../packages/orchestrator/src/core/fsm.js');
const { Captions } = require('../packages/orchestrator/src/core/captions.js');
const { createRpcHandlers } = require('../packages/orchestrator/src/rpc/handlers.js');
const { createStore } = require('../packages/client/src/store.js');

const silentLogger = { log() {}, error() {}, warn() {} };
const neverTimeout = { timeout: () => new Promise(() => {}) };

function makeFakeAgent(id, opts = {}) {
  const cancels = [];
  const sent = [];
  const nextTurn = opts.nextTurn ? opts.nextTurn.slice() : [];
  const nextStep = opts.nextStep ? opts.nextStep.slice() : [];
  const removed = [];
  const agent = {
    id,
    status: opts.status || 'idle',
    cancels,
    sent,
    removed,
    inbox: {
      get nextTurn() { return nextTurn; },
      get nextStep() { return nextStep; },
      remove(msgId) {
        for (const list of [nextTurn, nextStep]) {
          const idx = list.findIndex((m) => m && m.id === msgId);
          if (idx >= 0) {
            list.splice(idx, 1);
            removed.push(msgId);
            return true;
          }
        }
        return false;
      },
    },
    send(msg, target, wake) {
      sent.push({ msg, target, wake });
      (target === 'next-step' ? nextStep : nextTurn).push(msg);
    },
    cancel(cause, cancelOpts) {
      cancels.push({ cause, opts: cancelOpts });
    },
  };
  return agent;
}

function makeBaseState(agentsMap) {
  const browserEvents = [];
  const state = {
    callGen: 1,
    liveMode: true,
    listening: true,
    muted: false,
    boundSessionId: 'origin-1',
    conversationId: 'origin-1',
    callSession: { id: 'call-1', startedAt: Date.now(), endedAt: 0, sessionId: 'origin-1', entries: [] },
    lastPartial: '',
    lastError: '',
    agentProgress: null,
    chatProgress: null,
    pendingGoodbye: false,
    goodbyeGen: 0,
    replyWatch: new Map(),
    voice: { enabled: true, language: 'ru' },
    voiceOverrides: { enabled: true, language: 'ru' },
    settingsRegistered: false,
    fsm: new Fsm(silentLogger),
    captions: new Captions(),
    helper: { alive: true, ready: true, pid: 1 },
    conn: { closed: false, socket: { write(buf) { browserEvents.push(buf); } } },
    tunnel: { sendJson() {} },
    queue: { pending: [], active: null, push() { return true; }, cancelAll() { this.pending.length = 0; this.active = null; } },
    pendingTurns: { items: [], clear() {}, hasActivePause: () => false, snapshot: () => null, checkModelSwitch: () => false },
    voiceChat: { cancel() {} },
    idleWatchdog: { stop() {}, touchActivity() {} },
    svc: {
      agents: {
        get: (id) => agentsMap.get(id),
        list: () => Array.from(agentsMap.values()),
      },
    },
  };
  state.fsm.transition('ready', 'init');
  state.fsm.transition('listening', 'init');
  state.taskTracker = new TaskTracker(state, neverTimeout, silentLogger, { stopTimeoutMs: 60 });
  state.threads = new ThreadManager(state, neverTimeout);
  return { state, browserEvents };
}

test('TaskTracker safely removes queued message from inbox without calling agent.cancel', async () => {
  const agents = new Map();
  const ag = makeFakeAgent('sess-a', { status: 'running' });
  agents.set('sess-a', ag);
  const { state } = makeBaseState(agents);

  const task = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Проверь тесты' });
  const msgRes = await state.threads.message('sess-a', 'Проверь тесты', { task });
  assert.equal(msgRes.ok, true);
  assert.equal(ag.sent[0].target, 'next-turn');
  assert.equal(state.taskTracker.snapshot()[0].status, 'queued');

  // Foreign message in queue stays untouched
  ag.inbox.nextTurn.unshift({ id: 'foreign-1', role: 'user', content: [{ type: 'text', text: 'чужая задача' }] });

  const cancelRes = await state.taskTracker.cancelTask(task.taskId);
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.status, 'stopped');
  assert.equal(ag.cancels.length, 0, 'queued cancel must NOT call agent.cancel');
  assert.deepEqual(ag.removed, [msgRes.wakeId]);
  assert.equal(ag.inbox.nextTurn.length, 1);
  assert.equal(ag.inbox.nextTurn[0].id, 'foreign-1');
});

test('TaskTracker cancels exclusive active turn with keepInbox:true and confirms only on turn/end', async () => {
  const agents = new Map();
  const ag = makeFakeAgent('sess-a', { status: 'running' });
  agents.set('sess-a', ag);
  const { state } = makeBaseState(agents);

  const task = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Долгий аудит' });
  const msgRes = await state.threads.message('sess-a', 'Долгий аудит', { task });
  ag.inbox.remove(msgRes.wakeId);

  state.taskTracker.onSessionEvent('sess-a', { type: 'turn/start', data: { turn: 3 } });
  state.taskTracker.onInboxClaimed('sess-a', { id: msgRes.wakeId, source: { kind: 'plugin:voice' } }, 3);
  state.taskTracker.onSessionEvent('sess-a', { type: 'user/message', data: { turn: 3, id: msgRes.wakeId, source: { kind: 'plugin:voice' } } });

  const req = await state.taskTracker.cancelTask(task.taskId);
  assert.equal(req.ok, true);
  assert.equal(req.status, 'stopping');
  assert.equal(ag.cancels.length, 1);
  assert.deepEqual(ag.cancels[0].opts, { keepInbox: true });

  // Duplicate stop click while stopping does NOT re-call cancel
  const dup = await state.taskTracker.cancelTask(task.taskId);
  assert.equal(dup.pending, true);
  assert.equal(ag.cancels.length, 1);

  // Still not confirmed until turn/end arrives
  assert.equal(state.taskTracker.snapshot()[0].status, 'stopping');

  // turn/end aborted confirms stopped
  state.taskTracker.onSessionEvent('sess-a', {
    type: 'turn/end',
    data: { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } },
  });
  assert.equal(state.taskTracker.snapshot()[0].status, 'stopped');
  state.taskTracker.dispose();
});

test('TaskTracker marks natural completion during stop as already_completed', async () => {
  const agents = new Map();
  const ag = makeFakeAgent('sess-a', { status: 'running' });
  agents.set('sess-a', ag);
  const { state } = makeBaseState(agents);

  const task = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Быстрая задача' });
  const msgRes = await state.threads.message('sess-a', 'Быстрая задача', { task });
  state.taskTracker.onSessionEvent('sess-a', { type: 'turn/start', data: { turn: 2 } });
  state.taskTracker.onInboxClaimed('sess-a', { id: msgRes.wakeId, source: { kind: 'plugin:voice' } }, 2);

  await state.taskTracker.cancelTask(task.taskId);
  state.taskTracker.onSessionEvent('sess-a', {
    type: 'turn/end',
    data: { turn: 2, reason: { kind: 'completed' } },
  });
  assert.equal(state.taskTracker.snapshot()[0].status, 'already_completed');
  state.taskTracker.dispose();
});

test('TaskTracker refuses to cancel mixed turn, foreign ID, or ambiguous multi-task state', async () => {
  const agents = new Map();
  const ag = makeFakeAgent('sess-a', { status: 'running' });
  agents.set('sess-a', ag);
  const { state } = makeBaseState(agents);

  const t1 = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Задача 1' });
  const r1 = await state.threads.message('sess-a', 'Задача 1', { task: t1 });
  state.taskTracker.onSessionEvent('sess-a', { type: 'turn/start', data: { turn: 5 } });
  state.taskTracker.onInboxClaimed('sess-a', { id: r1.wakeId, source: { kind: 'plugin:voice' } }, 5);
  // Foreign typed user message enters same turn -> mixed!
  state.taskTracker.onSessionEvent('sess-a', {
    type: 'user/message',
    data: { turn: 5, id: 'typed-foreign-9', source: { kind: 'user' } },
  });

  const denied = await state.taskTracker.cancelTask(t1.taskId);
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'cannot_verify_target');
  assert.equal(ag.cancels.length, 0, 'must NOT call agent.cancel on mixed turn');
  assert.match(denied.message, /Не удалось подтвердить/);

  // Stale / forged ID -> zero cancel calls
  const forged = await state.taskTracker.cancelTask('forged-id');
  assert.equal(forged.ok, false);
  assert.equal(ag.cancels.length, 0);

  // Two active tasks without explicit taskId -> ambiguous, zero cancel calls
  const t2 = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Задача 2' });
  await state.threads.message('sess-a', 'Задача 2', { task: t2 });
  const ambig = await state.taskTracker.cancelByHint({ sessionId: 'sess-a' });
  assert.equal(ambig.ok, false);
  assert.equal(ambig.code, 'ambiguous_task');
  assert.equal(ag.cancels.length, 0);
  state.taskTracker.dispose();
});

test('TaskTracker times out unconfirmed stop as unverified and accepts late turn/end confirmation', async () => {
  const agents = new Map();
  const ag = makeFakeAgent('sess-a', { status: 'running' });
  agents.set('sess-a', ag);
  const { state } = makeBaseState(agents);

  const task = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Тихий ход' });
  const msgRes = await state.threads.message('sess-a', 'Тихий ход', { task });
  state.taskTracker.onSessionEvent('sess-a', { type: 'turn/start', data: { turn: 1 } });
  state.taskTracker.onInboxClaimed('sess-a', { id: msgRes.wakeId, source: { kind: 'plugin:voice' } }, 1);

  await state.taskTracker.cancelTask(task.taskId);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(state.taskTracker.snapshot()[0].status, 'unverified');
  assert.equal(state.taskTracker.snapshot()[0].cancelState, 'timeout');

  // Late confirmation from DSH flips unverified -> stopped
  state.taskTracker.onSessionEvent('sess-a', {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
  });
  assert.equal(state.taskTracker.snapshot()[0].status, 'stopped');
  state.taskTracker.dispose();
});

test('Hang-up during async create prevents send; call stop after send keeps task running without late TTS', async () => {
  const prevCallsDir = process.env.DSH_VOICE_LIVE_CALLS_DIR;
  const tmpCalls = fs.mkdtempSync(path.join(os.tmpdir(), 'dvl-task-cancel-'));
  process.env.DSH_VOICE_LIVE_CALLS_DIR = tmpCalls;
  try {
    const agents = new Map();
    let resolveCreate;
    const { state } = makeBaseState(agents);
    state.svc.agents.create = (opts) => new Promise((resolve) => {
      resolveCreate = () => {
        const ag = makeFakeAgent(opts.sessionId, { status: 'idle' });
        agents.set(opts.sessionId, ag);
        resolve({ agent: ag, dispose: async () => {} });
      };
    });
    state.idleWatchdog = { active: false, start() { this.active = true; }, stop() { this.active = false; }, touchActivity() {} };
  const handlers = createRpcHandlers(state, neverTimeout, '', silentLogger);

    const tPending = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Не успела отправиться' });
    const createP = state.threads.create('Тест', 'Не успела отправиться', { task: tPending });

    // Ordinary hang-up before create resolves aborts the pending send
    const stopRes = handlers['voice.call.stop']({});
    assert.equal(stopRes.ok, true);
    resolveCreate();
    const createRes = await createP;
    assert.equal(createRes.aborted, true);
    assert.equal(state.taskTracker.snapshot()[0].status, 'aborted_before_send');
    assert.equal(Array.from(agents.values())[0].sent.length, 0);

    // New call: once sent, ordinary hang-up keeps task running and suppresses late reply TTS
    state.liveMode = true;
    state.callGen += 1;
    const ag2 = makeFakeAgent('sess-2', { status: 'running' });
    agents.set('sess-2', ag2);
    const tSent = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Уже в работе' });
    const sentRes = await state.threads.message('sess-2', 'Уже в работе', { task: tSent });
    assert.equal(sentRes.ok, true);

    let spokeAfterStop = 0;
    state.queue.push = () => { spokeAfterStop += 1; return true; };

    handlers['voice.call.stop']({});
    assert.equal(ag2.cancels.length, 0, 'ordinary hang-up must not cancel already-sent task');
    assert.equal(state.taskTracker.tasks.get(tSent.taskId).status, 'queued');

    // Simulate late reply after call ended (or even during a brand new call)
    state.liveMode = true;
    state.callGen += 1;
    const watch = state.replyWatch.get('sess-2');
    watch.claimed = true;
    watch.texts.push('Поздний ответ из старого звонка');
    assert.equal(state.threads.speakReply('sess-2'), false);
    assert.equal(spokeAfterStop, 0, 'closed call must never speak into new call');
    state.taskTracker.dispose();
  } finally {
    if (prevCallsDir === undefined) delete process.env.DSH_VOICE_LIVE_CALLS_DIR;
    else process.env.DSH_VOICE_LIVE_CALLS_DIR = prevCallsDir;
    fs.rmSync(tmpCalls, { recursive: true, force: true });
  }
});

test('Pending retry excludes canceled task without clearing unrelated queued retry', async () => {
  const agents = new Map();
  const ag = makeFakeAgent('sess-a', { status: 'running' });
  agents.set('sess-a', ag);
  const { state } = makeBaseState(agents);

  const t1 = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Задача А' });
  await state.threads.message('sess-a', 'Задача А', { task: t1 });

  let cleared = false;
  state.pendingTurns = {
    items: [
      { id: 'pt-1', taskId: t1.taskId, source: 'agent', text: 'Задача А', agentContext: { sessionId: 'sess-a', originalText: 'Задача А' } },
      { id: 'pt-2', taskId: 'other-task', source: 'voice', text: 'Соседнее сообщение', agentContext: null },
    ],
    _clearTimer() { cleared = true; },
  };

  await state.taskTracker.cancelTask(t1.taskId);
  assert.equal(state.pendingTurns.items.length, 1);
  assert.equal(state.pendingTurns.items[0].id, 'pt-2');
  assert.equal(cleared, false);
  state.taskTracker.dispose();
});

test('endLiveLocal closes drawer and all popovers on explicit hang-up', () => {
  const { createCallSession } = require('../packages/client/src/call/session.js');
  const store = createStore();
  store.set({
    liveActive: true,
    callSessionId: 'origin-1',
    drawerOpen: true,
    glowPopOpen: true,
    speedOpen: true,
    quickComposeOpen: true,
    phase: 'listening',
    helperReady: true,
  });
  const rt = {
    store,
    ctx: { timeout: () => () => {}, interval: () => () => {} },
    bumpLiveGen: () => 1,
    getLiveGen: () => 1,
    ws: { resetReconnectFlags() {} },
    mic: { state: {}, stopMic() {} },
    playback: { state: { activeCount: 0 }, speakSync: {}, resetPlayback() {} },
  };
  const session = createCallSession(rt);
  session.endLiveLocal();
  const s = store.get();
  assert.equal(s.liveActive, false);
  assert.equal(s.drawerOpen, false);
  assert.equal(s.glowPopOpen, false);
  assert.equal(s.speedOpen, false);
  assert.equal(s.quickComposeOpen, false);
});

test('DSH 0.4.0-rc.2 synthetic user/message snapshots do not mark turn mixed and sync claim inside send works', async () => {
  const agents = new Map();
  const ag = makeFakeAgent('sess-rc2', { status: 'running' });
  agents.set('sess-rc2', ag);
  const { state } = makeBaseState(agents);

  // Simulate synchronous inbox inserted/claimed happening INSIDE agent.send(...)
  const origSend = ag.send.bind(ag);
  ag.send = (msg, target, wake) => {
    origSend(msg, target, wake);
    state.taskTracker.onInboxInserted('sess-rc2', msg);
    state.taskTracker.onSessionEvent('sess-rc2', { type: 'turn/start', data: { turn: 10 } });
    state.taskTracker.onInboxClaimed('sess-rc2', msg, 10);
  };

  const task = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Имитация длительной задачи' });
  const msgRes = await state.threads.message('sess-rc2', 'Имитация длительной задачи', { task });
  assert.equal(msgRes.ok, true);

  // Real DSH 0.4.0-rc.2 synthetic context messages injected into turn 10
  state.taskTracker.onSessionEvent('sess-rc2', {
    type: 'user/message',
    data: { id: msgRes.wakeId, role: 'user', source: { kind: 'plugin:voice' } },
  });
  for (const src of [
    { kind: 'runtime-context', form: 'snapshot' },
    { kind: 'ptc-mode' },
    { kind: 'time-context', form: 'snapshot' },
    { kind: 'skill-catalog', form: 'catalog' },
    { kind: 'agent-instructions', form: 'instructions' },
    { kind: 'model-selection', form: 'notice' },
  ]) {
    state.taskTracker.onSessionEvent('sess-rc2', {
      type: 'user/message',
      data: { id: 'syn-' + src.kind, role: 'user', source: src },
    });
  }

  const snap = state.taskTracker.snapshot();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].status, 'running');
  assert.equal(snap[0].turn, 10);
  assert.equal(snap[0].mixedWithForeign, false);
  assert.equal(snap[0].cancelable, true, 'task MUST stay cancelable after DSH 0.4.0-rc.2 synthetic snapshots');

  // Turn ends cleanly -> task leaves active list immediately (no stale dropdown entries)
  state.taskTracker.onSessionEvent('sess-rc2', {
    type: 'turn/end',
    data: { turn: 10, reason: { kind: 'completed' } },
  });
  assert.equal(state.taskTracker.activeTasks().length, 0);

  // Fallback: if agent/inbox/claimed omitted turn, user/message with wakeId binds turn
  const t2 = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Вторая задача' });
  ag.send = origSend;
  const r2 = await state.threads.message('sess-rc2', 'Вторая задача', { task: t2 });
  state.taskTracker.onSessionEvent('sess-rc2', { type: 'turn/start', data: { turn: 11 } });
  state.taskTracker.onSessionEvent('sess-rc2', {
    type: 'user/message',
    data: { id: r2.wakeId, role: 'user', source: { kind: 'plugin:voice' } },
  });
  const snap2 = state.taskTracker.activeTasks();
  assert.equal(snap2.length, 1);
  assert.equal(snap2[0].turn, 11);
  assert.equal(snap2[0].status, 'running');
  assert.equal(state.taskTracker.assessCancel(snap2[0]).ok, true);
  state.taskTracker.dispose();
});

test('VoiceChat.buildSystem reports recently stopped task truth', () => {
  const { VoiceChat } = require('../packages/orchestrator/src/core/voice-chat.js');
  const agents = new Map();
  const { state } = makeBaseState(agents);
  const now = Date.now();
  state.taskTracker.tasks.set('t-stopped', {
    taskId: 't-stopped',
    originSessionId: 'origin-1',
    targetSessionId: 'origin-1',
    title: 'Безопасная диагностика системы',
    status: 'stopped',
    cancelState: 'confirmed',
    cancelReason: '',
    progressText: 'Инструмент: pwsh',
    createdAt: now - 20000,
    updatedAt: now - 5000,
    endedAt: now - 5000,
  });
  const vc = new VoiceChat(state, neverTimeout, silentLogger);
  const sys = vc.buildSystem(false);
  assert.match(sys, /Недавние и активные голосовые поручения/);
  assert.match(sys, /Безопасная диагностика системы/);
  assert.match(sys, /остановлена пользователем/);
  state.taskTracker.dispose();
});

test('client leaves DSH UI clean with no extra task status bar or inline row', () => {
  const root = path.resolve(__dirname, '..');
  const clientIndex = fs.readFileSync(path.join(root, 'packages/client/src/index.js'), 'utf8');
  const dockSrc = fs.readFileSync(path.join(root, 'packages/client/src/ui/LiveVoiceDock.js'), 'utf8');
  const dockCss = fs.readFileSync(path.join(root, 'packages/client/src/styles/dock.css'), 'utf8');
  assert.doesNotMatch(clientIndex, /dvl-voice-tasks/);
  assert.doesNotMatch(dockSrc, /dvl-task-inline|dvl-task-select|Завершить и стоп/);
  assert.doesNotMatch(dockCss, /\.dvl-task-/);
  assert.equal(fs.existsSync(path.join(root, 'packages/client/src/ui/TaskCardsBar.js')), false);
});

test('silence phrases and bare stop during speech only stop TTS, not a running task', async () => {
  const { deterministicRoute } = require('../packages/shared/text-utils.js');
  const { IntentRouter } = require('../packages/orchestrator/src/core/intent-router.js');

  assert.equal(deterministicRoute('замолчи').speechOnly, true);
  assert.equal(deterministicRoute('тихо, пожалуйста').speechOnly, true);
  assert.equal(deterministicRoute('стоп').explicit, undefined);
  assert.equal(deterministicRoute('останови задачу').explicit, true);

  const agents = new Map();
  const ag = makeFakeAgent('sess-a', { status: 'running' });
  agents.set('sess-a', ag);
  const { state } = makeBaseState(agents);
  let canceledTts = 0;
  state.queue = {
    active: { id: 'q1', text: 'говорю…' },
    pending: [],
    cancelAll() { canceledTts += 1; this.active = null; },
  };
  const task = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Долгая работа' });
  const msgRes = await state.threads.message('sess-a', 'Долгая работа', { task });
  state.taskTracker.onSessionEvent('sess-a', { type: 'turn/start', data: { turn: 1 } });
  state.taskTracker.onInboxClaimed('sess-a', { id: msgRes.wakeId, source: { kind: 'plugin:voice' } }, 1);
  state.fsm.transition('speaking', 'test');

  const router = new IntentRouter(state, neverTimeout, silentLogger);
  // Bare "стоп" while speaking silences speech only — task stays untouched
  const r1 = await router.execute('стоп', deterministicRoute('стоп'));
  assert.equal(r1.speechOnly, true);
  assert.equal(canceledTts, 1);
  assert.equal(ag.cancels.length, 0);
  assert.equal(state.taskTracker.activeTasks().length, 1);

  // Explicit "останови задачу" cancels the tracked running task
  const r2 = await router.execute('останови задачу', deterministicRoute('останови задачу'));
  assert.equal(r2.ok, true);
  assert.equal(ag.cancels.length, 1);
  state.taskTracker.dispose();
});

test('PendingTurns retryNow does not enter thinking on canceled task and matches fallback sessionId', async () => {
  const { PendingTurns } = require('../packages/orchestrator/src/core/pending-turns.js');
  const agents = new Map();
  const ag = makeFakeAgent('sess-p', { status: 'running' });
  agents.set('sess-p', ag);
  const { state } = makeBaseState(agents);
  const pt = new PendingTurns(state, neverTimeout, silentLogger);
  state.pendingTurns = pt;

  const task = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Проверка сборки' });
  await state.threads.message('sess-p', 'Проверка сборки', { task });
  pt.schedulePause('переформулированный запрос', { kind: 'rate_limit', detail: '429' }, {
    source: 'agent',
    agentContext: { sessionId: 'sess-p', step: 2, tool: 'pwsh', originalText: 'другая строка' },
  });

  // Cancel removes matching single-task pending retry even if text drifted and taskId was empty
  await state.taskTracker.cancelTask(task.taskId);
  assert.equal(pt.items.length, 0);

  // Also test retryNow directly against a canceled taskId -> FSM never enters thinking
  pt.items.push({
    id: 'pt-direct',
    taskId: task.taskId,
    source: 'agent',
    text: 'Проверка сборки',
    agentContext: { sessionId: 'sess-p', originalText: 'Проверка сборки' },
  });
  state.fsm.transition('listening', 'reset');
  const res = await pt.retryNow();
  assert.equal(res.code, 'task_canceled');
  assert.equal(state.fsm.phase, 'listening', 'FSM must not get stuck in thinking');
  assert.equal(pt.items.length, 0);
  state.taskTracker.dispose();
});

test('voice.listen.start cancels lingering pendingGoodbye so old timer cannot kill a new call', async () => {
  const agents = new Map();
  const { state } = makeBaseState(agents);
  state.liveMode = false;
  state.pendingGoodbye = true;
  state.goodbyeGen = 4;
  state.callGen = 2;
  state.idleWatchdog = { active: false, start() { this.active = true; }, stop() { this.active = false; }, touchActivity() {} };
  const handlers = createRpcHandlers(state, neverTimeout, '', silentLogger);

  const startRes = handlers['voice.listen.start']({ mode: 'live', sessionId: 'origin-1' });
  assert.equal(startRes.ok, true);
  assert.equal(state.pendingGoodbye, false);
  assert.equal(state.goodbyeGen, 5);
  assert.equal(state.callGen, 3);
  state.taskTracker.dispose();
});

test('goodbye during active task warns with varied non-repeating phrases before hanging up', async () => {
  const {
    GOODBYE_ACTIVE_TASK_RU,
    GOODBYE_ACTIVE_TASK_EN,
    pickGoodbyeWithActiveTaskText,
    isGoodbyeConfirmPhrase,
  } = require('../packages/shared/text-utils.js');
  const { handleGoodbyeWithTaskCheck } = require('../packages/orchestrator/src/transport/helper-process.js');
  const { VoiceChat } = require('../packages/orchestrator/src/core/voice-chat.js');

  assert.equal(GOODBYE_ACTIVE_TASK_RU.length, 4);
  assert.equal(GOODBYE_ACTIVE_TASK_EN.length, 3);
  let prev = -1;
  for (let i = 0; i < 12; i += 1) {
    const p = pickGoodbyeWithActiveTaskText('ru', prev);
    assert.notEqual(p.index, prev, 'must not repeat the same warning back-to-back');
    assert.ok(GOODBYE_ACTIVE_TASK_RU.includes(p.text));
    prev = p.index;
  }
  assert.equal(isGoodbyeConfirmPhrase('расходимся'), true);
  assert.equal(isGoodbyeConfirmPhrase('Подтверждаю, расходимся.'), true);
  assert.equal(isGoodbyeConfirmPhrase('пока-пока'), true);
  assert.equal(isGoodbyeConfirmPhrase('оставляем, пусть идёт'), true);
  assert.equal(isGoodbyeConfirmPhrase('пусть работает'), true);
  assert.equal(isGoodbyeConfirmPhrase('wrap up'), true);
  assert.equal(isGoodbyeConfirmPhrase('останови задачу'), false);

  const agents = new Map();
  const ag = makeFakeAgent('sess-gb', { status: 'running' });
  agents.set('sess-gb', ag);
  const { state } = makeBaseState(agents);
  const spoken = [];
  state.queue = { active: null, pending: [], push(t) { spoken.push(t); return true; }, cancelAll() {} };
  const task = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Длинная задача' });
  await state.threads.message('sess-gb', 'Длинная задача', { task });

  // First goodbye defers hang-up and speaks warning while keeping call alive
  const ended1 = handleGoodbyeWithTaskCheck(state, neverTimeout, 'До связи!', 'ru', silentLogger);
  assert.equal(ended1, false);
  assert.equal(state.goodbyeConfirmPending, true);
  assert.equal(state.pendingGoodbye, false);
  assert.equal(state.liveMode, true);
  assert.ok(GOODBYE_ACTIVE_TASK_RU.includes(spoken[0]));

  // VoiceChat goodbye action also warns once instead of calling beginGoodbye
  let beginCalled = 0;
  state.goodbyeConfirmPending = false;
  state.beginGoodbye = () => { beginCalled += 1; };
  state.svc.llm = {
    stream: async function* () {
      yield { type: 'text-delta', text: '{"action":"goodbye","text":"До связи!"}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  state.svc.agentDefaultModel = { currentSelection: () => ({ provider: 'mock', model: 'fast' }) };
  const vc = new VoiceChat(state, neverTimeout, silentLogger);
  const r1 = await vc.respond('Пока');
  assert.equal(r1.action, 'goodbye_warn');
  assert.equal(beginCalled, 0);
  assert.equal(state.goodbyeConfirmPending, true);

  // Second goodbye confirms and ends the call (task keeps running)
  const r2 = await vc.respond('Да, расходимся');
  assert.equal(r2.action, 'goodbye');
  assert.equal(beginCalled, 1);
  assert.equal(state.goodbyeConfirmPending, false);
  assert.equal(ag.cancels.length, 0);

  // Stop-and-end flow during goodbyeConfirmPending: stops the task AND calls beginGoodbye
  const { isGoodbyeStopTaskPhrase } = require('../packages/shared/text-utils.js');
  const { IntentRouter } = require('../packages/orchestrator/src/core/intent-router.js');
  assert.equal(isGoodbyeStopTaskPhrase('да, останови'), true);
  assert.equal(isGoodbyeStopTaskPhrase('да, задачу надо остановить'), true);
  assert.equal(isGoodbyeStopTaskPhrase('заверши задачу'), true);
  assert.equal(isGoodbyeStopTaskPhrase('завершай задачу'), true);
  assert.equal(isGoodbyeStopTaskPhrase('stop it'), true);
  assert.equal(isGoodbyeStopTaskPhrase('расходимся'), false);
  assert.equal(isGoodbyeStopTaskPhrase('пусть работает'), false);

  state.taskTracker.onSessionEvent('sess-gb', { type: 'turn/start', data: { turn: 1 } });
  state.taskTracker.onInboxClaimed('sess-gb', { id: ag.sent[0].msg.id, source: { kind: 'plugin:voice' } }, 1);
  state.goodbyeConfirmPending = true;
  state.goodbyeConfirmAt = Date.now();
  let gbMessage = '';
  state.beginGoodbye = (m) => { beginCalled += 1; gbMessage = m; };
  const router = new IntentRouter(state, neverTimeout, silentLogger);
  const stopAndEnd = await router.execute('останови задачу', { verb: 'interrupt', explicit: true });
  assert.equal(stopAndEnd.ok, true);
  assert.equal(ag.cancels.length, 1);
  assert.equal(beginCalled, 2);
  assert.match(gbMessage, /Останавливаю задачу и завершаю звонок/);

  // Regression: client calling voice.listen.start({ ifNeeded: true }) after the warning TTS
  // MUST NOT wipe goodbyeConfirmPending (caused infinite goodbye warning loop in live call).
  state.liveMode = true;
  state.pendingGoodbye = false;
  state.goodbyeConfirmPending = true;
  state.goodbyeConfirmAt = Date.now();
  state.idleWatchdog = { active: true, start() {}, stop() {}, touchActivity() {} };
  const handlers = createRpcHandlers(state, neverTimeout, '', silentLogger);
  const res = handlers['voice.listen.start']({ mode: 'live', commit: 'vad', ifNeeded: true, sessionId: 'origin-1' });
  assert.equal(res.ok, true);
  assert.equal(state.goodbyeConfirmPending, true, 'ifNeeded resume MUST preserve goodbyeConfirmPending');

  state.taskTracker.dispose();
});

test('mid-warning barge-in with "пока" or "завершай задачу" cuts off warning immediately and finishes flow', async () => {
  const { peekWsFrame } = require('../packages/orchestrator/src/transport/helper-process.js');
  const { deterministicRoute } = require('../packages/shared/text-utils.js');
  assert.deepEqual(deterministicRoute('завершай задачу'), { verb: 'interrupt', explicit: true });
  assert.deepEqual(deterministicRoute('заверши задачу'), { verb: 'interrupt', explicit: true });

  // Case A: barge in with "пока" while warning TTS is still active -> cancels warning & ends call immediately
  const agentsA = new Map();
  const agA = makeFakeAgent('sess-ba', { status: 'running' });
  agentsA.set('sess-ba', agA);
  const { state: stA } = makeBaseState(agentsA);
  let canceledA = 0;
  const pushedA = [];
  stA.queue = {
    active: { id: 'warn-1', text: 'warning' },
    pending: [],
    cancelAll() { canceledA += 1; this.active = null; },
    push(t) { pushedA.push(t); this.active = { id: 'gb-1', text: t }; return true; },
  };
  const tA = stA.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Долгая A' });
  await stA.threads.message('sess-ba', 'Долгая A', { task: tA });
  stA.goodbyeConfirmPending = true;
  stA.goodbyeConfirmAt = Date.now();
  const enc = new TextEncoder();
  peekWsFrame(stA, neverTimeout, enc.encode(JSON.stringify({ type: 'stt.committed', text: 'пока' })), silentLogger);
  assert.equal(canceledA, 1, 'warning TTS must be canceled immediately');
  assert.equal(stA.pendingGoodbye, true, 'call enters goodbye immediately without waiting for warning');
  assert.equal(agA.cancels.length, 0, 'task keeps running on second goodbye');
  stA.taskTracker.dispose();

  // Case B: barge in with "завершай задачу" while warning TTS is still active -> cancels warning, stops task, ends call
  const agentsB = new Map();
  const agB = makeFakeAgent('sess-bb', { status: 'running' });
  agentsB.set('sess-bb', agB);
  const { state: stB } = makeBaseState(agentsB);
  let canceledB = 0;
  const pushedB = [];
  stB.queue = {
    active: { id: 'warn-2', text: 'warning' },
    pending: [],
    cancelAll() { canceledB += 1; this.active = null; },
    push(t) { pushedB.push(t); this.active = { id: 'gb-2', text: t }; return true; },
  };
  const tB = stB.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Долгая B' });
  const rB = await stB.threads.message('sess-bb', 'Долгая B', { task: tB });
  stB.taskTracker.onSessionEvent('sess-bb', { type: 'turn/start', data: { turn: 1 } });
  stB.taskTracker.onInboxClaimed('sess-bb', { id: rB.wakeId, source: { kind: 'plugin:voice' } }, 1);
  stB.goodbyeConfirmPending = true;
  stB.goodbyeConfirmAt = Date.now();
  peekWsFrame(stB, neverTimeout, enc.encode(JSON.stringify({ type: 'stt.committed', text: 'завершай задачу' })), silentLogger);
  assert.ok(canceledB >= 1, 'warning TTS must be canceled immediately on barge-in');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(agB.cancels.length, 1, 'task must be stopped safely');
  assert.equal(stB.pendingGoodbye, true, 'call must end right after stopping the task');
  assert.match(pushedB[0], /Останавливаю задачу и завершаю звонок/);
  stB.taskTracker.dispose();
});

test('VoiceChat sees active goodbyeConfirmPending context, clears it on answer, and barge-in verify window >= 2000ms', async () => {
  const { VoiceChat } = require('../packages/orchestrator/src/core/voice-chat.js');
  const { TIMING } = require('../packages/shared/defaults.js');
  assert.ok(TIMING.BARGE_IN_VERIFY_MS >= 2000, 'give local STT enough time to decode short barge-in words');

  const agents = new Map();
  const { state } = makeBaseState(agents);
  state.goodbyeConfirmPending = true;
  state.goodbyeConfirmAt = Date.now();
  state.queue = { active: null, pending: [], push() { return true; }, cancelAll() {} };
  state.svc.llm = {
    stream: async function* () {
      yield { type: 'text-delta', text: '{"action":"answer","text":"Хорошо, остаёмся на связи."}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  state.svc.agentDefaultModel = { currentSelection: () => ({ provider: 'mock', model: 'fast' }) };

  const vc = new VoiceChat(state, neverTimeout, silentLogger);
  const sys = vc.buildSystem(false);
  assert.match(sys, /Сейчас открыто подтверждение прощания/);
  assert.match(sys, /аривидерчи/i);

  const ans = await vc.respond('Ладно, не ухожу, расскажи как дела');
  assert.equal(ans.action, 'answer');
  assert.equal(state.goodbyeConfirmPending, false, 'normal answer clears pending goodbye confirmation');
  assert.doesNotMatch(vc.buildSystem(false), /Сейчас открыто подтверждение прощания/);
  state.taskTracker.dispose();
});

test('barge-in sends listen.commit to flush trapped short word from local STT and bridge handles it', () => {
  const { createMicController } = require('../packages/client/src/audio/mic.js');
  const { BrowserSession } = require('../voice-link/core/bridge.js');

  const sentWs = [];
  const store = createStore();
  store.set({ liveActive: true, userMuted: false, phase: 'speaking' });
  let resumed = 0;
  const mic = createMicController({
    store,
    probe: () => [],
    getLiveGen: () => 1,
    ws: { sendJson: (m) => sentWs.push(m) },
    playback: { pauseActive: () => true, resumePaused: () => { resumed += 1; } },
  });

  assert.equal(mic.pausePlaybackForBargeIn(), true);
  assert.equal(mic.state.bargePaused, true);
  // Simulate timeout before partial arrives -> flushes listen.commit before suppressing mic again
  mic.resumePlaybackAfterBargeNoise();
  assert.equal(sentWs.some((m) => m.type === 'listen.commit'), true);
  assert.equal(resumed, 1);
  assert.equal(mic.state.suppress, true);

  // Verify bridge dispatches listen.commit to active STT session
  let committed = 0;
  const sess = new BrowserSession({
    connId: 'c1',
    url: '/__dsh-voice-live/ws?t=tok',
    emitControl() {},
    emitBytes() {},
    onClosed() {},
  });
  sess.helloOk = true;
  sess.listening = true;
  sess.stt = { stopped: false, commit: () => { committed += 1; } };
  sess._onControlMessage({ type: 'listen.commit' }, 'browser');
  assert.equal(committed, 1);
});

test('stuck stt.partial "Пока" during goodbyeConfirmPending sends listen.commit and completes hang-up', async () => {
  const { peekWsFrame } = require('../packages/orchestrator/src/transport/helper-process.js');
  const agents = new Map();
  const ag = makeFakeAgent('sess-p', { status: 'running' });
  agents.set('sess-p', ag);
  const { state } = makeBaseState(agents);
  const tunnelSent = [];
  const pushed = [];
  state.tunnel = { sendJson: (m) => tunnelSent.push(m) };
  state.queue = {
    active: null,
    pending: [],
    cancelAll() { this.active = null; },
    push(t) { pushed.push(t); this.active = { id: 'gb-p', text: t }; return true; },
  };
  const timers = [];
  const fakeCtx = {
    timeout(ms) {
      return new Promise((resolve) => timers.push({ ms, resolve }));
    },
  };
  state.goodbyeConfirmPending = true;
  state.goodbyeConfirmAt = Date.now();
  const enc = new TextEncoder();
  peekWsFrame(state, fakeCtx, enc.encode(JSON.stringify({ type: 'stt.partial', text: 'Пока' })), silentLogger);
  assert.equal(state.pendingGoodbye, false, 'must wait briefly before committing partial');

  // Fire 550ms commit timer -> host sends listen.commit to flush tinyasr
  assert.equal(timers[0].ms, 550);
  timers[0].resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(tunnelSent.some((m) => m.type === 'listen.commit'), true);

  // If tinyasr still did not commit after 300ms -> completes goodbye from partial directly
  assert.equal(timers[1].ms, 300);
  timers[1].resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(state.pendingGoodbye, true);
  assert.equal(state.goodbyeConfirmPending, false);
  assert.match(pushed[0], /До связи/);
  state.taskTracker.dispose();
});

test('IntentRouter interrupt outside goodbyeConfirmPending speaks confirmation and releases thinking', async () => {
  const { IntentRouter } = require('../packages/orchestrator/src/core/intent-router.js');
  const agents = new Map();
  const ag = makeFakeAgent('sess-int', { status: 'running' });
  agents.set('sess-int', ag);
  const { state } = makeBaseState(agents);
  const spoken = [];
  state.fsm.phase = 'thinking';
  state.queue = { active: null, pending: [], push(t) { spoken.push(t); return false; }, cancelAll() {} };
  const t = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Задача 60с' });
  const sent = await state.threads.message('sess-int', 'Задача 60с', { task: t });
  state.taskTracker.onSessionEvent('sess-int', { type: 'turn/start', data: { turn: 1 } });
  state.taskTracker.onInboxClaimed('sess-int', { id: sent.wakeId, source: { kind: 'plugin:voice' } }, 1);

  const router = new IntentRouter(state, neverTimeout, silentLogger);
  const res = await router.execute('Останови.', { verb: 'interrupt' });
  assert.equal(res.ok, true);
  assert.equal(ag.cancels.length, 1);
  assert.equal(spoken.length, 1);
  assert.match(spoken[0], /останавливаю текущую задачу/i);
  assert.equal(state.fsm.phase, 'listening', 'must not stay stuck in thinking when queue cannot play');
  state.taskTracker.dispose();
});

test('VoiceChat clarifying re-ask preserves goodbyeConfirmPending so subsequent "Останови." stops and ends call', async () => {
  const { VoiceChat } = require('../packages/orchestrator/src/core/voice-chat.js');
  const { IntentRouter } = require('../packages/orchestrator/src/core/intent-router.js');
  const agents = new Map();
  const ag = makeFakeAgent('sess-reask', { status: 'running' });
  agents.set('sess-reask', ag);
  const { state } = makeBaseState(agents);
  let gbCalls = 0;
  let gbMsg = '';
  state.beginGoodbye = (m) => { gbCalls += 1; gbMsg = m; return true; };
  state.queue = { active: null, pending: [], push() { return true; }, cancelAll() {} };
  const t = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Задача на минуту' });
  const sent = await state.threads.message('sess-reask', 'Задача на минуту', { task: t });
  state.taskTracker.onSessionEvent('sess-reask', { type: 'turn/start', data: { turn: 1 } });
  state.taskTracker.onInboxClaimed('sess-reask', { id: sent.wakeId, source: { kind: 'plugin:voice' } }, 1);
  state.goodbyeConfirmPending = true;
  state.goodbyeConfirmAt = Date.now();
  state.svc.llm = {
    stream: async function* () {
      yield { type: 'text-delta', text: '{"action":"answer","text":"Я всё еще выполняю задачу в фоне. Хочешь, чтобы я остановила её или оставила работать?"}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  state.svc.agentDefaultModel = { currentSelection: () => ({ provider: 'mock', model: 'fast' }) };

  const vc = new VoiceChat(state, neverTimeout, silentLogger);
  const reask = await vc.respond('Приведи задачу.');
  assert.equal(reask.action, 'answer');
  assert.equal(state.goodbyeConfirmPending, true, 'clarifying re-ask must keep goodbyeConfirmPending alive');

  const router = new IntentRouter(state, neverTimeout, silentLogger);
  const stopRes = await router.execute('Останови.', { verb: 'interrupt' });
  assert.equal(stopRes.ok, true);
  assert.equal(ag.cancels.length, 1);
  assert.equal(gbCalls, 1);
  assert.match(gbMsg, /Останавливаю задачу и завершаю звонок/);
  state.taskTracker.dispose();
});

test('standalone stuck stt.partial "Пока" outside goodbyeConfirmPending triggers goodbye and ignores late echo commit', async () => {
  const { peekWsFrame } = require('../packages/orchestrator/src/transport/helper-process.js');
  const agents = new Map();
  const ag = makeFakeAgent('sess-sg', { status: 'running' });
  agents.set('sess-sg', ag);
  const { state } = makeBaseState(agents);
  const tunnelSent = [];
  const pushed = [];
  state.tunnel = { sendJson: (m) => tunnelSent.push(m) };
  state.queue = {
    active: null,
    pending: [],
    cancelAll() { this.active = null; },
    push(t) { pushed.push(t); this.active = { id: 'gb-sg', text: t }; return true; },
  };
  const timers = [];
  const fakeCtx = {
    timeout(ms) {
      return new Promise((resolve) => timers.push({ ms, resolve }));
    },
  };
  const t = state.taskTracker.createTask({ originSessionId: 'origin-1', text: 'Активная задача' });
  await state.threads.message('sess-sg', 'Активная задача', { task: t });
  state.goodbyeConfirmPending = false;
  const enc = new TextEncoder();

  peekWsFrame(state, fakeCtx, enc.encode(JSON.stringify({ type: 'stt.partial', text: 'Пока' })), silentLogger);
  assert.equal(timers[0].ms, 1200);
  timers[0].resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(tunnelSent.some((m) => m.type === 'listen.commit'), true);

  assert.equal(timers[1].ms, 350);
  timers[1].resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(state.goodbyeConfirmPending, true);
  assert.equal(state.pendingGoodbye, false);
  assert.equal(pushed.length, 1);

  // Delayed echo commit "Пока." right after fallback warning MUST NOT immediately hang up!
  peekWsFrame(state, fakeCtx, enc.encode(JSON.stringify({ type: 'stt.committed', text: 'Пока.' })), silentLogger);
  assert.equal(state.pendingGoodbye, false);
  assert.equal(state.goodbyeConfirmPending, true);
  state.taskTracker.dispose();
});

test('noise partial or noise commit does not cancel pending goodbye partial timer', async () => {
  const { peekWsFrame } = require('../packages/orchestrator/src/transport/helper-process.js');
  const agents = new Map();
  const ag = makeFakeAgent('sess-np', { status: 'running' });
  agents.set('sess-np', ag);
  const { state } = makeBaseState(agents);
  const tunnelSent = [];
  const pushed = [];
  state.tunnel = { sendJson: (m) => tunnelSent.push(m) };
  state.queue = {
    active: null,
    pending: [],
    cancelAll() { this.active = null; },
    push(t) { pushed.push(t); this.active = { id: 'gb-np', text: t }; return true; },
  };
  const timers = [];
  const fakeCtx = {
    timeout(ms) {
      return new Promise((resolve) => timers.push({ ms, resolve }));
    },
  };
  state.goodbyeConfirmPending = true;
  state.goodbyeConfirmAt = Date.now();
  const enc = new TextEncoder();

  peekWsFrame(state, fakeCtx, enc.encode(JSON.stringify({ type: 'stt.partial', text: 'Пока' })), silentLogger);
  // Punctuation/noise partial and noise commit MUST NOT kill the pending timer!
  peekWsFrame(state, fakeCtx, enc.encode(JSON.stringify({ type: 'stt.partial', text: '...' })), silentLogger);
  peekWsFrame(state, fakeCtx, enc.encode(JSON.stringify({ type: 'stt.committed', text: 'хм' })), silentLogger);
  await new Promise((r) => setImmediate(r));
  assert.equal(timers[0].ms, 550);
  timers[0].resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(tunnelSent.some((m) => m.type === 'listen.commit'), true);
  assert.equal(timers[1].ms, 300);
  timers[1].resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(state.pendingGoodbye, true);
  assert.match(pushed[0], /До связи/);
  state.taskTracker.dispose();
});

test('English localization covers TaskTracker, VoiceChat fallbacks, handlers, and LiveCallButton stop tip', async () => {
  const { VoiceChat } = require('../packages/orchestrator/src/core/voice-chat.js');
  const { IntentRouter } = require('../packages/orchestrator/src/core/intent-router.js');
  const agents = new Map();
  const { state } = makeBaseState(agents);
  state.voice.language = 'en';
  const spoken = [];
  state.queue = { active: null, pending: [], push(t) { spoken.push(t); return true; }, cancelAll() {} };

  const missing = await state.taskTracker.cancelTask('no-such-id');
  assert.equal(missing.ok, false);
  assert.equal(missing.message, 'Could not confirm which task is running.');

  const router = new IntentRouter(state, neverTimeout, silentLogger);
  const intRes = await router.execute('stop task', { verb: 'interrupt', explicit: true });
  assert.equal(intRes.ok, false);
  assert.equal(spoken[0], 'Could not confirm which task is running.');

  state.svc.llm = null;
  const vc = new VoiceChat(state, neverTimeout, silentLogger);
  const vcRes = await vc.respond('Hello');
  assert.equal(vcRes.ok, false);
  assert.match(spoken[1], /active model is currently unavailable/i);

  const handlers = createRpcHandlers(state, neverTimeout, '', silentLogger);
  const savedTracker = state.taskTracker;
  state.taskTracker = null;
  const cancelUnavail = handlers['voice.task.cancel']({ taskId: 'x' });
  assert.equal(cancelUnavail.ok, false);
  assert.equal(cancelUnavail.message, 'Could not confirm which task is running.');
  state.taskTracker = savedTracker;

  const btnSrc = fs.readFileSync(path.join(__dirname, '../packages/client/src/ui/LiveCallButton.js'), 'utf8');
  assert.match(btnSrc, /Hold Stop to start voice chat/);
  assert.match(btnSrc, /Start live voice chat/);
  assert.match(btnSrc, /End live chat/);
  state.taskTracker.dispose();
});

test('resolveUiLocale maps ru->ru, en->en, and any other/empty locale to en; snapshotState reads DSH locale', () => {
  const { resolveUiLocale } = require('../packages/shared/text-utils.js');
  const { snapshotState } = require('../packages/orchestrator/src/rpc/handlers.js');
  assert.equal(resolveUiLocale('ru'), 'ru');
  assert.equal(resolveUiLocale('ru-RU'), 'ru');
  assert.equal(resolveUiLocale('RU_ru'), 'ru');
  assert.equal(resolveUiLocale('en'), 'en');
  assert.equal(resolveUiLocale('en-US'), 'en');
  assert.equal(resolveUiLocale('zh'), 'en');
  assert.equal(resolveUiLocale('zh-CN'), 'en');
  assert.equal(resolveUiLocale('de'), 'en');
  assert.equal(resolveUiLocale(''), 'en');
  assert.equal(resolveUiLocale(undefined), 'en');

  const agents = new Map();
  const { state } = makeBaseState(agents);
  state.voice.language = 'ru';
  let pref = 'en';
  state.svc.settings = { get: (ns) => (ns === 'locale' ? { preference: pref } : null) };
  assert.equal(snapshotState(state).uiLocale, 'en', 'DSH en overrides voice language');
  pref = 'zh';
  assert.equal(snapshotState(state).uiLocale, 'en', 'DSH zh falls back to en');
  pref = 'de';
  assert.equal(snapshotState(state).uiLocale, 'en', 'DSH de falls back to en');
  pref = 'ru';
  assert.equal(snapshotState(state).uiLocale, 'ru', 'DSH ru selects ru');
  pref = '';
  assert.equal(snapshotState(state).uiLocale, 'ru', 'absent DSH locale falls back to voice.language');
  state.taskTracker.dispose();
});
