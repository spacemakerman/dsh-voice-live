'use strict';
/* GENERATED FILE — DO NOT EDIT DIRECTLY.
 * Source: packages/orchestrator/src/index.js (+ packages/shared/*)
 * Rebuild: npm run build
 * NOTE: Exports the Cordis plugin OBJECT directly (not a function).
 */
module.exports = (function (__hostRequire, __pkgDir) {
  var __modules = {
  "packages/orchestrator/src/calls/call-store.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/protocol.js":"packages/shared/protocol.js","../../../shared/text-utils.js":"packages/shared/text-utils.js","../utils.js":"packages/orchestrator/src/utils.js","../tunnel/framing.js":"packages/orchestrator/src/tunnel/framing.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');
var { TIMING, CALLS_DIR_NAME, CALL_COMMAND_NAME, ENV_KEYS } = require('../../../shared/defaults.js');
var { ROUTER_REASONING_EFFORT } = require('../../../shared/protocol.js');
var { isNonEmptyString, buildVoicePersonaInstruction } = require('../../../shared/text-utils.js');
var { currentModel, collectStream, liveAgent } = require('../utils.js');
var { sendBrowserEvent } = require('../tunnel/framing.js');

var VOICE_CALL_SUMMARY_SYSTEM = [
  'Ты подводишь итог завершённого голосового разговора пользователя с ассистентом DeepSeek Harness.',
  'Напиши краткий, структурированный и понятный итог на русском языке (если весь разговор был на другом языке — на том языке):',
  '1–3 коротких предложения о сути обсуждения и, если были конкретные решения, задачи или открытые вопросы, перечисли их кратко через тире.',
  'Не используй markdown-заголовки, таблицы, эмодзи, длинные пути или хэши коммитов. Говори по делу и без воды.',
].join(' ');

function voiceCallsDir() {
  var env = (typeof process !== 'undefined' && process.env) ? process.env : {};
  if (isNonEmptyString(env[ENV_KEYS.CALLS_DIR])) return env[ENV_KEYS.CALLS_DIR];
  if (isNonEmptyString(env[ENV_KEYS.LEGACY_CALLS_DIR])) return env[ENV_KEYS.LEGACY_CALLS_DIR];
  return path.join(os.homedir(), '.dsh', CALLS_DIR_NAME);
}

function ensureCallSession(state) {
  if (!state) return null;
  if (!state.callSession) {
    var now = Date.now();
    var rand = Math.random().toString(36).slice(2, 7);
    state.callSession = {
      id: 'call-' + now + '-' + rand,
      startedAt: now,
      endedAt: 0,
      sessionId: state.boundSessionId || state.conversationId || null,
      entries: [],
    };
  } else if (!state.callSession.sessionId && (state.boundSessionId || state.conversationId)) {
    state.callSession.sessionId = state.boundSessionId || state.conversationId;
  }
  return state.callSession;
}

function recordCallEntry(state, role, text, kind) {
  if (!state || !state.liveMode) return;
  var s = isNonEmptyString(text) ? String(text).replace(/\s+/g, ' ').trim() : '';
  if (!s) return;
  var cs = ensureCallSession(state);
  if (!cs) return;
  cs.entries.push({
    ts: Date.now(),
    role: role === 'assistant' ? 'assistant' : 'user',
    kind: isNonEmptyString(kind) ? kind : 'voice',
    text: s,
  });
}

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function formatCallTime(ts) {
  var d = new Date(ts || Date.now());
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function formatCallStamp(ts) {
  var d = new Date(ts || Date.now());
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
    '_' + pad2(d.getHours()) + '-' + pad2(d.getMinutes()) + '-' + pad2(d.getSeconds());
}

function buildCallTranscriptText(entries) {
  var lines = [];
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    var who = e.role === 'assistant' ? 'Ассистент' : (e.kind === 'typed' ? 'Пользователь (текст)' : 'Пользователь');
    lines.push('[' + formatCallTime(e.ts) + '] ' + who + ': ' + e.text);
  }
  return lines.join('\n');
}

function buildCallSummaryFallback(entries, reason) {
  var isIdle = reason === 'idle';
  var userLines = [];
  var assistantCount = 0;
  for (var i = 0; i < entries.length; i++) {
    if (entries[i].role === 'user') userLines.push(entries[i].text);
    else assistantCount += 1;
  }
  var parts = [];
  if (isIdle) {
    parts.push('Связь автоматически завершена из-за отсутствия активности.');
  }
  if (!userLines.length && isIdle) {
    return parts[0];
  }
  parts.push('Сообщений: ' + entries.length + ' (пользователь: ' + userLines.length + ', ассистент: ' + assistantCount + ').');
  if (userLines.length) {
    var first = userLines[0];
    if (first.length > 120) first = first.slice(0, 120).trim() + '…';
    parts.push('Начали с: «' + first + '».');
  }
  return parts.join(' ');
}

function formatCallMarkdown(record) {
  var startStr = new Date(record.startedAt).toISOString();
  var endStr = new Date(record.endedAt).toISOString();
  var durSec = Math.max(0, Math.round((record.endedAt - record.startedAt) / 1000));
  var lines = [
    '# Итог голосового звонка',
    '',
    '- **ID:** `' + record.id + '`',
    '- **Начало:** ' + startStr,
    '- **Завершение:** ' + endStr + ' (' + durSec + ' с)',
    '- **Причина завершения:** ' + (record.reason || 'stop'),
  ];
  if (record.sessionId) lines.push('- **Сессия:** `' + record.sessionId + '`');
  lines.push('', '## Суммаризация', '', record.summary || 'Готовлю итог разговора…', '', '## Транскрибация', '');
  for (var i = 0; i < record.entries.length; i++) {
    var e = record.entries[i];
    var who = e.role === 'assistant' ? 'Ассистент' : (e.kind === 'typed' ? 'Пользователь (текст)' : 'Пользователь');
    lines.push('- **[' + formatCallTime(e.ts) + '] ' + who + ':** ' + e.text);
  }
  lines.push('');
  return lines.join('\n');
}

function writeCallMarkdown(record, logger) {
  try {
    var dir = voiceCallsDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch (_) { /* ignore on filesystems without POSIX modes */ }
    if (!record.filePath) {
      var shortId = String(record.id).slice(-5);
      record.fileName = 'call-' + formatCallStamp(record.endedAt) + '-' + shortId + '.md';
      record.filePath = path.join(dir, record.fileName);
    }
    var tmp = record.filePath + '.tmp';
    fs.writeFileSync(tmp, formatCallMarkdown(record), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (_) { /* ignore on filesystems without POSIX modes */ }
    fs.renameSync(tmp, record.filePath);
    return record.filePath;
  } catch (err) {
    (logger || console).error('[dsh-voice-live:call] transcript write failed: ' + String(err && err.message || err));
    return '';
  }
}

function parseCallMarkdown(raw, fileName, filePath) {
  if (!isNonEmptyString(raw)) return null;
  var text = String(raw).replace(/\r\n/g, '\n');
  var idM = text.match(/^-\s+\*\*ID:\*\*\s+`([^`]+)`/m);
  var startM = text.match(/^-\s+\*\*Начало:\*\*\s+(\S+)/m);
  var endM = text.match(/^-\s+\*\*Завершение:\*\*\s+(\S+)/m);
  var reasonM = text.match(/^-\s+\*\*Причина завершения:\*\*\s+(.+)$/m);
  var sessM = text.match(/^-\s+\*\*Сессия:\*\*\s+`([^`]+)`/m);
  var id = idM && idM[1] ? idM[1].trim() : '';
  if (!id) return null;
  var startedAt = startM && startM[1] ? (Date.parse(startM[1]) || 0) : 0;
  var endedAt = endM && endM[1] ? (Date.parse(endM[1]) || startedAt) : startedAt;
  var reason = reasonM && reasonM[1] ? reasonM[1].trim() : 'stop';
  var sessionId = sessM && sessM[1] ? sessM[1].trim() : null;
  var sumIdx = text.indexOf('\n## Суммаризация\n');
  var trIdx = text.indexOf('\n## Транскрибация\n');
  var summary = '';
  if (sumIdx >= 0) {
    var sumEnd = trIdx > sumIdx ? trIdx : text.length;
    summary = text.slice(sumIdx + '\n## Суммаризация\n'.length, sumEnd).trim();
  }
  var status = (summary && summary !== 'Готовлю итог разговора…') ? 'ready' : 'pending';
  if (status === 'pending') summary = '';
  var entries = [];
  if (trIdx >= 0) {
    var trBody = text.slice(trIdx + '\n## Транскрибация\n'.length);
    var lines = trBody.split('\n');
    var baseDate = new Date(startedAt || endedAt || Date.now());
    for (var i = 0; i < lines.length; i++) {
      var m = lines[i].match(/^-\s+\*\*\[(\d{2}:\d{2}:\d{2})\]\s+([^:*]+):\*\*\s*(.*)$/);
      if (!m) continue;
      var timeLabel = m[1];
      var who = m[2].trim();
      var body = m[3].trim();
      var tp = timeLabel.split(':');
      var entryDate = new Date(baseDate.getTime());
      entryDate.setHours(Number(tp[0]) || 0, Number(tp[1]) || 0, Number(tp[2]) || 0, 0);
      entries.push({
        ts: entryDate.getTime(),
        timeLabel: timeLabel,
        role: who === 'Ассистент' ? 'assistant' : 'user',
        kind: who.indexOf('текст') >= 0 ? 'typed' : 'voice',
        text: body,
      });
    }
  }
  return {
    id: id,
    status: status,
    startedAt: startedAt,
    endedAt: endedAt,
    reason: reason,
    sessionId: sessionId,
    count: entries.length,
    summary: summary,
    fileName: fileName || '',
    filePath: filePath || '',
    entries: entries,
  };
}

function upsertCallSummary(state, record) {
  if (!state || !record || !isNonEmptyString(record.id)) return;
  if (!Array.isArray(state.callSummaries)) state.callSummaries = [];
  var found = -1;
  for (var i = 0; i < state.callSummaries.length; i++) {
    if (state.callSummaries[i] && state.callSummaries[i].id === record.id) {
      found = i;
      break;
    }
  }
  if (found >= 0) state.callSummaries[found] = record;
  else state.callSummaries.push(record);
  state.callSummaries.sort(function (a, b) {
    return ((b && b.endedAt) || 0) - ((a && a.endedAt) || 0);
  });
  if (state.callSummaries.length > 200) state.callSummaries.length = 200;
}

function loadCallSummariesFromDisk(state) {
  if (!state) return 0;
  if (!Array.isArray(state.callSummaries)) state.callSummaries = [];
  try {
    var dir = voiceCallsDir();
    if (!fs.existsSync(dir)) return 0;
    var files = fs.readdirSync(dir);
    var byId = new Map();
    for (var k = 0; k < state.callSummaries.length; k++) {
      var ex = state.callSummaries[k];
      if (ex && isNonEmptyString(ex.id)) byId.set(ex.id, ex);
    }
    var loaded = 0;
    for (var i = 0; i < files.length; i++) {
      var fname = files[i];
      if (!/^call-.*\.md$/i.test(fname)) continue;
      var fpath = path.join(dir, fname);
      var raw = fs.readFileSync(fpath, 'utf8');
      var rec = parseCallMarkdown(raw, fname, fpath);
      if (!rec) continue;
      var existing = byId.get(rec.id);
      if (!existing || (existing.status === 'pending' && rec.status === 'ready')) {
        byId.set(rec.id, rec);
        loaded += 1;
      }
    }
    state.callSummaries = Array.from(byId.values());
    state.callSummaries.sort(function (a, b) {
      return ((b && b.endedAt) || 0) - ((a && a.endedAt) || 0);
    });
    if (state.callSummaries.length > 200) state.callSummaries.length = 200;
    return loaded;
  } catch (err) {
    return 0;
  }
}

function getLiveSession(state, ctx, sessionId) {
  if (!state || !isNonEmptyString(sessionId)) return null;
  var sessionsSvc = (state.svc && state.svc.sessions) || null;
  if (!sessionsSvc && ctx && typeof ctx.get === 'function') {
    try {
      sessionsSvc = ctx.get('sessions');
      if (sessionsSvc && state.svc) state.svc.sessions = sessionsSvc;
    } catch (e) { /* ignore */ }
  }
  if (sessionsSvc && typeof sessionsSvc.get === 'function') {
    try {
      var s = sessionsSvc.get(sessionId);
      if (s && typeof s.append === 'function') return s;
    } catch (e) { /* fall through */ }
  }
  if ((!state.svc || !state.svc.agents) && ctx && typeof ctx.get === 'function') {
    try {
      var ag = ctx.get('agents');
      if (ag && state.svc) state.svc.agents = ag;
    } catch (e) { /* ignore */ }
  }
  var agent = liveAgent(state, sessionId);
  if (agent && agent.session && typeof agent.session.append === 'function') return agent.session;
  return null;
}

function encodeCallMarkerArgs(record) {
  return JSON.stringify({
    callId: record.id,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    count: record.count,
    reason: record.reason || 'stop',
    fileName: record.fileName || '',
    sessionId: record.sessionId || null,
  });
}

function isSessionBlank(state, ctx, sess) {
  if (!sess) return false;
  var sq = (state && state.svc && state.svc.sessionQuery) || null;
  if (!sq && ctx && typeof ctx.get === 'function') {
    try {
      sq = ctx.get('sessionQuery');
      if (sq && state && state.svc) state.svc.sessionQuery = sq;
    } catch (e) { /* ignore */ }
  }
  if (sq && typeof sq.getListMetadata === 'function') {
    try {
      var meta = sq.getListMetadata(sess);
      if (meta && typeof meta.blank === 'boolean') return meta.blank === true;
    } catch (e) { /* fall through */ }
  }
  if (Array.isArray(sess.events)) {
    for (var i = 0; i < sess.events.length; i++) {
      if (sess.events[i] && sess.events[i].type === 'turn/start') return false;
    }
    return true;
  }
  return false;
}

function buildVoiceSessionTitle(record) {
  var prefix = 'Голосовой звонок';
  var entries = (record && Array.isArray(record.entries)) ? record.entries : [];
  var firstUser = '';
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    if (e && e.role === 'user' && isNonEmptyString(e.text)) {
      firstUser = String(e.text).replace(/\s+/g, ' ').trim();
      break;
    }
  }
  if (!firstUser) return prefix;
  if (firstUser.length > 38) {
    var cut = firstUser.slice(0, 38);
    var sp = cut.lastIndexOf(' ');
    firstUser = (sp > 16 ? cut.slice(0, sp) : cut).trim() + '…';
  }
  return prefix + ' · ' + firstUser;
}

function ensureVoiceSessionTitle(state, ctx, sess, record, logger) {
  if (!sess) return false;
  var titles = (state && state.svc && state.svc.sessionTitle) || null;
  if (!titles && ctx && typeof ctx.get === 'function') {
    try {
      titles = ctx.get('sessionTitle');
      if (titles && state && state.svc) state.svc.sessionTitle = titles;
    } catch (e) { /* ignore */ }
  }
  if (!titles || typeof titles.rename !== 'function') return false;
  try {
    var existing = typeof titles.get === 'function' ? titles.get(sess) : null;
    if (existing && isNonEmptyString(existing.title)) return false;
    titles.rename(sess, buildVoiceSessionTitle(record));
    return true;
  } catch (err) {
    (logger || console).log('[dsh-voice-live:call] session title skipped: ' + String(err && err.message || err));
    return false;
  }
}

function appendCallHistoryStart(state, ctx, record, logger) {
  var log = logger || console;
  if (!state || !record || !isNonEmptyString(record.sessionId)) return '';
  var sess = getLiveSession(state, ctx, record.sessionId);
  if (!sess) {
    log.log('[dsh-voice-live:call] history pin skipped (session not live): ' + record.sessionId);
    return '';
  }
  var commandId = 'vcall-' + record.id;
  var blankSession = isSessionBlank(state, ctx, sess);
  var openedTurn = false;
  try {
    // DSH keeps a session blank (hiding command cards and reusing the chat on "New chat")
    // until a turn/start event exists. DSH v4 requires turn numbers to start at 1 (strictly
    // lastTurn + 1); agent-loop will continue from turn 2 on the first real user turn.
    if (blankSession) {
      sess.append('turn/start', { turn: 1 });
      openedTurn = true;
    }
    sess.append('command/run', {
      commandId: commandId,
      name: CALL_COMMAND_NAME,
      args: encodeCallMarkerArgs(record),
      source: { kind: 'user' },
    });
    if (openedTurn) {
      sess.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      ensureVoiceSessionTitle(state, ctx, sess, record, log);
    }
    log.log('[dsh-voice-live:call] pinned in chat history: ' + record.sessionId + ' (' + commandId + (openedTurn ? ', materialized blank chat' : '') + ')');
    return commandId;
  } catch (err) {
    if (openedTurn) {
      try { sess.append('turn/end', { turn: 0, reason: { kind: 'completed' } }); } catch (_) {}
    }
    log.error('[dsh-voice-live:call] history command/run failed: ' + String(err && err.message || err));
    return '';
  }
}

function appendCallHistoryDone(state, ctx, sessionId, commandId, summaryText, logger) {
  if (!state || !isNonEmptyString(sessionId) || !isNonEmptyString(commandId)) return false;
  var sess = getLiveSession(state, ctx, sessionId);
  if (!sess) return false;
  try {
    sess.append('command/done', {
      commandId: commandId,
      kind: 'success',
      text: isNonEmptyString(summaryText) ? summaryText : 'Сводка голосового звонка готова.',
    });
    return true;
  } catch (err) {
    (logger || console).error('[dsh-voice-live:call] history command/done failed: ' + String(err && err.message || err));
    return false;
  }
}

function summarizeCallWithLlm(state, ctx, entries, reason) {
  var llm = state && state.svc && state.svc.llm;
  var model = currentModel(state && state.svc);
  var transcript = buildCallTranscriptText(entries);
  var paused = !!(state && state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause());
  if (transcript.length > 10000) transcript = transcript.slice(-10000);
  if (paused || !llm || !model.provider || typeof llm.stream !== 'function' || !transcript) {
    return Promise.resolve(buildCallSummaryFallback(entries, reason));
  }
  var persona = buildVoicePersonaInstruction(state);
  var system = persona ? (VOICE_CALL_SUMMARY_SYSTEM + '\n\n' + persona) : VOICE_CALL_SUMMARY_SYSTEM;
  var options = {
    provider: model.provider,
    model: model.model,
    purpose: 'voice-call-summary',
    reasoningEffort: ROUTER_REASONING_EFFORT,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Сделай краткий итог этого голосового диалога:\n\n' + transcript }] }],
    system: system,
    temperature: 0.2,
    maxTokens: 500,
  };
  var callP = Promise.resolve().then(function () {
    return collectStream(llm.stream(options));
  }).then(function (raw) {
    var cleaned = isNonEmptyString(raw) ? String(raw).trim() : '';
    if (!cleaned) return buildCallSummaryFallback(entries, reason);
    if (reason === 'idle' && !/неактив|отсутств/i.test(cleaned)) {
      return 'Связь автоматически завершена из-за отсутствия активности. ' + cleaned;
    }
    return cleaned;
  }, function () {
    return buildCallSummaryFallback(entries, reason);
  });
  var timerP = ctx.timeout(TIMING.CALL_SUMMARY_TIMEOUT_MS).then(function () {
    return buildCallSummaryFallback(entries, reason);
  });
  return Promise.race([callP, timerP]).catch(function () {
    return buildCallSummaryFallback(entries, reason);
  });
}

function finalizeCallSession(state, ctx, reason, logger) {
  var log = logger || console;
  if (!state || !state.callSession) return null;
  var cs = state.callSession;
  state.callSession = null;
  if (!Array.isArray(cs.entries) || !cs.entries.length) return null;
  var record = {
    id: cs.id,
    status: 'pending',
    startedAt: cs.startedAt,
    endedAt: Date.now(),
    reason: reason || 'stop',
    sessionId: cs.sessionId || state.boundSessionId || state.conversationId || null,
    count: cs.entries.length,
    summary: '',
    fileName: '',
    filePath: '',
    entries: cs.entries.slice(),
  };
  var hasUserTurn = record.entries.some(function (e) { return e && e.role === 'user'; });
  var idleOnly = record.reason === 'idle' && !hasUserTurn;
  if (idleOnly) {
    record.status = 'ready';
    record.summary = 'Связь автоматически завершена из-за отсутствия активности.';
  }
  writeCallMarkdown(record, log);
  state.lastCallSummary = record;
  upsertCallSummary(state, record);
  var markerCmdId = appendCallHistoryStart(state, ctx, record, log);
  state.captions.push('status', 'call transcript saved (' + record.count + ' msgs): ' + (record.fileName || record.id));
  sendBrowserEvent(state, { type: 'call.summary', summary: record });
  if (idleOnly) {
    if (markerCmdId) {
      appendCallHistoryDone(state, ctx, record.sessionId, markerCmdId, record.summary, log);
    }
    return record;
  }
  summarizeCallWithLlm(state, ctx, record.entries, record.reason).then(function (summaryText) {
    var updated = Object.assign({}, record, {
      status: 'ready',
      summary: summaryText || buildCallSummaryFallback(record.entries, record.reason),
    });
    writeCallMarkdown(updated, log);
    if (state.lastCallSummary && state.lastCallSummary.id === updated.id) {
      state.lastCallSummary = updated;
    }
    upsertCallSummary(state, updated);
    if (markerCmdId) {
      appendCallHistoryDone(state, ctx, updated.sessionId, markerCmdId, updated.summary, log);
    }
    log.log('[dsh-voice-live:call] summary ready: ' + (updated.filePath || updated.id));
    state.captions.push('status', 'call summary ready: ' + updated.summary.slice(0, 140));
    sendBrowserEvent(state, { type: 'call.summary', summary: updated });
  });
  return record;
}

module.exports = {
  voiceCallsDir: voiceCallsDir,
  ensureCallSession: ensureCallSession,
  recordCallEntry: recordCallEntry,
  formatCallMarkdown: formatCallMarkdown,
  parseCallMarkdown: parseCallMarkdown,
  writeCallMarkdown: writeCallMarkdown,
  upsertCallSummary: upsertCallSummary,
  loadCallSummariesFromDisk: loadCallSummariesFromDisk,
  buildCallSummaryFallback: buildCallSummaryFallback,
  buildVoiceSessionTitle: buildVoiceSessionTitle,
  isSessionBlank: isSessionBlank,
  finalizeCallSession: finalizeCallSession,
};
    }
  },
  "packages/orchestrator/src/catalog/cartesia-voices.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/catalog.js":"packages/shared/catalog.js","../config/credentials.js":"packages/orchestrator/src/config/credentials.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { CARTESIA_VOICES_VERSION } = require('../../../shared/catalog.js');
var { readCartesiaApiKey } = require('../config/credentials.js');

function normalizeCartesiaGender(gender) {
  var g = typeof gender === 'string' ? gender.trim().toLowerCase() : '';
  if (g === 'feminine' || g === 'female') return 'female';
  if (g === 'masculine' || g === 'male') return 'male';
  if (g === 'gender_neutral' || g === 'neutral') return 'neutral';
  return '';
}

function cartesiaVoiceLanguage(voice) {
  if (voice && typeof voice.language === 'string' && voice.language.trim()) {
    return voice.language.trim().toLowerCase();
  }
  if (voice && Array.isArray(voice.accents)) {
    for (var i = 0; i < voice.accents.length; i++) {
      var a = voice.accents[i];
      if (a && typeof a.locale === 'string' && a.locale.length) {
        return a.locale.split('-')[0].toLowerCase();
      }
    }
  }
  return '';
}

function normalizeCartesiaVoice(voice) {
  if (!voice || typeof voice !== 'object' || typeof voice.id !== 'string' || !voice.id) return null;
  var name = (typeof voice.name === 'string' && voice.name.trim()) ? voice.name.trim() : voice.id;
  return {
    id: voice.id,
    name: name,
    language: cartesiaVoiceLanguage(voice),
    gender: normalizeCartesiaGender(voice.gender),
  };
}

function fetchCartesiaVoices(state, refresh, deps) {
  var now = Date.now();
  if (!refresh && state.voiceCatalog && now - state.voiceCatalog.ts < TIMING.CARTESIA_VOICES_TTL_MS) {
    return Promise.resolve({ voices: state.voiceCatalog.voices, cached: true });
  }
  var key = (deps && deps.apiKey) || readCartesiaApiKey(state && state.svc && state.svc.credentials);
  if (!key) return Promise.reject(new Error('CARTESIA_API_KEY is not configured'));
  var fetchFn = (deps && deps.fetchFn) || (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) return Promise.reject(new Error('fetch is not available'));

  var items = [];
  var seen = {};
  var seenCursors = {};
  var pages = 0;

  function fetchPage(cursor) {
    pages += 1;
    var url = 'https://api.cartesia.ai/voices?limit=100' +
      (cursor ? '&starting_after=' + encodeURIComponent(cursor) : '');
    return fetchFn(url, {
      method: 'GET',
      headers: { 'X-API-Key': key, 'Cartesia-Version': CARTESIA_VOICES_VERSION },
    }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (txt) {
          throw new Error('Cartesia voices HTTP ' + res.status + ': ' + String(txt || '').slice(0, 240));
        });
      }
      return res.json();
    }).then(function (body) {
      var data = Array.isArray(body) ? body : (body && Array.isArray(body.data) ? body.data : []);
      for (var i = 0; i < data.length; i++) {
        var v = normalizeCartesiaVoice(data[i]);
        if (v && !seen[v.id]) {
          seen[v.id] = true;
          items.push(v);
        }
      }
      var next = body && typeof body.next_page === 'string' ? body.next_page : '';
      if (body && body.has_more && next && !seenCursors[next] && pages < 50) {
        seenCursors[next] = true;
        return fetchPage(next);
      }
      items.sort(function (a, b) {
        var la = a.language || 'zz';
        var lb = b.language || 'zz';
        if (la !== lb) return la < lb ? -1 : 1;
        var na = a.name.toLowerCase();
        var nb = b.name.toLowerCase();
        if (na === nb) return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
        return na < nb ? -1 : 1;
      });
      state.voiceCatalog = { ts: Date.now(), voices: items };
      return { voices: items, cached: false };
    });
  }
  return fetchPage(null);
}

module.exports = {
  normalizeCartesiaGender: normalizeCartesiaGender,
  cartesiaVoiceLanguage: cartesiaVoiceLanguage,
  normalizeCartesiaVoice: normalizeCartesiaVoice,
  fetchCartesiaVoices: fetchCartesiaVoices,
};
    }
  },
  "packages/orchestrator/src/config/credentials.js": {
    deps: {"../../../shared/protocol.js":"packages/shared/protocol.js","../../../shared/text-utils.js":"packages/shared/text-utils.js"},
    fn: function (module, exports, require, __dirname) {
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
    }
  },
  "packages/orchestrator/src/config/settings.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/catalog.js":"packages/shared/catalog.js","../../../shared/text-utils.js":"packages/shared/text-utils.js","../utils.js":"packages/orchestrator/src/utils.js"},
    fn: function (module, exports, require, __dirname) {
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
    }
  },
  "packages/orchestrator/src/core/captions.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING } = require('../../../shared/defaults.js');

function Captions(maxItems) {
  this.items = [];
  this.maxItems = maxItems || TIMING.CAPTIONS_MAX;
}

Captions.prototype.push = function (level, text) {
  this.items.push({ ts: Date.now(), level: level, text: text });
  if (this.items.length > this.maxItems) this.items.shift();
};

Captions.prototype.recent = function (n) {
  var k = (typeof n === 'number' && n > 0) ? n : 20;
  return this.items.slice(Math.max(0, this.items.length - k));
};

module.exports = { Captions: Captions };
    }
  },
  "packages/orchestrator/src/core/fsm.js": {
    deps: {"../../../shared/protocol.js":"packages/shared/protocol.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { FSM_LEGAL } = require('../../../shared/protocol.js');

function Fsm(logger) {
  this.phase = 'disconnected';
  this.logger = logger || console;
}

Fsm.prototype.transition = function (target, reason) {
  var legal = FSM_LEGAL[this.phase] || [];
  if (legal.indexOf(target) < 0) {
    this.logger.log('[dsh-voice-live] fsm: ignored ' + this.phase + ' -> ' + target + (reason ? ' (' + reason + ')' : ''));
    return;
  }
  if (this.phase !== target) {
    this.logger.log('[dsh-voice-live] fsm: ' + this.phase + ' -> ' + target + (reason ? ' (' + reason + ')' : ''));
  }
  this.phase = target;
};

function releaseThinking(state, id, reason) {
  var paused = !!(state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause());
  if (state.agentProgress && (!id || state.agentProgress.sessionId === id)) {
    if (paused) {
      state.agentProgress = Object.assign({}, state.agentProgress, { busy: false, paused: true, updatedAt: Date.now() });
    } else {
      state.agentProgress = null;
    }
  }
  if (state.fsm && state.fsm.phase === 'thinking') {
    state.fsm.transition((!paused && (state.listening || state.liveMode)) ? 'listening' : (state.conn ? 'ready' : 'disconnected'), reason || 'thinking-done');
  }
}

module.exports = {
  Fsm: Fsm,
  releaseThinking: releaseThinking,
};
    }
  },
  "packages/orchestrator/src/core/idle-watchdog.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/text-utils.js":"packages/shared/text-utils.js","../calls/call-store.js":"packages/orchestrator/src/calls/call-store.js","../tunnel/framing.js":"packages/orchestrator/src/tunnel/framing.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { isNonEmptyString, buildVoicePersonaInstruction } = require('../../../shared/text-utils.js');
var { recordCallEntry, finalizeCallSession } = require('../calls/call-store.js');
var { sendBrowserEvent } = require('../tunnel/framing.js');

function langBase(state) {
  var lang = state && state.voice && typeof state.voice.language === 'string'
    ? state.voice.language.trim().toLowerCase().split('-')[0]
    : 'ru';
  return lang || 'ru';
}

function defaultIdleWarnText(state) {
  if (langBase(state) === 'en') {
    return 'Are you still there? If I do not hear from you, I will disconnect in a couple of minutes.';
  }
  return 'Вы ещё здесь? Если не будет новых команд, я отключусь через пару минут.';
}

function defaultIdleDropText(state) {
  if (langBase(state) === 'en') {
    return 'Voice call ended automatically due to inactivity.';
  }
  return 'Связь автоматически завершена из-за отсутствия активности.';
}

function buildIdleCheckInPrompt(state) {
  var lang = langBase(state);
  var persona = buildVoicePersonaInstruction(state);
  var base = lang === 'en'
    ? 'You are a live voice assistant. The user has been silent for 10 minutes. Say ONE short, warm, natural sentence asking if they are still there and letting them know you will disconnect automatically in a couple of minutes if there are no new commands. Plain text only, no markdown, no quotes.'
    : 'Ты голосовой ассистент в живом звонке. Пользователь молчит уже 10 минут. Скажи ОДНУ короткую, тёплую и естественную фразу: спроси, здесь ли он, и предупреди, что если не будет новых команд, ты отключишься через пару минут. Верни только текст для озвучивания, без JSON, без кавычек и без markdown.';
  return persona ? (base + ' ' + persona) : base;
}

function IdleWatchdog(state, ctx, logger, opts) {
  var o = opts || {};
  this.state = state;
  this.ctx = ctx;
  this.logger = logger || console;
  this.warnMs = (typeof o.warnMs === 'number' && o.warnMs > 0) ? o.warnMs : TIMING.IDLE_WARN_MS;
  this.dropMs = (typeof o.dropMs === 'number' && o.dropMs > 0) ? o.dropMs : TIMING.IDLE_DROP_MS;
  this.tickMs = (typeof o.tickMs === 'number' && o.tickMs > 0) ? o.tickMs : 1000;
  this.nowFn = typeof o.nowFn === 'function' ? o.nowFn : function () { return Date.now(); };
  this.setIntervalFn = typeof o.setIntervalFn === 'function' ? o.setIntervalFn : setInterval;
  this.clearIntervalFn = typeof o.clearIntervalFn === 'function' ? o.clearIntervalFn : clearInterval;
  this.timer = null;
  this.active = false;
  this.lastActivityAt = 0;
  this.warnedAt = 0;
  this.warnInFlight = false;
  this.gen = 0;
}

IdleWatchdog.prototype._clearTimer = function () {
  if (this.timer) {
    try { this.clearIntervalFn(this.timer); } catch (_) { /* ignore */ }
    this.timer = null;
  }
};

IdleWatchdog.prototype.start = function () {
  var now = this.nowFn();
  this.gen += 1;
  this.active = true;
  this.lastActivityAt = now;
  this.warnedAt = 0;
  this.warnInFlight = false;
  if (this.state) {
    this.state.idleWarning = null;
    this.state.lastIdleNotice = '';
  }
  this._clearTimer();
  var self = this;
  this.timer = this.setIntervalFn(function () {
    self.tick();
  }, this.tickMs);
  if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
};

IdleWatchdog.prototype.stop = function () {
  this.gen += 1;
  this.active = false;
  this.lastActivityAt = 0;
  this.warnedAt = 0;
  this.warnInFlight = false;
  this._clearTimer();
  if (this.state) {
    this.state.idleWarning = null;
  }
};

IdleWatchdog.prototype.touchActivity = function () {
  if (!this.active) return;
  this.gen += 1;
  this.lastActivityAt = this.nowFn();
  this.warnedAt = 0;
  this.warnInFlight = false;
  if (this.state) {
    this.state.idleWarning = null;
    if (this.state.lastIdleNotice) this.state.lastIdleNotice = '';
  }
};

IdleWatchdog.prototype._deliverWarning = function (text, warnedAt) {
  var st = this.state;
  if (!st || !st.liveMode) return;
  var msg = isNonEmptyString(text) ? text.trim() : defaultIdleWarnText(st);
  st.idleWarning = { text: msg, warnedAt: warnedAt, dropAt: warnedAt + this.dropMs };
  st.lastIdleNotice = msg;
  recordCallEntry(st, 'assistant', msg, 'idle-warn');
  if (st.captions) st.captions.push('status', msg);
  this.logger.log('[dsh-voice-live:idle] warning sent: ' + msg);
  sendBrowserEvent(st, { type: 'call.idle.warning', text: msg, warnedAt: warnedAt, dropInMs: this.dropMs });
  if (st.queue && typeof st.queue.push === 'function') {
    st.queue.push(msg, 1, { source: 'system' });
  }
};

IdleWatchdog.prototype._triggerWarning = function (now) {
  var self = this;
  var st = this.state;
  this.warnedAt = now;
  this.warnInFlight = true;
  var myGen = ++this.gen;
  var fallback = defaultIdleWarnText(st);
  var paused = !!(st.pendingTurns && typeof st.pendingTurns.hasActivePause === 'function' && st.pendingTurns.hasActivePause());
  var canAskAgent = !paused && st.voiceChat && typeof st.voiceChat.idleCheckIn === 'function' && (!st.voice || st.voice.fastChat !== false);

  if (!canAskAgent) {
    this.warnInFlight = false;
    this._deliverWarning(fallback, now);
    return Promise.resolve(fallback);
  }

  return Promise.resolve().then(function () {
    return st.voiceChat.idleCheckIn(fallback);
  }).then(function (reply) {
    if (!self.active || !st.liveMode || self.gen !== myGen) return '';
    self.warnInFlight = false;
    var text = isNonEmptyString(reply) ? reply.trim() : fallback;
    self._deliverWarning(text, now);
    return text;
  }, function () {
    if (!self.active || !st.liveMode || self.gen !== myGen) return '';
    self.warnInFlight = false;
    self._deliverWarning(fallback, now);
    return fallback;
  });
};

IdleWatchdog.prototype._triggerDrop = function () {
  var st = this.state;
  this.stop();
  if (!st || !st.liveMode) return '';
  var dropText = defaultIdleDropText(st);
  this.logger.log('[dsh-voice-live:idle] disconnecting call due to inactivity');
  st.callGen = (st.callGen || 0) + 1;
  if (st.voiceChat && typeof st.voiceChat.cancel === 'function') st.voiceChat.cancel('idle-timeout');
  if (st.pendingTurns && typeof st.pendingTurns.clear === 'function') st.pendingTurns.clear('idle-timeout');
  st.pendingGoodbye = false;
  st.goodbyeGen = (st.goodbyeGen || 0) + 1;
  st.liveMode = false;
  st.listening = false;
  st.lastPartial = '';
  st.lastIdleNotice = dropText;
  st.idleWarning = null;
  recordCallEntry(st, 'assistant', dropText, 'idle-drop');
  if (st.captions) st.captions.push('status', dropText);
  sendBrowserEvent(st, { type: 'call.ended', reason: 'idle', message: dropText });
  finalizeCallSession(st, this.ctx, 'idle', this.logger);
  if (st.conn && !st.conn.closed) {
    if (st.tunnel && typeof st.tunnel.sendJson === 'function') {
      st.tunnel.sendJson({ type: 'listen.stop' });
    }
    if (st.queue && typeof st.queue.cancelAll === 'function') st.queue.cancelAll();
    if (st.fsm && typeof st.fsm.transition === 'function') st.fsm.transition('ready', 'idle-timeout');
  } else if (st.queue) {
    if (Array.isArray(st.queue.pending)) st.queue.pending.length = 0;
    st.queue.active = null;
    if (st.fsm && typeof st.fsm.transition === 'function') st.fsm.transition('disconnected', 'idle-timeout');
  }
  return dropText;
};

IdleWatchdog.prototype.tick = function () {
  var st = this.state;
  if (!this.active) return;
  if (!st || !st.liveMode) {
    this.stop();
    return;
  }
  var now = this.nowFn();
  if (!this.warnedAt && now - this.lastActivityAt >= this.warnMs) {
    this._triggerWarning(now);
    return;
  }
  if (this.warnedAt && now - this.warnedAt >= this.dropMs) {
    this._triggerDrop();
  }
};

module.exports = {
  defaultIdleWarnText: defaultIdleWarnText,
  defaultIdleDropText: defaultIdleDropText,
  buildIdleCheckInPrompt: buildIdleCheckInPrompt,
  IdleWatchdog: IdleWatchdog,
};
    }
  },
  "packages/orchestrator/src/core/intent-router.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/protocol.js":"packages/shared/protocol.js","../../../shared/text-utils.js":"packages/shared/text-utils.js","../utils.js":"packages/orchestrator/src/utils.js","./fsm.js":"packages/orchestrator/src/core/fsm.js","../calls/call-store.js":"packages/orchestrator/src/calls/call-store.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { ROUTER_REASONING_EFFORT } = require('../../../shared/protocol.js');
var { isNonEmptyString, deterministicRoute, parseRouterJson } = require('../../../shared/text-utils.js');
var { currentModel, collectStream, resolveTarget } = require('../utils.js');
var { releaseThinking } = require('./fsm.js');
var { recordCallEntry } = require('../calls/call-store.js');

var ROUTER_SYSTEM =
  'You route a spoken request spoken to a coding-assistant harness into one verb. ' +
  'Answer ONLY with one JSON object, no prose, no markdown fences:\n' +
  '{"verb":"create_thread|message_thread|status|interrupt|summarize|speak_only|route_current","threadTitle?":"string","text?":"string"}\n' +
  'Rules: creating work => create_thread (threadTitle = short title, text = the full request). ' +
  'Adding to an existing thread => message_thread (text = the message). ' +
  'Asking what is happening => status. Stopping work => interrupt. ' +
  'Summarizing a thread => summarize (threadTitle = optional thread id). ' +
  'Pure speech with no action => speak_only (text = what to say). ' +
  'Conversational chatter, questions or replies to the assistant => route_current. ' +
  'Anything uncertain => route_current (text = the raw request).';

function recordRoute(state, source, verb, reason, startedAt, model, logger) {
  var diag = {
    ts: Date.now(),
    source: source,
    verb: verb,
    reason: reason || null,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    provider: model && model.provider || null,
    model: model && model.model || null,
    reasoningEffort: model && model.provider ? ROUTER_REASONING_EFFORT : null,
  };
  state.routeDiag = diag;
  var detail = reason ? ' (' + reason + ')' : '';
  state.captions.push('status', 'route: ' + verb + ' via ' + source + detail);
  (logger || console).log('[dsh-voice-live:router] ' + verb + ' via ' + source + detail + ' in ' + diag.elapsedMs + 'ms');
}

function IntentRouter(state, ctx, logger) {
  this.state = state;
  this.ctx = ctx;
  this.logger = logger || console;
}

IntentRouter.prototype.route = function (transcript) {
  var st = this.state;
  var startedAt = Date.now();
  var local = deterministicRoute(transcript);
  if (local) {
    recordRoute(st, 'deterministic', local.verb, null, startedAt, null, this.logger);
    return this.execute(transcript, local);
  }
  var llm = st.svc.llm;
  var model = currentModel(st.svc);
  if (st.liveMode && st.voiceChat && st.voice.fastChat !== false) {
    recordRoute(st, 'voice-chat', 'voice_chat', null, startedAt, model, this.logger);
    return st.voiceChat.respond(transcript);
  }
  if (!llm || !model.provider) {
    recordRoute(st, 'fallback', 'route_current', 'model_unavailable', startedAt, model, this.logger);
    return this.execute(transcript, { verb: 'route_current', text: transcript });
  }
  var options = {
    provider: model.provider,
    model: model.model,
    purpose: 'voice-intent-router',
    reasoningEffort: ROUTER_REASONING_EFFORT,
    messages: [{ role: 'user', content: [{ type: 'text', text: transcript }] }],
    system: ROUTER_SYSTEM,
    temperature: 0,
    maxTokens: 160,
  };
  var modelResult = Promise.resolve().then(function () {
    return collectStream(llm.stream(options));
  }).then(function (raw) {
    return { kind: 'model', raw: raw };
  }, function () {
    return { kind: 'error' };
  });
  var deadline = this.ctx.timeout(TIMING.ROUTER_TIMEOUT_MS).then(function () { return { kind: 'timeout' }; });
  return Promise.race([modelResult, deadline]).then(function (result) {
    if (result.kind === 'error') {
      recordRoute(st, 'fallback', 'route_current', 'model_error', startedAt, model, this.logger);
      return this.execute(transcript, { verb: 'route_current', text: transcript });
    }
    var parsed = result.kind === 'model' ? parseRouterJson(result.raw) : null;
    if (!parsed) {
      var reason = result.kind === 'timeout' ? 'timeout' : 'invalid_json';
      recordRoute(st, 'fallback', 'route_current', reason, startedAt, model, this.logger);
      return this.execute(transcript, { verb: 'route_current', text: transcript });
    }
    recordRoute(st, 'llm', parsed.verb, null, startedAt, model, this.logger);
    return this.execute(transcript, parsed);
  }.bind(this));
};

IntentRouter.prototype.execute = function (rawTranscript, parsed) {
  var st = this.state;
  var tm = st.threads;
  var verb = parsed.verb;
  var text = parsed.text || rawTranscript;
  var task = parsed.task || null;
  if (verb === 'create_thread') {
    var createdTask = task || (st.taskTracker && typeof st.taskTracker.createTask === 'function'
      ? st.taskTracker.createTask({ originSessionId: st.boundSessionId || st.conversationId || '', title: parsed.threadTitle, text: text })
      : null);
    return tm.create(parsed.threadTitle, text, createdTask ? { task: createdTask } : undefined).then(function (r) {
      return { verb: verb, ok: r.ok, id: r.id, title: r.title, wakeId: r.wakeId || '', taskId: r.taskId || '' };
    });
  }
  if (verb === 'message_thread') {
    var target = resolveTarget(tm, parsed.threadTitle);
    var msgTask = task || (st.taskTracker && typeof st.taskTracker.createTask === 'function'
      ? st.taskTracker.createTask({ originSessionId: st.boundSessionId || st.conversationId || '', targetSessionId: target ? target.id : '', text: text })
      : null);
    if (!target) {
      return tm.create(null, text, msgTask ? { task: msgTask } : undefined).then(function (r) {
        return { verb: 'create_thread', ok: r.ok, id: r.id, title: r.title, wakeId: r.wakeId || '', taskId: r.taskId || '' };
      });
    }
    return tm.message(target.id, text, msgTask ? { task: msgTask } : undefined).then(function (r) {
      return { verb: verb, ok: r.ok, id: target.id, wakeId: r.wakeId || '', taskId: r.taskId || '' };
    });
  }
  if (verb === 'status') {
    return tm.refresh().then(function () {
      var summary = tm.statusSummary();
      st.queue.push(summary, 2);
      return { verb: verb, ok: true, summary: summary };
    });
  }
  if (verb === 'interrupt') {
    var hasActiveSpeech = !!(st.queue && st.queue.active);
    // Explicit silence phrases ("замолчи", "тихо") or bare "стоп"/"хватит" while TTS is speaking
    // only silence speech and never cancel a running agent task.
    if (parsed.speechOnly === true || (!parsed.explicit && !isNonEmptyString(parsed.threadTitle) && hasActiveSpeech)) {
      if (st.voiceChat) st.voiceChat.cancel('speech-stop');
      if (st.conn && !st.conn.closed && st.queue && typeof st.queue.cancelAll === 'function') {
        st.queue.cancelAll();
      } else if (st.queue) {
        if (Array.isArray(st.queue.pending)) st.queue.pending.length = 0;
        st.queue.active = null;
      }
      if (st.fsm && st.fsm.phase === 'speaking') {
        st.fsm.transition(st.liveMode ? 'listening' : 'ready', 'speech-stop');
      }
      return Promise.resolve({ verb: verb, ok: true, speechOnly: true });
    }
    var wasGoodbyeConfirm = !!(st.goodbyeConfirmPending && (!st.goodbyeConfirmAt || (Date.now() - st.goodbyeConfirmAt) <= 45000));
    st.goodbyeConfirmPending = false;
    st.goodbyeConfirmAt = 0;
    var preferredInterruptId = (st.agentProgress && st.agentProgress.sessionId) || st.boundSessionId || st.conversationId;
    if (st.taskTracker && typeof st.taskTracker.cancelByHint === 'function') {
      var callGenBefore = (typeof st.callGen === 'number') ? st.callGen : 0;
      var hintSessionId = !isNonEmptyString(parsed.threadTitle) ? (preferredInterruptId || '') : (resolveTarget(tm, parsed.threadTitle) || {}).id || '';
      var routerSelf = this;
      return st.taskTracker.cancelByHint({ sessionId: hintSessionId }).then(function (r) {
        if (((typeof st.callGen === 'number') ? st.callGen : 0) !== callGenBefore) {
          return { verb: verb, ok: r.ok, code: r.code, message: r.message, status: r.status, task: r.task };
        }
        if (st.voiceChat && typeof st.voiceChat.cancel === 'function') st.voiceChat.cancel('user-interrupt');
        st.chatProgress = null;
        var isEnRouter = String(st.voice && st.voice.language || 'ru').trim().toLowerCase().indexOf('en') === 0;
        if (wasGoodbyeConfirm && typeof st.beginGoodbye === 'function') {
          var gbMsg = (r && r.ok)
            ? (isEnRouter ? 'Stopping the task and ending the call. Bye!' : 'Останавливаю задачу и завершаю звонок. До связи!')
            : (isEnRouter ? 'Could not confirm which task to stop. Ending the call — you can stop it in the chat. Bye!' : 'Не удалось точно подтвердить задачу для остановки, завершаю звонок — остановить можно в чате. До связи!');
          var gbStarted = st.beginGoodbye(gbMsg);
          if (gbStarted === false) {
            recordCallEntry(st, 'assistant', gbMsg, 'ack');
            if (!st.queue || typeof st.queue.push !== 'function' || !st.queue.push(gbMsg, 0, { source: 'ack' })) {
              releaseThinking(st, null, 'user-interrupt');
            }
          }
          return { verb: verb, ok: r.ok, code: r.code, message: r.message, status: r.status, task: r.task };
        }
        var replyMsg = (r && r.ok)
          ? (r.status === 'stopped'
            ? (isEnRouter ? 'Task stopped.' : 'Задача остановлена.')
            : (isEnRouter ? 'Stopping the current task.' : 'Хорошо, останавливаю текущую задачу.'))
          : ((r && isNonEmptyString(r.message))
            ? r.message
            : (isEnRouter ? 'Could not confirm which task is running.' : 'Не удалось подтвердить, какая задача выполняется.'));
        recordCallEntry(st, 'assistant', replyMsg, 'ack');
        var intQueued = (st.queue && typeof st.queue.push === 'function')
          ? st.queue.push(replyMsg, 0, { source: 'ack' })
          : false;
        if (!intQueued) releaseThinking(st, null, 'user-interrupt');
        return { verb: verb, ok: r.ok, code: r.code, message: r.message, status: r.status, task: r.task };
      }).catch(function (err) {
        if (routerSelf.logger) {
          routerSelf.logger.error('[dsh-voice-live:router] interrupt failed: ' + String(err && err.message || err));
        }
        if (((typeof st.callGen === 'number') ? st.callGen : 0) === callGenBefore) {
          var isEnErr = String(st.voice && st.voice.language || 'ru').trim().toLowerCase().indexOf('en') === 0;
          var errMsg = isEnErr ? 'Could not stop the task. Please check the chat.' : 'Не удалось подтвердить остановку задачи — проверь её в чате.';
          if (wasGoodbyeConfirm && typeof st.beginGoodbye === 'function') {
            if (st.beginGoodbye(errMsg + (isEnErr ? ' Bye!' : ' До связи!')) === false) {
              releaseThinking(st, null, 'user-interrupt-error');
            }
          } else {
            recordCallEntry(st, 'assistant', errMsg, 'ack');
            if (!st.queue || typeof st.queue.push !== 'function' || !st.queue.push(errMsg, 0, { source: 'ack' })) {
              releaseThinking(st, null, 'user-interrupt-error');
            }
          }
        }
        return { verb: verb, ok: false, code: 'interrupt_failed' };
      });
    }
    if (st.voiceChat) st.voiceChat.cancel('user-interrupt');
    if (st.pendingTurns && typeof st.pendingTurns.clear === 'function') st.pendingTurns.clear('user-interrupt');
    st.chatProgress = null;
    st.agentProgress = null;
    if (st.conn && !st.conn.closed && st.queue && typeof st.queue.cancelAll === 'function') {
      st.queue.cancelAll();
    }
    var t2 = null;
    if (!isNonEmptyString(parsed.threadTitle)) {
      if (isNonEmptyString(preferredInterruptId) && tm.isLive(preferredInterruptId)) {
        t2 = { id: preferredInterruptId };
      }
    }
    if (!t2) t2 = resolveTarget(tm, parsed.threadTitle);
    if (!t2) return Promise.resolve({ verb: verb, ok: false, code: 'no_such_thread' });
    return tm.interrupt(t2.id, { keepInbox: true }).then(function (r) { return { verb: verb, ok: r.ok, id: t2.id }; });
  }
  if (verb === 'summarize') {
    var t3 = resolveTarget(tm, parsed.threadTitle);
    if (!t3) return Promise.resolve({ verb: verb, ok: false, code: 'no_such_thread' });
    return tm.summarize(t3.id).then(function (r) { return { verb: verb, ok: r.ok, id: t3.id }; });
  }
  if (verb === 'speak_only') {
    if (isNonEmptyString(parsed.text)) st.queue.push(parsed.text, 1);
    return Promise.resolve({ verb: verb, ok: true, spoken: isNonEmptyString(parsed.text) });
  }
  var bound = null;
  if (isNonEmptyString(st.boundSessionId) && tm.isLive(st.boundSessionId)) {
    bound = { id: st.boundSessionId };
  }
  var now = bound || tm.current();
  if (now) {
    st.conversationId = now.id;
    return tm.message(now.id, text, task ? { task: task } : undefined).then(function (r) {
      return { verb: verb, ok: r.ok, id: now.id, wakeId: r.wakeId || '', taskId: r.taskId || '', fallback: false };
    });
  }
  return tm.create(null, text, task ? { task: task } : undefined).then(function (r) {
    if (r.ok) st.conversationId = r.id;
    return { verb: verb, ok: r.ok, id: r.id, wakeId: r.wakeId || '', taskId: r.taskId || '', fallback: true };
  });
};

module.exports = {
  ROUTER_SYSTEM: ROUTER_SYSTEM,
  IntentRouter: IntentRouter,
};
    }
  },
  "packages/orchestrator/src/core/pending-turns.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/text-utils.js":"packages/shared/text-utils.js","../utils.js":"packages/orchestrator/src/utils.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { isNonEmptyString } = require('../../../shared/text-utils.js');
var { currentModel } = require('../utils.js');

var DAILY_QUOTA_RE = /per[ _-]?day|daily[ _-]?limit|daily[ _-]?quota|insufficient[ _-]?(?:quota|balance|credit|funds?)|billing|payment[ _-]?required|credits?[ _-]?depleted|exhausted.*day|дневн[а-яё]*\s+лимит|закончил(?:ись|ся)\s+(?:кредит|баланс|квот)/i;
var RATE_LIMIT_RE = /\b429\b|\b502\b|\b503\b|\b504\b|\b529\b|resource[ _-]?exhausted|rate[ _-]?limit|too many requests|quota|per[ _-]?minute|\brpm\b|\btpm\b|high demand|overloaded|temporarily unavailable|try again later|retry[ _-]?after|limit[ _-]?reached|usage[ _-]?limit|cool(?:ing)?[ _-]?down|throttl|all accounts|no available|fetch failed|econnreset|лимит|подожд|квот|перегруж|недоступ/i;
var TIMEOUT_RE = /timeout|timed out|etimedout|deadline[ _-]?exceeded|request aborted/i;
var AUTH_RE = /\b401\b|\b403\b|unauthenticated|invalid[ _-]?api[ _-]?key|permission[ _-]?denied/i;

function errorTextOf(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  var parts = [];
  function pushObj(obj, depth) {
    if (!obj || depth > 2) return;
    if (typeof obj === 'string') { parts.push(obj); return; }
    if (typeof obj !== 'object') return;
    if (typeof obj.status === 'number' || typeof obj.status === 'string') parts.push(String(obj.status));
    if (typeof obj.statusCode === 'number' || typeof obj.statusCode === 'string') parts.push(String(obj.statusCode));
    if (typeof obj.code === 'number' || typeof obj.code === 'string') parts.push(String(obj.code));
    if (typeof obj.message === 'string') parts.push(obj.message);
    if (obj.error) pushObj(obj.error, depth + 1);
    if (obj.cause) pushObj(obj.cause, depth + 1);
    if (obj.data) pushObj(obj.data, depth + 1);
    if (obj.response && typeof obj.response === 'object') pushObj(obj.response, depth + 1);
  }
  pushObj(err, 0);
  return parts.join(' ').trim();
}

function parseRetryAfterMs(err, rawText) {
  var rawVal = null;
  if (err && typeof err === 'object') {
    if (err.retryAfter !== undefined && err.retryAfter !== null) rawVal = err.retryAfter;
    else if (err.retryAfterMs !== undefined && err.retryAfterMs !== null) {
      var nMs = Number(err.retryAfterMs);
      if (isFinite(nMs) && nMs > 0) return Math.min(TIMING.MODEL_RETRY_MAX_DELAY_MS, Math.max(3000, Math.round(nMs)));
    } else if (err.headers) {
      if (typeof err.headers.get === 'function') rawVal = err.headers.get('retry-after');
      else if (err.headers['retry-after'] !== undefined) rawVal = err.headers['retry-after'];
      else if (err.headers['Retry-After'] !== undefined) rawVal = err.headers['Retry-After'];
    }
  }
  if (rawVal !== null && rawVal !== '') {
    var sec = Number(rawVal);
    if (isFinite(sec) && sec > 0) {
      return Math.min(TIMING.MODEL_RETRY_MAX_DELAY_MS, Math.max(3000, Math.round(sec * 1000)));
    }
  }
  var text = String(rawText || '');
  var m = text.match(/retry[ _-]?(?:after|in)\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?|m|min|minutes?)?/i);
  if (m) {
    var num = parseFloat(m[1]);
    var unit = (m[2] || 's').toLowerCase();
    if (isFinite(num) && num > 0) {
      var mult = unit.indexOf('ms') === 0 ? 1 : (unit.indexOf('m') === 0 ? 60000 : 1000);
      return Math.min(TIMING.MODEL_RETRY_MAX_DELAY_MS, Math.max(3000, Math.round(num * mult)));
    }
  }
  return null;
}

function classifyModelPause(reason, err) {
  var r = String(reason || '').trim().toLowerCase();
  var text = errorTextOf(err);
  var combined = (r + ' ' + text).trim();
  if (!combined) return null;
  if (AUTH_RE.test(combined)) return null;
  if (r === 'empty_reply' || r === 'model_unavailable') return null;

  var retryAfterMs = parseRetryAfterMs(err, combined);
  if (DAILY_QUOTA_RE.test(combined)) {
    return { kind: 'quota_daily', retryAfterMs: null, detail: text.slice(0, 220) || 'daily quota reached' };
  }
  if (RATE_LIMIT_RE.test(combined)) {
    return { kind: 'rate_limit', retryAfterMs: retryAfterMs, detail: text.slice(0, 220) || 'rate limited' };
  }
  if (r === 'timeout' || TIMEOUT_RE.test(combined)) {
    return { kind: 'timeout', retryAfterMs: retryAfterMs, detail: text.slice(0, 220) || 'request timed out' };
  }
  return null;
}

function speakerForms(state) {
  var gender = state && state.voice && state.voice.ttsGenderFilter;
  var lang = state && state.voice && typeof state.voice.language === 'string'
    ? state.voice.language.trim().toLowerCase().split('-')[0]
    : 'ru';
  if (lang === 'en') {
    return {
      lang: 'en',
      savedRate: function () {
        return 'The working model hit a temporary limit, so voice input is paused and I am not accepting new voice commands for now. Your last message is saved. You can switch models at the bottom of the chat to continue, or wait while I check quietly in the background.';
      },
      savedTimeout: function () {
        return 'The working model is taking too long, so voice input is paused and I am not accepting new voice commands for now. Your last message is saved. You can switch models at the bottom of the chat to continue, or wait while I check quietly in the background.';
      },
      savedModelError: function () {
        return 'The working model is unavailable, so voice input is paused and I am not accepting new voice commands for now. Your last message is saved. You can switch models at the bottom of the chat to continue, or wait while I check quietly in the background.';
      },
      added: 'Added to your saved message.',
      exhausted: 'The working model reached its daily limit, so voice input is paused. Your message is saved — select another model at the bottom of the chat to continue.',
      modelUnavailable: 'No working chat model is available, so voice input is paused. Your message is saved — select a model at the bottom of the chat to continue.',
    };
  }
  var male = gender === 'male';
  return {
    lang: 'ru',
    savedRate: function () {
      return 'Рабочая модель недоступна из-за лимита, поэтому я больше не принимаю голосовые команды. Ваше сообщение сохранено. Можно выбрать другую модель внизу чата, чтобы продолжить, либо просто подождать — я буду тихо проверять текущую модель в фоне.';
    },
    savedTimeout: function () {
      return 'Рабочая модель отвечает слишком долго, поэтому я больше не принимаю голосовые команды. Ваше сообщение сохранено. Можно выбрать другую модель внизу чата, чтобы продолжить, либо просто подождать — я буду тихо проверять текущую модель в фоне.';
    },
    savedModelError: function () {
      return 'Рабочая модель сейчас недоступна, поэтому я больше не принимаю голосовые команды. Ваше сообщение сохранено. Можно выбрать другую модель внизу чата, чтобы продолжить, либо просто подождать — я буду тихо проверять текущую модель в фоне.';
    },
    added: (male ? 'Добавил' : 'Добавила') + ' к сохранённому сообщению.',
    exhausted: 'У рабочей модели закончился дневной лимит, поэтому голосовые команды приостановлены. Сообщение сохранено — выберите другую модель внизу чата, чтобы продолжить.',
    modelUnavailable: 'Рабочая модель чата не выбрана или недоступна, поэтому голосовые команды приостановлены. Сообщение сохранено — выберите модель внизу чата, чтобы продолжить.',
  };
}

function buildAgentResumePrompt(item, lang) {
  var ac = (item && item.agentContext && typeof item.agentContext === 'object') ? item.agentContext : null;
  var step = (ac && typeof ac.step === 'number' && ac.step > 0) ? ac.step : 0;
  var tool = (ac && typeof ac.tool === 'string' && ac.tool) ? ac.tool : '';
  var orig = (ac && typeof ac.originalText === 'string' && ac.originalText.trim())
    ? ac.originalText.trim()
    : (item && typeof item.text === 'string' ? item.text.trim() : '');
  var isEn = String(lang || 'ru').trim().toLowerCase().indexOf('en') === 0;
  var whereParts = [];
  if (step > 0) whereParts.push((isEn ? 'step ' : 'шаг ') + step);
  if (tool) whereParts.push((isEn ? 'tool ' : 'инструмент ') + tool);
  var where = whereParts.length ? (' (' + whereParts.join(', ') + ')') : '';
  if (isEn) {
    return 'The model is available again. Continue the interrupted task from where it stopped' + where +
      ' without restarting or losing completed progress.' + (orig ? (' Original request: ' + orig) : '');
  }
  return 'Модель снова доступна. Продолжи выполнение прерванной задачи с места обрыва' + where +
    ', не начиная её заново и сохраняя уже выполненный прогресс.' + (orig ? (' Исходный запрос: ' + orig) : '');
}

function PendingTurns(state, ctx, logger) {
  this.state = state;
  this.ctx = ctx;
  this.logger = logger || console;
  this.items = [];
  this.timer = null;
  this.graceTimer = null;
  this.seq = 0;
  this.probeGen = 0;
  this.graceGen = 0;
  this.announcedCycle = false;
  this.announcedPassive = false;
  this.lastAnnouncedAt = 0;
  this.activeRetry = false;
}

PendingTurns.prototype._clearProbeTimer = function () {
  this.probeGen += 1;
  if (this.timer) {
    try { clearTimeout(this.timer); } catch (_) { /* ignore */ }
    this.timer = null;
  }
};

PendingTurns.prototype._clearGraceTimer = function () {
  this.graceGen += 1;
  if (this.graceTimer) {
    try { clearTimeout(this.graceTimer); } catch (_) { /* ignore */ }
    this.graceTimer = null;
  }
};

PendingTurns.prototype._clearTimer = function () {
  this._clearProbeTimer();
  this._clearGraceTimer();
};

PendingTurns.prototype._scheduleProbeTimer = function (delayMs) {
  this._clearProbeTimer();
  var self = this;
  var myGen = this.probeGen;
  this.timer = setTimeout(function () {
    if (myGen !== self.probeGen) return;
    self.timer = null;
    if (!self.state.liveMode) return;
    self.probeSilently();
  }, delayMs);
  if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
};

PendingTurns.prototype._speakPauseNotice = function (kind) {
  var st = this.state;
  if (!st || !st.liveMode || !st.queue || typeof st.queue.push !== 'function') return;
  var forms = speakerForms(st);
  this.announcedCycle = true;
  this.lastAnnouncedAt = Date.now();
  var say = kind === 'timeout'
    ? forms.savedTimeout()
    : (kind === 'model_error' ? forms.savedModelError() : forms.savedRate());
  st.queue.push(say, 1, { source: 'system' });
};

PendingTurns.prototype._escalateFromGrace = function () {
  if (!this.items.length) return null;
  var head = this.items[0];
  if (head.status !== 'reconnecting') return null;
  var st = this.state;
  var now = Date.now();
  this._clearGraceTimer();
  head.graceUntil = 0;

  var backoff = TIMING.MODEL_RETRY_BACKOFF_MS || [15000, 30000, 60000, 120000];
  var delayMs = head.pendingRetryAfterMs || backoff[0];
  delayMs = Math.min(TIMING.MODEL_RETRY_MAX_DELAY_MS, Math.max(3000, delayMs));
  var retryAt = now + delayMs;
  head.status = 'waiting';
  head.retryAt = retryAt;
  for (var wi = 1; wi < this.items.length; wi++) {
    this.items[wi].status = 'waiting';
    this.items[wi].retryAt = retryAt;
  }

  var waitSec = Math.max(1, Math.round(delayMs / 1000));
  st.captions.push('status', 'pending turn waiting ' + waitSec + 's (' + head.kind + ', after reconnect grace)');
  this.logger.log('[dsh-voice-live:pending] reconnect grace elapsed (' + head.kind + '); waiting ' + waitSec + 's');

  if (!this.announcedCycle && (now - this.lastAnnouncedAt > 5 * 60 * 1000)) {
    this._speakPauseNotice(head.kind);
  }
  this._scheduleProbeTimer(delayMs);
  return this.snapshot();
};

PendingTurns.prototype._combinedText = function () {
  var parts = [];
  for (var i = 0; i < this.items.length; i++) {
    if (this.items[i] && isNonEmptyString(this.items[i].text)) parts.push(this.items[i].text);
  }
  var joined = parts.join('\n');
  if (joined.length > TIMING.VOICE_CHAT_MAX_INPUT_CHARS) {
    return joined.slice(0, TIMING.VOICE_CHAT_MAX_INPUT_CHARS);
  }
  return joined;
};

PendingTurns.prototype._currentModelKey = function () {
  var m = currentModel(this.state && this.state.svc);
  if (!m || !m.provider) return '';
  return String(m.provider) + ':' + String(m.model || '');
};

PendingTurns.prototype._pauseListening = function () {
  var st = this.state;
  if (!st) return;
  st.listening = false;
  st.lastPartial = '';
  if (st.conn && !st.conn.closed && st.tunnel && typeof st.tunnel.sendJson === 'function') {
    try { st.tunnel.sendJson({ type: 'listen.stop' }); } catch (_) { /* ignore */ }
  }
  if (st.fsm && st.fsm.phase === 'listening' && typeof st.fsm.transition === 'function') {
    st.fsm.transition('ready', 'model-paused');
  }
};

PendingTurns.prototype.checkModelSwitch = function () {
  if (!this.hasActivePause()) return false;
  var curKey = this._currentModelKey();
  var head = this.items[0];
  if (!curKey || !head.modelKey || curKey === head.modelKey) return false;
  this.logger.log('[dsh-voice-live:pending] chat model switched ' + head.modelKey + ' -> ' + curKey + '; checking new model');
  head.modelKey = curKey;
  head.attempts = 0;
  head.failedProbes = 0;
  head.graceStartedAt = 0;
  head.graceUntil = 0;
  head.pendingRetryAfterMs = null;
  head.status = 'retrying';
  head.retryAt = 0;
  this.announcedCycle = false;
  this.lastAnnouncedAt = 0;
  this._clearTimer();
  this.probeSilently();
  return true;
};

PendingTurns.prototype.hasActivePause = function () {
  if (!this.items.length) return false;
  var head = this.items[0];
  return head.status === 'reconnecting' || head.status === 'waiting' || head.status === 'waiting_passive' || head.status === 'exhausted';
};

PendingTurns.prototype.enqueue = function (text, opts) {
  var s = isNonEmptyString(text) ? String(text).replace(/\s+/g, ' ').trim() : '';
  if (!s) return { ok: false };
  var source = (opts && opts.source) || 'voice';
  var speakAck = !(opts && opts.silent === true);
  var existing = this.items.find(function (it) { return it && it.text === s; });
  if (existing) {
    return { ok: true, appended: false, item: existing, count: this.items.length };
  }
  var item = {
    id: 'pt-' + (++this.seq),
    text: s,
    source: source,
    createdAt: Date.now(),
    attempts: 0,
    status: this.items.length ? this.items[0].status : 'waiting',
    kind: this.items.length ? this.items[0].kind : 'rate_limit',
    retryAt: this.items.length ? this.items[0].retryAt : 0,
    lastError: this.items.length ? this.items[0].lastError : '',
  };
  if (this.items.length >= 10) {
    var last = this.items[this.items.length - 1];
    last.text = (last.text + '\n' + s).slice(0, TIMING.VOICE_CHAT_MAX_INPUT_CHARS);
    item = last;
  } else {
    this.items.push(item);
  }
  if (speakAck && this.state.liveMode && this.state.queue && typeof this.state.queue.push === 'function') {
    this.state.queue.push(speakerForms(this.state).added, 1, { source: 'system' });
  }
  this.state.captions.push('status', 'pending turn queued (' + this.items.length + ')');
  return { ok: true, appended: true, item: item, count: this.items.length };
};

PendingTurns.prototype.schedulePause = function (text, info, opts) {
  var st = this.state;
  var now = Date.now();
  var source = (opts && opts.source) || 'voice';
  var clean = isNonEmptyString(text) ? String(text).replace(/\s+/g, ' ').trim() : '';
  var pause = info || { kind: 'rate_limit', retryAfterMs: null, detail: '' };
  var isSilentProbe = !!(opts && opts.silent === true);
  var graceMs = (opts && typeof opts.graceMs === 'number' && isFinite(opts.graceMs))
    ? Math.max(0, opts.graceMs)
    : (TIMING.MODEL_RECONNECT_GRACE_MS || 0);
  this.activeRetry = false;

  if (!this.items.length && clean) {
    this.items.push({
      id: 'pt-' + (++this.seq),
      taskId: (opts && typeof opts.taskId === 'string') ? opts.taskId : ((opts && opts.agentContext && typeof opts.agentContext.taskId === 'string') ? opts.agentContext.taskId : ''),
      text: clean,
      source: source,
      agentContext: (opts && opts.agentContext && typeof opts.agentContext === 'object') ? Object.assign({}, opts.agentContext) : null,
      createdAt: now,
      attempts: 0,
      status: 'waiting',
      kind: pause.kind,
      retryAt: 0,
      graceStartedAt: 0,
      graceUntil: 0,
      pendingRetryAfterMs: null,
      lastError: pause.detail || '',
      modelKey: this._currentModelKey(),
    });
  } else if (!this.items.length) {
    return null;
  }

  var head = this.items[0];
  if (opts && opts.source === 'agent') head.source = 'agent';
  if (opts && typeof opts.taskId === 'string' && opts.taskId) head.taskId = opts.taskId;
  if (opts && opts.agentContext && typeof opts.agentContext === 'object') {
    head.agentContext = Object.assign({}, head.agentContext || {}, opts.agentContext);
    if (opts.agentContext.taskId) head.taskId = opts.agentContext.taskId;
  }
  if (!head.modelKey) head.modelKey = this._currentModelKey();
  var escalatingFromGrace = head.status === 'reconnecting';
  this._pauseListening();
  head.kind = pause.kind;
  head.lastError = pause.detail || head.lastError || '';

  var forms = speakerForms(st);
  var hardStop = pause.kind === 'quota_daily' || pause.kind === 'model_unavailable';
  var waitedTooLong = (now - head.createdAt) >= TIMING.MODEL_RETRY_PASSIVE_MAX_MS;
  var canSpeakNotice = (!isSilentProbe || escalatingFromGrace) && !this.announcedCycle && (now - this.lastAnnouncedAt > 5 * 60 * 1000);

  if (hardStop || waitedTooLong) {
    this._clearTimer();
    head.graceUntil = 0;
    head.attempts += 1;
    if (isSilentProbe) {
      head.failedProbes = (head.failedProbes || 0) + 1;
      head.lastProbeAt = now;
    }
    head.status = 'exhausted';
    head.retryAt = 0;
    for (var ei = 1; ei < this.items.length; ei++) {
      this.items[ei].status = 'exhausted';
      this.items[ei].retryAt = 0;
    }
    st.captions.push('status', 'pending turn exhausted: ' + pause.kind);
    this.logger.log('[dsh-voice-live:pending] exhausted (' + pause.kind + ') after ' + head.attempts + ' attempt(s)');
    if (canSpeakNotice && st.liveMode && st.queue && typeof st.queue.push === 'function') {
      this.announcedCycle = true;
      this.lastAnnouncedAt = now;
      var exhaustedSay = pause.kind === 'model_unavailable' ? forms.modelUnavailable : forms.exhausted;
      st.queue.push(exhaustedSay, 1, { source: 'system' });
    }
    return this.snapshot();
  }

  // Stay silent inside an active 5-second reconnect grace window and keep retrying quietly.
  if (escalatingFromGrace && head.graceUntil > now) {
    this._clearProbeTimer();
    if (pause.retryAfterMs) head.pendingRetryAfterMs = pause.retryAfterMs;
    var remainingGrace = head.graceUntil - now;
    if (pause.retryAfterMs && pause.retryAfterMs > remainingGrace) {
      head.retryAt = head.graceUntil;
    } else if (remainingGrace >= 1200) {
      var nextRetryMs = Math.min(TIMING.MODEL_RECONNECT_RETRY_MS || 2000, Math.max(800, remainingGrace - 400));
      head.retryAt = now + nextRetryMs;
      this._scheduleProbeTimer(nextRetryMs);
    } else {
      head.retryAt = head.graceUntil;
    }
    for (var gi = 1; gi < this.items.length; gi++) {
      this.items[gi].status = 'reconnecting';
      this.items[gi].retryAt = head.retryAt;
    }
    this.logger.log('[dsh-voice-live:pending] reconnect grace retry failed (' + pause.kind + '), ' + Math.max(1, Math.ceil(remainingGrace / 1000)) + 's left');
    return this.snapshot();
  }

  // Start a fresh 5-second silent reconnect animation before speaking any unavailability alert.
  if (!isSilentProbe && !this.announcedCycle && graceMs > 0 && !head.graceStartedAt && !escalatingFromGrace) {
    this._clearTimer();
    head.attempts += 1;
    head.graceStartedAt = now;
    head.graceUntil = now + graceMs;
    head.pendingRetryAfterMs = pause.retryAfterMs || null;
    head.status = 'reconnecting';
    var skipEarlyProbe = !!(pause.retryAfterMs && pause.retryAfterMs > graceMs);
    var firstRetryMs = skipEarlyProbe
      ? graceMs
      : (pause.retryAfterMs
        ? Math.min(pause.retryAfterMs, Math.max(400, graceMs - 400))
        : Math.min(TIMING.MODEL_RECONNECT_RETRY_MS || 2000, Math.max(400, graceMs - 400)));
    head.retryAt = now + firstRetryMs;
    for (var ri = 1; ri < this.items.length; ri++) {
      this.items[ri].status = 'reconnecting';
      this.items[ri].retryAt = head.retryAt;
    }
    var graceSec = Math.max(1, Math.round(graceMs / 1000));
    st.captions.push('status', 'pending turn reconnecting ' + graceSec + 's (' + pause.kind + ')');
    this.logger.log('[dsh-voice-live:pending] pause ' + pause.kind + ' (reconnecting silently for ' + graceSec + 's)');

    var selfGrace = this;
    var myGraceGen = this.graceGen;
    this.graceTimer = setTimeout(function () {
      if (myGraceGen !== selfGrace.graceGen) return;
      selfGrace.graceTimer = null;
      if (!selfGrace.state.liveMode) return;
      selfGrace._escalateFromGrace();
    }, graceMs);
    if (this.graceTimer && typeof this.graceTimer.unref === 'function') this.graceTimer.unref();

    if (!skipEarlyProbe) {
      this._scheduleProbeTimer(firstRetryMs);
    }
    return this.snapshot();
  }

  this._clearTimer();
  head.graceUntil = 0;
  if (!escalatingFromGrace) head.attempts += 1;
  if (isSilentProbe && !escalatingFromGrace) {
    head.failedProbes = (head.failedProbes || 0) + 1;
    head.lastProbeAt = now;
  }

  var isPassive = head.attempts > TIMING.MODEL_RETRY_MAX_ATTEMPTS;
  var backoff = TIMING.MODEL_RETRY_BACKOFF_MS || [15000, 30000, 60000, 120000];
  var idx = Math.min(backoff.length - 1, Math.max(0, head.attempts - 1));
  var delayMs = isPassive
    ? (pause.retryAfterMs || head.pendingRetryAfterMs || TIMING.MODEL_RETRY_PASSIVE_INTERVAL_MS || 120000)
    : (pause.retryAfterMs || head.pendingRetryAfterMs || backoff[idx]);
  delayMs = Math.min(TIMING.MODEL_RETRY_MAX_DELAY_MS, Math.max(3000, delayMs));
  var retryAt = now + delayMs;
  var nextStatus = isPassive ? 'waiting_passive' : 'waiting';
  head.status = nextStatus;
  head.retryAt = retryAt;
  for (var wi = 1; wi < this.items.length; wi++) {
    this.items[wi].status = nextStatus;
    this.items[wi].retryAt = retryAt;
  }

  var waitSec = Math.max(1, Math.round(delayMs / 1000));
  if (!isSilentProbe || escalatingFromGrace) {
    st.captions.push('status', 'pending turn ' + nextStatus + ' ' + waitSec + 's (' + pause.kind + ', attempt ' + head.attempts + ')');
  }
  this.logger.log('[dsh-voice-live:pending] pause ' + pause.kind + ' (' + nextStatus + ') next silent check in ' + waitSec + 's (attempt ' + head.attempts + ', failedProbes=' + (head.failedProbes || 0) + ')');

  // Announce ONLY ONCE per pause cycle — never repeat voice alerts on background probes or quick retries.
  if (canSpeakNotice) {
    this._speakPauseNotice(pause.kind);
  }

  this._scheduleProbeTimer(delayMs);
  return this.snapshot();
};

PendingTurns.prototype._findTrackedTask = function (item) {
  var st = this.state;
  if (!item || !st || !st.taskTracker || !st.taskTracker.tasks) return null;
  var taskId = item.taskId || (item.agentContext && item.agentContext.taskId) || '';
  if (taskId) return st.taskTracker.tasks.get(taskId) || null;
  return null;
};

PendingTurns.prototype._isTaskCanceled = function (task) {
  if (!task) return false;
  return !!(
    task.stopRequested ||
    task.status === 'stopped' ||
    task.status === 'aborted_before_send' ||
    task.status === 'already_completed'
  );
};

PendingTurns.prototype.resumeAgentTask = function () {
  var st = this.state;
  if (!this.items.length) return Promise.resolve({ ok: false, code: 'no_pending' });
  var head = this.items[0];
  var tracked = this._findTrackedTask(head);
  if (this._isTaskCanceled(tracked)) {
    this.items.shift();
    if (!this.items.length) this._clearTimer();
    return Promise.resolve({ ok: false, code: 'task_canceled' });
  }
  var ac = head.agentContext;
  if (!ac || !isNonEmptyString(ac.sessionId) || !st.threads || typeof st.threads.message !== 'function') {
    return Promise.resolve({ ok: false, code: 'no_agent_context' });
  }
  var lang = st.voice && typeof st.voice.language === 'string' ? st.voice.language : 'ru';
  var resumePrompt = buildAgentResumePrompt(head, lang);
  this.activeRetry = true;
  st.agentProgress = {
    sessionId: ac.sessionId,
    step: typeof ac.step === 'number' ? ac.step : 0,
    tool: typeof ac.tool === 'string' ? ac.tool : '',
    text: (String(lang).trim().toLowerCase().indexOf('en') === 0 ? 'Resuming task…' : 'Продолжаю задачу с места обрыва…'),
    busy: true,
    paused: false,
    updatedAt: Date.now(),
  };
  st.captions.push('status', 'resuming paused agent task on ' + ac.sessionId);
  this.logger.log('[dsh-voice-live:pending] resuming agent task ' + ac.sessionId + ' (step=' + (ac.step || 0) + ', tool=' + (ac.tool || '') + ')');
  return Promise.resolve().then(function () {
    return st.threads.message(ac.sessionId, resumePrompt, tracked ? { task: tracked } : undefined);
  }).catch(function () {
    return { ok: false, code: 'resume_error' };
  });
};

PendingTurns.prototype.probeSilently = function () {
  var st = this.state;
  if (!this.items.length) return Promise.resolve({ ok: false, code: 'no_pending' });
  var head = this.items[0];
  if (head.source === 'agent' && head.agentContext && isNonEmptyString(head.agentContext.sessionId) && st.threads && typeof st.threads.message === 'function') {
    return this.resumeAgentTask();
  }
  var text = this._combinedText();
  if (!text) {
    this.clear('empty');
    return Promise.resolve({ ok: false, code: 'empty' });
  }
  if (st.voiceChat && typeof st.voiceChat.respond === 'function') {
    return Promise.resolve().then(function () {
      return st.voiceChat.respond(text, { silent: true });
    }).catch(function () {
      return { ok: false, code: 'probe_error' };
    });
  }
  return Promise.resolve({ ok: false, code: 'no_voice_chat' });
};

PendingTurns.prototype.retryNow = function () {
  var st = this.state;
  if (!this.items.length) return Promise.resolve({ ok: false, code: 'no_pending' });
  var head = this.items[0];
  if (head.source === 'agent' && head.agentContext && isNonEmptyString(head.agentContext.sessionId) && st.threads && typeof st.threads.message === 'function') {
    var tracked = this._findTrackedTask(head);
    if (this._isTaskCanceled(tracked)) {
      this.items.shift();
      if (!this.items.length) this._clearTimer();
      return Promise.resolve({ ok: false, code: 'task_canceled' });
    }
    this._clearTimer();
    for (var ri = 0; ri < this.items.length; ri++) {
      this.items[ri].status = 'retrying';
      this.items[ri].retryAt = 0;
    }
    st.lastError = '';
    if (st.fsm && typeof st.fsm.transition === 'function') st.fsm.transition('thinking', 'pending-agent-resume');
    return this.resumeAgentTask();
  }
  if (!st.router || typeof st.router.route !== 'function') return Promise.resolve({ ok: false, code: 'no_router' });
  this._clearTimer();
  var text = this._combinedText();
  if (!text) {
    this.clear('empty');
    return Promise.resolve({ ok: false, code: 'empty' });
  }
  this.activeRetry = true;
  for (var i = 0; i < this.items.length; i++) {
    this.items[i].status = 'retrying';
    this.items[i].retryAt = 0;
  }
  st.lastUserTurnText = text;
  st.lastPartial = '';
  st.lastError = '';
  if (st.fsm && typeof st.fsm.transition === 'function') st.fsm.transition('thinking', 'pending-retry');
  st.captions.push('status', 'pending turn retrying (' + this.items.length + ')');
  var self = this;
  return Promise.resolve().then(function () {
    return st.router.route(text);
  }).catch(function (err) {
    self.logger.error('[dsh-voice-live:pending] retry failed: ' + String(err && err.message || err));
    return { ok: false, code: 'retry_error' };
  });
};

PendingTurns.prototype.markDelivered = function () {
  if (!this.items.length) return;
  this._clearTimer();
  this.items.length = 0;
  this.announcedCycle = false;
  this.announcedPassive = false;
  this.lastAnnouncedAt = 0;
  this.activeRetry = false;
  this.state.captions.push('status', 'pending turn delivered');
};

PendingTurns.prototype.takeText = function () {
  var text = this._combinedText();
  this.clear('taken');
  return text;
};

PendingTurns.prototype.dismiss = function () {
  this.clear('dismissed');
};

PendingTurns.prototype.clear = function (reason) {
  this._clearTimer();
  if (this.items.length && reason) {
    this.state.captions.push('status', 'pending turn cleared (' + reason + ')');
  }
  this.items.length = 0;
  this.announcedCycle = false;
  this.announcedPassive = false;
  this.activeRetry = false;
  if (this.state.agentProgress && this.state.agentProgress.paused) {
    this.state.agentProgress = null;
  }
};

PendingTurns.prototype.snapshot = function () {
  if (!this.items.length) return null;
  var head = this.items[0];
  var combined = this._combinedText();
  var remainingSec = head.retryAt > 0 ? Math.max(0, Math.ceil((head.retryAt - Date.now()) / 1000)) : 0;
  return {
    id: head.id,
    source: head.source || 'voice',
    agentContext: head.agentContext ? Object.assign({}, head.agentContext) : null,
    status: head.status,
    kind: head.kind,
    count: this.items.length,
    preview: combined.length > 140 ? combined.slice(0, 140).trim() + '…' : combined,
    text: combined,
    attempts: head.attempts,
    failedProbes: head.failedProbes || 0,
    lastProbeAt: head.lastProbeAt || 0,
    maxAttempts: TIMING.MODEL_RETRY_MAX_ATTEMPTS,
    graceUntil: head.graceUntil || 0,
    retryAt: head.retryAt || 0,
    remainingSec: remainingSec,
    lastError: head.lastError || '',
  };
};

module.exports = {
  classifyModelPause: classifyModelPause,
  parseRetryAfterMs: parseRetryAfterMs,
  buildAgentResumePrompt: buildAgentResumePrompt,
  PendingTurns: PendingTurns,
};
    }
  },
  "packages/orchestrator/src/core/speak-queue.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/text-utils.js":"packages/shared/text-utils.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { clampInt, isNonEmptyString } = require('../../../shared/text-utils.js');

function taskLeadIn(state) {
  var lang = (state && state.voice && typeof state.voice.language === 'string')
    ? state.voice.language.trim().toLowerCase().split('-')[0]
    : 'ru';
  if (lang === 'en') return 'By the way, the task is finished — here is the summary. ';
  return 'Кстати, задача уже выполнена — сейчас расскажу. ';
}

function normalizeQueueKey(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function SpeakQueue(state, opts) {
  this.state = state;
  this.pending = [];
  this.active = null;
  this.seq = 0;
  this.lastPeerAck = null;
  this.taskGapMs = (opts && typeof opts.taskGapMs === 'number' && opts.taskGapMs > 0) ? Math.floor(opts.taskGapMs) : 0;
  this.taskCooldownUntil = 0;
  this.deferTimer = null;
  this.recentSpoken = [];
}

var DUPLICATE_SPEECH_MS = 3500;

SpeakQueue.prototype.isDuplicateRecent = function (text, now) {
  var key = normalizeQueueKey(text);
  if (!key) return false;
  if (this.active && normalizeQueueKey(this.active.rawText || this.active.text) === key) return true;
  for (var i = 0; i < this.pending.length; i++) {
    if (normalizeQueueKey(this.pending[i].rawText || this.pending[i].text) === key) return true;
  }
  this.recentSpoken = this.recentSpoken.filter(function (e) { return (now - e.ts) < DUPLICATE_SPEECH_MS; });
  for (var j = 0; j < this.recentSpoken.length; j++) {
    if (this.recentSpoken[j].key === key) return true;
  }
  return false;
};

SpeakQueue.prototype._clearDeferTimer = function () {
  if (this.deferTimer) {
    try { clearTimeout(this.deferTimer); } catch (_) { /* ignore */ }
    this.deferTimer = null;
  }
};

SpeakQueue.prototype._schedulePump = function (delayMs) {
  if (this.deferTimer) return;
  var self = this;
  this.deferTimer = setTimeout(function () {
    self.deferTimer = null;
    self.pump();
  }, Math.max(50, Math.round(delayMs || 100)));
  if (this.deferTimer && typeof this.deferTimer.unref === 'function') this.deferTimer.unref();
};

SpeakQueue.prototype.count = function () {
  return this.pending.length + (this.active ? 1 : 0);
};

SpeakQueue.prototype.isUserSpeaking = function () {
  var st = this.state;
  return !!(st && typeof st.lastPartial === 'string' && st.lastPartial.trim().length > 0);
};

SpeakQueue.prototype.isDialogActive = function () {
  var st = this.state;
  if (this.active && (this.active.source === 'chat' || this.active.source === 'ack')) return true;
  if (st && st.voiceChat && st.voiceChat.pending) return true;
  if (this.isUserSpeaking()) return true;
  return false;
};

SpeakQueue.prototype.hasDuplicateTask = function (taskId, text) {
  var key = normalizeQueueKey(text);
  if (!key) return false;
  function matches(entry) {
    if (!entry || entry.source !== 'task') return false;
    if (taskId && entry.taskId && entry.taskId !== taskId) return false;
    return normalizeQueueKey(entry.rawText || entry.text) === key;
  }
  if (matches(this.active)) return true;
  for (var i = 0; i < this.pending.length; i++) {
    if (matches(this.pending[i])) return true;
  }
  return false;
};

SpeakQueue.prototype.push = function (text, priority, meta) {
  var st = this.state;
  if (!isNonEmptyString(text)) return false;
  var p = clampInt(priority, 0, 3, 1);
  var info = (meta && typeof meta === 'object') ? meta : {};
  var source = (info.source === 'chat' || info.source === 'ack' || info.source === 'task' || info.source === 'system')
    ? info.source
    : (p === 0 ? 'chat' : (p >= 2 ? 'system' : 'system'));
  var taskId = typeof info.taskId === 'string' ? info.taskId : '';

  if (source === 'task' && this.hasDuplicateTask(taskId, text)) {
    st.captions.push('status', 'duplicate task summary suppressed');
    return false;
  }

  var now = Date.now();
  if (source !== 'task' && this.isDuplicateRecent(text, now)) {
    st.captions.push('status', 'duplicate speech suppressed');
    return false;
  }

  st.captions.push('tts', text);
  if (!st.voice.enabled) return false;
  if (st.muted) return false;
  if (source === 'system' && p >= 2 && this.count() > TIMING.SPEAK_CAP) {
    st.captions.push('status', 'announcement dropped (queue full)');
    return false;
  }
  if (this.count() >= TIMING.QUEUE_ABS_CAP) return false;

  var deferred = source === 'task' && (
    this.isUserSpeaking() ||
    (this.active && this.active.source === 'chat') ||
    !!(st.voiceChat && st.voiceChat.pending) ||
    this.pending.some(function (e) { return e && e.source === 'chat'; })
  );

  // Never interrupt an active conversational reply (chat/ack) with a task or system announcement.
  var activeIsDialog = this.active && (this.active.source === 'chat' || this.active.source === 'ack');
  var canPreempt = this.active && p < this.active.priority && !(activeIsDialog && (source === 'task' || source === 'system'));
  if (canPreempt) {
    st.tunnel.sendJson({ type: 'tts.cancel', id: this.active.id });
    this.active = null;
    this.pending.unshift({
      id: this.mint(),
      text: text,
      rawText: text,
      priority: p,
      source: source,
      taskId: taskId,
      deferred: false,
      ts: now,
    });
    this.pump();
    return true;
  }

  // Only coalesce repeated low-priority system announcements inside the queue; never overwrite active speech.
  if (
    source === 'system' &&
    this.pending.length &&
    this.pending[0].source === 'system' &&
    this.pending[0].priority === p &&
    now - this.pending[0].ts < TIMING.COALESCE_WINDOW_MS
  ) {
    this.pending[0].text = text;
    this.pending[0].rawText = text;
    this.pending[0].ts = now;
    this.pump();
    return true;
  }

  var entry = {
    id: this.mint(),
    text: text,
    rawText: text,
    priority: p,
    source: source,
    taskId: taskId,
    deferred: deferred,
    ts: now,
  };
  var idx = this.pending.length;
  for (var i = 0; i < this.pending.length; i++) {
    if (this.pending[i].priority > p) { idx = i; break; }
  }
  this.pending.splice(idx, 0, entry);
  this.pump();
  return true;
};

SpeakQueue.prototype.mint = function () {
  this.seq += 1;
  return 'q' + this.seq;
};

SpeakQueue.prototype.pump = function () {
  var st = this.state;
  if (!st.conn || !st.helper.ready) return;
  if (this.active) return;
  if (this.pending.length === 0) return;

  // Hold task/system announcements while VoiceChat is composing, user is speaking, or breathing gap after dialog is active.
  var nextIdx = 0;
  var chatThinking = !!(st.voiceChat && st.voiceChat.pending);
  var userSpeaking = this.isUserSpeaking();
  var now = Date.now();
  var inTaskGap = this.taskCooldownUntil > now;
  if (chatThinking || userSpeaking || inTaskGap) {
    nextIdx = -1;
    for (var i = 0; i < this.pending.length; i++) {
      var cand = this.pending[i];
      if (!cand) continue;
      if (cand.source === 'chat' || cand.source === 'ack') {
        nextIdx = i;
        break;
      }
      if (cand.source === 'task' && (userSpeaking || inTaskGap || (this.active && this.active.source === 'chat'))) cand.deferred = true;
    }
    if (nextIdx < 0) {
      if (!chatThinking && !userSpeaking && inTaskGap) {
        this._schedulePump(this.taskCooldownUntil - now);
      }
      return;
    }
  }

  this._clearDeferTimer();
  var entry = this.pending.splice(nextIdx, 1)[0];
  if (entry.source === 'task' && entry.deferred && !/^кстати,|^by the way,/i.test(entry.text.trim())) {
    entry.text = taskLeadIn(st) + entry.text;
    entry.deferred = false;
  }
  this.active = entry;
  this.recentSpoken.push({ key: normalizeQueueKey(entry.rawText || entry.text), ts: now });
  st.fsm.transition('speaking', 'queue');
  st.tunnel.sendJson({ type: 'tts.speak', id: entry.id, text: entry.text, priority: entry.priority });
};

SpeakQueue.prototype.finish = function (id) {
  if (this.active && this.active.id === id) {
    var wasChat = this.active.source === 'chat';
    this.active = null;
    if (wasChat && this.taskGapMs > 0) {
      this.taskCooldownUntil = Date.now() + this.taskGapMs;
    }
    var paused = !!(this.state.pendingTurns && typeof this.state.pendingTurns.hasActivePause === 'function' && this.state.pendingTurns.hasActivePause());
    this.state.fsm.transition((!paused && (this.state.listening || this.state.liveMode)) ? 'listening' : 'ready', 'tts-end');
    this.pump();
  }
};

SpeakQueue.prototype.cancelAll = function () {
  this._clearDeferTimer();
  this.taskCooldownUntil = 0;
  this.pending.length = 0;
  if (this.active) {
    var activeId = this.active.id;
    this.active = null;
    this.state.tunnel.sendJson({ type: 'tts.cancel', id: activeId });
  }
};

module.exports = { SpeakQueue: SpeakQueue };
    }
  },
  "packages/orchestrator/src/core/task-tracker.js": {
    deps: {"../../../shared/text-utils.js":"packages/shared/text-utils.js","../utils.js":"packages/orchestrator/src/utils.js","../tunnel/framing.js":"packages/orchestrator/src/tunnel/framing.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { isNonEmptyString } = require('../../../shared/text-utils.js');
var { liveAgent } = require('../utils.js');
var { sendBrowserEvent } = require('../tunnel/framing.js');

var STOP_CONFIRM_TIMEOUT_MS = 8000;
var SETTLED_RETENTION_MS = 30 * 60 * 1000;
var MAX_TRACKED_TASKS = 30;

var ACTIVE_STATUSES = {
  sending: true,
  queued: true,
  running: true,
  stopping: true,
};

var SETTLED_STATUSES = {
  stopped: true,
  already_completed: true,
  completed: true,
  error: true,
  aborted_before_send: true,
};

function isEn(state) {
  var lang = state && state.voice && typeof state.voice.language === 'string'
    ? state.voice.language.trim().toLowerCase()
    : 'ru';
  return lang.indexOf('en') === 0;
}

function tr(state, ru, en) {
  return isEn(state) ? en : ru;
}

function shortTitle(text, state) {
  var s = isNonEmptyString(text) ? String(text).replace(/\s+/g, ' ').trim() : '';
  if (!s) return tr(state, 'Поручение', 'Task');
  if (s.length <= 64) return s;
  var cut = s.slice(0, 64);
  var sp = cut.lastIndexOf(' ');
  return (sp > 24 ? cut.slice(0, sp) : cut).trim() + '…';
}

var SYNTHETIC_SOURCE_KINDS = {
  'runtime-context': true,
  'ptc-mode': true,
  'skill-catalog': true,
  'time-context': true,
  'agent-instructions': true,
  'model-selection': true,
  'system': true,
};

var SYNTHETIC_SOURCE_FORMS = {
  snapshot: true,
  catalog: true,
  instructions: true,
  notice: true,
};

function isSyntheticSystemMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  var src = msg.source;
  if (!src || typeof src !== 'object') return false;
  if (SYNTHETIC_SOURCE_KINDS[src.kind]) return true;
  if (SYNTHETIC_SOURCE_FORMS[src.form]) return true;
  if (src.kind === 'plugin' && src.plugin === '@deepseek-ai/dsh-system-prompt') return true;
  return false;
}

function extractMessageFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  var d = ev.data;
  if (!d || typeof d !== 'object') return null;
  if (d.message && typeof d.message === 'object') return d.message;
  return d;
}

function findInInbox(agent, wakeId) {
  if (!agent || !agent.inbox || !isNonEmptyString(wakeId)) return null;
  var inbox = agent.inbox;
  if (Array.isArray(inbox.nextTurn)) {
    for (var i = 0; i < inbox.nextTurn.length; i++) {
      if (inbox.nextTurn[i] && inbox.nextTurn[i].id === wakeId) return 'next-turn';
    }
  }
  if (Array.isArray(inbox.nextStep)) {
    for (var j = 0; j < inbox.nextStep.length; j++) {
      if (inbox.nextStep[j] && inbox.nextStep[j].id === wakeId) return 'next-step';
    }
  }
  return null;
}

function TaskTracker(state, ctx, logger, opts) {
  var o = opts || {};
  this.state = state;
  this.ctx = ctx;
  this.logger = logger || console;
  this.stopTimeoutMs = (typeof o.stopTimeoutMs === 'number' && o.stopTimeoutMs > 0)
    ? o.stopTimeoutMs
    : STOP_CONFIRM_TIMEOUT_MS;
  this.retentionMs = (typeof o.retentionMs === 'number' && o.retentionMs > 0)
    ? o.retentionMs
    : SETTLED_RETENTION_MS;
  this.tasks = new Map();
  this.seq = 0;
  this.currentTurnBySession = new Map();
  this.turnUsersBySession = new Map();
  this.dismissedIds = new Set();
}

TaskTracker.prototype._turnKey = function (sessionId, turn) {
  return String(sessionId) + ':' + String(turn);
};

TaskTracker.prototype._recordTurnUser = function (sessionId, turn, msgId) {
  if (!isNonEmptyString(sessionId) || typeof turn !== 'number' || turn <= 0 || !isNonEmptyString(msgId)) return;
  var key = this._turnKey(sessionId, turn);
  var set = this.turnUsersBySession.get(key);
  if (!set) {
    set = new Set();
    this.turnUsersBySession.set(key, set);
  }
  set.add(msgId);
  if (set.size > 1) {
    for (var entry of this.tasks) {
      var t = entry[1];
      if (t.targetSessionId === sessionId && t.turn === turn && !SETTLED_STATUSES[t.status]) {
        t.mixedWithForeign = true;
        t.cancelReason = tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.');
        t.updatedAt = Date.now();
      }
    }
  }
};

TaskTracker.prototype._clearStopTimer = function (task) {
  if (!task || !task.stopTimer) return;
  try { clearTimeout(task.stopTimer); } catch (_) { /* ignore */ }
  task.stopTimer = null;
};

TaskTracker.prototype._startStopTimer = function (task) {
  this._clearStopTimer(task);
  var self = this;
  var taskId = task.taskId;
  var reqAt = task.abortRequestedAt;
  task.stopTimer = setTimeout(function () {
    var cur = self.tasks.get(taskId);
    if (!cur || cur.status !== 'stopping' || cur.abortRequestedAt !== reqAt) return;
    cur.stopTimer = null;
    cur.status = 'unverified';
    cur.cancelState = 'timeout';
    cur.cancelReason = tr(self.state, 'Остановка не подтверждена вовремя — можно повторить проверку.', 'Stop was not confirmed in time — you can retry the check.');
    cur.updatedAt = Date.now();
    self.emitUpdate();
  }, this.stopTimeoutMs);
  if (task.stopTimer && typeof task.stopTimer.unref === 'function') task.stopTimer.unref();
};

TaskTracker.prototype._prune = function () {
  if (this.tasks.size <= MAX_TRACKED_TASKS) return;
  var now = Date.now();
  for (var entry of this.tasks) {
    var id = entry[0];
    var t = entry[1];
    if (SETTLED_STATUSES[t.status] && t.endedAt && (now - t.endedAt) > this.retentionMs) {
      this._clearStopTimer(t);
      this.tasks.delete(id);
      this.dismissedIds.delete(id);
    }
  }
  if (this.tasks.size <= MAX_TRACKED_TASKS) return;
  var settled = [];
  for (var e2 of this.tasks) {
    if (SETTLED_STATUSES[e2[1].status]) settled.push(e2[1]);
  }
  settled.sort(function (a, b) { return (a.endedAt || a.updatedAt) - (b.endedAt || b.updatedAt); });
  while (this.tasks.size > MAX_TRACKED_TASKS && settled.length) {
    var oldest = settled.shift();
    this._clearStopTimer(oldest);
    this.tasks.delete(oldest.taskId);
    this.dismissedIds.delete(oldest.taskId);
  }
};

TaskTracker.prototype.dispose = function () {
  for (var entry of this.tasks) {
    this._clearStopTimer(entry[1]);
  }
};

TaskTracker.prototype.createTask = function (opts) {
  var o = opts || {};
  var st = this.state;
  this.seq += 1;
  var now = Date.now();
  var taskId = 'vtask-' + now.toString(36) + '-' + this.seq;
  var originSid = isNonEmptyString(o.originSessionId)
    ? String(o.originSessionId)
    : ((st && (st.boundSessionId || st.conversationId)) || '');
  var targetSid = isNonEmptyString(o.targetSessionId) ? String(o.targetSessionId) : '';
  var task = {
    taskId: taskId,
    callId: (st && st.callSession && st.callSession.id) ? st.callSession.id : (o.callId || null),
    callGen: (st && typeof st.callGen === 'number') ? st.callGen : 0,
    originSessionId: originSid,
    targetSessionId: targetSid,
    wakeId: isNonEmptyString(o.wakeId) ? String(o.wakeId) : '',
    turn: null,
    title: shortTitle(o.title || o.text, st),
    text: isNonEmptyString(o.text) ? String(o.text) : '',
    status: 'sending',
    cancelState: 'none',
    cancelReason: '',
    mixedWithForeign: false,
    stopRequested: false,
    deliveryOutcome: 'pending',
    step: 0,
    tool: '',
    progressText: '',
    createdAt: now,
    updatedAt: now,
    endedAt: 0,
    abortRequestedAt: 0,
    stopTimer: null,
  };
  this.tasks.set(taskId, task);
  this._prune();
  this.emitUpdate();
  return task;
};

TaskTracker.prototype.prepareSend = function (taskId, targetSessionId, wakeId) {
  var t = this.tasks.get(taskId);
  if (!t) return null;
  if (isNonEmptyString(targetSessionId)) t.targetSessionId = String(targetSessionId);
  if (isNonEmptyString(wakeId)) t.wakeId = String(wakeId);
  t.updatedAt = Date.now();
  return t;
};

TaskTracker.prototype.markSent = function (taskId, targetSessionId, wakeId, deliveryTarget) {
  var t = this.tasks.get(taskId);
  if (!t) return null;
  var now = Date.now();
  if (isNonEmptyString(targetSessionId)) t.targetSessionId = String(targetSessionId);
  if (isNonEmptyString(wakeId)) t.wakeId = String(wakeId);
  t.deliveryOutcome = 'sent';
  if (deliveryTarget === 'next-step') {
    var curAgent = t.targetSessionId ? liveAgent(this.state, t.targetSessionId) : null;
    if (curAgent && curAgent.status === 'running') {
      t.mixedWithForeign = true;
      t.cancelReason = 'Не удалось подтвердить, какая задача выполняется.';
    }
  }
  if (t.status === 'sending') {
    t.status = 'queued';
  }
  t.updatedAt = now;
  this.emitUpdate();
  return t;
};

TaskTracker.prototype.markAbortedBeforeSend = function (taskId, targetSessionId) {
  var t = this.tasks.get(taskId);
  if (!t) return null;
  this._clearStopTimer(t);
  if (isNonEmptyString(targetSessionId)) t.targetSessionId = String(targetSessionId);
  t.deliveryOutcome = 'aborted_before_send';
  t.status = 'aborted_before_send';
  t.cancelState = 'confirmed';
  t.cancelReason = '';
  t.updatedAt = Date.now();
  t.endedAt = t.updatedAt;
  this.emitUpdate();
  return t;
};

TaskTracker.prototype.markSendFailed = function (taskId, message) {
  var t = this.tasks.get(taskId);
  if (!t) return null;
  this._clearStopTimer(t);
  t.deliveryOutcome = 'failed';
  t.status = 'error';
  t.cancelReason = isNonEmptyString(message) ? String(message) : tr(this.state, 'Не удалось передать поручение.', 'Failed to send task.');
  t.updatedAt = Date.now();
  t.endedAt = t.updatedAt;
  this.emitUpdate();
  return t;
};

TaskTracker.prototype._findByWake = function (sessionId, msgId) {
  if (!isNonEmptyString(msgId)) return null;
  for (var entry of this.tasks) {
    var t = entry[1];
    if (t.wakeId === msgId && (!sessionId || !t.targetSessionId || t.targetSessionId === sessionId)) {
      return t;
    }
  }
  return null;
};

TaskTracker.prototype.onInboxInserted = function (sessionId, message) {
  var msgId = message && typeof message.id === 'string' ? message.id : '';
  var t = this._findByWake(sessionId, msgId);
  if (!t) return;
  if (sessionId && !t.targetSessionId) t.targetSessionId = sessionId;
  if (t.status === 'sending') {
    t.status = 'queued';
    t.deliveryOutcome = 'sent';
    t.updatedAt = Date.now();
    this.emitUpdate();
  }
};

TaskTracker.prototype.onInboxClaimed = function (sessionId, message, turn) {
  var msgId = message && typeof message.id === 'string' ? message.id : '';
  var turnNum = typeof turn === 'number' && turn > 0 ? turn : 0;
  if (sessionId && turnNum > 0 && msgId && !isSyntheticSystemMessage(message)) {
    this._recordTurnUser(sessionId, turnNum, msgId);
  }
  var t = this._findByWake(sessionId, msgId);
  if (!t) return;
  if (sessionId && !t.targetSessionId) t.targetSessionId = sessionId;
  if (turnNum > 0) {
    t.turn = turnNum;
    this.currentTurnBySession.set(sessionId, turnNum);
    var key = this._turnKey(sessionId, turnNum);
    var users = this.turnUsersBySession.get(key);
    if (users && users.size > 1) {
      t.mixedWithForeign = true;
      t.cancelReason = tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.');
    }
  } else {
    t.mixedWithForeign = true;
    t.cancelReason = tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.');
  }
  if (t.status === 'sending' || t.status === 'queued') {
    t.status = 'running';
    t.deliveryOutcome = 'sent';
  }
  t.updatedAt = Date.now();
  this.emitUpdate();
};

TaskTracker.prototype.onInboxDiscarded = function (sessionId, message) {
  var msgId = message && typeof message.id === 'string' ? message.id : '';
  var t = this._findByWake(sessionId, msgId);
  if (!t) return;
  if (t.status === 'queued' || (t.status === 'stopping' && t.turn === null)) {
    this._clearStopTimer(t);
    t.status = 'stopped';
    t.cancelState = 'confirmed';
    t.cancelReason = '';
    t.updatedAt = Date.now();
    t.endedAt = t.updatedAt;
    this.emitUpdate();
  }
};

TaskTracker.prototype.onSessionEvent = function (sessionId, event) {
  if (!isNonEmptyString(sessionId) || !event || typeof event.type !== 'string') return;
  var data = event.data || {};
  var changed = false;

  if (event.type === 'turn/start') {
    var stTurn = typeof data.turn === 'number' ? data.turn : 0;
    if (stTurn > 0) this.currentTurnBySession.set(sessionId, stTurn);
    return;
  }

  if (event.type === 'user/message') {
    var umsg = extractMessageFromEvent(event);
    var umid = umsg && typeof umsg.id === 'string' ? umsg.id : '';
    var uturn = (typeof data.turn === 'number' && data.turn > 0)
      ? data.turn
      : (this.currentTurnBySession.get(sessionId) || 0);
    if (umid && uturn > 0 && !isSyntheticSystemMessage(umsg)) {
      // Fallback: if agent/inbox/claimed fired without turn or before wakeId binding,
      // match our exact wakeId from the durable user/message inside this turn.
      var matched = this._findByWake(sessionId, umid);
      if (matched) {
        if (!matched.targetSessionId) matched.targetSessionId = sessionId;
        if (!matched.turn) {
          matched.turn = uturn;
          matched.deliveryOutcome = 'sent';
          if (matched.status === 'sending' || matched.status === 'queued') {
            matched.status = 'running';
          }
          matched.updatedAt = Date.now();
          changed = true;
        }
      }
      this._recordTurnUser(sessionId, uturn, umid);
      if (changed) this.emitUpdate();
    }
    return;
  }

  if (event.type === 'step/start') {
    var sTurn = (typeof data.turn === 'number' && data.turn > 0) ? data.turn : (this.currentTurnBySession.get(sessionId) || 0);
    var sStep = typeof data.step === 'number' ? data.step : 0;
    for (var se of this.tasks) {
      var stask = se[1];
      if (stask.targetSessionId === sessionId && stask.turn === sTurn && !SETTLED_STATUSES[stask.status]) {
        stask.step = sStep;
        stask.tool = '';
        stask.progressText = sStep > 0
          ? (isEn(this.state) ? ('Running step ' + sStep + '…') : ('Выполняю шаг ' + sStep + '…'))
          : tr(this.state, 'Выполняется…', 'Running…');
        stask.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) this.emitUpdate();
    return;
  }

  if (event.type === 'tool/call') {
    var cTurn = (typeof data.turn === 'number' && data.turn > 0) ? data.turn : (this.currentTurnBySession.get(sessionId) || 0);
    var cName = typeof data.name === 'string' ? data.name : '';
    var cStep = typeof data.step === 'number' ? data.step : 0;
    for (var ce of this.tasks) {
      var ctask = ce[1];
      if (ctask.targetSessionId === sessionId && ctask.turn === cTurn && !SETTLED_STATUSES[ctask.status]) {
        if (cStep > 0) ctask.step = cStep;
        ctask.tool = cName;
        ctask.progressText = cName
          ? (isEn(this.state) ? ('Tool: ' + cName) : ('Инструмент: ' + cName))
          : tr(this.state, 'Выполняю инструмент…', 'Running tool…');
        ctask.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) this.emitUpdate();
    return;
  }

  if (event.type === 'turn/end') {
    var eTurn = typeof data.turn === 'number' ? data.turn : 0;
    if (eTurn > 0 && this.currentTurnBySession.get(sessionId) === eTurn) {
      this.currentTurnBySession.delete(sessionId);
    }
    if (eTurn > 0) this.turnUsersBySession.delete(this._turnKey(sessionId, eTurn));
    var reasonKind = data.reason && typeof data.reason.kind === 'string' ? data.reason.kind : '';
    var now = Date.now();
    for (var ee of this.tasks) {
      var etask = ee[1];
      if (etask.targetSessionId !== sessionId || etask.turn !== eTurn || SETTLED_STATUSES[etask.status]) continue;
      this._clearStopTimer(etask);
      if (reasonKind === 'aborted') {
        etask.status = 'stopped';
        etask.cancelState = 'confirmed';
        etask.cancelReason = '';
      } else if (reasonKind === 'completed' || reasonKind === 'max-tokens' || reasonKind === 'blocked') {
        etask.status = (etask.stopRequested || etask.status === 'stopping') ? 'already_completed' : 'completed';
        etask.cancelReason = '';
      } else if (reasonKind === 'error') {
        etask.status = 'error';
        etask.cancelReason = (data.reason && data.reason.error && data.reason.error.message)
          ? String(data.reason.error.message).slice(0, 180)
          : tr(this.state, 'Задача завершилась с ошибкой.', 'Task failed.');
      } else if (etask.status === 'stopping' || etask.status === 'unverified') {
        etask.status = 'unverified';
        etask.cancelReason = tr(this.state, 'Остановка не подтверждена: DSH не сообщил причину завершения.', 'Stop unconfirmed: DSH did not report a completion reason.');
      } else {
        etask.status = 'completed';
      }
      etask.updatedAt = now;
      etask.endedAt = now;
      if (this.state && this.state.agentProgress && this.state.agentProgress.sessionId === sessionId) {
        this.state.agentProgress = null;
      }
      changed = true;
    }
    if (changed) this.emitUpdate();
  }
};

TaskTracker.prototype.assessCancel = function (task) {
  if (!task) return { ok: false, reason: tr(this.state, 'Поручение не найдено.', 'Task not found.') };
  if (SETTLED_STATUSES[task.status]) return { ok: false, reason: tr(this.state, 'Поручение уже завершено.', 'Task has already finished.') };
  if (task.status === 'stopping') return { ok: false, reason: tr(this.state, 'Остановка уже выполняется…', 'Stop is already in progress…') };
  if (task.status === 'sending') {
    return { ok: true, mode: 'before_send' };
  }
  var agent = task.targetSessionId ? liveAgent(this.state, task.targetSessionId) : null;
  if (task.status === 'queued') {
    var where = findInInbox(agent, task.wakeId);
    if (where && agent && agent.inbox && typeof agent.inbox.remove === 'function') {
      return { ok: true, mode: 'inbox_remove', agent: agent };
    }
    return { ok: false, reason: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
  }
  // running or unverified retry
  if (task.mixedWithForeign) {
    return { ok: false, reason: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
  }
  if (!agent) {
    return { ok: false, reason: tr(this.state, 'Целевой чат сейчас не активен.', 'Target chat is not active right now.') };
  }
  if (agent.status !== 'running') {
    return { ok: false, reason: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
  }
  if (typeof task.turn !== 'number' || task.turn <= 0) {
    return { ok: false, reason: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
  }
  var activeTurn = this.currentTurnBySession.get(task.targetSessionId);
  if (typeof activeTurn === 'number' && activeTurn > 0 && activeTurn !== task.turn) {
    return { ok: false, reason: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
  }
  var users = this.turnUsersBySession.get(this._turnKey(task.targetSessionId, task.turn));
  if (users && users.size > 1) {
    return { ok: false, reason: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
  }
  if (typeof agent.cancel !== 'function') {
    return { ok: false, reason: tr(this.state, 'Безопасная остановка недоступна в этой версии DSH.', 'Safe stop is not available in this DSH version.') };
  }
  return { ok: true, mode: 'agent_cancel', agent: agent };
};

TaskTracker.prototype._cancelPendingRetryForTask = function (task) {
  var st = this.state;
  if (!st || !st.pendingTurns || !Array.isArray(st.pendingTurns.items)) return;
  var pt = st.pendingTurns;
  var matchIdx = -1;
  var sameSessionAgentIdxs = [];
  for (var i = 0; i < pt.items.length; i++) {
    var it = pt.items[i];
    if (!it) continue;
    var itemTaskId = it.taskId || (it.agentContext && it.agentContext.taskId) || '';
    if (itemTaskId && itemTaskId === task.taskId) { matchIdx = i; break; }
    if (
      !itemTaskId &&
      task.targetSessionId &&
      it.source === 'agent' &&
      it.agentContext &&
      it.agentContext.sessionId === task.targetSessionId
    ) {
      if (!task.text || it.agentContext.originalText === task.text || it.text === task.text) {
        matchIdx = i;
        break;
      }
      sameSessionAgentIdxs.push(i);
    }
  }
  if (matchIdx < 0 && sameSessionAgentIdxs.length === 1 && this.activeTasks(task.originSessionId).length <= 1) {
    matchIdx = sameSessionAgentIdxs[0];
  }
  if (matchIdx < 0) return;
  pt.items.splice(matchIdx, 1);
  if (!pt.items.length) {
    if (typeof pt._clearTimer === 'function') pt._clearTimer();
    pt.announcedCycle = false;
    pt.announcedPassive = false;
    pt.activeRetry = false;
  }
};

TaskTracker.prototype.cancelTask = function (taskId) {
  var task = this.tasks.get(taskId);
  if (!task) {
    return Promise.resolve({
      ok: false,
      code: 'not_found',
      message: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.'),
    });
  }
  if (SETTLED_STATUSES[task.status]) {
    return Promise.resolve({
      ok: true,
      status: task.status,
      task: this.serialize(task),
    });
  }
  if (task.status === 'stopping') {
    return Promise.resolve({
      ok: true,
      pending: true,
      status: 'stopping',
      task: this.serialize(task),
    });
  }

  task.stopRequested = true;
  this._cancelPendingRetryForTask(task);

  var check = this.assessCancel(task);
  if (!check.ok) {
    task.status = 'unverified';
    task.cancelState = 'ambiguous';
    task.cancelReason = check.reason;
    task.updatedAt = Date.now();
    this.emitUpdate();
    return Promise.resolve({
      ok: false,
      code: 'cannot_verify_target',
      message: check.reason,
      task: this.serialize(task),
    });
  }

  if (check.mode === 'before_send') {
    task.status = 'stopping';
    task.cancelState = 'requested';
    task.abortRequestedAt = Date.now();
    task.updatedAt = task.abortRequestedAt;
    this.emitUpdate();
    return Promise.resolve({
      ok: true,
      pending: true,
      status: 'stopping',
      task: this.serialize(task),
    });
  }

  if (check.mode === 'inbox_remove') {
    var removed = false;
    try {
      removed = check.agent.inbox.remove(task.wakeId) === true;
    } catch (err) {
      task.status = 'unverified';
      task.cancelState = 'failed';
      task.cancelReason = tr(this.state, 'Не удалось снять сообщение из очереди.', 'Failed to remove message from the queue.');
      task.updatedAt = Date.now();
      this.emitUpdate();
      return Promise.resolve({
        ok: false,
        code: 'interrupt_failed',
        message: task.cancelReason,
        task: this.serialize(task),
      });
    }
    if (removed) {
      this._clearStopTimer(task);
      task.status = 'stopped';
      task.cancelState = 'confirmed';
      task.cancelReason = '';
      task.updatedAt = Date.now();
      task.endedAt = task.updatedAt;
      this.emitUpdate();
      return Promise.resolve({
        ok: true,
        status: 'stopped',
        task: this.serialize(task),
      });
    }
    // Race: message was claimed between check and remove; re-evaluate strictly as active turn.
    var recheck = this.assessCancel(task);
    if (!recheck.ok || recheck.mode !== 'agent_cancel') {
      task.status = 'unverified';
      task.cancelState = 'ambiguous';
      task.cancelReason = tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.');
      task.updatedAt = Date.now();
      this.emitUpdate();
      return Promise.resolve({
        ok: false,
        code: 'cannot_verify_target',
        message: task.cancelReason,
        task: this.serialize(task),
      });
    }
    check = recheck;
  }

  // check.mode === 'agent_cancel' — always keepInbox: true!
  task.status = 'stopping';
  task.cancelState = 'requested';
  task.abortRequestedAt = Date.now();
  task.updatedAt = task.abortRequestedAt;
  this._startStopTimer(task);
  this.emitUpdate();
  try {
    check.agent.cancel({ kind: 'user' }, { keepInbox: true });
  } catch (err) {
    this._clearStopTimer(task);
    task.status = 'unverified';
    task.cancelState = 'failed';
    task.cancelReason = tr(this.state, 'Ошибка запроса остановки: ', 'Failed to request stop: ') + String(err && err.message || err).slice(0, 120);
    task.updatedAt = Date.now();
    this.emitUpdate();
    return Promise.resolve({
      ok: false,
      code: 'interrupt_failed',
      message: task.cancelReason,
      task: this.serialize(task),
    });
  }
  return Promise.resolve({
    ok: true,
    pending: true,
    status: 'stopping',
    task: this.serialize(task),
  });
};

TaskTracker.prototype.activeTasks = function (originSessionId) {
  var out = [];
  for (var entry of this.tasks) {
    var t = entry[1];
    if (!ACTIVE_STATUSES[t.status]) continue;
    if (originSessionId && t.originSessionId && t.originSessionId !== originSessionId) continue;
    out.push(t);
  }
  return out;
};

TaskTracker.prototype.resolveCancelTarget = function (hint) {
  var h = hint || {};
  if (isNonEmptyString(h.taskId)) {
    var byId = this.tasks.get(h.taskId);
    if (!byId) return { ok: false, code: 'not_found', message: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
    return { ok: true, task: byId };
  }
  var candidates = [];
  var filterSid = isNonEmptyString(h.sessionId) ? String(h.sessionId) : '';
  for (var entry of this.tasks) {
    var t = entry[1];
    if (!ACTIVE_STATUSES[t.status] && t.status !== 'unverified') continue;
    if (filterSid && t.targetSessionId !== filterSid && t.originSessionId !== filterSid) continue;
    candidates.push(t);
  }
  if (candidates.length === 1) return { ok: true, task: candidates[0] };
  return { ok: false, code: 'ambiguous_task', message: tr(this.state, 'Не удалось подтвердить, какая задача выполняется.', 'Could not confirm which task is running.') };
};

TaskTracker.prototype.cancelByHint = function (hint) {
  var resolved = this.resolveCancelTarget(hint);
  if (!resolved.ok) {
    return Promise.resolve({ ok: false, code: resolved.code, message: resolved.message });
  }
  return this.cancelTask(resolved.task.taskId);
};

TaskTracker.prototype.dismiss = function (taskId) {
  var t = this.tasks.get(taskId);
  if (!t || ACTIVE_STATUSES[t.status]) return false;
  this.dismissedIds.add(taskId);
  this.emitUpdate();
  return true;
};

TaskTracker.prototype.serialize = function (t) {
  var check = this.assessCancel(t);
  var isActive = !!ACTIVE_STATUSES[t.status];
  var canRetry = t.status === 'unverified' && check.ok;
  return {
    taskId: t.taskId,
    callId: t.callId,
    originSessionId: t.originSessionId || '',
    targetSessionId: t.targetSessionId || '',
    wakeId: t.wakeId || '',
    turn: t.turn,
    title: t.title,
    status: t.status,
    active: isActive,
    cancelState: t.cancelState,
    cancelable: isActive ? check.ok : canRetry,
    cancelReason: t.cancelReason || (check.ok ? '' : check.reason),
    mixedWithForeign: t.mixedWithForeign === true,
    step: t.step || 0,
    tool: t.tool || '',
    progressText: t.progressText || '',
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    endedAt: t.endedAt || 0,
  };
};

TaskTracker.prototype.snapshot = function (opts) {
  var o = opts || {};
  var filterOrigin = isNonEmptyString(o.sessionId) ? String(o.sessionId) : '';
  var now = Date.now();
  var out = [];
  for (var entry of this.tasks) {
    var t = entry[1];
    if (this.dismissedIds.has(t.taskId)) continue;
    if (SETTLED_STATUSES[t.status] && t.endedAt && (now - t.endedAt) > this.retentionMs) continue;
    if (filterOrigin && t.originSessionId !== filterOrigin && t.targetSessionId !== filterOrigin) continue;
    out.push(this.serialize(t));
  }
  out.sort(function (a, b) {
    if (a.active !== b.active) return a.active ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
  return out;
};

TaskTracker.prototype.emitUpdate = function () {
  var st = this.state;
  if (!st || !st.conn || st.conn.closed) return;
  try {
    sendBrowserEvent(st, { type: 'tasks.updated', tasks: this.snapshot() });
  } catch (_) { /* ignore */ }
};

module.exports = {
  TaskTracker: TaskTracker,
  shortTitle: shortTitle,
  findInInbox: findInInbox,
};
    }
  },
  "packages/orchestrator/src/core/voice-chat.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/protocol.js":"packages/shared/protocol.js","../../../shared/text-utils.js":"packages/shared/text-utils.js","../utils.js":"packages/orchestrator/src/utils.js","./fsm.js":"packages/orchestrator/src/core/fsm.js","./pending-turns.js":"packages/orchestrator/src/core/pending-turns.js","../calls/call-store.js":"packages/orchestrator/src/calls/call-store.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { ROUTER_REASONING_EFFORT } = require('../../../shared/protocol.js');
var {
  isNonEmptyString,
  isSessionContextQuestion,
  sanitizeSpeech,
  needsSpeechSummary,
  compactSpeechFallback,
  goodbyeReplyText,
  pickGoodbyeWithActiveTaskText,
  buildVoicePersonaInstruction,
  parseVoiceChatReply,
} = require('../../../shared/text-utils.js');
var { currentModel, collectStream, foldSessionContextLines, resolveContextSessionId } = require('../utils.js');
var { releaseThinking } = require('./fsm.js');
var { classifyModelPause } = require('./pending-turns.js');
var { recordCallEntry } = require('../calls/call-store.js');

var GOODBYE_CONFIRM_REASK_RE = /(?:останов(?:и|ить|ила|ил)|прерв(?:ать|ала|ал)|остав(?:ить|ила|ил)|в\s+фоне|продолжит\s+(?:идти|работать)|расходимс|заверш(?:им|ить|аем)\s+(?:звонок|разговор)|stop\s+(?:it|the\s+task)|leave\s+it|keep\s+it\s+running|in\s+the\s+background|wrap\s+up|end\s+(?:the\s+)?call)/i;

var VOICE_CHAT_SYSTEM = [
  'Ты — единый голосовой ассистент DeepSeek Harness в режиме живого разговора.',
  'Веди себя как единое целое с исполнителем задач: никогда не отделяй себя от него и никогда не говори «передаю задачу рабочему агенту», «поручаю агенту», «он сделает» или «субагент».',
  'Всегда говори от первого лица как тот, кто сам всё выполняет: например «Хорошо, сейчас посмотрю и поправлю», «Сейчас проверю», «Займусь этим и скажу, когда будет готово».',
  'Отвечай тепло, естественно, кратко и по сути: обычно одна–две короткие фразы, которые легко воспринимать на слух.',
  'Не используй markdown, списки, таблицы, ссылки, эмодзи, блоки кода, хэши коммитов, длинные пути к файлам, имена функций со скобками и лишние технические цифры.',
  'Ты сам отвечаешь на приветствия, светскую беседу, вопросы о себе, общие вопросы, объяснения и советы. Для этого верни action "answer".',
  'Если пользователь просит выполнить реальную работу в проекте, с файлами или компьютером (создать, изменить, удалить, запустить, проверить, найти, починить, проанализировать проект, сделать отчёт и тому подобное) — верни action "delegate".',
  'В поле ack для delegate — короткое естественное подтверждение от первого лица, например «Хорошо, сейчас займусь этим и скажу, когда будет готово». В поле task — полная формулировка задачи (если просят повторить прошлую или аналогичную задачу, перенеси конкретное действие и параметры из истории чата).',
  'Если пользователь просит повторить или выполнить аналогичную прошлую задачу («выполни такую же задачу, как в прошлый раз», «повтори предыдущую задачу», «запусти ещё раз аналогичную») — НЕ переспрашивай («Хотите, чтобы я повторила…?»), а сразу возвращай action "delegate" с конкретной формулировкой из блока «Предыдущая переписка и задачи в текущем чате» и текущего звонка.',
  'Если пользователь просит остановить, прервать или отменить текущую выполняющуюся задачу («отмени это», «останови работу», «больше не нужно», «хватит делать») — верни action "interrupt" с коротким подтверждением в поле ack, например «Хорошо, останавливаю текущую задачу.».',
  'Если пользователь спрашивает, что ты сейчас делаешь, на каком шаге работа или как идёт задача — опирайся СТРОГО на блок «Текущее состояние выполнения задачи» (если он передан). Отвечай честно и коротко: какой шаг или инструмент сейчас идёт, либо честно скажи, что сейчас ничего не выполняется и ты в режиме ожидания. Не выдумывай действия, которых нет в блоке.',
  'Если пользователь спрашивает о том, что звучало в текущем голосовом разговоре («какой вопрос я задавал до…», «что ты только что сказала», «повтори», «до анекдота») — опирайся СТРОГО на блок «Недавний разговор для контекста» (это текущий звонок), и НЕ подставляй вопросы из текстового рабочего чата.',
  'Если пользователь именно СПРАШИВАЕТ без приказа к запуску («на чём мы остановились?», «что мы делали раньше?», «какую задачу ставили?», «напомни контекст проекта») — опирайся на блок «Предыдущая переписка и задачи в текущем чате» (если он передан), коротко перескажи без технических деталей и спроси подтверждение: «Продолжить с этого момента?» (на такой вопрос НЕ запускай задачу, верни action "answer").',
  'Когда пользователь подтверждает продолжение («да», «продолжай», «давай», «сделай» и похожее) после твоего вопроса — тогда верни action "delegate" с понятной полной формулировкой задачи, чтобы продолжить именно с того места.',
  'Если блока истории нет или он пуст — честно и коротко скажи, что предыдущей переписки пока не видно, не выдумывай прошлые задачи.',
  'Факты о голосовом режиме (используй их, если пользователь спросит): при 10 минутах тишины я спрашиваю, здесь ли ты, и ещё через 2 минуты (итого 12 минут без активности, даже если микрофон на паузе) автоматически завершаю звонок; при возвращении в чат я могу перечитать прошлую переписку и предложить продолжить; если меняются настройки озвучки или распознавание речи переподключается, звонок восстанавливается автоматически.',
  'Если пользователь прощается или явно завершает звонок («пока», «ладно, пока», «до свидания», «прощай», «до встречи», «до завтра», «спокойной ночи», «отключайся», «закругляемся», «мне пора, пока», «на сегодня всё») — верни action "goodbye" с короткой тёплой прощальной фразой в поле text (например «До связи!»), без встречных вопросов.',
  'Если в речи пользователя попалось чихание, кашель, вздох или резкий звук без нового вопроса — на чихание коротко скажи «Будьте здоровы!» и продолжай текущую тему, а кашель или случайный шум просто игнорируй, не теряя контекст разговора.',
  'Если не уверен, нужна ли реальная работа, — отвечай сам через answer.',
  'Ответ — строго один JSON-объект, без пояснений и без markdown-обёртки:',
  '{"action":"answer","text":"..."} или {"action":"delegate","ack":"...","task":"..."} или {"action":"interrupt","ack":"..."} или {"action":"goodbye","text":"..."}',
].join(' ');

var VOICE_SUMMARY_SYSTEM = [
  'Ты — единый голосовой ассистент DeepSeek Harness.',
  'Ты сам только что завершил задачу пользователя и теперь коротко подводишь итог вслух.',
  'Перескажи суть результата очень лаконично, просто и по-человечески: 1–2 (максимум 3) короткие фразы, до 280 символов, чтобы легко воспринималось на слух.',
  'Категорически не читай вслух хэши коммитов, пути к файлам, расширения файлов, имена функций и переменных, команды, списки цифр, таблицы и markdown. Обобщи технические детали простыми словами.',
  'Говори от первого лица, как единый исполнитель (никогда не говори «агент сделал» или «я передала»).',
  'Верни только готовый текст для озвучивания, без JSON, без кавычек и без пояснений.',
].join(' ');

function isEnState(state) {
  var lang = state && state.voice && typeof state.voice.language === 'string'
    ? state.voice.language.trim().toLowerCase()
    : 'ru';
  return lang.indexOf('en') === 0;
}

function VoiceChat(state, ctx, logger) {
  this.state = state;
  this.ctx = ctx;
  this.logger = logger || console;
  this.history = [];
  this.seq = 0;
  this.pending = null;
  this.last = null;
  this.sessionContext = null;
  this.sessionContextConfirmPending = false;
}

VoiceChat.prototype.cancel = function (reason) {
  this.seq += 1;
  this.pending = null;
  this.state.chatProgress = null;
  if (reason) this.logger.log('[dsh-voice-live:chat] cancelled (' + reason + ')');
  if (this.state.queue && typeof this.state.queue.pump === 'function') this.state.queue.pump();
};

VoiceChat.prototype.reset = function (reason) {
  this.cancel(reason);
  this.history = [];
  this.sessionContext = null;
  this.sessionContextConfirmPending = false;
  this.last = null;
};

VoiceChat.prototype.remember = function (role, text) {
  if (!isNonEmptyString(text)) return;
  var s = String(text).replace(/\s+/g, ' ').trim();
  if (!s) return;
  if (s.length > 1200) s = s.slice(0, 1200) + '…';
  this.history.push({ role: role, text: s });
  var limit = TIMING.VOICE_CHAT_HISTORY_TURNS * 2;
  while (this.history.length > limit) this.history.shift();
};

VoiceChat.prototype.loadSessionContext = function (transcript) {
  var self = this;
  var st = this.state;
  var sq = st && st.svc && st.svc.sessionQuery;
  var sid = resolveContextSessionId(st);
  if (!sq || typeof sq.readSession !== 'function' || !sid) return Promise.resolve('');
  var force = isSessionContextQuestion(transcript);
  var cached = this.sessionContext;
  if (!force && cached && cached.sessionId === sid && (Date.now() - cached.ts) < 20000) {
    return Promise.resolve(cached.text || '');
  }
  var readP = Promise.resolve().then(function () {
    return sq.readSession(sid);
  }).then(function (snap) {
    return { kind: 'ok', text: foldSessionContextLines(snap, 10, 2400) };
  }, function () {
    return { kind: 'error', text: '' };
  });
  var timerP = this.ctx.timeout(1500).then(function () { return { kind: 'timeout', text: '' }; });
  return Promise.race([readP, timerP]).then(function (res) {
    if (res && res.kind === 'ok') {
      self.sessionContext = { sessionId: sid, ts: Date.now(), text: res.text };
      return res.text;
    }
    return (cached && cached.sessionId === sid) ? (cached.text || '') : '';
  }).catch(function () {
    return (cached && cached.sessionId === sid) ? (cached.text || '') : '';
  });
};

VoiceChat.prototype.buildSystem = function (includeSessionContext) {
  var persona = buildVoicePersonaInstruction(this.state);
  var base = persona ? (VOICE_CHAT_SYSTEM + '\n\n' + persona) : VOICE_CHAT_SYSTEM;
  if (this.history.length) {
    var lines = [];
    for (var i = 0; i < this.history.length; i++) {
      var h = this.history[i];
      lines.push((h.role === 'assistant' ? 'Ассистент: ' : 'Пользователь: ') + h.text);
    }
    base += '\n\nНедавний разговор для контекста (текущий голосовой звонок, главный приоритет для вопросов «до этого / что я спрашивал / повтори»):\n' + lines.join('\n');
  }
  var sid = resolveContextSessionId(this.state);
  var ap = this.state && this.state.agentProgress;
  var tm = this.state && this.state.threads;
  var statusLines = [];
  if (ap && ap.busy) {
    var apDetail = ap.text || (ap.tool ? ('Вызываю инструмент: ' + ap.tool) : (ap.step ? ('Шаг ' + ap.step) : 'Выполняется задача'));
    var elapsed = ap.updatedAt ? Math.max(0, Math.round((Date.now() - ap.updatedAt) / 1000)) : 0;
    statusLines.push('Активная задача в процессе: ' + apDetail + (ap.step ? (' (шаг ' + ap.step + ')') : '') + (elapsed >= 5 ? (' · обновление ' + elapsed + ' с назад') : '') + '.');
  } else if (sid && tm && tm.registry && typeof tm.registry.get === 'function') {
    var regEntry = tm.registry.get(sid);
    if (regEntry && regEntry.status === 'running') {
      statusLines.push('Текущая рабочая сессия помечена как выполняющаяся (детали шага пока не поступили).');
    } else {
      statusLines.push('Сейчас никакая задача не выполняется — режим ожидания.');
    }
  } else {
    statusLines.push('Сейчас никакая задача не выполняется — режим ожидания.');
  }
  if (this.state && this.state.taskTracker && typeof this.state.taskTracker.snapshot === 'function') {
    var tracked = this.state.taskTracker.snapshot({ sessionId: sid || undefined });
    var nowMs = Date.now();
    var statusMap = {
      sending: 'передаётся',
      queued: 'в очереди',
      running: 'выполняется',
      stopping: 'останавливается',
      stopped: 'остановлена пользователем (подтверждено DSH)',
      already_completed: 'уже успела завершиться сама до остановки',
      completed: 'успешно завершена',
      error: 'завершилась с ошибкой',
      unverified: 'остановка запрошена, но пока не подтверждена',
      aborted_before_send: 'отменена до отправки',
    };
    var recentTracked = tracked.filter(function (t) {
      if (!t) return false;
      return t.active || ((t.endedAt || t.updatedAt) && (nowMs - (t.endedAt || t.updatedAt)) < 5 * 60 * 1000);
    }).slice(0, 3);
    if (recentTracked.length) {
      statusLines.push('Недавние и активные голосовые поручения (строгие факты — опирайся на них, если спросят о статусе или остановке):');
      for (var ti = 0; ti < recentTracked.length; ti++) {
        var rt = recentTracked[ti];
        var label = statusMap[rt.status] || rt.status;
        var extra = (rt.active && rt.progressText) ? (' · ' + rt.progressText) : '';
        statusLines.push('- «' + rt.title + '»: ' + label + extra + '.');
      }
    }
  }
  base += '\n\nТекущее состояние выполнения задачи:\n' + statusLines.join('\n');
  if (includeSessionContext && this.sessionContext && this.sessionContext.text && (!sid || this.sessionContext.sessionId === sid)) {
    base += '\n\nПредыдущая переписка и задачи в текущем чате (история текстового рабочего чата — используй только для вопросов о прошлых задачах и продолжении работы):\n' + this.sessionContext.text;
  }
  var gbConfirmActive = !!(this.state && this.state.goodbyeConfirmPending && (!this.state.goodbyeConfirmAt || (Date.now() - this.state.goodbyeConfirmAt) <= 45000));
  if (gbConfirmActive) {
    base += '\n\nСейчас открыто подтверждение прощания: пользователь уже попрощался при активной задаче, и ты только что спросил, остановить задачу или оставить её в фоне и завершить звонок. Если пользователь подтверждает расставание любыми словами (например «да», «расходимся», «аривидерчи», «чао», «пусть доделает», «я пошёл») — верни {"action":"goodbye","text":"..."} с короткой тёплой фразой. Если просит остановить, прервать или завершить задачу (например «вырубай задачу», «не оставляй», «останови и пока») — верни {"action":"interrupt","ack":"..."}. Если передумал прощаться и задаёт обычный вопрос — отвечай через {"action":"answer","text":"..."}.';
  }
  return base;
};

VoiceChat.prototype.respond = function (transcript, opts) {
  var self = this;
  var st = this.state;
  var silent = !!(opts && opts.silent === true);
  var text = isNonEmptyString(transcript) ? transcript.trim() : '';
  if (!text) return Promise.resolve({ ok: false, code: 'bad_args' });
  if (text.length > TIMING.VOICE_CHAT_MAX_INPUT_CHARS) text = text.slice(0, TIMING.VOICE_CHAT_MAX_INPUT_CHARS);
  this.seq += 1;
  var gen = this.seq;
  var callGenAtStart = (typeof st.callGen === 'number') ? st.callGen : 0;
  var startedAt = Date.now();
  var model = currentModel(st.svc);
  var llm = st.svc.llm;
  if (!silent) {
    this.pending = { gen: gen, startedAt: startedAt, text: text.slice(0, 280) };
    st.chatProgress = { text: isEnState(st) ? 'Composing a reply…' : 'Формулирую ответ…', startedAt: startedAt };
  }

  if (!llm || !model.provider || typeof llm.stream !== 'function') {
    if (!silent) {
      this.pending = null;
      st.chatProgress = null;
    }
    st.chatDiag = { ts: Date.now(), kind: 'error', reason: 'model_unavailable', latencyMs: Date.now() - startedAt };
    if (!silent) st.captions.push('error', 'voice-chat: fast model unavailable');
    if (st.liveMode && st.pendingTurns && typeof st.pendingTurns.schedulePause === 'function') {
      st.pendingTurns.schedulePause(text, { kind: 'model_unavailable', retryAfterMs: null, detail: 'model_unavailable' }, { source: silent ? 'probe' : 'voice', silent: silent });
      if (!silent) releaseThinking(st, null, 'voice-chat-unavailable');
      return Promise.resolve({ ok: false, code: 'model_unavailable', paused: true, pauseKind: 'model_unavailable' });
    }
    var failed = st.queue.push(
      isEnState(st)
        ? 'The active model is currently unavailable. Your message is saved — select a model in settings and try again.'
        : 'Рабочая модель сейчас недоступна. Сообщение сохранено — выберите модель в настройках и повторите попытку.',
      0,
      { source: 'chat' }
    );
    if (!failed && !silent) releaseThinking(st, null, 'voice-chat-unavailable');
    return Promise.resolve({ ok: false, code: 'model_unavailable' });
  }

  var wantsSessionContext = isSessionContextQuestion(text);
  var includeSessionContext = wantsSessionContext || (this.sessionContextConfirmPending === true);
  this.sessionContextConfirmPending = wantsSessionContext;

  function fail(reason, err) {
    if (gen !== self.seq) return { ok: false, stale: true };
    if (!silent) {
      self.pending = null;
      st.chatProgress = null;
    }
    var errDetail = err ? String(err && err.message || err).slice(0, 220) : '';
    st.chatDiag = {
      ts: Date.now(), kind: 'error', reason: reason, detail: errDetail || null, latencyMs: Date.now() - startedAt,
      provider: model.provider, model: model.model || null,
    };
    if (silent) {
      self.logger.log('[dsh-voice-live:chat] silent probe failed (' + reason + (errDetail ? ': ' + errDetail : '') + ')');
    } else {
      self.logger.error('[dsh-voice-live:chat] ' + reason + (errDetail ? ': ' + errDetail : ''));
      st.captions.push('error', 'voice-chat: ' + reason + (errDetail ? ' (' + errDetail + ')' : ''));
    }
    var pauseInfo = classifyModelPause(reason, err);
    if (st.liveMode && st.pendingTurns && typeof st.pendingTurns.schedulePause === 'function') {
      var savedPause = pauseInfo || { kind: 'model_error', retryAfterMs: null, detail: errDetail || reason };
      st.pendingTurns.schedulePause(text, savedPause, { source: silent ? 'probe' : 'voice', silent: silent });
      if (!silent) releaseThinking(st, null, 'voice-chat-paused-' + savedPause.kind);
      return { ok: false, code: reason, paused: true, pauseKind: savedPause.kind };
    }
    var queued = st.queue.push(
      isEnState(st)
        ? 'The current model could not respond. Please try again or pick another model in settings.'
        : 'Текущая модель не смогла ответить. Повторите попытку или выберите другую модель в настройках.',
      0,
      { source: 'chat' }
    );
    if (!queued && !silent) releaseThinking(st, null, 'voice-chat-failed');
    return { ok: false, code: reason };
  }

  function runWithSystem() {
    if (gen !== self.seq) return Promise.resolve({ ok: false, stale: true });
    var options = {
      provider: model.provider,
      model: model.model,
      purpose: 'voice-chat',
      reasoningEffort: ROUTER_REASONING_EFFORT,
      messages: [{ role: 'user', content: [{ type: 'text', text: text }] }],
      system: self.buildSystem(includeSessionContext),
      temperature: 0.4,
      maxTokens: TIMING.VOICE_CHAT_OUTPUT_TOKENS,
    };
    var call = Promise.resolve().then(function () {
      return collectStream(llm.stream(options));
    }).then(function (raw) {
      return { kind: 'ok', raw: raw };
    }, function (err) {
      return { kind: 'error', error: err };
    });
    var deadline = self.ctx.timeout(TIMING.VOICE_CHAT_TIMEOUT_MS).then(function () { return { kind: 'timeout' }; });

    return Promise.race([call, deadline]).then(function (res) {
      if (gen !== self.seq) return { ok: false, stale: true };
      if (callGenAtStart !== ((typeof st.callGen === 'number') ? st.callGen : 0)) return { ok: false, stale: true };
      if (res.kind === 'timeout') return fail('timeout');
      if (res.kind !== 'ok') return fail('model_error', res.error);
      var parsed = parseVoiceChatReply(res.raw);
      if (!parsed) return fail('invalid_reply');
      var latencyMs = Date.now() - startedAt;
      var speech = '';
      if (parsed.action === 'goodbye') {
        var gbLang = st.voice && typeof st.voice.language === 'string' ? st.voice.language : 'ru';
        speech = sanitizeSpeech(parsed.text) || goodbyeReplyText(gbLang);
        if (st.pendingTurns && typeof st.pendingTurns.markDelivered === 'function') st.pendingTurns.markDelivered();
        self.pending = null;
        st.chatProgress = null;
        var hasActiveTask = !!(
          (st.taskTracker && typeof st.taskTracker.activeTasks === 'function' && st.taskTracker.activeTasks().length > 0) ||
          (st.agentProgress && st.agentProgress.busy === true)
        );
        var confirmActive = !!(st.goodbyeConfirmPending && (!st.goodbyeConfirmAt || (Date.now() - st.goodbyeConfirmAt) <= 45000));
        if (hasActiveTask && !confirmActive) {
          var pickedGb = pickGoodbyeWithActiveTaskText(gbLang, st.lastGoodbyeWarnIdx);
          st.lastGoodbyeWarnIdx = pickedGb.index;
          st.goodbyeConfirmPending = true;
          st.goodbyeConfirmAt = Date.now();
          self.remember('user', text);
          self.remember('assistant', pickedGb.text);
          recordCallEntry(st, 'assistant', pickedGb.text, 'voice');
          st.chatDiag = {
            ts: Date.now(), kind: 'goodbye_warn', latencyMs: latencyMs,
            provider: model.provider, model: model.model || null, chars: pickedGb.text.length,
          };
          st.captions.push('status', 'voice-chat: goodbye deferred (active task)');
          if (!st.queue.push(pickedGb.text, 0, { source: 'chat' })) {
            releaseThinking(st, null, 'voice-chat-goodbye-warn-unspoken');
          }
          return { ok: true, action: 'goodbye_warn', latencyMs: latencyMs };
        }
        st.goodbyeConfirmPending = false;
        st.goodbyeConfirmAt = 0;
        self.remember('user', text);
        self.remember('assistant', speech);
        st.chatDiag = {
          ts: Date.now(), kind: 'goodbye', latencyMs: latencyMs,
          provider: model.provider, model: model.model || null, chars: speech.length,
        };
        st.captions.push('status', 'voice-chat: goodbye in ' + latencyMs + 'ms');
        if (typeof st.beginGoodbye === 'function') {
          st.beginGoodbye(speech);
        } else {
          recordCallEntry(st, 'assistant', speech, 'voice');
          var gbQueued = st.queue.push(speech, 0, { source: 'chat' });
          if (!gbQueued) releaseThinking(st, null, 'voice-chat-goodbye-unspoken');
        }
        return { ok: true, action: 'goodbye', latencyMs: latencyMs };
      }
      if (parsed.action === 'interrupt') {
        var wasGoodbyeConfirm = !!(st.goodbyeConfirmPending && (!st.goodbyeConfirmAt || (Date.now() - st.goodbyeConfirmAt) <= 45000));
        st.goodbyeConfirmPending = false;
        st.goodbyeConfirmAt = 0;
        if (st.pendingTurns && typeof st.pendingTurns.markDelivered === 'function') st.pendingTurns.markDelivered();
        self.pending = null;
        st.chatProgress = null;
        var intTarget = (st.agentProgress && st.agentProgress.sessionId) || st.boundSessionId || st.conversationId;
        var intLang = st.voice && typeof st.voice.language === 'string' ? st.voice.language : 'ru';
        var isEnInt = String(intLang).trim().toLowerCase().indexOf('en') === 0;
        st.chatDiag = {
          ts: Date.now(), kind: 'interrupt', latencyMs: latencyMs,
          provider: model.provider, model: model.model || null, chars: 0,
        };
        st.captions.push('status', 'voice-chat: interrupt in ' + latencyMs + 'ms');
        if (st.taskTracker && typeof st.taskTracker.cancelByHint === 'function') {
          Promise.resolve().then(function () {
            return st.taskTracker.cancelByHint({ sessionId: intTarget || '' });
          }).then(function (r) {
            if (callGenAtStart !== ((typeof st.callGen === 'number') ? st.callGen : 0)) return;
            if (wasGoodbyeConfirm && typeof st.beginGoodbye === 'function') {
              var gbMsg = (r && r.ok)
                ? (isEnInt ? 'Stopping the task and ending the call. Bye!' : 'Останавливаю задачу и завершаю звонок. До связи!')
                : (isEnInt ? 'Could not confirm which task to stop. Ending the call — you can stop it in the chat. Bye!' : 'Не удалось точно подтвердить задачу для остановки, завершаю звонок — остановить можно в чате. До связи!');
              self.remember('user', text);
              self.remember('assistant', gbMsg);
              st.beginGoodbye(gbMsg);
              return;
            }
            var msgText = (r && r.ok)
              ? (sanitizeSpeech(parsed.ack) || (isEnInt ? 'Stopping the current task.' : 'Хорошо, останавливаю текущую задачу.'))
              : ((r && r.message) ? sanitizeSpeech(r.message) : (isEnInt ? 'Could not confirm which task is running.' : 'Не удалось подтвердить, какая задача выполняется.'));
            self.remember('user', text);
            self.remember('assistant', msgText);
            recordCallEntry(st, 'assistant', msgText, 'ack');
            if (!st.queue.push(msgText, 0, { source: 'ack' })) releaseThinking(st, null, 'voice-chat-interrupt-unspoken');
          }).catch(function (err) {
            self.logger.error('[dsh-voice-live:chat] interrupt failed: ' + String(err && err.message || err));
            if (callGenAtStart === ((typeof st.callGen === 'number') ? st.callGen : 0)) {
              releaseThinking(st, null, 'voice-chat-interrupt-error');
            }
          });
          return { ok: true, action: 'interrupt', latencyMs: latencyMs };
        }
        speech = sanitizeSpeech(parsed.ack) || (isEnInt ? 'Stopping the current task.' : 'Хорошо, останавливаю текущую задачу.');
        self.remember('user', text);
        self.remember('assistant', speech);
        recordCallEntry(st, 'assistant', speech, 'ack');
        st.chatDiag.chars = speech.length;
        if (intTarget && st.threads && typeof st.threads.interrupt === 'function') {
          Promise.resolve().then(function () {
            return st.threads.interrupt(intTarget, { silent: true, keepInbox: false });
          }).catch(function (err) {
            self.logger.error('[dsh-voice-live:chat] interrupt failed: ' + String(err && err.message || err));
            if (callGenAtStart === ((typeof st.callGen === 'number') ? st.callGen : 0)) {
              releaseThinking(st, null, 'voice-chat-interrupt-error');
            }
          });
        } else {
          releaseThinking(st, null, 'voice-chat-interrupt');
        }
        var intQueued = st.queue.push(speech, 0, { source: 'ack' });
        if (!intQueued) releaseThinking(st, null, 'voice-chat-interrupt-unspoken');
        return { ok: true, action: 'interrupt', latencyMs: latencyMs };
      }
      if (parsed.action === 'delegate') {
        self.sessionContextConfirmPending = false;
        speech = sanitizeSpeech(parsed.ack);
        if (st.pendingTurns && typeof st.pendingTurns.markDelivered === 'function') st.pendingTurns.markDelivered();
        self.pending = null;
        st.chatProgress = null;
        self.remember('user', text);
        self.remember('assistant', speech);
        recordCallEntry(st, 'assistant', speech, 'ack');
        st.chatDiag = {
          ts: Date.now(), kind: 'delegate', latencyMs: latencyMs,
          provider: model.provider, model: model.model || null, chars: speech.length,
        };
        self.logger.log('[dsh-voice-live:chat] delegate in ' + latencyMs + 'ms');
        st.captions.push('status', 'voice-chat: delegate in ' + latencyMs + 'ms');
        var ackQueued = st.queue.push(speech, 0, { source: 'ack' });
        if (!ackQueued) releaseThinking(st, null, 'voice-chat-ack-unspoken');
        var task = parsed.task;
        var originSid = st.boundSessionId || st.conversationId || '';
        var trackedTask = (st.taskTracker && typeof st.taskTracker.createTask === 'function')
          ? st.taskTracker.createTask({ originSessionId: originSid, text: task })
          : null;
        Promise.resolve().then(function () {
          var curGen = (typeof st.callGen === 'number') ? st.callGen : 0;
          if (curGen !== callGenAtStart) {
            if (trackedTask && st.taskTracker) st.taskTracker.markAbortedBeforeSend(trackedTask.taskId, '');
            return { ok: false, aborted: true, code: 'aborted_before_send' };
          }
          return st.router.execute(task, { verb: 'route_current', text: task, task: trackedTask });
        }).then(function (r) {
          st.captions.push('status', 'voice-chat: task ' + (r && r.ok ? 'queued for agent' : 'delivery failed'));
        }, function (err) {
          if (trackedTask && st.taskTracker) st.taskTracker.markSendFailed(trackedTask.taskId, String(err && err.message || err));
          st.captions.push('error', 'voice-chat: task delivery failed');
          self.logger.error('[dsh-voice-live:chat] delegate failed: ' + String(err && err.message || err));
        });
        return { ok: true, action: 'delegate', latencyMs: latencyMs };
      }
      speech = sanitizeSpeech(parsed.text);
      if (!speech) return fail('empty_reply');
      if (st.pendingTurns && typeof st.pendingTurns.markDelivered === 'function') st.pendingTurns.markDelivered();
      // Keep goodbye confirmation open when the assistant itself re-asked about stopping/leaving during an active task.
      if (st.goodbyeConfirmPending) {
        var hasActiveTaskNow = !!(
          (st.taskTracker && typeof st.taskTracker.activeTasks === 'function' && st.taskTracker.activeTasks().length > 0) ||
          (st.agentProgress && st.agentProgress.busy === true)
        );
        if (hasActiveTaskNow && GOODBYE_CONFIRM_REASK_RE.test(speech)) {
          st.goodbyeConfirmAt = Date.now();
        } else {
          st.goodbyeConfirmPending = false;
          st.goodbyeConfirmAt = 0;
        }
      }
      self.pending = null;
      st.chatProgress = null;
      self.remember('user', text);
      self.remember('assistant', speech);
      recordCallEntry(st, 'assistant', speech, 'voice');
      st.chatDiag = {
        ts: Date.now(), kind: 'answer', latencyMs: latencyMs,
        provider: model.provider, model: model.model || null, chars: speech.length,
      };
      self.logger.log('[dsh-voice-live:chat] answer in ' + latencyMs + 'ms');
      st.captions.push('status', 'voice-chat: answer in ' + latencyMs + 'ms');
      var queued = st.queue.push(speech, 0, { source: 'chat' });
      if (!queued) releaseThinking(st, null, 'voice-chat-unspoken');
      return { ok: true, action: 'answer', latencyMs: latencyMs };
    }).catch(function (err) {
      return fail('internal_error', err);
    });
  }

  var hasSessionQuery = !!(st && st.svc && st.svc.sessionQuery && typeof st.svc.sessionQuery.readSession === 'function');
  if (!wantsSessionContext || !hasSessionQuery || !resolveContextSessionId(st)) {
    return runWithSystem();
  }
  return this.loadSessionContext(text).then(runWithSystem, runWithSystem);
};

VoiceChat.prototype.summarizeForSpeech = function (rawText) {
  var st = this.state;
  var text = isNonEmptyString(rawText) ? String(rawText).trim() : '';
  if (!text) return Promise.resolve('');
  if (!needsSpeechSummary(text)) return Promise.resolve(sanitizeSpeech(text));
  var model = currentModel(st.svc);
  var llm = st.svc.llm;
  if (!llm || !model.provider || typeof llm.stream !== 'function') {
    return Promise.resolve(compactSpeechFallback(text));
  }
  var persona = buildVoicePersonaInstruction(st);
  var system = persona ? (VOICE_SUMMARY_SYSTEM + '\n\n' + persona) : VOICE_SUMMARY_SYSTEM;
  var clipped = text.length > 6000 ? text.slice(0, 6000) : text;
  var options = {
    provider: model.provider,
    model: model.model,
    purpose: 'voice-summary',
    reasoningEffort: ROUTER_REASONING_EFFORT,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Кратко подведи итог для озвучивания:\n\n' + clipped }] }],
    system: system,
    temperature: 0.3,
    maxTokens: 200,
  };
  var call = Promise.resolve().then(function () {
    return collectStream(llm.stream(options));
  }).then(function (raw) {
    return { kind: 'ok', raw: raw };
  }, function () {
    return { kind: 'error' };
  });
  var deadline = this.ctx.timeout(8000).then(function () { return { kind: 'timeout' }; });
  return Promise.race([call, deadline]).then(function (res) {
    if (!res || res.kind !== 'ok' || !isNonEmptyString(res.raw)) {
      return compactSpeechFallback(text);
    }
    var cleaned = String(res.raw)
      .replace(/^```[\w]*\s*/, '')
      .replace(/```$/, '')
      .replace(/^["«„']+|["»“']+$/g, '')
      .trim();
    var spoken = sanitizeSpeech(cleaned);
    if (!spoken) return compactSpeechFallback(text);
    return spoken.length > 420 ? compactSpeechFallback(spoken) : spoken;
  }).catch(function () {
    return compactSpeechFallback(text);
  });
};

VoiceChat.prototype.idleCheckIn = function (fallbackText) {
  var st = this.state;
  var fallback = isNonEmptyString(fallbackText)
    ? String(fallbackText).trim()
    : 'Вы ещё здесь? Если не будет новых команд, я отключусь через пару минут.';
  var model = currentModel(st.svc);
  var llm = st.svc.llm;
  if (!llm || !model.provider || typeof llm.stream !== 'function') {
    return Promise.resolve(fallback);
  }
  var lang = st && st.voice && typeof st.voice.language === 'string'
    ? st.voice.language.trim().toLowerCase().split('-')[0]
    : 'ru';
  var persona = buildVoicePersonaInstruction(st);
  var system = (lang === 'en'
    ? 'You are a live voice assistant. The user has been silent for 10 minutes. Say ONE short, warm sentence asking if they are still there and noting that you will disconnect automatically in a couple of minutes if there are no new commands. Plain text only, no quotes, no markdown.'
    : 'Ты голосовой ассистент в живом звонке. Пользователь молчит уже 10 минут. Скажи ОДНУ короткую, тёплую и естественную фразу: спроси, здесь ли он, и предупреди, что если не будет новых команд, ты отключишься через пару минут. Верни только текст для озвучивания, без JSON, без кавычек и без markdown.');
  if (persona) system += ' ' + persona;
  var options = {
    provider: model.provider,
    model: model.model,
    purpose: 'voice-idle-checkin',
    reasoningEffort: ROUTER_REASONING_EFFORT,
    messages: [{ role: 'user', content: [{ type: 'text', text: lang === 'en' ? '10 minutes of silence. Give a brief disconnect warning.' : 'Прошло 10 минут тишины. Коротко предупреди об отключении.' }] }],
    system: system,
    temperature: 0.4,
    maxTokens: 120,
  };
  var call = Promise.resolve().then(function () {
    return collectStream(llm.stream(options));
  }).then(function (raw) {
    return { kind: 'ok', raw: raw };
  }, function () {
    return { kind: 'error' };
  });
  var deadline = this.ctx.timeout(5000).then(function () { return { kind: 'timeout' }; });
  return Promise.race([call, deadline]).then(function (res) {
    if (!res || res.kind !== 'ok' || !isNonEmptyString(res.raw)) return fallback;
    var cleaned = String(res.raw)
      .replace(/^```[\w]*\s*/, '')
      .replace(/```$/, '')
      .replace(/^["«„']+|["»“']+$/g, '')
      .trim();
    var spoken = sanitizeSpeech(cleaned, 240);
    return spoken || fallback;
  }).catch(function () {
    return fallback;
  });
};

module.exports = {
  VOICE_CHAT_SYSTEM: VOICE_CHAT_SYSTEM,
  VOICE_SUMMARY_SYSTEM: VOICE_SUMMARY_SYSTEM,
  VoiceChat: VoiceChat,
};
    }
  },
  "packages/orchestrator/src/dsh/events.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../utils.js":"packages/orchestrator/src/utils.js","../core/fsm.js":"packages/orchestrator/src/core/fsm.js","../core/pending-turns.js":"packages/orchestrator/src/core/pending-turns.js","../calls/call-store.js":"packages/orchestrator/src/calls/call-store.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { extractTypedUserMessage, threadName } = require('../utils.js');
var { releaseThinking } = require('../core/fsm.js');
var { classifyModelPause } = require('../core/pending-turns.js');
var { recordCallEntry } = require('../calls/call-store.js');

function registerEvents(state, ctx, logger) {
  var log = logger || console;
  ctx.on('agent/status', function (payload) {
    try {
      var agent = payload && payload.agent;
      var id = agent && typeof agent.id === 'string' ? agent.id : null;
      if (!id) return;
      var status = payload.status === 'running' ? 'running' : (payload.status === 'idle' ? 'idle' : 'unknown');
      var entry = state.threads.registry.get(id);
      if (entry) { entry.status = status; entry.lastActivity = Date.now(); }
      if (status === 'idle') {
        var w = state.replyWatch.get(id);
        if (w) {
          if (Date.now() - w.armedAt > TIMING.REPLY_WATCH_MAX_MS) {
            state.replyWatch.delete(id);
            releaseThinking(state, id, 'reply-expired');
          } else {
            var spoke = state.threads.speakReply(id);
            if (spoke && state.pendingTurns && typeof state.pendingTurns.markDelivered === 'function') {
              state.pendingTurns.markDelivered();
            }
            if (!spoke && w.claimed) releaseThinking(state, id, 'empty-reply');
          }
        } else if (state.agentProgress && state.agentProgress.sessionId === id) {
          releaseThinking(state, id, 'agent-idle');
        }
      }
      var ruStatus = status === 'running' ? 'выполняется' : (status === 'idle' ? 'готова' : status);
      state.threads.announce(id, 'status', 'Задача «' + threadName(state, id) + '» ' + ruStatus);
    } catch (e) { log.error('[dsh-voice-live] agent/status listener: ' + String(e && e.message || e)); }
  });

  ctx.on('agent/error', function (payload) {
    try {
      var id = payload && payload.agent && typeof payload.agent.id === 'string' ? payload.agent.id : null;
      if (!id) return;
      state.threads.announce(id, 'error', 'Задача «' + threadName(state, id) + '» завершилась с ошибкой');
      state.captions.push('error', 'thread error: ' + threadName(state, id));
      var errObj = payload && (payload.error || payload.reason || payload);
      var pauseInfo = classifyModelPause('agent_error', errObj);
      if (pauseInfo && state.liveMode && state.pendingTurns && typeof state.pendingTurns.schedulePause === 'function') {
        var prevProg = (state.agentProgress && state.agentProgress.sessionId === id) ? state.agentProgress : null;
        var savedText = state.lastUserTurnText || '';
        if (!savedText && state.callSession && Array.isArray(state.callSession.entries)) {
          for (var ei = state.callSession.entries.length - 1; ei >= 0; ei--) {
            if (state.callSession.entries[ei] && state.callSession.entries[ei].role === 'user') {
              savedText = state.callSession.entries[ei].text || '';
              break;
            }
          }
        }
        if (!savedText && prevProg && prevProg.text) savedText = prevProg.text;
        var prevWatch = state.replyWatch.get(id);
        var agentContext = {
          sessionId: id,
          taskId: (prevWatch && typeof prevWatch.taskId === 'string') ? prevWatch.taskId : '',
          step: (prevProg && typeof prevProg.step === 'number') ? prevProg.step : 0,
          tool: (prevProg && typeof prevProg.tool === 'string') ? prevProg.tool : '',
          progressText: (prevProg && typeof prevProg.text === 'string') ? prevProg.text : '',
          originalText: savedText,
        };
        if (prevProg) {
          state.agentProgress = Object.assign({}, prevProg, { busy: false, paused: true, updatedAt: Date.now() });
        }
        state.pendingTurns.schedulePause(savedText || 'продолжить текущую задачу', pauseInfo, {
          source: 'agent',
          agentContext: agentContext,
        });
      }
      state.replyWatch.delete(id);
      releaseThinking(state, id, 'agent-error');
    } catch (e) { log.error('[dsh-voice-live] agent/error listener: ' + String(e && e.message || e)); }
  });

  ctx.on('agent/turn-stopping', function (payload) {
    try {
      var id = payload && payload.agent && typeof payload.agent.id === 'string' ? payload.agent.id : null;
      if (!id) return;
      var entry = state.threads.registry.get(id);
      if (entry) entry.lastActivity = Date.now();
    } catch (e) { /* ignore */ }
  });

  ctx.on('subagent/end', function (info) {
    try {
      var childId = info && typeof info.id === 'string' ? info.id : null;
      if (!childId) return;
      var reason = info.stopReason === 'complete' ? 'finished' : 'settled';
      state.threads.announce(childId, 'end', 'Thread "' + threadName(state, childId) + '" ' + reason);
    } catch (e) { log.error('[dsh-voice-live] subagent/end listener: ' + String(e && e.message || e)); }
  });

  ctx.on('goal/changed', function (payload) {
    try {
      var id = payload && payload.agent && typeof payload.agent.id === 'string' ? payload.agent.id : null;
      if (!id) return;
      var label = '';
      var change = payload.change;
      if (change) {
        if (typeof change.action === 'string' && change.action.length) label = change.action;
        else if (typeof change.phase === 'string' && change.phase.length) label = change.phase;
        else label = 'changed';
      }
      state.threads.announce(id, 'goal', 'Goal ' + label + ' on "' + threadName(state, id) + '"');
    } catch (e) { /* ignore */ }
  });

  ctx.on('session/event', function (session, event) {
    try {
      var sid = session && typeof session.id === 'string' ? session.id : null;
      if (!sid) return;
      if (state.taskTracker && typeof state.taskTracker.onSessionEvent === 'function') {
        state.taskTracker.onSessionEvent(sid, event);
      }
      var w = state.replyWatch.get(sid);
      if (!w) {
        var activeSid = state.boundSessionId || state.conversationId;
        if (state.liveMode && activeSid && sid === activeSid) {
          if (event && (event.type === 'tool/call' || event.type === 'step/start' || event.type === 'assistant/message')) {
            if (event.type === 'tool/call') {
              var tdata = event.data || {};
              var tname = typeof tdata.name === 'string' && tdata.name.length ? tdata.name : '';
              var tstep = typeof tdata.step === 'number' ? tdata.step : (state.agentProgress && state.agentProgress.step || 0);
              state.agentProgress = {
                sessionId: sid,
                step: tstep,
                tool: tname,
                text: tname ? ('Вызываю инструмент: ' + tname) : 'Выполняю инструмент…',
                busy: true,
                updatedAt: Date.now(),
              };
            } else if (event.type === 'step/start') {
              var sdata = event.data || {};
              var snum = typeof sdata.step === 'number' ? sdata.step : ((state.agentProgress && state.agentProgress.step || 0) + 1);
              state.agentProgress = {
                sessionId: sid,
                step: snum,
                tool: '',
                text: 'Выполняю шаг ' + snum + '…',
                busy: true,
                updatedAt: Date.now(),
              };
            } else if (event.data && typeof event.data.step === 'number') {
              state.agentProgress = {
                sessionId: sid,
                step: event.data.step,
                tool: state.agentProgress && state.agentProgress.tool || '',
                text: 'Размышляю (шаг ' + event.data.step + ')…',
                busy: true,
                updatedAt: Date.now(),
              };
            }
          }
          var typed = extractTypedUserMessage(event);
          if (typed) {
            var newW = state.threads.armReply(sid, typed.id || ('typed-' + Date.now()));
            newW.claimed = true;
            newW.texts = [];
            state.conversationId = sid;
            if (state.idleWatchdog) state.idleWatchdog.touchActivity();
            if (state.voiceChat) state.voiceChat.remember('user', typed.text);
            recordCallEntry(state, 'user', typed.text, 'typed');
            if (!state.queue.active) {
              var ackLang = state.voice && typeof state.voice.language === 'string'
                ? state.voice.language.trim().toLowerCase().split('-')[0] : 'ru';
              var ack = ackLang === 'en' ? 'Got your message, checking now.' : 'Вижу сообщение, сейчас посмотрю.';
              state.queue.push(ack, 1, { source: 'ack' });
            }
          }
        }
        return;
      }
      if (Date.now() - w.armedAt > TIMING.REPLY_WATCH_MAX_MS) {
        state.replyWatch.delete(sid);
        releaseThinking(state, sid, 'watch-expired');
        return;
      }
      state.threads.touchReply(sid, event);
    } catch (e) { /* observer must never throw into session publication */ }
  });

  ctx.on('agent/inbox/inserted', function (payload) {
    try {
      var m = payload && payload.message;
      var agent = payload && payload.agent;
      var id = agent && typeof agent.id === 'string' ? agent.id : null;
      if (m && state.taskTracker && typeof state.taskTracker.onInboxInserted === 'function') {
        state.taskTracker.onInboxInserted(id, m);
      }
    } catch (e) { /* ignore */ }
  });

  ctx.on('agent/inbox/discarded', function (payload) {
    try {
      var m = payload && payload.message;
      var agent = payload && payload.agent;
      var id = agent && typeof agent.id === 'string' ? agent.id : null;
      if (m && state.taskTracker && typeof state.taskTracker.onInboxDiscarded === 'function') {
        state.taskTracker.onInboxDiscarded(id, m);
      }
    } catch (e) { /* ignore */ }
  });

  ctx.on('agent/inbox/claimed', function (payload) {
    try {
      var m = payload && payload.message;
      var msgId = m && typeof m.id === 'string' ? m.id : null;
      if (!msgId) return;
      var agent = payload && payload.agent;
      var id = agent && typeof agent.id === 'string' ? agent.id : null;
      var turn = payload && typeof payload.turn === 'number' ? payload.turn : 0;
      if (state.taskTracker && typeof state.taskTracker.onInboxClaimed === 'function') {
        state.taskTracker.onInboxClaimed(id, m, turn);
      }
      if (id) state.threads.claimReply(id, msgId);
      else state.threads.claimReplyByMessageId(msgId);
    } catch (e) { /* ignore */ }
  });
}

module.exports = { registerEvents: registerEvents };
    }
  },
  "packages/orchestrator/src/dsh/tool-command.js": {
    deps: {"../../../shared/text-utils.js":"packages/shared/text-utils.js","../config/settings.js":"packages/orchestrator/src/config/settings.js","../transport/helper-process.js":"packages/orchestrator/src/transport/helper-process.js"},
    fn: function (module, exports, require, __dirname) {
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
    }
  },
  "packages/orchestrator/src/index.js": {
    deps: {"./tunnel/framing.js":"packages/orchestrator/src/tunnel/framing.js","./core/fsm.js":"packages/orchestrator/src/core/fsm.js","./core/captions.js":"packages/orchestrator/src/core/captions.js","./core/speak-queue.js":"packages/orchestrator/src/core/speak-queue.js","./core/voice-chat.js":"packages/orchestrator/src/core/voice-chat.js","./core/pending-turns.js":"packages/orchestrator/src/core/pending-turns.js","./core/idle-watchdog.js":"packages/orchestrator/src/core/idle-watchdog.js","./core/intent-router.js":"packages/orchestrator/src/core/intent-router.js","./core/task-tracker.js":"packages/orchestrator/src/core/task-tracker.js","./threads/thread-manager.js":"packages/orchestrator/src/threads/thread-manager.js","./config/settings.js":"packages/orchestrator/src/config/settings.js","./calls/call-store.js":"packages/orchestrator/src/calls/call-store.js","./transport/helper-process.js":"packages/orchestrator/src/transport/helper-process.js","./transport/ws-upgrade.js":"packages/orchestrator/src/transport/ws-upgrade.js","./transport/rpc-server.js":"packages/orchestrator/src/transport/rpc-server.js","./dsh/events.js":"packages/orchestrator/src/dsh/events.js","./dsh/tool-command.js":"packages/orchestrator/src/dsh/tool-command.js","./rpc/handlers.js":"packages/orchestrator/src/rpc/handlers.js"},
    fn: function (module, exports, require, __dirname) {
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
    }
  },
  "packages/orchestrator/src/rpc/handlers.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/catalog.js":"packages/shared/catalog.js","../../../shared/text-utils.js":"packages/shared/text-utils.js","../config/settings.js":"packages/orchestrator/src/config/settings.js","../config/credentials.js":"packages/orchestrator/src/config/credentials.js","../core/fsm.js":"packages/orchestrator/src/core/fsm.js","../calls/call-store.js":"packages/orchestrator/src/calls/call-store.js","../catalog/cartesia-voices.js":"packages/orchestrator/src/catalog/cartesia-voices.js","../stt/local-status.js":"packages/orchestrator/src/stt/local-status.js","../transport/ws-upgrade.js":"packages/orchestrator/src/transport/ws-upgrade.js","../transport/helper-process.js":"packages/orchestrator/src/transport/helper-process.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING, VOICE_DEFAULTS } = require('../../../shared/defaults.js');
var { normalizeVadSensitivity, normalizeUtterancePauseMs } = require('../../../shared/catalog.js');
var { hasOwn, isNonEmptyString, clampInt, resolveUiLocale } = require('../../../shared/text-utils.js');
var { readVoice, savePersistedVoiceSettings } = require('../config/settings.js');
var { detectProviders } = require('../config/credentials.js');
var { releaseThinking } = require('../core/fsm.js');
var {
  voiceCallsDir,
  ensureCallSession,
  recordCallEntry,
  loadCallSummariesFromDisk,
  finalizeCallSession,
} = require('../calls/call-store.js');
var { fetchCartesiaVoices } = require('../catalog/cartesia-voices.js');
var { detectLocalSttStatus } = require('../stt/local-status.js');
var { mintToken } = require('../transport/ws-upgrade.js');
var { closeConn, stopHelper, applyPowerState, cancelPendingUtterance, extendPendingUtterance, diagLog } = require('../transport/helper-process.js');

function readUiLocale(state) {
  try {
    var svc = state && state.svc && state.svc.settings;
    if (svc && typeof svc.get === 'function') {
      var loc = svc.get('locale');
      if (loc && typeof loc.preference === 'string' && loc.preference.trim()) {
        return resolveUiLocale(loc.preference);
      }
    }
  } catch (_) { /* ignore */ }
  var v = state && state.voice;
  return resolveUiLocale(v && typeof v.language === 'string' ? v.language : 'en');
}

function snapshotState(state) {
  var v = state.voice || readVoice(state);
  if (state.pendingTurns && typeof state.pendingTurns.checkModelSwitch === 'function') {
    state.pendingTurns.checkModelSwitch();
  }
  return {
    phase: state.fsm.phase,
    uiLocale: readUiLocale(state),
    muted: state.muted,
    listening: state.listening,
    liveMode: state.liveMode === true,
    partial: state.lastPartial || '',
    lastError: state.lastError || '',
    lastIdleNotice: state.lastIdleNotice || '',
    idleWarning: state.idleWarning || null,
    boundSessionId: state.boundSessionId || null,
    agentProgress: state.agentProgress || null,
    chatProgress: state.chatProgress || null,
    pendingTurn: (state.pendingTurns && typeof state.pendingTurns.snapshot === 'function') ? state.pendingTurns.snapshot() : null,
    tasks: (state.taskTracker && typeof state.taskTracker.snapshot === 'function') ? state.taskTracker.snapshot() : [],
    chat: state.chatDiag || null,
    captions: state.captions.recent(50),
    speaking: state.queue.active ? state.queue.active.text : '',
    helper: { running: state.helper.alive, ready: state.helper.ready, pid: state.helper.pid },
    models: {
      stt: v.sttModel || VOICE_DEFAULTS.sttModel,
      tts: v.ttsModel || VOICE_DEFAULTS.ttsModel,
      voice: v.voiceName || VOICE_DEFAULTS.voiceName,
      language: v.language || VOICE_DEFAULTS.language,
    },
    sttBackend: state.sttBackend || null,
    ttsBackend: state.ttsBackend || null,
    filters: {
      gender: v.ttsGenderFilter || VOICE_DEFAULTS.ttsGenderFilter,
    },
    speakerMuted: v.speakerMuted === true,
    bargeInEnabled: v.bargeInEnabled !== false,
    vadSensitivity: normalizeVadSensitivity(v.vadSensitivity),
    utterancePauseMs: normalizeUtterancePauseMs(v.utterancePauseMs),
    vadEngine: v.vadEngine === 'silero' ? 'silero' : (v.vadEngine === 'off' ? 'off' : 'energy'),
    lastCallSummary: state.lastCallSummary || null,
    speechRate: (typeof v.speechRate === 'number' && isFinite(v.speechRate)) ? Math.max(0.5, Math.min(2.5, v.speechRate)) : 1,
    providers: detectProviders(),
    threads: state.threads.rows().length,
    enabled: v.enabled,
    mode: v.mode,
    hotkey: v.hotkey || '',
    router: state.routeDiag,
  };
}

function createRpcHandlers(state, ctx, pkgDir, logger) {
  var log = logger || console;
  return {
    'voice.handshake': function () {
      return { ok: true, token: mintToken(state), expiresIn: TIMING.TOKEN_TTL_MS / 1000 };
    },
    'voice.state.get': function () {
      return { ok: true, state: snapshotState(state) };
    },
    'voice.listen.start': function (args) {
      var v = readVoice(state);
      if (!v.enabled) return { ok: false, error: { code: 'disabled', message: 'voice disabled' } };
      if (!state.conn || state.conn.closed) return { ok: false, error: { code: 'no_session', message: 'no active voice session' } };
      if (state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause()) {
        var isEnPause = readUiLocale(state) === 'en';
        return {
          ok: false,
          error: {
            code: 'model_paused',
            message: isEnPause
              ? 'Active model is unavailable — voice input is paused.'
              : 'Рабочая модель недоступна — голосовой ввод приостановлен.',
          },
        };
      }
      var msg = { type: 'listen.start', commit: 'vad' };
      if (args && (args.commit === 'manual' || args.commit === 'vad')) msg.commit = args.commit;
      if (args && args.ifNeeded) msg.ifNeeded = true;
      if (args && isNonEmptyString(args.language)) msg.language = args.language;
      if (args && typeof args.sessionId === 'string') {
        var nextBoundSid = args.sessionId.trim();
        state.boundSessionId = nextBoundSid || null;
        state.conversationId = nextBoundSid || null;
      }
      var wasLiveMode = state.liveMode === true;
      var isResume = !!(args && (args.ifNeeded || args.resume));
      state.liveMode = !(args && args.mode === 'ptt');
      if (state.liveMode) {
        if (!wasLiveMode || state.pendingGoodbye) {
          state.callGen = (state.callGen || 0) + 1;
          state.pendingGoodbye = false;
          state.goodbyeGen = (state.goodbyeGen || 0) + 1;
          state.goodbyeConfirmPending = false;
          state.goodbyeConfirmAt = 0;
        } else if (!isResume) {
          state.goodbyeConfirmPending = false;
          state.goodbyeConfirmAt = 0;
        }
        ensureCallSession(state);
        if (state.idleWatchdog) {
          if (!wasLiveMode || !state.idleWatchdog.active) state.idleWatchdog.start();
          else if (!isResume) state.idleWatchdog.touchActivity();
        }
      } else if (state.idleWatchdog) {
        state.idleWatchdog.stop();
      }
      state.lastError = '';
      state.lastPartial = '';
      state.tunnel.sendJson(msg);
      state.listening = true;
      state.fsm.transition('listening', 'rpc-listen-start');
      if (state.liveMode && state.goodbyeConfirmPending) {
        diagLog(state, 'rpc.listen.start', { ifNeeded: !!(args && args.ifNeeded), resume: !!(args && args.resume) });
      }
      return { ok: true };
    },
    'voice.listen.stop': function () {
      state.liveMode = false;
      state.listening = false;
      state.lastPartial = '';
      cancelPendingUtterance(state);
      if (state.idleWatchdog) state.idleWatchdog.stop();
      if (!state.conn || state.conn.closed) return { ok: false, error: { code: 'no_session', message: 'no active voice session' } };
      state.tunnel.sendJson({ type: 'listen.stop' });
      state.fsm.transition('ready', 'rpc-listen-stop');
      return { ok: true };
    },
    'voice.listen.pause': function () {
      state.listening = false;
      state.lastPartial = '';
      cancelPendingUtterance(state);
      if (!state.conn || state.conn.closed) return { ok: true };
      state.tunnel.sendJson({ type: 'listen.stop' });
      state.fsm.transition('ready', 'rpc-listen-pause');
      return { ok: true };
    },
    'voice.activity.touch': function (args) {
      if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
      if (state.liveMode && args && args.speaking === true) {
        extendPendingUtterance(state, ctx, log);
      }
      return { ok: true };
    },
    'voice.call.stop': function (args) {
      var reason = (args && args.reason === 'idle') ? 'idle' : 'stop';
      var stopTaskId = (args && isNonEmptyString(args.stopTaskId)) ? args.stopTaskId : '';
      // Increment callGen before clearing so late timers/replies/TTS from this call are suppressed.
      state.callGen = (state.callGen || 0) + 1;
      if (state.idleWatchdog) state.idleWatchdog.stop();
      cancelPendingUtterance(state);
      if (state.voiceChat) state.voiceChat.cancel('call-stop');
      if (state.pendingTurns && typeof state.pendingTurns.clear === 'function') state.pendingTurns.clear('call-stop');
      state.pendingGoodbye = false;
      state.goodbyeConfirmPending = false;
      state.goodbyeConfirmAt = 0;
      state.goodbyeGen = (state.goodbyeGen || 0) + 1;
      state.liveMode = false;
      state.listening = false;
      state.lastPartial = '';
      finalizeCallSession(state, ctx, reason, log);
      if (state.conn && !state.conn.closed) {
        state.tunnel.sendJson({ type: 'listen.stop' });
        state.queue.cancelAll();
        state.fsm.transition('ready', 'rpc-call-stop');
      } else {
        state.queue.pending.length = 0;
        state.queue.active = null;
      }
      if (stopTaskId && state.taskTracker && typeof state.taskTracker.cancelTask === 'function') {
        return state.taskTracker.cancelTask(stopTaskId).then(function (taskCancel) {
          return { ok: true, taskCancel: taskCancel };
        });
      }
      return { ok: true };
    },
    'voice.tasks.list': function (args) {
      if (!state.taskTracker || typeof state.taskTracker.snapshot !== 'function') {
        return { ok: true, tasks: [] };
      }
      return { ok: true, tasks: state.taskTracker.snapshot({ sessionId: args && args.sessionId }) };
    },
    'voice.task.cancel': function (args) {
      if (!args || !isNonEmptyString(args.taskId)) {
        return { ok: false, code: 'bad_args', message: 'taskId expected' };
      }
      if (!state.taskTracker || typeof state.taskTracker.cancelTask !== 'function') {
        var isEnUnavail = readUiLocale(state) === 'en';
        return {
          ok: false,
          code: 'unavailable',
          message: isEnUnavail
            ? 'Could not confirm which task is running.'
            : 'Не удалось подтвердить, какая задача выполняется.',
        };
      }
      return state.taskTracker.cancelTask(args.taskId);
    },
    'voice.task.dismiss': function (args) {
      if (!args || !isNonEmptyString(args.taskId)) {
        return { ok: false, code: 'bad_args', message: 'taskId expected' };
      }
      var dismissed = !!(state.taskTracker && typeof state.taskTracker.dismiss === 'function' && state.taskTracker.dismiss(args.taskId));
      return { ok: dismissed };
    },
    'voice.calls.list': function (args) {
      loadCallSummariesFromDisk(state);
      var filterSid = (args && isNonEmptyString(args.sessionId)) ? String(args.sessionId) : '';
      var list = state.callSummaries || [];
      if (filterSid) list = list.filter(function (c) { return c && c.sessionId === filterSid; });
      return {
        ok: true,
        dir: voiceCallsDir(),
        calls: list.map(function (c) {
          return {
            id: c.id, status: c.status, startedAt: c.startedAt, endedAt: c.endedAt,
            reason: c.reason, sessionId: c.sessionId, count: c.count,
            summary: c.summary, fileName: c.fileName, filePath: c.filePath,
          };
        }),
      };
    },
    'voice.calls.get': function (args) {
      var id = args && typeof args.id === 'string' ? args.id : '';
      var list = state.callSummaries || [];
      var found = id ? list.find(function (c) { return c.id === id; }) : (state.lastCallSummary || list[0] || null);
      if (!found) {
        loadCallSummariesFromDisk(state);
        list = state.callSummaries || [];
        found = id ? list.find(function (c) { return c.id === id; }) : (state.lastCallSummary || list[0] || null);
      }
      if (!found) return { ok: false, error: { code: 'not_found', message: 'call summary not found' } };
      return { ok: true, call: found };
    },
    'voice.calls.dismiss': function () {
      state.lastCallSummary = null;
      return { ok: true };
    },
    'voice.session.bind': function (args) {
      var prevSid = state.boundSessionId;
      var sid = args && typeof args.sessionId === 'string' && args.sessionId.length ? args.sessionId : null;
      state.boundSessionId = sid;
      if (sid) state.conversationId = sid;
      if (prevSid && sid && prevSid !== sid && state.voiceChat) {
        state.voiceChat.reset('session-switch');
      }
      return { ok: true, sessionId: state.boundSessionId };
    },
    'voice.error.clear': function () {
      state.lastError = '';
      return { ok: true };
    },
    'voice.chat.send': function (args) {
      var raw = args && typeof args.text === 'string' ? args.text : '';
      var text = raw.replace(/\s+/g, ' ').trim();
      if (!text) return { ok: false, error: { code: 'bad_args', message: 'text expected' } };
      if (!state.liveMode) return { ok: false, error: { code: 'no_call', message: 'no active voice call' } };
      if (state.pendingGoodbye) return { ok: false, error: { code: 'call_ending', message: 'call is ending' } };
      if (!state.router || typeof state.router.route !== 'function') {
        return { ok: false, error: { code: 'no_router', message: 'voice router unavailable' } };
      }
      if (text.length > TIMING.VOICE_CHAT_MAX_INPUT_CHARS) text = text.slice(0, TIMING.VOICE_CHAT_MAX_INPUT_CHARS);
      state.lastPartial = '';
      state.lastError = '';
      if (state.idleWatchdog) state.idleWatchdog.touchActivity();
      if (state.fsm.phase === 'speaking' && state.conn && !state.conn.closed && state.queue) {
        state.queue.cancelAll();
      }
      state.captions.push('transcript', text);
      recordCallEntry(state, 'user', text, 'typed');
      if (state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause()) {
        var queuedRes = state.pendingTurns.enqueue(text, { source: 'typed', silent: true });
        return { ok: true, queued: true, count: queuedRes.count };
      }
      state.lastUserTurnText = text;
      state.fsm.transition('thinking', 'typed-input');
      Promise.resolve().then(function () {
        return state.router.route(text);
      }).catch(function (err) {
        log.error('[dsh-voice-live] typed route failed: ' + String(err && err.message || err));
      });
      return { ok: true };
    },
    'voice.pending.retry': function () {
      if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
      if (!state.pendingTurns || typeof state.pendingTurns.retryNow !== 'function') {
        return { ok: false, error: { code: 'no_pending', message: 'nothing pending' } };
      }
      return state.pendingTurns.retryNow().then(function (r) {
        return r && r.ok === false && r.code === 'no_pending'
          ? { ok: false, error: { code: 'no_pending', message: 'nothing pending' } }
          : { ok: true };
      });
    },
    'voice.pending.dismiss': function () {
      if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
      if (state.pendingTurns && typeof state.pendingTurns.dismiss === 'function') state.pendingTurns.dismiss();
      return { ok: true };
    },
    'voice.pending.take': function () {
      if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
      var saved = (state.pendingTurns && typeof state.pendingTurns.takeText === 'function') ? state.pendingTurns.takeText() : '';
      return { ok: true, text: saved };
    },
    'voice.tts.cancel': function () {
      if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
      if (state.liveMode && state.goodbyeConfirmPending) diagLog(state, 'rpc.tts.cancel');
      if (state.conn && !state.conn.closed) {
        state.queue.cancelAll();
      } else {
        state.queue.pending.length = 0;
        state.queue.active = null;
      }
      if (state.liveMode) state.fsm.transition('listening', 'rpc-tts-cancel');
      else if (state.conn && !state.conn.closed) state.fsm.transition('ready', 'rpc-tts-cancel');
      return { ok: true };
    },
    'voice.agent.cancel': function (args) {
      if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
      if (state.taskTracker && typeof state.taskTracker.cancelByHint === 'function') {
        var hint = {
          taskId: args && isNonEmptyString(args.taskId) ? args.taskId : '',
          sessionId: args && isNonEmptyString(args.id) ? args.id : '',
        };
        return state.taskTracker.cancelByHint(hint);
      }
      var targetId = (args && isNonEmptyString(args.id))
        ? args.id
        : (state.agentProgress && state.agentProgress.sessionId) || state.boundSessionId || state.conversationId;
      if (state.voiceChat) state.voiceChat.cancel('agent-cancel');
      if (state.pendingTurns && typeof state.pendingTurns.clear === 'function') state.pendingTurns.clear('agent-cancel');
      state.chatProgress = null;
      state.agentProgress = null;
      if (state.conn && !state.conn.closed && state.queue && typeof state.queue.cancelAll === 'function') {
        state.queue.cancelAll();
      }
      if (!isNonEmptyString(targetId)) {
        releaseThinking(state, null, 'agent-cancel');
        return { ok: false, code: 'no_such_thread' };
      }
      return state.threads.interrupt(targetId).then(function (r) {
        releaseThinking(state, null, 'agent-cancel');
        return r;
      });
    },
    'voice.tts.say': function (args) {
      if (!args || !isNonEmptyString(args.text)) return { ok: false, error: { code: 'bad_args', message: 'text expected' } };
      state.queue.push(args.text, clampInt(args.priority, 0, 3, 0));
      return { ok: true, id: state.queue.active ? state.queue.active.id : null };
    },
    'voice.threads.list': function () {
      return state.threads.refresh().then(function () {
        return { ok: true, threads: state.threads.rows() };
      });
    },
    'voice.thread.create': function (args) {
      var title = args && typeof args.title === 'string' ? args.title : '';
      var text = args && typeof args.text === 'string' ? args.text : '';
      return state.threads.create(title, text);
    },
    'voice.thread.message': function (args) {
      if (!args || !isNonEmptyString(args.id)) return { ok: false, code: 'bad_args', message: 'id expected' };
      return state.threads.message(args.id, args.text || '');
    },
    'voice.thread.interrupt': function (args) {
      if (!args || !isNonEmptyString(args.id)) return { ok: false, code: 'bad_args', message: 'id expected' };
      return state.threads.interrupt(args.id);
    },
    'voice.history.recent': function (args) {
      var n = args && typeof args.limit === 'number' ? Math.floor(args.limit) : undefined;
      return { ok: true, captions: state.captions.recent(n), partial: state.lastPartial || '' };
    },
    'voice.config.get': function () {
      return { ok: true, config: readVoice(state) };
    },
    'voice.config.set': function (args) {
      var svc = state.svc.settings;
      if (!args || typeof args.patch !== 'object' || args.patch === null) {
        return { ok: false, error: { code: 'bad_args', message: 'patch expected' } };
      }
      state.lastError = '';
      var prevVoice = readVoice(state);
      var nextSttModel = hasOwn(args.patch, 'sttModel') ? String(args.patch.sttModel || '') : String(prevVoice.sttModel || '');
      var usesLocalVad = nextSttModel === 'auto' || nextSttModel.indexOf('faster-whisper:') === 0;
      var needsRestart = (
        (hasOwn(args.patch, 'voiceName') && args.patch.voiceName !== prevVoice.voiceName) ||
        (hasOwn(args.patch, 'ttsModel') && args.patch.ttsModel !== prevVoice.ttsModel) ||
        (hasOwn(args.patch, 'sttModel') && args.patch.sttModel !== prevVoice.sttModel) ||
        (usesLocalVad && hasOwn(args.patch, 'vadEngine') && args.patch.vadEngine !== prevVoice.vadEngine) ||
        (hasOwn(args.patch, 'language') && args.patch.language !== prevVoice.language)
      );
      if (!state.settingsRegistered || !svc || typeof svc.update !== 'function') {
        state.voiceOverrides = Object.assign({}, state.voiceOverrides || {}, args.patch);
        if (needsRestart && (state.helper.alive || state.helper.starting)) {
          closeConn(state, 1000, log);
          stopHelper(state, log);
        }
        if (hasOwn(args.patch, 'ttsModel') && args.patch.ttsModel !== prevVoice.ttsModel) {
          state.ttsBackend = null;
        }
        applyPowerState(state, ctx, pkgDir, log);
        savePersistedVoiceSettings(state, log);
        return Promise.resolve({ ok: true, config: readVoice(state), restarted: needsRestart });
      }
      return svc.update('voice', args.patch).then(function () {
        state.voiceOverrides = Object.assign({}, state.voiceOverrides || {}, args.patch);
        if (needsRestart && (state.helper.alive || state.helper.starting)) {
          closeConn(state, 1000, log);
          stopHelper(state, log);
        }
        if (hasOwn(args.patch, 'ttsModel') && args.patch.ttsModel !== prevVoice.ttsModel) {
          state.ttsBackend = null;
        }
        applyPowerState(state, ctx, pkgDir, log);
        savePersistedVoiceSettings(state, log);
        return { ok: true, config: readVoice(state), restarted: needsRestart };
      }).catch(function (err) {
        return { ok: false, error: { code: 'update_failed', message: String(err && err.message || err) } };
      });
    },
    'voice.tts.voices': function (args) {
      var provider = args && typeof args.provider === 'string' ? args.provider : '';
      var model = args && typeof args.model === 'string' ? args.model : '';
      if (provider !== 'cartesia' && model.indexOf('cartesia:') !== 0) {
        return { ok: true, provider: provider || 'gemini', voices: [], total: 0, cached: false };
      }
      return fetchCartesiaVoices(state, !!(args && args.refresh)).then(function (result) {
        return {
          ok: true,
          provider: 'cartesia',
          voices: result.voices,
          total: result.voices.length,
          cached: result.cached,
        };
      }, function (err) {
        return {
          ok: false,
          error: { code: 'voices_unavailable', message: String(err && err.message || err) },
        };
      });
    },
    'voice.stt.status': function (args) {
      return detectLocalSttStatus(state, !!(args && args.refresh));
    },
    'voice.diag.ping': function () {
      return {
        ok: true,
        pong: true,
        ts: Date.now(),
        fsm: state.fsm.phase,
        helper: { running: state.helper.alive, ready: state.helper.ready, pid: state.helper.pid, failed: state.helper.failed },
        conn: !!(state.conn && !state.conn.closed),
        queue: { pending: state.queue.pending.length, active: !!state.queue.active },
        threads: state.threads.registry.size,
        activeThreads: state.threads.rows(),
        recentCaptions: state.captions.recent(20),
        lastCallSummary: state.lastCallSummary ? {
          id: state.lastCallSummary.id,
          status: state.lastCallSummary.status,
          count: state.lastCallSummary.count,
          filePath: state.lastCallSummary.filePath,
          summary: state.lastCallSummary.summary,
        } : null,
        tokens: state.tokens.size,
        router: state.routeDiag,
      };
    },
  };
}

module.exports = {
  snapshotState: snapshotState,
  createRpcHandlers: createRpcHandlers,
};
    }
  },
  "packages/orchestrator/src/stt/local-status.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');
var cp = require('node:child_process');
var { TIMING, WHISPER_MODEL_SIZES, TINYASR_MODEL_SIZES, ENV_KEYS } = require('../../../shared/defaults.js');

function findWhisperModelInCache(modelName) {
  try {
    var roots = [];
    if (typeof process !== 'undefined' && process.env) {
      if (process.env.HUGGINGFACE_HUB_CACHE) roots.push(process.env.HUGGINGFACE_HUB_CACHE);
      if (process.env.HF_HUB_CACHE) roots.push(process.env.HF_HUB_CACHE);
      if (process.env.HF_HOME) roots.push(path.join(process.env.HF_HOME, 'hub'));
    }
    roots.push(path.join(os.homedir(), '.cache', 'huggingface', 'hub'));
    var repoDir = 'models--Systran--faster-whisper-' + modelName;
    for (var i = 0; i < roots.length; i++) {
      var snapsDir = path.join(roots[i], repoDir, 'snapshots');
      if (!fs.existsSync(snapsDir)) continue;
      var entries = fs.readdirSync(snapsDir);
      for (var j = 0; j < entries.length; j++) {
        var binPath = path.join(snapsDir, entries[j], 'model.bin');
        if (fs.existsSync(binPath)) return true;
      }
    }
  } catch (_) { /* ignore */ }
  return false;
}

function findSileroModelInCache(modelId) {
  try {
    var name = String(modelId || 'v4_ru').trim() || 'v4_ru';
    var dir = (typeof process !== 'undefined' && process.env && process.env.DSH_SILERO_MODELS_DIR)
      ? String(process.env.DSH_SILERO_MODELS_DIR)
      : path.join(os.homedir(), '.dsh', 'silero-models');
    return fs.existsSync(path.join(dir, name + '.pt'));
  } catch (_) {
    return false;
  }
}

function findTinyAsrStatus(dirOverride) {
  var dir = '';
  try {
    if (dirOverride && String(dirOverride).trim()) dir = String(dirOverride).trim();
    else if (typeof process !== 'undefined' && process.env && process.env[ENV_KEYS.TINYASR_DIR]) {
      dir = String(process.env[ENV_KEYS.TINYASR_DIR]).trim();
    } else {
      dir = path.join(os.homedir(), '.dsh', 'tinyasr');
    }
  } catch (_) { /* ignore */ }
  var wasmVariant = '';
  var vadInstalled = false;
  var models = {};
  var modelNames = Object.keys(TINYASR_MODEL_SIZES);
  if (dir) {
    try {
      var relaxedPath = path.join(dir, 'tinyasr-relaxed.wasm');
      var plainPath = path.join(dir, 'tinyasr.wasm');
      if (fs.existsSync(relaxedPath)) {
        if (typeof WebAssembly === 'object' && typeof WebAssembly.validate === 'function') {
          if (WebAssembly.validate(fs.readFileSync(relaxedPath))) wasmVariant = 'relaxed';
        } else {
          wasmVariant = 'relaxed';
        }
      }
      if (!wasmVariant && fs.existsSync(plainPath)) wasmVariant = 'plain';
      vadInstalled = fs.existsSync(path.join(dir, 'silero_vad.onnx')) || fs.existsSync(path.join(dir, 'silero_vad.onnx.gz'));
    } catch (_) { /* ignore */ }
  }
  var baseReady = !!(wasmVariant && vadInstalled);
  for (var i = 0; i < modelNames.length; i++) {
    var mName = modelNames[i];
    var mFileOk = false;
    if (dir) {
      try {
        mFileOk = fs.existsSync(path.join(dir, mName + '.tzf')) || fs.existsSync(path.join(dir, mName + '.tzf.gz'));
      } catch (_) { /* ignore */ }
    }
    models[mName] = {
      installed: baseReady && mFileOk,
      approxSize: TINYASR_MODEL_SIZES[mName],
    };
  }
  return {
    installed: baseReady,
    dir: dir,
    wasmVariant: wasmVariant,
    vadInstalled: vadInstalled,
    models: models,
  };
}

function resolveExecutableOnPath(name) {
  if (typeof process === 'undefined' || !process.env) return '';
  var pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return '';
  var exts = process.platform === 'win32' ? ['.exe'] : [''];
  var dirs = pathEnv.split(path.delimiter);
  for (var i = 0; i < dirs.length; i++) {
    var dir = String(dirs[i] || '').trim().replace(/^"(.*)"$/, '$1');
    // Skip empty, dot, and relative PATH entries to avoid CWE-427 hijacking.
    if (!dir || dir === '.' || !path.isAbsolute(dir)) continue;
    for (var j = 0; j < exts.length; j++) {
      var full = path.join(dir, name + exts[j]);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch (_) { /* ignore */ }
    }
  }
  return '';
}

function candidatePythonExecutables() {
  var candidates = [];
  if (typeof process !== 'undefined' && process.env && process.env[ENV_KEYS.WHISPER_PYTHON]) {
    var explicit = String(process.env[ENV_KEYS.WHISPER_PYTHON]).trim();
    if (explicit && path.isAbsolute(explicit)) candidates.push(explicit);
  }
  var venvWin = path.join(os.homedir(), '.dsh', 'whisper-venv', 'Scripts', 'python.exe');
  var venvPosix = path.join(os.homedir(), '.dsh', 'whisper-venv', 'bin', 'python');
  if (fs.existsSync(venvWin)) candidates.push(venvWin);
  if (fs.existsSync(venvPosix)) candidates.push(venvPosix);
  var names = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (var i = 0; i < names.length; i++) {
    var resolved = resolveExecutableOnPath(names[i]);
    if (resolved && candidates.indexOf(resolved) < 0) candidates.push(resolved);
  }
  return candidates;
}

function probePythonAsync(execFileFn, py, probeCode) {
  return new Promise(function (resolve) {
    if (!py || typeof py !== 'string' || !path.isAbsolute(py)) { resolve(null); return; }
    try {
      var probeEnv = Object.assign({}, process.env, { KMP_DUPLICATE_LIB_OK: 'TRUE' });
      delete probeEnv.GEMINI_API_KEY;
      delete probeEnv.GOOGLE_API_KEY;
      delete probeEnv.CARTESIA_API_KEY;
      delete probeEnv.OPENAI_API_KEY;
      delete probeEnv.PYTHONPATH;
      delete probeEnv.PYTHONHOME;
      execFileFn(py, ['-c', probeCode], {
        cwd: os.tmpdir(),
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        env: probeEnv,
      }, function (err, stdout) {
        if (err || !stdout) { resolve(null); return; }
        resolve({ py: py, stdout: String(stdout) });
      });
    } catch (_) {
      resolve(null);
    }
  });
}

function detectLocalSttStatus(state, refresh, deps) {
  var now = Date.now();
  if (!refresh && state.sttStatusCache && (now - state.sttStatusCache.ts) < TIMING.STT_STATUS_TTL_MS) {
    return Promise.resolve(state.sttStatusCache.value);
  }
  var models = {};
  var modelNames = Object.keys(WHISPER_MODEL_SIZES);
  for (var i = 0; i < modelNames.length; i++) {
    var name = modelNames[i];
    models[name] = {
      installed: findWhisperModelInCache(name),
      approxSize: WHISPER_MODEL_SIZES[name],
    };
  }
  var result = {
    ok: true,
    pythonFound: false,
    python: '',
    fasterWhisperInstalled: false,
    edgeTtsInstalled: false,
    sileroInstalled: false,
    sileroModelInstalled: findSileroModelInCache('v4_ru'),
    sileroVadInstalled: false,
    cudaAvailable: false,
    models: models,
    tinyasr: findTinyAsrStatus(deps && deps.tinyAsrDir),
    installCommand: 'pip install faster-whisper',
    edgeInstallCommand: 'pip install "edge-tts>=7.3.0"',
    sileroInstallCommand: 'pip install --index-url https://download.pytorch.org/whl/cpu torch omegaconf',
    sileroVadInstallCommand: 'pip install silero-vad onnxruntime',
  };
  var candidates = (deps && deps.candidates) || candidatePythonExecutables();
  var execFileFn = (deps && deps.execFile) || cp.execFile;
  var probeCode = [
    'import sys',
    'sys.path[:] = [p for p in sys.path if p not in ("", ".")]',
    'import importlib.util, json',
    'fw = importlib.util.find_spec("faster_whisper") is not None',
    'et = importlib.util.find_spec("edge_tts") is not None',
    'sl = importlib.util.find_spec("torch") is not None',
    'sv = importlib.util.find_spec("silero_vad") is not None and importlib.util.find_spec("onnxruntime") is not None',
    'cuda = False',
    'if fw:',
    '    try:',
    '        import ctranslate2',
    '        cuda = bool(ctranslate2.get_supported_compute_types("cuda"))',
    '    except Exception:',
    '        pass',
    'print(json.dumps({"fw": fw, "et": et, "sl": sl, "sv": sv, "cuda": cuda}))',
  ].join('\n');

  var idx = 0;
  function tryNext() {
    if (idx >= candidates.length) {
      state.sttStatusCache = { ts: Date.now(), value: result };
      return Promise.resolve(result);
    }
    var py = candidates[idx++];
    if (!py) return tryNext();
    return probePythonAsync(execFileFn, py, probeCode).then(function (probe) {
      if (probe) {
        result.pythonFound = true;
        result.python = probe.py;
        try {
          var parsed = JSON.parse(probe.stdout.trim().split('\n').pop());
          result.fasterWhisperInstalled = !!parsed.fw;
          result.edgeTtsInstalled = !!parsed.et;
          result.sileroInstalled = !!parsed.sl;
          result.sileroVadInstalled = !!parsed.sv;
          result.cudaAvailable = !!parsed.cuda;
        } catch (_) { /* ignore */ }
        if (result.fasterWhisperInstalled && result.edgeTtsInstalled && result.sileroInstalled && result.sileroVadInstalled) {
          state.sttStatusCache = { ts: Date.now(), value: result };
          return result;
        }
      }
      return tryNext();
    });
  }

  return tryNext();
}

module.exports = {
  findWhisperModelInCache: findWhisperModelInCache,
  findSileroModelInCache: findSileroModelInCache,
  findTinyAsrStatus: findTinyAsrStatus,
  candidatePythonExecutables: candidatePythonExecutables,
  detectLocalSttStatus: detectLocalSttStatus,
};
    }
  },
  "packages/orchestrator/src/threads/thread-manager.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/protocol.js":"packages/shared/protocol.js","../../../shared/text-utils.js":"packages/shared/text-utils.js","../utils.js":"packages/orchestrator/src/utils.js","../core/fsm.js":"packages/orchestrator/src/core/fsm.js","../calls/call-store.js":"packages/orchestrator/src/calls/call-store.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { VOICE_AGENT_REASONING_EFFORT } = require('../../../shared/protocol.js');
var {
  isNonEmptyString,
  sanitizeSpeech,
  needsSpeechSummary,
  compactSpeechFallback,
} = require('../../../shared/text-utils.js');
var {
  hexOf,
  currentModel,
  defaultTitle,
  assistantTextOf,
  foldSessionText,
  liveAgent,
  threadName,
} = require('../utils.js');
var { releaseThinking } = require('../core/fsm.js');
var { recordCallEntry } = require('../calls/call-store.js');

function ThreadManager(state, ctx) {
  this.state = state;
  this.ctx = ctx;
  this.registry = new Map();
  this.handles = new Map();
  this.lastSpoke = new Map();
  this.seq = 0;
  this.defaultCwd = null;
  this.defaultPreset = null;
}

ThreadManager.prototype.mintSessionId = function () {
  this.seq += 1;
  return 'voice-' + Date.now().toString(36) + '-' + hexOf(this.seq) + hexOf(Math.floor(Math.random() * 4096));
};

ThreadManager.prototype.mintMessageId = function () {
  this.seq += 1;
  return 'vmsg-' + Date.now().toString(36) + '-' + hexOf(this.seq);
};

ThreadManager.prototype.makeUserMessage = function (text) {
  return {
    id: this.mintMessageId(),
    role: 'user',
    content: [{ type: 'text', text: text }],
    source: { kind: 'plugin:voice' },
  };
};

ThreadManager.prototype.isLive = function (id) {
  var agentsSvc = this.state.svc.agents;
  if (agentsSvc) {
    try {
      var a = agentsSvc.get(id);
      return a !== undefined && a !== null;
    } catch (e) { return false; }
  }
  return this.handles.has(id);
};

ThreadManager.prototype.touch = function (id, patch) {
  var e = this.registry.get(id);
  if (!e) return;
  if (patch && patch.status !== undefined) e.status = patch.status;
  if (patch && patch.title !== undefined) e.title = patch.title;
  if (patch && patch.watching !== undefined) e.watching = patch.watching;
  e.lastActivity = Date.now();
};

ThreadManager.prototype.armReply = function (id, msgId, meta) {
  var st = this.state;
  var m = (meta && typeof meta === 'object') ? meta : {};
  var callGen = (typeof m.callGen === 'number') ? m.callGen : ((typeof st.callGen === 'number') ? st.callGen : 0);
  var taskId = isNonEmptyString(m.taskId) ? String(m.taskId) : '';
  var w = st.replyWatch.get(id);
  if (!w) {
    w = {
      texts: [],
      armedAt: Date.now(),
      msgId: msgId,
      msgIds: isNonEmptyString(msgId) ? [msgId] : [],
      claimed: false,
      callGen: callGen,
      taskId: taskId,
    };
    st.replyWatch.set(id, w);
  } else {
    if (!w.claimed) w.texts = [];
    w.armedAt = Date.now();
    w.callGen = callGen;
    if (taskId) w.taskId = taskId;
    if (!Array.isArray(w.msgIds)) w.msgIds = isNonEmptyString(w.msgId) ? [w.msgId] : [];
    if (isNonEmptyString(msgId) && w.msgIds.indexOf(msgId) < 0) w.msgIds.push(msgId);
  }
  if (isNonEmptyString(msgId)) w.msgId = msgId;
  var armed = w.armedAt;
  this.ctx.timeout(TIMING.REPLY_WATCH_MAX_MS).then(function () {
    var cur = st.replyWatch.get(id);
    if (cur && cur.armedAt === armed) {
      st.replyWatch.delete(id);
      releaseThinking(st, id, 'reply-timeout');
    }
  }, function () {});
  return w;
};

ThreadManager.prototype.claimReply = function (id, msgId) {
  var w = this.state.replyWatch.get(id);
  if (!w || w.claimed) return;
  var known = Array.isArray(w.msgIds) ? w.msgIds : [];
  if (w.msgId && msgId && msgId !== w.msgId && known.indexOf(msgId) < 0) return;
  w.claimed = true;
  w.texts = [];
};

ThreadManager.prototype.claimReplyByMessageId = function (msgId) {
  if (!isNonEmptyString(msgId)) return;
  for (var entry of this.state.replyWatch) {
    var w = entry[1];
    if (!w || w.claimed) continue;
    var known = Array.isArray(w.msgIds) ? w.msgIds : [];
    if (w.msgId === msgId || known.indexOf(msgId) >= 0) {
      w.claimed = true;
      w.texts = [];
      return;
    }
  }
};

ThreadManager.prototype.touchReply = function (id, ev) {
  var st = this.state;
  var w = st.replyWatch.get(id);
  if (!w || !ev || typeof ev.type !== 'string') return;
  if (ev.type === 'tool/call') {
    var tdata = ev.data || {};
    var tname = typeof tdata.name === 'string' && tdata.name.length ? tdata.name : '';
    var tstep = typeof tdata.step === 'number' ? tdata.step : (st.agentProgress && st.agentProgress.step || 0);
    st.agentProgress = {
      sessionId: id,
      step: tstep,
      tool: tname,
      text: tname ? ('Вызываю инструмент: ' + tname) : 'Выполняю инструмент…',
      busy: true,
      updatedAt: Date.now(),
    };
    return;
  }
  if (ev.type === 'step/start') {
    var sdata = ev.data || {};
    var snum = typeof sdata.step === 'number' ? sdata.step : ((st.agentProgress && st.agentProgress.step || 0) + 1);
    st.agentProgress = {
      sessionId: id,
      step: snum,
      tool: '',
      text: 'Выполняю шаг ' + snum + '…',
      busy: true,
      updatedAt: Date.now(),
    };
    return;
  }
  if (!w.claimed && ev.type === 'user/message') {
    var udata = ev.data;
    var umsg = (udata && udata.message) ? udata.message : udata;
    var umid = umsg && typeof umsg.id === 'string' ? umsg.id : '';
    var usrc = umsg && umsg.source && umsg.source.kind;
    var known = Array.isArray(w.msgIds) ? w.msgIds : [];
    if ((w.msgId && umid === w.msgId) || known.indexOf(umid) >= 0 || usrc === 'plugin:voice') {
      w.claimed = true;
      w.texts = [];
    }
    return;
  }
  if (!w.claimed) return;
  if (ev.type === 'assistant/message') {
    var t = assistantTextOf(ev);
    if (isNonEmptyString(t)) {
      w.texts.push(t);
      st.agentProgress = {
        sessionId: id,
        step: (ev.data && typeof ev.data.step === 'number') ? ev.data.step : (st.agentProgress && st.agentProgress.step || 0),
        tool: '',
        text: 'Готовлю ответ…',
        busy: true,
        updatedAt: Date.now(),
      };
    } else if (ev.data && typeof ev.data.step === 'number') {
      st.agentProgress = {
        sessionId: id,
        step: ev.data.step,
        tool: st.agentProgress && st.agentProgress.tool || '',
        text: 'Размышляю (шаг ' + ev.data.step + ')…',
        busy: true,
        updatedAt: Date.now(),
      };
    }
  }
};

ThreadManager.prototype.clearReply = function (id) {
  this.state.replyWatch.delete(id);
};

ThreadManager.prototype.speakReply = function (id) {
  var st = this.state;
  var w = st.replyWatch.get(id);
  if (!w || !w.claimed) return false;
  st.replyWatch.delete(id);
  if (st.agentProgress && st.agentProgress.sessionId === id) st.agentProgress = null;
  // Never speak late replies from a closed or superseded call.
  var curCallGen = (typeof st.callGen === 'number') ? st.callGen : 0;
  var replyCallGen = (typeof w.callGen === 'number') ? w.callGen : curCallGen;
  if (!st.liveMode || replyCallGen !== curCallGen) {
    return false;
  }
  var rawText = null;
  for (var i = w.texts.length - 1; i >= 0; i--) {
    if (isNonEmptyString(w.texts[i])) { rawText = w.texts[i]; break; }
  }
  if (!rawText) return false;
  var text = sanitizeSpeech(rawText);
  if (!text) return false;
  var pending = st.queue.pending;
  for (var j = pending.length - 1; j >= 0; j--) {
    if (pending[j].source === 'system' && pending[j].priority >= 2 && pending[j].ts >= w.armedAt) pending.splice(j, 1);
  }
  this.lastSpoke.set(id, { status: Date.now(), end: Date.now(), error: Date.now(), goal: Date.now() });
  var prefix = (st.conversationId === id) ? '' : ('По задаче «' + threadName(st, id) + '»: ');
  if (st.liveMode && st.voiceChat && typeof st.voiceChat.summarizeForSpeech === 'function' && needsSpeechSummary(rawText)) {
    var summaryCallGen = curCallGen;
    st.chatProgress = { text: 'Подвожу итог…', startedAt: Date.now() };
    st.voiceChat.summarizeForSpeech(rawText).then(function (summary) {
      if (!st.liveMode || ((typeof st.callGen === 'number') ? st.callGen : 0) !== summaryCallGen) return;
      st.chatProgress = null;
      var spokenSummary = sanitizeSpeech(summary) || compactSpeechFallback(rawText);
      if (!spokenSummary) { releaseThinking(st, id, 'summary-empty'); return; }
      var ok = st.queue.push(prefix + spokenSummary, 1, { source: 'task', taskId: id });
      if (ok) {
        st.voiceChat.remember('assistant', spokenSummary);
        recordCallEntry(st, 'assistant', spokenSummary, 'voice');
      } else {
        releaseThinking(st, id, 'summary-unspoken');
      }
    }, function () {
      if (!st.liveMode || ((typeof st.callGen === 'number') ? st.callGen : 0) !== summaryCallGen) return;
      st.chatProgress = null;
      var fallback = compactSpeechFallback(rawText);
      if (!fallback || !st.queue.push(prefix + fallback, 1, { source: 'task', taskId: id })) {
        releaseThinking(st, id, 'summary-failed');
      }
    });
    return true;
  }
  var spoken = prefix + text;
  var queued = st.queue.push(spoken, 1, { source: 'task', taskId: id });
  if (queued && st.liveMode && st.voiceChat) st.voiceChat.remember('assistant', text);
  if (queued && st.liveMode) recordCallEntry(st, 'assistant', text, 'voice');
  return queued;
};

function createAgentOnce(state, ctx, options) {
  var agentsSvc = state.svc.agents;
  if (agentsSvc) return agentsSvc.create(options);
  var agentLoop = state.svc.agentLoop;
  if (agentLoop) return agentLoop.createAgent(ctx, options);
  return Promise.reject(new Error('no agent factory service'));
}

ThreadManager.prototype.create = function (title, text, opts) {
  var self = this;
  var st = this.state;
  var o = (opts && typeof opts === 'object') ? opts : {};
  var task = o.task || null;
  var deliveryTarget = (o.target === 'next-step' || o.target === 'next-turn') ? o.target : 'next-turn';
  var hasFactory = !!(st.svc.agents || st.svc.agentLoop);
  if (!hasFactory) {
    if (task && st.taskTracker) st.taskTracker.markSendFailed(task.taskId, 'agent factory unavailable');
    return Promise.resolve({ ok: false, code: 'service_unavailable', message: 'agent factory unavailable' });
  }
  var id = this.mintSessionId();
  var model = currentModel(st.svc);
  var t = isNonEmptyString(title) ? title : defaultTitle(text);
  st.fsm.transition('thinking', 'create_thread');
  var cwd = (typeof this.defaultCwd === 'string' && this.defaultCwd.length) ? this.defaultCwd : null;
  if (!cwd) {
    try {
      var sp = st.svc.sandboxPolicy;
      if (sp && typeof sp.workspaceRoot === 'string' && sp.workspaceRoot.length) cwd = sp.workspaceRoot;
    } catch (e) { /* ignore */ }
  }
  var options = { sessionId: id, agentOptions: model, setup: null };
  var ap = st.svc.agentPresets;
  if (ap && typeof ap.mount === 'function') {
    options.setup = async function (agentCtx) {
      try {
        var preset = await ap.mount(agentCtx, undefined);
        st.captions.push('status', 'voice preset joined: ' + String(preset && preset.id));
        agentCtx.on('agent/request', async function (_payload, next) {
          var request = await next();
          return Object.assign({}, request, { reasoningEffort: VOICE_AGENT_REASONING_EFFORT });
        });
      } catch (e) {
        st.captions.push('error', 'voice preset mount failed: ' + String(e && e.message || e));
      }
    };
  }
  if (cwd) {
    var meta = { cwd: cwd };
    if (typeof this.defaultPreset === 'string' && this.defaultPreset.length) meta.agentPreset = this.defaultPreset;
    options.meta = meta;
  }
  return createAgentOnce(st, this.ctx, options).then(function (handle) {
    self.handles.set(id, handle);
    self.registry.set(id, { title: t, status: 'running', lastActivity: Date.now(), watching: true });
    st.captions.push('status', 'thread started: ' + t);
    var callEndedBeforeSend = task && task.deliveryOutcome === 'pending' &&
      (typeof st.callGen === 'number') && task.callGen !== st.callGen;
    if (task && (task.stopRequested || callEndedBeforeSend)) {
      if (st.taskTracker) st.taskTracker.markAbortedBeforeSend(task.taskId, id);
      return { ok: false, aborted: true, code: 'aborted_before_send', id: id, title: t, taskId: task.taskId };
    }
    var wakeId = '';
    if (isNonEmptyString(text)) {
      var wake = self.makeUserMessage(text);
      wakeId = wake.id;
      if (task && st.taskTracker && typeof st.taskTracker.prepareSend === 'function') {
        st.taskTracker.prepareSend(task.taskId, id, wakeId);
      }
      var live = liveAgent(st, id);
      if (live) live.send(wake, deliveryTarget, true);
      else if (handle && handle.agent && handle.agent.send) handle.agent.send(wake, deliveryTarget, true);
      if (task && st.taskTracker) st.taskTracker.markSent(task.taskId, id, wakeId, deliveryTarget);
      self.armReply(id, wake.id, task ? { callGen: task.callGen, taskId: task.taskId } : undefined);
    }
    if (!st.liveMode && !task) st.queue.push('Thread "' + t + '" started', 1);
    return { ok: true, id: id, title: t, wakeId: wakeId, taskId: task ? task.taskId : '' };
  }).catch(function (err) {
    self.registry.delete(id);
    if (task && st.taskTracker) st.taskTracker.markSendFailed(task.taskId, String(err && err.message || err));
    st.captions.push('error', 'thread creation failed');
    return { ok: false, code: 'create_failed', message: String(err && err.message || err) };
  });
};

ThreadManager.prototype.message = function (id, text, opts) {
  var st = this.state;
  var o = (opts && typeof opts === 'object') ? opts : {};
  var task = o.task || null;
  var deliveryTarget = (o.target === 'next-step' || o.target === 'next-turn') ? o.target : 'next-turn';
  if (!isNonEmptyString(text)) return Promise.resolve({ ok: false, code: 'bad_args', message: 'text expected' });
  var callEndedBeforeMsg = task && task.deliveryOutcome === 'pending' &&
    (typeof st.callGen === 'number') && task.callGen !== st.callGen;
  if (task && (task.stopRequested || callEndedBeforeMsg)) {
    if (st.taskTracker) st.taskTracker.markAbortedBeforeSend(task.taskId, id);
    return Promise.resolve({ ok: false, aborted: true, code: 'aborted_before_send', id: id, taskId: task.taskId });
  }
  var agent = liveAgent(st, id);
  if (!agent) {
    if (task && st.taskTracker) st.taskTracker.markSendFailed(task.taskId, 'no live thread ' + id);
    return Promise.resolve({ ok: false, code: 'no_such_thread', message: 'no live thread ' + id });
  }
  try {
    var wake = this.makeUserMessage(text);
    if (task && st.taskTracker && typeof st.taskTracker.prepareSend === 'function') {
      st.taskTracker.prepareSend(task.taskId, id, wake.id);
    }
    agent.send(wake, deliveryTarget, true);
    this.touch(id, { watching: true });
    if (task && st.taskTracker) st.taskTracker.markSent(task.taskId, id, wake.id, deliveryTarget);
    this.armReply(id, wake.id, task ? { callGen: task.callGen, taskId: task.taskId } : undefined);
    if (!st.liveMode && !task) st.queue.push('Got it.', 1);
    return Promise.resolve({ ok: true, id: id, wakeId: wake.id, taskId: task ? task.taskId : '' });
  } catch (err) {
    if (task && st.taskTracker) st.taskTracker.markSendFailed(task.taskId, String(err && err.message || err));
    return Promise.resolve({ ok: false, code: 'delivery_failed', message: String(err && err.message || err) });
  }
};

ThreadManager.prototype.interrupt = function (id, opts) {
  var st = this.state;
  var silent = !!(opts && opts.silent === true);
  var keepInbox = !!(opts && opts.keepInbox === true);
  var lang = st.voice && typeof st.voice.language === 'string'
    ? st.voice.language.trim().toLowerCase().split('-')[0]
    : 'ru';
  var ack = lang === 'en' ? 'Stopping the current task.' : 'Останавливаю текущую задачу.';
  var agent = liveAgent(st, id);
  if (agent) {
    try { agent.cancel({ kind: 'user' }, { keepInbox: keepInbox }); }
    catch (err) { return Promise.resolve({ ok: false, code: 'interrupt_failed', message: String(err && err.message || err) }); }
    this.touch(id, { status: 'idle', watching: true });
    this.clearReply(id);
    releaseThinking(st, id, 'thread-interrupt');
    if (!silent) st.queue.push(ack, 1, { source: 'ack' });
    return Promise.resolve({ ok: true, id: id });
  }
  var subagents = st.svc.subagents;
  if (subagents) {
    try {
      subagents.interrupt(id, { kind: 'user', parentSessionId: id });
      releaseThinking(st, id, 'subagent-interrupt');
      if (!silent) st.queue.push(ack, 1, { source: 'ack' });
      return Promise.resolve({ ok: true, id: id });
    } catch (err) {
      return Promise.resolve({ ok: false, code: 'interrupt_failed', message: String(err && err.message || err) });
    }
  }
  return Promise.resolve({ ok: false, code: 'service_unavailable', message: 'agents/subagents unavailable' });
};

ThreadManager.prototype.summarize = function (id) {
  var st = this.state;
  var sq = st.svc.sessionQuery;
  if (!sq) return Promise.resolve({ ok: false, code: 'service_unavailable', message: 'sessionQuery unavailable' });
  return sq.readSession(id).then(function (snap) {
    var text = foldSessionText(snap);
    if (!text) { st.queue.push('That thread has nothing new yet.', 1); return { ok: true, text: '' }; }
    st.queue.push(text, 1);
    return { ok: true, text: text.slice(0, 400) };
  }).catch(function (err) {
    return { ok: false, code: 'read_failed', message: String(err && err.message || err) };
  });
};

ThreadManager.prototype.refresh = function () {
  var self = this;
  var st = this.state;
  var sq = st.svc.sessionQuery;
  if (!sq) return Promise.resolve(false);
  return sq.listSessions().then(function (records) {
    var newestTs = 0;
    var recordsArr = records || [];
    for (var rr = 0; rr < recordsArr.length; rr++) {
      var hd = recordsArr[rr] && recordsArr[rr].header;
      if (!hd || typeof hd.id !== 'string' || hd.id.indexOf('voice-') === 0) continue;
      var ts = typeof hd.createdAt === 'number' ? hd.createdAt : 0;
      if (ts < newestTs) continue;
      newestTs = ts;
      if (typeof hd.cwd === 'string' && hd.cwd.length) self.defaultCwd = hd.cwd;
      if (typeof hd.agentPreset === 'string' && hd.agentPreset.length) self.defaultPreset = hd.agentPreset;
    }
    var statusById = new Map();
    var agentsSvc = st.svc.agents;
    if (agentsSvc) {
      try {
        var list = agentsSvc.list() || [];
        for (var i = 0; i < list.length; i++) {
          var a = list[i];
          if (a && typeof a.id === 'string') {
            statusById.set(a.id, a.status === 'running' ? 'running' : (a.status === 'idle' ? 'idle' : 'unknown'));
          }
        }
      } catch (e) { /* ignore */ }
    }
    var ids = [];
    for (var j = 0; j < recordsArr.length; j++) {
      var h = recordsArr[j] && recordsArr[j].header;
      if (!h || typeof h.id !== 'string') continue;
      if (!self.registry.has(h.id)) {
        self.registry.set(h.id, {
          title: '',
          status: statusById.get(h.id) || 'unknown',
          lastActivity: typeof h.createdAt === 'number' ? h.createdAt : 0,
          watching: false,
        });
      }
      ids.push(h.id);
    }
    function applyStatuses() {
      for (var pair of statusById) {
        var e = self.registry.get(pair[0]);
        if (e) e.status = pair[1];
      }
      return true;
    }
    if (ids.length && sq.readTitleSnapshots) {
      return sq.readTitleSnapshots(ids).then(function (obs) {
        var arr = obs || [];
        for (var k = 0; k < arr.length; k++) {
          var o = arr[k];
          if (!o || o.status !== 'fulfilled' || typeof o.sessionId !== 'string') continue;
          var title = '';
          if (o.value && o.value.title && typeof o.value.title.title === 'string') title = o.value.title.title;
          var e = self.registry.get(o.sessionId);
          if (e && title) e.title = title;
        }
        return applyStatuses();
      });
    }
    return applyStatuses();
  }).catch(function () { return false; });
};

ThreadManager.prototype.rows = function () {
  var out = [];
  for (var entry of this.registry) {
    var e = entry[1];
    out.push({ id: entry[0], title: e.title, status: e.status, lastActivity: e.lastActivity, watching: e.watching });
  }
  out.sort(function (x, y) { return y.lastActivity - x.lastActivity; });
  return out;
};

ThreadManager.prototype.current = function () {
  var rows = this.rows();
  for (var i = 0; i < rows.length; i++) {
    if (this.isLive(rows[i].id) && isNonEmptyString(rows[i].title)) return rows[i];
  }
  for (var j = 0; j < rows.length; j++) {
    if (this.isLive(rows[j].id)) return rows[j];
  }
  return rows.length ? rows[0] : null;
};

ThreadManager.prototype.watching = function (id) {
  var e = this.registry.get(id);
  return !!e && e.watching === true;
};

ThreadManager.prototype.announce = function (id, kind, text) {
  var st = this.state;
  if (!this.watching(id)) return false;
  if (st.liveMode) {
    st.captions.push('status', text);
    return false;
  }
  if (!st.voice.enabled || st.muted || !st.voice.autoSpeakReports) return false;
  var now = Date.now();
  var last = this.lastSpoke.get(id) || {};
  if (typeof last[kind] === 'number' && now - last[kind] < TIMING.THROTTLE_MS) return false;
  last[kind] = now;
  this.lastSpoke.set(id, last);
  st.queue.push(text, 2, { source: 'system', taskId: id });
  return true;
};

ThreadManager.prototype.statusSummary = function () {
  var rows = this.rows();
  var running = 0;
  var idle = 0;
  var titled = [];
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].status === 'running') running++;
    else if (rows[i].status === 'idle') idle++;
    if (isNonEmptyString(rows[i].title) && rows[i].title.indexOf('session-') !== 0 && titled.length < 3) {
      titled.push('«' + rows[i].title + '»');
    }
  }
  if (rows.length === 0) return 'Активных чатов пока нет.';
  var parts = [];
  if (running) parts.push('выполняется ' + running);
  if (idle) parts.push('в ожидании ' + idle);
  var summary = 'Всего чатов: ' + rows.length + (parts.length ? ' (' + parts.join(', ') + ')' : '') + '.';
  if (this.state && this.state.agentProgress && this.state.agentProgress.busy) {
    var ap = this.state.agentProgress;
    summary = 'Сейчас в работе: ' + (ap.text || (ap.tool ? ('инструмент ' + ap.tool) : 'выполняю задачу')) +
      (ap.step ? (' (шаг ' + ap.step + ')') : '') + '. ' + summary;
  }
  if (titled.length) summary += ' Последние: ' + titled.join(', ') + '.';
  return summary.slice(0, 400);
};

module.exports = { ThreadManager: ThreadManager };
    }
  },
  "packages/orchestrator/src/transport/helper-process.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/catalog.js":"packages/shared/catalog.js","../../../shared/protocol.js":"packages/shared/protocol.js","../../../shared/text-utils.js":"packages/shared/text-utils.js","../config/settings.js":"packages/orchestrator/src/config/settings.js","../config/credentials.js":"packages/orchestrator/src/config/credentials.js","../tunnel/framing.js":"packages/orchestrator/src/tunnel/framing.js","../calls/call-store.js":"packages/orchestrator/src/calls/call-store.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var fs = require('node:fs');
var path = require('node:path');
var { TIMING, VOICE_DEFAULTS, ENV_KEYS } = require('../../../shared/defaults.js');
var { normalizeUtterancePauseMs } = require('../../../shared/catalog.js');
var { CONN_NAME, REF_KEY_PRIMARY, REF_KEY_CARTESIA, REF_KEY_OPENAI } = require('../../../shared/protocol.js');
var {
  isNonEmptyString,
  isTransientSttReset,
  isGoodbyePhrase,
  goodbyeReplyText,
  pickGoodbyeWithActiveTaskText,
  isGoodbyeConfirmPhrase,
  isGoodbyeStopTaskPhrase,
  classifyNonSpeech,
  isNonSpeechText,
  blessYouText,
} = require('../../../shared/text-utils.js');
var { readVoice } = require('../config/settings.js');
var { readCartesiaApiKey, readOpenAiApiKey, resolveGeminiKey } = require('../config/credentials.js');
var { StreamScanner, relayBytes, sendBrowserEvent } = require('../tunnel/framing.js');
var { voiceCallsDir, recordCallEntry, finalizeCallSession } = require('../calls/call-store.js');

function diagLog(state, tag, data) {
  try {
    if (typeof process === 'undefined' || !process.env || process.env.DSH_VOICE_DIAG !== '1') return;
    var dir = voiceCallsDir();
    if (!dir) return;
    var file = path.join(dir, 'voice-diag.log');
    try {
      var st = fs.statSync(file);
      if (st.size > 65536) {
        var tail = fs.readFileSync(file, 'utf8').slice(-32768);
        fs.writeFileSync(file, tail, { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(file, 0o600); } catch (_) { /* ignore on filesystems without POSIX modes */ }
      }
    } catch (_) { /* file may not exist yet */ }
    var line = new Date().toISOString() + ' ' + tag +
      ' live=' + (state && state.liveMode ? 1 : 0) +
      ' gbConfirm=' + (state && state.goodbyeConfirmPending ? 1 : 0) +
      ' pendingGb=' + (state && state.pendingGoodbye ? 1 : 0) +
      ' phase=' + (state && state.fsm ? state.fsm.phase : '?') +
      ' pGen=' + (state && state.goodbyePartialGen || 0) +
      ' cGen=' + (state && state.callGen || 0) +
      ' conn=' + (state && state.conn && !state.conn.closed ? 1 : 0) +
      (data ? (' ' + JSON.stringify(data).slice(0, 240)) : '') + '\n';
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch (_) { /* ignore on filesystems without POSIX modes */ }
    fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch (_) { /* ignore on filesystems without POSIX modes */ }
  } catch (_) { /* diag must never break voice */ }
}

var enc = new TextEncoder();
var dec = new TextDecoder();

function installedHelperPath(pkgDir) {
  if (typeof pkgDir === 'string' && pkgDir.length) {
    return path.join(pkgDir, '../../voice-link/entry.js');
  }
  if (typeof __dirname === 'string' && __dirname.length) {
    return path.resolve(__dirname, '../../../voice-link/entry.js');
  }
  return '';
}

function writeCtrl(state, obj, logger) {
  var h = state.helper.handle;
  if (!h || !h.stdin || !state.helper.alive) return;
  try { h.stdin.write(enc.encode(JSON.stringify(obj) + '\n')); }
  catch (e) { (logger || console).error('[dsh-voice-live] helper stdin write failed'); }
}

function closeConn(state, code, logger) {
  if (state.conn && !state.conn.closed) {
    state.conn.closed = true;
    try { state.conn.socket.end(); state.conn.socket.destroy(); } catch (e) { /* ignore */ }
    writeCtrl(state, { type: 'socket.detach', connId: CONN_NAME }, logger);
    state.conn = null;
  }
  state.fsm.transition('disconnected', 'conn-close-' + code);
}

function finishPendingGoodbye(state, ctx, delayMs, logger) {
  if (!state || !state.pendingGoodbye) return;
  var gen = state.goodbyeGen || 0;
  function finalize() {
    if (!state.pendingGoodbye || (state.goodbyeGen || 0) !== gen) return;
    state.pendingGoodbye = false;
    state.callGen = (state.callGen || 0) + 1;
    state.liveMode = false;
    state.listening = false;
    if (state.idleWatchdog) state.idleWatchdog.stop();
    state.captions.push('status', 'call ended by voice');
    sendBrowserEvent(state, { type: 'call.ended', reason: 'goodbye' });
    finalizeCallSession(state, ctx, 'goodbye', logger);
    state.fsm.transition(state.conn ? 'ready' : 'disconnected', 'voice-goodbye');
  }
  if (delayMs > 0) ctx.timeout(delayMs).then(finalize, finalize);
  else finalize();
}

function ensurePendingUtterance(state) {
  if (!state.pendingUtterance || typeof state.pendingUtterance !== 'object') {
    state.pendingUtterance = { parts: [], timerGen: 0, firstAt: 0, lastSpeechAt: 0 };
  }
  return state.pendingUtterance;
}

function utteranceDelayOf(state) {
  var raw = state && state.voice ? state.voice.utterancePauseMs : undefined;
  return normalizeUtterancePauseMs(raw !== undefined ? raw : TIMING.UTTERANCE_COMMIT_DELAY_MS);
}

function cancelPendingUtterance(state) {
  if (!state) return;
  state.goodbyePartialGen = (state.goodbyePartialGen || 0) + 1;
  if (!state.pendingUtterance) return;
  state.pendingUtterance.parts.length = 0;
  state.pendingUtterance.timerGen = (state.pendingUtterance.timerGen || 0) + 1;
  state.pendingUtterance.firstAt = 0;
  state.pendingUtterance.lastSpeechAt = 0;
}

function flushPendingUtterance(state, ctx, logger) {
  var log = logger || console;
  var pu = ensurePendingUtterance(state);
  if (!pu.parts.length) return;
  var now = Date.now();
  var delay = utteranceDelayOf(state);
  var maxHold = TIMING.UTTERANCE_MAX_HOLD_MS || 60000;
  // Never flush while live mic voice energy was detected moments ago (unless safety cap hit).
  if (pu.lastSpeechAt > 0 && (now - pu.lastSpeechAt) < Math.round(delay * 0.75) && (now - (pu.firstAt || now)) < maxHold) {
    scheduleUtteranceFlush(state, ctx, log);
    return;
  }
  var combined = pu.parts.join(' ').replace(/\s+/g, ' ').trim();
  pu.parts.length = 0;
  pu.timerGen = (pu.timerGen || 0) + 1;
  pu.firstAt = 0;
  pu.lastSpeechAt = 0;
  if (!combined) return;
  state.lastPartial = '';
  if (state.liveMode) recordCallEntry(state, 'user', combined, 'voice');
  if (state.liveMode && state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause()) {
    state.captions.push('status', 'voice input ignored while working model is unavailable');
    return;
  }
  state.lastUserTurnText = combined;
  state.fsm.transition('thinking', 'committed');
  sendBrowserEvent(state, { type: 'turn.sending', text: combined });
  state.router.route(combined).catch(function (err) {
    log.error('[dsh-voice-live] router chain failed: ' + String(err && err.message || err));
  });
}

function scheduleUtteranceFlush(state, ctx, logger) {
  var pu = ensurePendingUtterance(state);
  if (!pu.parts.length) return;
  var now = Date.now();
  if (!pu.firstAt) pu.firstAt = now;
  var maxHold = TIMING.UTTERANCE_MAX_HOLD_MS || 60000;
  var elapsed = now - pu.firstAt;
  var delay = utteranceDelayOf(state);
  if (elapsed >= maxHold) {
    flushPendingUtterance(state, ctx, logger);
    return;
  }
  var waitMs = Math.max(0, Math.min(delay, maxHold - elapsed));
  pu.timerGen = (pu.timerGen || 0) + 1;
  var gen = pu.timerGen;
  var callGenAtSchedule = (typeof state.callGen === 'number') ? state.callGen : 0;
  ctx.timeout(waitMs).then(function () {
    if (!state.pendingUtterance || state.pendingUtterance.timerGen !== gen) return;
    if (!state.liveMode || ((typeof state.callGen === 'number') ? state.callGen : 0) !== callGenAtSchedule) return;
    flushPendingUtterance(state, ctx, logger);
  }, function () {});
}

function extendPendingUtterance(state, ctx, logger) {
  if (!state || !state.liveMode) return;
  var pu = ensurePendingUtterance(state);
  pu.lastSpeechAt = Date.now();
  // If user keeps speaking while VoiceChat is still thinking (not yet speaking audio), cancel premature turn.
  var thinkingUnspoken = !!(state.voiceChat && state.voiceChat.pending && !(state.queue && state.queue.active));
  if (thinkingUnspoken) {
    var prevText = typeof state.voiceChat.pending.text === 'string' ? state.voiceChat.pending.text.trim() : '';
    state.voiceChat.cancel('user-continued');
    state.chatProgress = null;
    if (prevText && !pu.parts.length) {
      pu.parts.push(prevText);
      pu.firstAt = Date.now();
      state.lastPartial = prevText;
    }
    if (state.fsm && state.fsm.phase === 'thinking') {
      state.fsm.transition('listening', 'user-continued');
    }
    if (pu.parts.length) {
      sendBrowserEvent(state, { type: 'turn.merged', text: pu.parts.join(' ') });
    }
  }
  if (pu.parts.length) {
    scheduleUtteranceFlush(state, ctx, logger);
  }
}

function hasActiveTaskForGoodbye(state) {
  if (!state) return false;
  if (state.taskTracker && typeof state.taskTracker.activeTasks === 'function' && state.taskTracker.activeTasks().length > 0) {
    return true;
  }
  return !!(state.agentProgress && state.agentProgress.busy === true);
}

function isGoodbyeConfirmActive(state) {
  if (!state || !state.goodbyeConfirmPending) return false;
  if (state.goodbyeConfirmAt && (Date.now() - state.goodbyeConfirmAt) > 45000) {
    state.goodbyeConfirmPending = false;
    state.goodbyeConfirmAt = 0;
    return false;
  }
  return true;
}

function handleGoodbyeWithTaskCheck(state, ctx, replyText, lang, logger) {
  if (hasActiveTaskForGoodbye(state) && !isGoodbyeConfirmActive(state)) {
    var picked = pickGoodbyeWithActiveTaskText(lang, state.lastGoodbyeWarnIdx);
    state.lastGoodbyeWarnIdx = picked.index;
    state.goodbyeConfirmPending = true;
    state.goodbyeConfirmAt = Date.now();
    diagLog(state, 'gb.warn', { text: picked.text.slice(0, 60) });
    cancelPendingUtterance(state);
    if (state.voiceChat && typeof state.voiceChat.cancel === 'function') state.voiceChat.cancel('goodbye-warn');
    recordCallEntry(state, 'assistant', picked.text, 'voice');
    if (state.captions) state.captions.push('status', 'goodbye deferred: active task running');
    if (state.queue && typeof state.queue.push === 'function') {
      state.queue.push(picked.text, 0, { source: 'chat' });
    }
    return false;
  }
  state.goodbyeConfirmPending = false;
  state.goodbyeConfirmAt = 0;
  return beginPendingGoodbye(state, ctx, replyText, logger);
}

function handleGoodbyeConfirmText(state, ctx, trimmed, candidate, lang, log) {
  if (!isGoodbyeConfirmActive(state)) return false;
  diagLog(state, 'gb.confirm.check', { text: String(trimmed || '').slice(0, 60) });
  if (isGoodbyeStopTaskPhrase(trimmed)) {
    state.goodbyeConfirmPending = false;
    state.goodbyeConfirmAt = 0;
    state.goodbyePartialGen = (state.goodbyePartialGen || 0) + 1;
    // Cut off the warning TTS immediately on barge-in (do not wait for it to finish).
    if (state.voiceChat && typeof state.voiceChat.cancel === 'function') state.voiceChat.cancel('goodbye-stop-task');
    if (state.queue && typeof state.queue.cancelAll === 'function') state.queue.cancelAll();
    recordCallEntry(state, 'user', candidate, 'voice');
    var stopCallGen = (typeof state.callGen === 'number') ? state.callGen : 0;
    var intHintSid = (state.agentProgress && state.agentProgress.sessionId) || state.boundSessionId || state.conversationId || '';
    var isEnGb = String(lang || 'ru').trim().toLowerCase().indexOf('en') === 0;
    if (state.taskTracker && typeof state.taskTracker.cancelByHint === 'function') {
      Promise.resolve().then(function () {
        return state.taskTracker.cancelByHint({ sessionId: intHintSid });
      }).then(function (r) {
        if (!state.liveMode || ((typeof state.callGen === 'number') ? state.callGen : 0) !== stopCallGen) return;
        var msg = (r && r.ok)
          ? (isEnGb ? 'Stopping the task and ending the call. Bye!' : 'Останавливаю задачу и завершаю звонок. До связи!')
          : (isEnGb ? 'Could not confirm which task to stop. Ending the call — you can stop it in the chat. Bye!' : 'Не удалось точно подтвердить задачу для остановки, завершаю звонок — остановить можно в чате. До связи!');
        beginPendingGoodbye(state, ctx, msg, log);
      }).catch(function () {
        if (!state.liveMode || ((typeof state.callGen === 'number') ? state.callGen : 0) !== stopCallGen) return;
        var errMsg = isEnGb ? 'Could not confirm the task stop. Ending the call — please check the chat. Bye!' : 'Не удалось подтвердить остановку задачи, завершаю звонок — проверь её в чате. До связи!';
        beginPendingGoodbye(state, ctx, errMsg, log);
      });
    } else {
      beginPendingGoodbye(state, ctx, isEnGb ? 'Ending the call. Bye!' : 'Завершаю звонок. До связи!', log);
    }
    return true;
  }
  if (isGoodbyeConfirmPhrase(trimmed) || isGoodbyePhrase(trimmed)) {
    state.goodbyeConfirmPending = false;
    state.goodbyeConfirmAt = 0;
    state.goodbyePartialGen = (state.goodbyePartialGen || 0) + 1;
    if (state.voiceChat && typeof state.voiceChat.cancel === 'function') state.voiceChat.cancel('goodbye-confirm');
    recordCallEntry(state, 'user', candidate, 'voice');
    beginPendingGoodbye(state, ctx, goodbyeReplyText(lang), log);
    return true;
  }
  return false;
}

function scheduleGoodbyePartialCommit(state, ctx, rawText, lang, log) {
  var trimmed = String(rawText || '').trim();
  state.goodbyePartialGen = (state.goodbyePartialGen || 0) + 1;
  if (!trimmed || !state.liveMode || state.pendingGoodbye) return;
  var confirmOpen = isGoodbyeConfirmActive(state);
  var matches = confirmOpen
    ? (isGoodbyeStopTaskPhrase(trimmed) || isGoodbyeConfirmPhrase(trimmed) || isGoodbyePhrase(trimmed))
    : isGoodbyePhrase(trimmed);
  if (!matches) {
    diagLog(state, 'gb.partial.nomatch', { text: trimmed.slice(0, 60), confirmOpen: confirmOpen });
    return;
  }
  var gen = state.goodbyePartialGen;
  var callGenAt = (typeof state.callGen === 'number') ? state.callGen : 0;
  var commitWaitMs = confirmOpen ? 550 : 1200;
  var fallbackWaitMs = confirmOpen ? 300 : 350;
  diagLog(state, 'gb.partial.schedule', { gen: gen, text: trimmed.slice(0, 60), confirmOpen: confirmOpen, commitWaitMs: commitWaitMs });
  var timeoutP;
  try {
    timeoutP = ctx.timeout(commitWaitMs);
  } catch (err) {
    diagLog(state, 'gb.partial.err', { err: String(err && err.message || err) });
    if (log && typeof log.error === 'function') log.error('[dsh-voice-live] goodbye partial timer failed: ' + String(err && err.message || err));
    return;
  }
  timeoutP.then(function () {
    if (!state.liveMode || state.pendingGoodbye) { diagLog(state, 'gb.partial.abort', { at: 'commit', gen: gen, why: 'not_live_or_ending' }); return; }
    if (state.goodbyePartialGen !== gen || ((typeof state.callGen === 'number') ? state.callGen : 0) !== callGenAt) { diagLog(state, 'gb.partial.abort', { at: 'commit', gen: gen, why: 'gen_mismatch' }); return; }
    if (confirmOpen && !isGoodbyeConfirmActive(state)) { diagLog(state, 'gb.partial.abort', { at: 'commit', gen: gen, why: 'confirm_closed' }); return; }
    if (!confirmOpen && state.pendingUtterance && state.pendingUtterance.parts && state.pendingUtterance.parts.length) { diagLog(state, 'gb.partial.abort', { at: 'commit', gen: gen, why: 'has_buffered' }); return; }
    if (state.conn && !state.conn.closed && state.tunnel && typeof state.tunnel.sendJson === 'function') {
      try { state.tunnel.sendJson({ type: 'listen.commit' }); diagLog(state, 'gb.partial.commit', { gen: gen }); } catch (e) { diagLog(state, 'gb.partial.commit.err', { err: String(e && e.message || e) }); }
    }
    return ctx.timeout(fallbackWaitMs).then(function () {
      if (!state.liveMode || state.pendingGoodbye) { diagLog(state, 'gb.partial.abort', { at: 'fire', gen: gen, why: 'not_live_or_ending' }); return; }
      if (state.goodbyePartialGen !== gen || ((typeof state.callGen === 'number') ? state.callGen : 0) !== callGenAt) { diagLog(state, 'gb.partial.abort', { at: 'fire', gen: gen, why: 'gen_mismatch' }); return; }
      if (confirmOpen) {
        if (!isGoodbyeConfirmActive(state)) { diagLog(state, 'gb.partial.abort', { at: 'fire', gen: gen, why: 'confirm_closed' }); return; }
        diagLog(state, 'gb.partial.fire', { gen: gen, mode: 'confirm', text: trimmed.slice(0, 60) });
        handleGoodbyeConfirmText(state, ctx, trimmed, trimmed, lang, log);
        return;
      }
      if (state.pendingUtterance && state.pendingUtterance.parts && state.pendingUtterance.parts.length) { diagLog(state, 'gb.partial.abort', { at: 'fire', gen: gen, why: 'has_buffered' }); return; }
      diagLog(state, 'gb.partial.fire', { gen: gen, mode: 'standalone', text: trimmed.slice(0, 60) });
      state.lastPartialGoodbyeAt = Date.now();
      state.lastPartialGoodbyeText = trimmed.toLowerCase().replace(/^["'«»„“]+|["'«»„“]+$/g, '').replace(/[.!?,…;:—–-]+$/g, '').trim();
      state.lastPartial = '';
      recordCallEntry(state, 'user', trimmed, 'voice');
      handleGoodbyeWithTaskCheck(state, ctx, goodbyeReplyText(lang), lang, log);
    });
  }).catch(function (err) {
    diagLog(state, 'gb.partial.err', { err: String(err && err.message || err) });
    if (log && typeof log.error === 'function') log.error('[dsh-voice-live] goodbye partial timer failed: ' + String(err && err.message || err));
  });
}

function beginPendingGoodbye(state, ctx, replyText, logger) {
  if (!state || state.pendingGoodbye) return false;
  var log = logger || console;
  var lang = state.voice && state.voice.language;
  cancelPendingUtterance(state);
  if (state.voiceChat && typeof state.voiceChat.cancel === 'function') state.voiceChat.cancel('goodbye');
  state.listening = false;
  state.pendingGoodbye = true;
  state.goodbyeGen = (state.goodbyeGen || 0) + 1;
  var gbGen = state.goodbyeGen;
  if (state.idleWatchdog) state.idleWatchdog.stop();
  if (state.conn && !state.conn.closed) state.tunnel.sendJson({ type: 'listen.stop' });
  if (state.queue && typeof state.queue.cancelAll === 'function') state.queue.cancelAll();
  var gbText = isNonEmptyString(replyText) ? replyText.trim() : goodbyeReplyText(lang);
  recordCallEntry(state, 'assistant', gbText, 'voice');
  var gbQueued = state.queue && typeof state.queue.push === 'function'
    ? state.queue.push(gbText, 0, { source: 'chat' })
    : false;
  if (!gbQueued) {
    finishPendingGoodbye(state, ctx, 0, log);
  } else {
    ctx.timeout(7000).then(function () {
      if (state.pendingGoodbye && (state.goodbyeGen || 0) === gbGen) {
        finishPendingGoodbye(state, ctx, 0, log);
      }
    }, function () {});
  }
  return true;
}

function handleControl(state, obj, logger) {
  var log = logger || console;
  if (!obj || typeof obj.type !== 'string') return;
  if (obj.type === 'ready') {
    state.helper.ready = true;
    state.helper.proto = obj.proto || 0;
    state.captions.push('status', 'voice helper ready');
    if (state.helper.readyResolve) { state.helper.readyResolve(true); state.helper.readyResolve = null; }
    return;
  }
  if (obj.type === 'socket.open') { state.fsm.transition('ready', 'socket-open'); return; }
  if (obj.type === 'socket.close') { closeConn(state, (obj && obj.code) || 1006, log); return; }
  if (obj.type === 'log') { log.log('[voice-link] ' + String(obj.msg || '')); return; }
  if (obj.type === 'stopped') { state.helper.ready = false; log.log('[dsh-voice-live] helper stopped'); return; }
  if (obj.type === 'error') {
    state.captions.push('error', String(obj.message || 'helper error'));
    log.error('[dsh-voice-live] helper error: ' + String(obj.message || ''));
  }
}

function peekWsFrame(state, ctx, payload, logger) {
  var log = logger || console;
  if (!payload || payload.length === 0 || payload[0] !== 0x7B) return;
  var text = null;
  try { text = dec.decode(payload); } catch (e) { return; }
  var obj = null;
  try { obj = JSON.parse(text); } catch (e) { return; }
  if (!obj || typeof obj.type !== 'string') return;
  var type = obj.type;
  var lang = state.voice && state.voice.language;

  if (type === 'stt.committed' && typeof obj.text === 'string' && obj.text.length) {
    state.lastPartial = '';
    state.lastError = '';
    var nonSpeech = state.liveMode ? classifyNonSpeech(obj.text) : null;
    if (nonSpeech === 'noise') {
      diagLog(state, 'stt.committed.noise', { text: obj.text.slice(0, 60) });
      state.captions.push('status', 'non-speech ignored: ' + obj.text);
      return;
    }
    state.goodbyePartialGen = (state.goodbyePartialGen || 0) + 1;
    diagLog(state, 'stt.committed', { text: obj.text.slice(0, 60) });
    if (nonSpeech === 'sneeze') {
      state.captions.push('status', 'sneeze detected: ' + obj.text);
      state.queue.push(blessYouText(lang), 1, { source: 'system' });
      return;
    }
    state.captions.push('transcript', obj.text);
    if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
    if (state.liveMode && state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause()) {
      cancelPendingUtterance(state);
      state.captions.push('status', 'voice input ignored while working model is unavailable');
      return;
    }
    if (state.liveMode) {
      var pu = ensurePendingUtterance(state);
      var trimmed = obj.text.trim();
      // If user continued talking while fast-chat was still thinking, merge back instead of firing two turns.
      if (state.voiceChat && state.voiceChat.pending && !(state.queue && state.queue.active)) {
        var prevPending = typeof state.voiceChat.pending.text === 'string' ? state.voiceChat.pending.text.trim() : '';
        state.voiceChat.cancel('user-continued');
        state.chatProgress = null;
        if (prevPending && !pu.parts.length) pu.parts.push(prevPending);
        if (state.fsm && state.fsm.phase === 'thinking') state.fsm.transition('listening', 'user-continued');
        if (prevPending) {
          sendBrowserEvent(state, { type: 'turn.merged', text: pu.parts.join(' ') });
        }
      }
      var candidate = pu.parts.length ? (pu.parts.join(' ') + ' ' + trimmed) : trimmed;
      var normCommit = trimmed.toLowerCase().replace(/[.!?,…;:—–-]+$/g, '').trim();
      if (state.lastPartialGoodbyeAt && (Date.now() - state.lastPartialGoodbyeAt) < 1500 && state.lastPartialGoodbyeText === normCommit) {
        state.lastPartialGoodbyeAt = 0;
        state.lastPartialGoodbyeText = '';
        return;
      }
      state.lastPartialGoodbyeAt = 0;
      state.lastPartialGoodbyeText = '';
      if (handleGoodbyeConfirmText(state, ctx, trimmed, candidate, lang, log)) {
        return;
      }
      if (isGoodbyePhrase(candidate) || isGoodbyePhrase(trimmed)) {
        recordCallEntry(state, 'user', candidate, 'voice');
        handleGoodbyeWithTaskCheck(state, ctx, goodbyeReplyText(lang), lang, log);
        return;
      }
      pu.parts.push(trimmed);
      pu.lastSpeechAt = Date.now();
      state.lastPartial = pu.parts.join(' ');
      scheduleUtteranceFlush(state, ctx, log);
      return;
    }
    recordCallEntry(state, 'user', obj.text, 'voice');
    state.listening = false;
    state.lastUserTurnText = obj.text;
    state.fsm.transition('thinking', 'committed');
    state.router.route(obj.text).catch(function (err) {
      log.error('[dsh-voice-live] router chain failed: ' + String(err && err.message || err));
    });
    return;
  }
  if (type === 'stt.partial') {
    if (state.liveMode && state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause()) {
      state.lastPartial = '';
      return;
    }
    var rawPartial = typeof obj.text === 'string' ? obj.text : '';
    var hasBuffered = !!(state.pendingUtterance && state.pendingUtterance.parts && state.pendingUtterance.parts.length);
    if (hasBuffered) {
      var prefix = state.pendingUtterance.parts.join(' ');
      state.lastPartial = rawPartial.trim() ? (prefix + ' ' + rawPartial.trim()) : prefix;
      if (rawPartial.trim() && !isNonSpeechText(rawPartial)) {
        if (state.liveMode && state.idleWatchdog) state.idleWatchdog.touchActivity();
        scheduleUtteranceFlush(state, ctx, log);
      }
    } else {
      state.lastPartial = rawPartial;
      if (state.liveMode && state.lastPartial.trim() && !isNonSpeechText(state.lastPartial) && state.idleWatchdog) {
        state.idleWatchdog.touchActivity();
      }
    }
    if (isTransientSttReset(state.lastError)) state.lastError = '';
    if (rawPartial.trim()) diagLog(state, 'stt.partial', { text: rawPartial.slice(0, 60), hasBuffered: hasBuffered });
    if (state.liveMode && !hasBuffered && rawPartial.trim()) {
      if (!isNonSpeechText(rawPartial)) {
        scheduleGoodbyePartialCommit(state, ctx, rawPartial, lang, log);
      }
    } else if (hasBuffered) {
      state.goodbyePartialGen = (state.goodbyePartialGen || 0) + 1;
    }
    if (!state.lastPartial && state.queue && typeof state.queue.pump === 'function') state.queue.pump();
    return;
  }
  if (type === 'stt.backend') {
    state.sttBackend = {
      active: (obj.backend === 'whisper' || obj.backend === 'tinyasr' || obj.backend === 'openai') ? obj.backend : 'gemini',
      model: typeof obj.model === 'string' ? obj.model : '',
      fallback: obj.fallback === true,
      language: typeof obj.language === 'string' ? obj.language : '',
    };
    return;
  }
  if (type === 'stt.fallback') {
    var isEnFb = String(lang || 'ru').trim().toLowerCase().indexOf('en') === 0;
    var fbMsg = isNonEmptyString(obj.message)
      ? obj.message
      : (isEnFb
        ? 'Gemini is currently unavailable; switching to local speech recognition.'
        : 'Gemini сейчас недоступен, перехожу на локальное распознавание речи.');
    state.sttBackend = {
      active: 'whisper',
      model: typeof obj.model === 'string' ? obj.model : 'faster-whisper:large-v3',
      fallback: true,
    };
    state.lastError = '';
    state.captions.push('status', fbMsg);
    var nowFb = Date.now();
    if (state.liveMode && (!state.lastSttFallbackAnnouncedAt || (nowFb - state.lastSttFallbackAnnouncedAt) > 5 * 60 * 1000)) {
      state.lastSttFallbackAnnouncedAt = nowFb;
      state.queue.push(fbMsg, 1, { source: 'system' });
    }
    return;
  }
  if (type === 'stt.error') {
    state.captions.push('error', 'speech error: ' + String(obj.code || 'stt') + ' ' + String(obj.message || ''));
    var sttRaw = String(obj.message || obj.code || 'STT error').slice(0, 300);
    if (!isTransientSttReset(sttRaw)) state.lastError = sttRaw;
    if (obj.code !== 'stt_net') {
      cancelPendingUtterance(state);
      state.listening = false;
      state.liveMode = false;
      if (state.idleWatchdog) state.idleWatchdog.stop();
    }
    state.fsm.transition(state.conn ? 'ready' : 'disconnected', 'stt-error');
    return;
  }
  if (type === 'tts.start') { state.fsm.transition('speaking', 'tts-start'); return; }
  if (type === 'tts.backend') {
    state.ttsBackend = {
      active: (obj.backend === 'cartesia' || obj.backend === 'edge' || obj.backend === 'silero' || obj.backend === 'openai') ? obj.backend : 'gemini',
      model: typeof obj.model === 'string' ? obj.model : '',
      fallback: obj.fallback === true,
    };
    return;
  }
  if (type === 'tts.fallback') {
    var isEnTtsFb = String(lang || 'ru').trim().toLowerCase().indexOf('en') === 0;
    var ttsFbMsg = isNonEmptyString(obj.message)
      ? obj.message
      : (isEnTtsFb ? 'Switching to backup voice…' : 'Переключаюсь на резервную озвучку…');
    state.ttsBackend = {
      active: (obj.to === 'cartesia' || obj.to === 'edge' || obj.to === 'silero') ? obj.to : 'gemini',
      model: typeof obj.model === 'string' ? obj.model : '',
      fallback: true,
    };
    state.lastError = '';
    state.captions.push('status', ttsFbMsg);
    return;
  }
  if (type === 'tts.audio' && obj.done === true && typeof obj.id === 'string') {
    state.queue.finish(obj.id);
    if (state.pendingGoodbye && !state.queue.active) finishPendingGoodbye(state, ctx, 900, log);
    return;
  }
  if (type === 'tts.canceled' && typeof obj.id === 'string') {
    state.queue.finish(obj.id);
    if (state.pendingGoodbye && !state.queue.active) finishPendingGoodbye(state, ctx, 0, log);
    return;
  }
  if (type === 'tts.error') {
    state.queue.finish(state.queue.active ? state.queue.active.id : null);
    var ttsDetail = typeof obj.message === 'string' && obj.message.length
      ? ': ' + obj.message.slice(0, 300) : '';
    state.lastError = String(obj.code || 'tts') + ttsDetail;
    state.captions.push('error', 'tts error: ' + state.lastError);
    if (state.pendingGoodbye && !state.queue.active) finishPendingGoodbye(state, ctx, 0, log);
    return;
  }
  if (type === 'session.state') {
    if (obj.state === 'listening') {
      if (isTransientSttReset(state.lastError)) state.lastError = '';
      state.fsm.transition('listening', 'peer');
    }
    if (obj.state === 'idle' && !state.listening && !state.liveMode) state.fsm.transition('ready', 'peer');
    return;
  }
  if (type === 'error') {
    var errDetail = String(obj.message || 'voice error' + (obj.code ? ' [' + obj.code + ']' : ''));
    state.captions.push('error', errDetail);
    state.lastError = errDetail.slice(0, 300);
  }
}

function handleTunnelRecord(state, ctx, connIdx, payload, logger) {
  if (!payload || payload.length === 0) return;
  if (state.conn && state.conn.idx === connIdx && !state.conn.closed) {
    try { state.conn.socket.write(relayBytes(payload)); }
    catch (e) { closeConn(state, 1006, logger); return; }
  }
  peekWsFrame(state, ctx, payload, logger);
}

function startHelper(state, ctx, pkgDir, logger) {
  var log = logger || console;
  var sub = state.svc.subprocess;
  if (!sub) { log.log('[dsh-voice-live] subprocess service absent; helper disabled'); return; }
  state.voice = readVoice(state);
  state.muted = !state.voice.enabled;
  if (!state.voice.enabled) {
    state.helper.stopped = true;
    return;
  }
  if (state.helper.alive || state.helper.starting || state.helper.stopped) return;
  var gen = (state.helper.gen = (state.helper.gen || 0) + 1);
  state.helper.starting = true;

  resolveGeminiKey(state.svc.credentials, log).then(function (resolved) {
    if (gen !== state.helper.gen) return;
    if (state.helper.stopped) { state.helper.starting = false; return; }
    var helperPath = installedHelperPath(pkgDir);
    if (!isNonEmptyString(helperPath)) {
      log.error('[dsh-voice-live] bundled helper path unavailable');
      state.helper.failed = true;
      state.helper.starting = false;
      return;
    }
    var spec = {
      argv: ['node', path.basename(helperPath)],
      cwd: path.dirname(helperPath),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 3000,
    };
    var helperEnv = {};
    var keyValue = resolved && isNonEmptyString(resolved.value) ? resolved.value : undefined;
    if (keyValue) helperEnv[REF_KEY_PRIMARY] = keyValue;
    var cartesiaKey = readCartesiaApiKey(state.svc.credentials);
    if (cartesiaKey) helperEnv[REF_KEY_CARTESIA] = cartesiaKey;
    var openaiKey = readOpenAiApiKey(state.svc.credentials);
    if (openaiKey) helperEnv[REF_KEY_OPENAI] = openaiKey;
    if (isNonEmptyString(state.voice.voiceName) && state.voice.voiceName !== VOICE_DEFAULTS.voiceName) {
      helperEnv[ENV_KEYS.VOICE_NAME] = state.voice.voiceName;
    }
    if (isNonEmptyString(state.voice.ttsModel) && state.voice.ttsModel !== VOICE_DEFAULTS.ttsModel) {
      helperEnv[ENV_KEYS.TTS_MODEL] = state.voice.ttsModel;
    }
    if (isNonEmptyString(state.voice.sttModel) && state.voice.sttModel !== VOICE_DEFAULTS.sttModel) {
      helperEnv[ENV_KEYS.STT_MODEL] = state.voice.sttModel;
    }
    if (typeof process !== 'undefined' && process.env && isNonEmptyString(process.env[ENV_KEYS.TINYASR_DIR])) {
      helperEnv[ENV_KEYS.TINYASR_DIR] = process.env[ENV_KEYS.TINYASR_DIR];
    }
    if (isNonEmptyString(state.voice.vadEngine) && state.voice.vadEngine !== VOICE_DEFAULTS.vadEngine) {
      helperEnv[ENV_KEYS.VAD_ENGINE] = state.voice.vadEngine;
    }
    if (isNonEmptyString(state.voice.language)) {
      helperEnv[ENV_KEYS.TTS_LANGUAGE] = state.voice.language;
    }
    if (isNonEmptyString(state.voice.ttsGenderFilter) && state.voice.ttsGenderFilter !== VOICE_DEFAULTS.ttsGenderFilter) {
      helperEnv[ENV_KEYS.TTS_GENDER_FILTER] = state.voice.ttsGenderFilter;
    }
    if (Object.keys(helperEnv).length > 0) spec.env = helperEnv;

    var handle;
    try {
      handle = sub.spawn(spec);
    } catch (err) {
      log.error('[dsh-voice-live] helper spawn threw: ' + String(err && err.message || err));
      state.helper.starting = false;
      return;
    }
    state.helper.handle = handle;
    state.helper.pid = handle ? handle.pid : -1;
    if (!handle || handle.pid === -1) {
      log.error('[dsh-voice-live] helper failed to spawn (pid -1)');
      state.helper.failed = true;
      state.helper.starting = false;
      return;
    }
    handle.done.then(function (outcome) {
      if (state.helper.handle !== handle) return;
      log.log('[dsh-voice-live] helper exited code=' + (outcome && outcome.exitCode) + ' signal=' + (outcome && outcome.signal));
      state.helper.alive = false;
      state.helper.ready = false;
      state.helper.starting = false;
    }, function (err) {
      if (state.helper.handle !== handle) return;
      log.error('[dsh-voice-live] helper spawn failure: ' + String(err && err.message || err));
      state.helper.alive = false;
      state.helper.ready = false;
      state.helper.failed = true;
      state.helper.starting = false;
    });
    if (handle.stdin) {
      handle.stdin.on('error', function (e) { log.error('[dsh-voice-live] helper stdin error: ' + String(e && e.message || e)); });
    }
    var scanner = new StreamScanner();
    scanner.onControl = function (obj) { if (state.helper.handle === handle) handleControl(state, obj, log); };
    scanner.onRecord = function (connIdx, payload) { if (state.helper.handle === handle) handleTunnelRecord(state, ctx, connIdx, payload, log); };
    scanner.onError = function (msg) { log.error('[dsh-voice-live] tunnel: ' + msg); };
    if (handle.stdout) handle.stdout.on('data', function (chunk) { scanner.push(chunk); });
    if (handle.stderr) {
      handle.stderr.setEncoding('utf8');
      handle.stderr.on('data', function (text) { log.log('[voice-link] ' + String(text).trim()); });
    }
    state.helper.alive = true;
    state.helper.failed = false;
    state.helper.starting = false;
    writeCtrl(state, { type: 'init', proto: 1, logLevel: 'info' }, log);
    ctx.timeout(TIMING.HELPER_READY_TIMEOUT_MS).then(function () {
      if (!state.helper.ready) log.log('[dsh-voice-live] helper not ready within ' + TIMING.HELPER_READY_TIMEOUT_MS + 'ms');
    }, function () {});
  });
}

function stopHelper(state, logger) {
  var log = logger || console;
  var h = state.helper.handle;
  state.helper.gen = (state.helper.gen || 0) + 1;
  if (h && state.helper.alive) {
    try { writeCtrl(state, { type: 'stop' }, log); } catch (e) { /* ignore */ }
  }
  state.helper.stopped = true;
  state.helper.starting = false;
  state.helper.alive = false;
  state.helper.ready = false;
  state.helper.pid = -1;
  cancelPendingUtterance(state);
  if (state.queue) {
    state.queue.pending.length = 0;
    state.queue.active = null;
  }
  if (state.voiceChat) state.voiceChat.cancel('helper-stop');
  if (h) {
    try { h.terminate(); } catch (e) { /* ignore */ }
    h.done.catch(function () {});
  }
  state.helper.handle = null;
  state.captions.push('status', 'voice powered off');
}

function applyPowerState(state, ctx, pkgDir, logger) {
  state.voice = readVoice(state);
  state.muted = !state.voice.enabled;
  if (!state.voice.enabled) {
    closeConn(state, 1000, logger);
    stopHelper(state, logger);
    state.fsm.transition('disconnected', 'power-off');
  } else if (!state.helper.alive && !state.helper.starting) {
    state.helper.stopped = false;
    startHelper(state, ctx, pkgDir, logger);
  }
}

module.exports = {
  installedHelperPath: installedHelperPath,
  writeCtrl: writeCtrl,
  closeConn: closeConn,
  diagLog: diagLog,
  hasActiveTaskForGoodbye: hasActiveTaskForGoodbye,
  handleGoodbyeWithTaskCheck: handleGoodbyeWithTaskCheck,
  beginPendingGoodbye: beginPendingGoodbye,
  cancelPendingUtterance: cancelPendingUtterance,
  extendPendingUtterance: extendPendingUtterance,
  flushPendingUtterance: flushPendingUtterance,
  handleControl: handleControl,
  peekWsFrame: peekWsFrame,
  handleTunnelRecord: handleTunnelRecord,
  startHelper: startHelper,
  stopHelper: stopHelper,
  applyPowerState: applyPowerState,
};
    }
  },
  "packages/orchestrator/src/transport/rpc-server.js": {
    deps: {"../../../shared/protocol.js":"packages/shared/protocol.js","../utils.js":"packages/orchestrator/src/utils.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { RPC_BASE } = require('../../../shared/protocol.js');
var { isLoopbackAddress, isLoopbackHost } = require('../utils.js');

function handleRpcHttp(req, res, handlers) {
  var urlPath = String(req.url || '');
  var qIdx = urlPath.indexOf('?');
  if (qIdx >= 0) urlPath = urlPath.slice(0, qIdx);
  var methodName = urlPath.slice(RPC_BASE.length).replace(/^\/+/, '');

  function reply(status, obj) {
    try {
      var bodyText = JSON.stringify(obj);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyText) });
      res.end(bodyText);
    } catch (e) { try { res.end(); } catch (e2) { /* ignore */ } }
  }

  if (req.method !== 'POST') {
    reply(405, { ok: false, error: { code: 'method_not_allowed', message: 'POST expected' } });
    return;
  }
  var headers = req.headers || {};
  if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) {
    reply(403, { ok: false, error: { code: 'loopback_required', message: 'voice RPC is local-only' } });
    return;
  }
  var host = String(headers.host || '');
  if (!isLoopbackHost(host)) {
    reply(403, { ok: false, error: { code: 'loopback_host_required', message: 'localhost host required' } });
    return;
  }
  var origin = String(headers.origin || '');
  var fetchSite = String(headers['sec-fetch-site'] || '').toLowerCase();
  var electronForwarded = !origin && !fetchSite;
  if (!electronForwarded && (!origin || (origin !== 'http://' + host && origin !== 'https://' + host))) {
    reply(403, { ok: false, error: { code: 'origin_denied', message: 'same-origin request required' } });
    return;
  }
  if (fetchSite && fetchSite !== 'same-origin') {
    reply(403, { ok: false, error: { code: 'origin_denied', message: 'cross-site request denied' } });
    return;
  }
  var contentType = String(headers['content-type'] || '').toLowerCase();
  if (contentType.indexOf('application/json') !== 0) {
    reply(415, { ok: false, error: { code: 'content_type_required', message: 'application/json expected' } });
    return;
  }
  var fn = handlers[methodName];
  if (!fn) {
    reply(404, { ok: false, error: { code: 'no_such_method', message: methodName || '(empty)' } });
    return;
  }

  var chunks = [];
  var total = 0;
  var done = false;
  req.on('data', function (c) {
    total += c.length;
    if (total > 1048576) {
      if (!done) {
        done = true;
        reply(413, { ok: false, error: { code: 'too_large', message: 'body > 1MiB' } });
        req.destroy();
      }
      return;
    }
    chunks.push(c);
  });
  req.on('end', function () {
    if (done) return;
    done = true;
    var args = null;
    var raw = Buffer.concat(chunks).toString('utf8');
    if (raw.length) {
      try { args = JSON.parse(raw); }
      catch (e) {
        reply(400, { ok: false, error: { code: 'bad_json', message: String(e && e.message || e) } });
        return;
      }
    }
    Promise.resolve().then(function () { return fn(args); }).then(function (value) {
      reply(200, value === undefined ? { ok: true } : value);
    }, function (err) {
      reply(200, { ok: false, error: { code: 'handler_error', message: String(err && err.message || err) } });
    });
  });
  req.on('error', function () {
    if (!done) { done = true; try { res.destroy(); } catch (e) { /* ignore */ } }
  });
}

function mountRpcTransports(state, ctx, handlers, logger) {
  var log = logger || console;
  var wsSvc = state.svc.webServer;
  if (wsSvc && typeof wsSvc.register === 'function') {
    try {
      var disposer = wsSvc.register({
        kind: 'prefix',
        path: RPC_BASE,
        handler: function (req, res) { return handleRpcHttp(req, res, handlers); },
      });
      if (typeof disposer === 'function') ctx.effect(function () { return disposer; });
    } catch (err) {
      log.error('[dsh-voice-live] rpc http route failed: ' + String(err && err.message || err));
    }
  }
  var batchDisposers = [];
  if (typeof globalThis.harness !== 'undefined' && globalThis.harness && typeof globalThis.harness.handle === 'function') {
    var names = Object.keys(handlers);
    ctx.effect(function () {
      for (var i = 0; i < names.length; i++) {
        (function (name) {
          var d = globalThis.harness.handle(name, function (args) {
            return Promise.resolve().then(function () { return handlers[name](args); }).catch(function (err) {
              return { ok: false, error: { code: 'handler_error', message: String(err && err.message || err) } };
            });
          });
          batchDisposers.push(d);
        })(names[i]);
      }
      return function () {
        for (var j = 0; j < batchDisposers.length; j++) {
          try { if (batchDisposers[j]) batchDisposers[j](); } catch (e) { /* ignore */ }
        }
        batchDisposers.length = 0;
      };
    });
  }
}

module.exports = {
  handleRpcHttp: handleRpcHttp,
  mountRpcTransports: mountRpcTransports,
};
    }
  },
  "packages/orchestrator/src/transport/ws-upgrade.js": {
    deps: {"../../../shared/defaults.js":"packages/shared/defaults.js","../../../shared/protocol.js":"packages/shared/protocol.js","../utils.js":"packages/orchestrator/src/utils.js","./helper-process.js":"packages/orchestrator/src/transport/helper-process.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TIMING } = require('../../../shared/defaults.js');
var { WS_PATH, CONN_IDX, CONN_NAME } = require('../../../shared/protocol.js');
var { makeToken, tokenFromUrl } = require('../utils.js');
var { writeCtrl } = require('./helper-process.js');

var enc = new TextEncoder();

function pruneTokens(state) {
  var now = Date.now();
  for (var entry of state.tokens) {
    if (entry[1] < now) state.tokens.delete(entry[0]);
  }
}

function mintToken(state) {
  pruneTokens(state);
  var token = makeToken(state);
  state.tokens.set(token, Date.now() + TIMING.TOKEN_TTL_MS);
  return token;
}

function consumeToken(state, token) {
  var expires = state.tokens.get(token);
  if (expires === undefined) return false;
  state.tokens.delete(token);
  return Date.now() < expires;
}

function refuseSocket(socket, reason, logger) {
  try {
    var body = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
    socket.write(enc.encode(body));
    socket.end();
    socket.destroy();
  } catch (e) { try { socket.destroy(); } catch (e2) { /* ignore */ } }
  (logger || console).log('[dsh-voice-live] refused ws: ' + reason);
}

function buildRequestBytes(req, head) {
  var parts = [];
  parts.push(enc.encode(String(req.method || 'GET') + ' ' + String(req.url || '/') + ' HTTP/' + String(req.httpVersion || '1.1') + '\r\n'));
  var raw = req.rawHeaders || [];
  var line = '';
  for (var i = 0; i + 1 < raw.length; i += 2) {
    line += String(raw[i]) + ': ' + String(raw[i + 1]) + '\r\n';
  }
  parts.push(enc.encode(line + '\r\n'));
  if (head && head.length) parts.push(head);
  var total = 0;
  for (var j = 0; j < parts.length; j++) total += parts[j].length;
  var out = new Uint8Array(total);
  var off = 0;
  for (var k = 0; k < parts.length; k++) { out.set(parts[k], off); off += parts[k].length; }
  return out;
}

function onUpgrade(state, req, socket, head, logger) {
  var log = logger || console;
  try {
    var token = tokenFromUrl(req.url || '');
    if (!token || !consumeToken(state, token)) { refuseSocket(socket, 'invalid or expired token', log); return; }
    if (!state.helper.alive || !state.helper.ready) { refuseSocket(socket, 'helper not ready', log); return; }
    if (state.conn && !state.conn.closed) { refuseSocket(socket, 'one connection at a time', log); return; }

    state.conn = { idx: CONN_IDX, socket: socket, closed: false };
    writeCtrl(state, { type: 'socket.attach', connId: CONN_NAME, url: req.url || WS_PATH }, log);
    state.tunnel.write(CONN_IDX, buildRequestBytes(req, head));
    socket.on('data', function (chunk) {
      if (state.conn && state.conn.socket === socket && !state.conn.closed) {
        state.tunnel.write(CONN_IDX, chunk);
      }
    });
    socket.on('error', function (e) {
      log.error('[dsh-voice-live] socket error: ' + String(e && e.message || e));
    });
    socket.on('close', function () {
      if (state.conn && state.conn.socket === socket && !state.conn.closed) {
        state.conn.closed = true;
        writeCtrl(state, { type: 'socket.detach', connId: CONN_NAME }, log);
        state.conn = null;
        state.fsm.transition('disconnected', 'socket-close');
      }
    });
    state.fsm.transition('ready', 'connect');
  } catch (err) {
    log.error('[dsh-voice-live] upgrade handler failed: ' + String(err && err.message || err));
    refuseSocket(socket, 'internal error', log);
  }
}

function registerUpgrade(state, ctx, logger) {
  var log = logger || console;
  var ws = state.svc.webServer;
  if (!ws) { log.log('[dsh-voice-live] webServer absent; ws route disabled'); return; }
  try {
    var disposer = ws.registerUpgrade({
      path: WS_PATH,
      handler: function (req, socket, head) { return onUpgrade(state, req, socket, head, log); },
    });
    if (typeof disposer === 'function') ctx.effect(function () { return disposer; });
  } catch (err) {
    log.error('[dsh-voice-live] upgrade route failed: ' + String(err && err.message || err));
  }
}

module.exports = {
  mintToken: mintToken,
  consumeToken: consumeToken,
  onUpgrade: onUpgrade,
  registerUpgrade: registerUpgrade,
};
    }
  },
  "packages/orchestrator/src/tunnel/framing.js": {
    deps: {"../../../shared/protocol.js":"packages/shared/protocol.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { TUNNEL_MAGIC, CONN_IDX } = require('../../../shared/protocol.js');

var enc = new TextEncoder();
var dec = new TextDecoder();

function TunnelEncoder() {}

TunnelEncoder.prototype.record = function (connIdx, payload) {
  var len = payload.length;
  var out = new Uint8Array(9 + len);
  var dv = new DataView(out.buffer);
  dv.setUint32(0, TUNNEL_MAGIC, false);
  dv.setUint8(4, connIdx & 0xFF);
  dv.setUint32(5, len, false);
  out.set(payload, 9);
  return out;
};

function StreamScanner() {
  this.buf = new Uint8Array(0);
}

StreamScanner.prototype.push = function (chunk) {
  var merged = new Uint8Array(this.buf.length + chunk.length);
  merged.set(this.buf, 0);
  merged.set(chunk, this.buf.length);
  this.buf = merged;
  this.scan();
};

StreamScanner.prototype.scan = function () {
  for (;;) {
    if (this.buf.length === 0) return;
    if (this.buf[0] === 0x7B) {
      var nl = -1;
      for (var i = 0; i < this.buf.length; i++) {
        if (this.buf[i] === 0x0A) { nl = i; break; }
      }
      if (nl < 0) return;
      var line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      var text = dec.decode(line);
      var obj = null;
      try { obj = JSON.parse(text); } catch (e) { obj = null; }
      if (obj && this.onControl) this.onControl(obj);
      else if (this.onError) this.onError('bad control line: ' + text.slice(0, 120));
      continue;
    }
    if (this.buf.length < 9) return;
    if (this.buf[0] !== 0x0D || this.buf[1] !== 0x51 || this.buf[2] !== 0x00 || this.buf[3] !== 0x01) {
      if (this.onError) this.onError('tunnel resync: expected magic');
      this.buf = this.buf.slice(1);
      continue;
    }
    var dv = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    var connIdx = dv.getUint8(4);
    var len = dv.getUint32(5, false);
    if (len > 64 * 1024 * 1024) {
      if (this.onError) this.onError('tunnel record too large: ' + len);
      this.buf = new Uint8Array(0);
      return;
    }
    if (this.buf.length < 9 + len) return;
    var payload = this.buf.slice(9, 9 + len);
    this.buf = this.buf.slice(9 + len);
    if (this.onRecord) this.onRecord(connIdx, payload);
  }
};

function wrapWsTextFrame(payload) {
  var len = payload.length;
  var header;
  if (len < 126) {
    header = new Uint8Array([0x81, len]);
  } else if (len < 65536) {
    header = new Uint8Array([0x81, 126, (len >> 8) & 0xFF, len & 0xFF]);
  } else {
    header = new Uint8Array([
      0x81, 127,
      0, 0, 0, 0,
      (len >>> 24) & 0xFF, (len >>> 16) & 0xFF,
      (len >>> 8) & 0xFF, len & 0xFF,
    ]);
  }
  var out = new Uint8Array(header.length + len);
  out.set(header, 0);
  out.set(payload, header.length);
  return out;
}

function relayBytes(payload) {
  if (payload.length > 0 && payload[0] === 0x7B) return wrapWsTextFrame(payload);
  return payload;
}

function createTunnel(state) {
  var encoder = new TunnelEncoder();
  return {
    encoder: encoder,
    write: function (connIdx, payload) {
      var h = state.helper.handle;
      if (!h || !h.stdin || !state.helper.alive) return false;
      try { h.stdin.write(encoder.record(connIdx, payload)); return true; }
      catch (e) { return false; }
    },
    sendJson: function (msg) {
      if (!state.conn || state.conn.closed) return false;
      return this.write(CONN_IDX, enc.encode(JSON.stringify(msg)));
    },
  };
}

function sendBrowserEvent(state, obj) {
  if (!state || !state.conn || state.conn.closed || !state.conn.socket) return false;
  try {
    state.conn.socket.write(wrapWsTextFrame(enc.encode(JSON.stringify(obj))));
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = {
  TunnelEncoder: TunnelEncoder,
  StreamScanner: StreamScanner,
  wrapWsTextFrame: wrapWsTextFrame,
  relayBytes: relayBytes,
  createTunnel: createTunnel,
  sendBrowserEvent: sendBrowserEvent,
};
    }
  },
  "packages/orchestrator/src/utils.js": {
    deps: {"../../shared/text-utils.js":"packages/shared/text-utils.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var crypto = require('node:crypto');
var { isNonEmptyString } = require('../../shared/text-utils.js');

function copyJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function hexOf(n) {
  return Math.floor(n).toString(16);
}

function makeToken(state) {
  if (state && typeof state.tokenSeq === 'number') state.tokenSeq++;
  return crypto.randomBytes(16).toString('hex');
}

function tokenFromUrl(url) {
  var q = String(url || '').indexOf('?');
  if (q < 0) return null;
  var parts = String(url).slice(q + 1).split('&');
  for (var i = 0; i < parts.length; i++) {
    var eq = parts[i].indexOf('=');
    if (eq > 0 && parts[i].slice(0, eq) === 't') return parts[i].slice(eq + 1);
  }
  return null;
}

function isLoopbackAddress(value) {
  var address = String(value || '').toLowerCase();
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function isLoopbackHost(value) {
  var host = String(value || '').toLowerCase();
  return /^localhost(?::[0-9]+)?$/.test(host) ||
    /^127\.0\.0\.1(?::[0-9]+)?$/.test(host) ||
    /^\[::1\](?::[0-9]+)?$/.test(host);
}

function currentModel(svc) {
  var adm = svc && svc.agentDefaultModel;
  if (!adm) return {};
  try {
    var sel = adm.currentSelection();
    if (sel && isNonEmptyString(sel.provider) && isNonEmptyString(sel.model)) {
      return { provider: sel.provider, model: sel.model };
    }
  } catch (e) { /* fall through */ }
  return {};
}

function collectStream(stream) {
  var text = '';
  var streamErr = null;
  return Promise.resolve().then(function () {
    var iter = stream[Symbol.asyncIterator] ? stream[Symbol.asyncIterator]() : stream;
    function step() {
      return iter.next().then(function (r) {
        if (r.done) return;
        var chunk = r.value;
        if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        if (chunk && chunk.type === 'error') {
          streamErr = chunk.error || chunk.message || chunk;
          return;
        }
        if (chunk && chunk.type === 'finish') {
          var reason = chunk.reason;
          if (reason && (reason.kind === 'error' || reason === 'error')) {
            streamErr = reason.error || reason.message || reason;
          } else if (chunk.error) {
            streamErr = chunk.error;
          }
          return;
        }
        return step();
      });
    }
    return step();
  }).then(function () {
    if (streamErr) {
      var msg = typeof streamErr === 'string'
        ? streamErr
        : (streamErr && (streamErr.message || streamErr.code || (streamErr.error && streamErr.error.message)));
      if (!msg) {
        try { msg = JSON.stringify(streamErr); } catch (_) { msg = 'stream error'; }
      }
      var err = streamErr instanceof Error ? streamErr : new Error(String(msg || 'stream error'));
      if (streamErr && typeof streamErr === 'object') {
        ['status', 'statusCode', 'code', 'headers', 'retryAfter', 'retryAfterMs', 'cause', 'data'].forEach(function (k) {
          if (streamErr[k] !== undefined && err[k] === undefined) err[k] = streamErr[k];
        });
      }
      throw err;
    }
    return text;
  });
}

function defaultTitle(text) {
  if (!isNonEmptyString(text)) return 'Voice thread';
  var words = text.split(/\s+/).filter(Boolean).slice(0, 6).join(' ');
  return words.length > 40 ? words.slice(0, 40) : (words || 'Voice thread');
}

function assistantTextOf(ev) {
  var data = ev && ev.data;
  var msg = data && data.message;
  if (!msg || !Array.isArray(msg.content)) return null;
  var out = '';
  for (var i = 0; i < msg.content.length; i++) {
    var b = msg.content[i];
    if (b && b.type === 'text' && typeof b.text === 'string') out += b.text;
  }
  return out.length ? out : null;
}

function foldSessionText(snap) {
  var events = (snap && snap.events) || [];
  var out = [];
  var start = Math.max(0, events.length - 40);
  for (var i = start; i < events.length; i++) {
    var ev = events[i];
    if (!ev || typeof ev.type !== 'string') continue;
    if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue;
    var msg = (ev.data && ev.data.message) ? ev.data.message : (ev.data || ev.message);
    if (!msg || !Array.isArray(msg.content)) continue;
    for (var j = 0; j < msg.content.length; j++) {
      var block = msg.content[j];
      if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length) {
        out.push(block.text);
      }
    }
  }
  return out.join('\n');
}

function foldSessionContextLines(snap, maxLines, maxChars) {
  var events = (snap && Array.isArray(snap.events)) ? snap.events : [];
  var items = [];
  var limitLines = maxLines || 10;
  var limitChars = maxChars || 2400;
  for (var i = Math.max(0, events.length - 60); i < events.length; i++) {
    var ev = events[i];
    if (!ev || typeof ev.type !== 'string') continue;
    if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue;
    var msg = (ev.data && ev.data.message) ? ev.data.message : (ev.data || ev.message);
    if (!msg || !Array.isArray(msg.content)) continue;
    var txt = '';
    for (var j = 0; j < msg.content.length; j++) {
      var b = msg.content[j];
      if (b && b.type === 'text' && typeof b.text === 'string' && b.text.length) {
        txt += (txt ? ' ' : '') + b.text;
      }
    }
    txt = txt.replace(/\s+/g, ' ').trim();
    if (!txt) continue;
    if (txt.length > 340) txt = txt.slice(0, 340).trim() + '…';
    var role = ev.type === 'assistant/message' ? 'Ассистент' : 'Пользователь';
    items.push(role + ': ' + txt);
  }
  var picked = [];
  var used = 0;
  for (var k = items.length - 1; k >= 0 && picked.length < limitLines; k--) {
    var line = items[k];
    if (picked.length && used + line.length + 1 > limitChars) break;
    picked.unshift(line);
    used += line.length + 1;
  }
  return picked.join('\n');
}

function extractTypedUserMessage(ev) {
  if (!ev || ev.type !== 'user/message') return null;
  var udata = ev.data;
  var umsg = (udata && udata.message) ? udata.message : udata;
  if (!umsg || typeof umsg !== 'object') return null;
  var srcKind = umsg.source && typeof umsg.source.kind === 'string' ? umsg.source.kind : '';
  if (srcKind === 'plugin:voice' || srcKind === 'system') return null;
  if (umsg.role && umsg.role !== 'user') return null;
  var content = Array.isArray(umsg.content) ? umsg.content : [];
  var txt = '';
  for (var i = 0; i < content.length; i++) {
    var b = content[i];
    if (b && b.type === 'text' && typeof b.text === 'string' && b.text.length) {
      txt += (txt ? ' ' : '') + b.text;
    }
  }
  txt = txt.trim();
  if (!txt) return null;
  if (/^\s*<(?:system-reminder|context|voice|developer)/i.test(txt)) return null;
  return {
    id: typeof umsg.id === 'string' ? umsg.id : '',
    text: txt,
  };
}

function resolveContextSessionId(state) {
  if (!state) return null;
  if (isNonEmptyString(state.boundSessionId)) return state.boundSessionId;
  if (isNonEmptyString(state.conversationId)) return state.conversationId;
  if (state.threads && typeof state.threads.current === 'function') {
    try {
      var cur = state.threads.current();
      if (cur && isNonEmptyString(cur.id)) return cur.id;
    } catch (e) { /* ignore */ }
  }
  return null;
}

function liveAgent(state, id) {
  var agentsSvc = state && state.svc && state.svc.agents;
  if (agentsSvc) {
    try {
      var a = agentsSvc.get(id);
      if (a) return a;
    } catch (e) { /* fall through */ }
  }
  var handle = state && state.threads && state.threads.handles && state.threads.handles.get(id);
  if (handle && handle.agent) return handle.agent;
  return null;
}

function threadName(state, id) {
  var entry = state && state.threads && state.threads.registry && state.threads.registry.get(id);
  if (entry && entry.title) return entry.title;
  return String(id || '').slice(0, 12);
}

function resolveTarget(tm, hint) {
  if (isNonEmptyString(hint)) {
    if (tm.isLive(hint)) return { id: hint };
    var rows = tm.rows();
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].title === hint) return { id: rows[i].id };
      if (rows[i].title && rows[i].title.indexOf(hint) >= 0) return { id: rows[i].id };
    }
  }
  return tm.current();
}

module.exports = {
  copyJson: copyJson,
  hexOf: hexOf,
  makeToken: makeToken,
  tokenFromUrl: tokenFromUrl,
  isLoopbackAddress: isLoopbackAddress,
  isLoopbackHost: isLoopbackHost,
  currentModel: currentModel,
  collectStream: collectStream,
  defaultTitle: defaultTitle,
  assistantTextOf: assistantTextOf,
  foldSessionText: foldSessionText,
  foldSessionContextLines: foldSessionContextLines,
  extractTypedUserMessage: extractTypedUserMessage,
  resolveContextSessionId: resolveContextSessionId,
  liveAgent: liveAgent,
  threadName: threadName,
  resolveTarget: resolveTarget,
};
    }
  },
  "packages/shared/catalog.js": {
    deps: {},
    fn: function (module, exports, require, __dirname) {
'use strict';

var DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
var DEFAULT_GEMINI_STT_MODEL = 'gemini-transcribe-live-1';
var DEFAULT_GEMINI_VOICE = 'Aoede';
var DEFAULT_CARTESIA_MODEL = 'sonic-3.6';
var DEFAULT_EDGE_TTS_MODEL = 'edge:default';
var DEFAULT_EDGE_VOICE = 'ru-RU-SvetlanaNeural';
var DEFAULT_SILERO_TTS_MODEL = 'silero:v4_ru';
var DEFAULT_SILERO_VOICE = 'xenia';
var DEFAULT_OPENAI_TTS_MODEL = 'gpt-realtime-2.1-mini';
var DEFAULT_OPENAI_STT_MODEL = 'gpt-live-transcribe';
var DEFAULT_OPENAI_VOICE = 'marin';
var DEFAULT_WHISPER_MODEL = 'large-v3';
var DEFAULT_TINYASR_MODEL = 'en-ru-uk';
var DEFAULT_VAD_SENSITIVITY = 0.85;
var DEFAULT_UTTERANCE_PAUSE_MS = 1800;
var CARTESIA_VOICES_VERSION = '2026-08-14';
var CARTESIA_TTS_VERSION = '2024-06-10';
var DEFAULT_SAMPLE_RATE = 24000;

var GEMINI_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'gemini-3.8-flash-lite-tts', label: 'Gemini 3.8 Flash Lite (быстрая)' }),
  Object.freeze({ id: 'gemini-3.8-flash-tts', label: 'Gemini 3.8 Flash (качество)' }),
  Object.freeze({ id: 'gemini-3.1-flash-tts-preview', label: 'Gemini 3.1 Flash Preview' }),
  Object.freeze({ id: 'gemini-2.5-flash-preview-tts', label: 'Gemini 2.5 Flash Preview (ранняя)' }),
  Object.freeze({ id: 'gemini-2.5-pro-preview-tts', label: 'Gemini 2.5 Pro Preview (ранняя)' }),
]);

var CARTESIA_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'cartesia:sonic-3.6', label: 'Cartesia Sonic 3.6 (новая)' }),
  Object.freeze({ id: 'cartesia:sonic-3.5', label: 'Cartesia Sonic 3.5' }),
  Object.freeze({ id: 'cartesia:sonic-3', label: 'Cartesia Sonic 3 (стабильная)' }),
]);

var EDGE_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'edge:default', label: 'Edge TTS (бесплатный, быстрый)' }),
]);

var SILERO_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'silero:v4_ru', label: 'Silero v4 RU (локально, офлайн)' }),
]);

var OPENAI_TTS_MODELS = Object.freeze([
  Object.freeze({ id: 'openai:gpt-realtime-2.1-mini', label: 'OpenAI Realtime 2.1 Mini (облако, отдельно)' }),
]);

var OPENAI_STT_MODELS = Object.freeze([
  Object.freeze({ id: 'openai:gpt-live-transcribe', label: 'OpenAI Live Transcribe (облако, Realtime WS)' }),
]);

var OPENAI_VOICES = Object.freeze([
  Object.freeze({ value: 'marin', label: 'Marin (женский, рекомендован)', gender: 'female' }),
  Object.freeze({ value: 'coral', label: 'Coral (женский)', gender: 'female' }),
  Object.freeze({ value: 'sage', label: 'Sage (женский)', gender: 'female' }),
  Object.freeze({ value: 'shimmer', label: 'Shimmer (женский)', gender: 'female' }),
  Object.freeze({ value: 'alloy', label: 'Alloy (нейтральный)', gender: 'female' }),
  Object.freeze({ value: 'cedar', label: 'Cedar (мужской, рекомендован)', gender: 'male' }),
  Object.freeze({ value: 'ash', label: 'Ash (мужской)', gender: 'male' }),
  Object.freeze({ value: 'ballad', label: 'Ballad (мужской)', gender: 'male' }),
  Object.freeze({ value: 'echo', label: 'Echo (мужской)', gender: 'male' }),
  Object.freeze({ value: 'verse', label: 'Verse (мужской)', gender: 'male' }),
]);

var SILERO_VOICES = Object.freeze([
  Object.freeze({ value: 'xenia', label: 'Xenia (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: 'baya', label: 'Baya (RU, женский, быстрая)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: 'kseniya', label: 'Kseniya (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: 'aidar', label: 'Aidar (RU, мужской)', gender: 'male', language: 'ru' }),
  Object.freeze({ value: 'eugene', label: 'Eugene (RU, мужской)', gender: 'male', language: 'ru' }),
]);

var EDGE_VOICES = Object.freeze([
  Object.freeze({ value: 'ru-RU-SvetlanaNeural', label: 'Svetlana (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: 'ru-RU-DmitryNeural', label: 'Dmitry (RU, мужской)', gender: 'male', language: 'ru' }),
  Object.freeze({ value: 'en-US-AriaNeural', label: 'Aria (EN-US, женский)', gender: 'female', language: 'en' }),
  Object.freeze({ value: 'en-US-GuyNeural', label: 'Guy (EN-US, мужской)', gender: 'male', language: 'en' }),
  Object.freeze({ value: 'en-GB-SoniaNeural', label: 'Sonia (EN-GB, женский)', gender: 'female', language: 'en' }),
  Object.freeze({ value: 'en-GB-RyanNeural', label: 'Ryan (EN-GB, мужской)', gender: 'male', language: 'en' }),
  Object.freeze({ value: 'de-DE-KatjaNeural', label: 'Katja (DE, женский)', gender: 'female', language: 'de' }),
  Object.freeze({ value: 'de-DE-ConradNeural', label: 'Conrad (DE, мужской)', gender: 'male', language: 'de' }),
  Object.freeze({ value: 'fr-FR-DeniseNeural', label: 'Denise (FR, женский)', gender: 'female', language: 'fr' }),
  Object.freeze({ value: 'fr-FR-HenriNeural', label: 'Henri (FR, мужской)', gender: 'male', language: 'fr' }),
  Object.freeze({ value: 'es-ES-ElviraNeural', label: 'Elvira (ES, женский)', gender: 'female', language: 'es' }),
  Object.freeze({ value: 'es-ES-AlvaroNeural', label: 'Alvaro (ES, мужской)', gender: 'male', language: 'es' }),
]);

var RETIRED_CARTESIA_MODELS = new Set(['sonic', 'sonic-2', 'sonic-turbo', 'sonic-latest']);

var GEMINI_VOICES = Object.freeze([
  Object.freeze({ value: 'Aoede', label: 'Aoede (женский)', gender: 'female' }),
  Object.freeze({ value: 'Kore', label: 'Kore (женский)', gender: 'female' }),
  Object.freeze({ value: 'Zephyr', label: 'Zephyr (женский)', gender: 'female' }),
  Object.freeze({ value: 'Puck', label: 'Puck (мужской)', gender: 'male' }),
  Object.freeze({ value: 'Charon', label: 'Charon (мужской)', gender: 'male' }),
  Object.freeze({ value: 'Fenrir', label: 'Fenrir (мужской)', gender: 'male' }),
]);

var SUPPORTED_GEMINI_VOICE_NAMES = Object.freeze(['Aoede', 'Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr']);

var GEMINI_VOICE_GENDERS = Object.freeze({
  Kore: 'female',
  Aoede: 'female',
  Zephyr: 'female',
  Puck: 'male',
  Charon: 'male',
  Fenrir: 'male',
});

var CARTESIA_FALLBACK_VOICES = Object.freeze([
  Object.freeze({ value: '7a62541e-5492-410e-95ff-3abd096fce87', label: 'Natalia (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: '25b7aaa6-1670-42dc-b791-419322400803', label: 'Daria (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: '064b17af-d36b-4bfb-b003-be07dba1b649', label: 'Tatiana (RU, женский)', gender: 'female', language: 'ru' }),
  Object.freeze({ value: '1e4176b1-3db9-44d6-a601-4fe68b041942', label: 'Sergei (RU, мужской)', gender: 'male', language: 'ru' }),
  Object.freeze({ value: '069ff31a-5524-4945-a403-f746ee617507', label: 'Alexei (RU, мужской)', gender: 'male', language: 'ru' }),
]);

var FALLBACK_LANGUAGES = Object.freeze([
  'ru', 'en', 'de', 'fr', 'es', 'it', 'pt', 'pl', 'uk', 'tr',
  'ar', 'hi', 'ja', 'ko', 'zh', 'nl', 'sv', 'cs', 'he', 'vi',
  'th', 'id', 'ro', 'hu', 'el', 'da', 'fi', 'no', 'sk', 'bg',
  'hr', 'ms', 'ta', 'bn', 'tl', 'ka', 'kn', 'ml', 'mr', 'pa',
  'gu', 'te', 'ur',
]);

function isCartesiaModel(modelId) {
  return typeof modelId === 'string' && modelId.indexOf('cartesia:') === 0;
}

function isEdgeModel(modelId) {
  return typeof modelId === 'string' && modelId.indexOf('edge:') === 0;
}

function isSileroModel(modelId) {
  return typeof modelId === 'string' && modelId.indexOf('silero:') === 0;
}

function isOpenAiTtsModel(modelId) {
  return typeof modelId === 'string' && modelId.indexOf('openai:') === 0;
}

function parseOpenAiTtsModel(modelId, fallback) {
  var fb = fallback || DEFAULT_OPENAI_TTS_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('openai:') === 0) {
    return s.slice('openai:'.length).trim() || fb;
  }
  return s || fb;
}

function isOpenAiSttModel(modelId) {
  return typeof modelId === 'string' && modelId.trim().toLowerCase().indexOf('openai:') === 0;
}

function parseOpenAiSttModel(modelId, fallback) {
  var fb = fallback || DEFAULT_OPENAI_STT_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('openai:') === 0) {
    return s.slice('openai:'.length).trim() || fb;
  }
  return s || fb;
}

function ttsProviderOf(modelId) {
  if (isCartesiaModel(modelId)) return 'cartesia';
  if (isOpenAiTtsModel(modelId)) return 'openai';
  if (isSileroModel(modelId)) return 'silero';
  if (isEdgeModel(modelId)) return 'edge';
  return 'gemini';
}

function pickFallbackVoice(provider, language, genderFilter) {
  var lang = String(language || 'ru').trim().toLowerCase();
  if (lang.indexOf('-') > 0) lang = lang.split('-')[0];
  var g = (genderFilter === 'female' || genderFilter === 'male') ? genderFilter : '';
  if (provider === 'openai') {
    return g === 'male' ? 'cedar' : DEFAULT_OPENAI_VOICE;
  }
  if (provider === 'gemini') {
    if (g === 'male') return 'Puck';
    return DEFAULT_GEMINI_VOICE;
  }
  if (provider === 'silero') {
    if (g === 'male') return 'aidar';
    return DEFAULT_SILERO_VOICE;
  }
  if (provider === 'edge') {
    var byLang = lang && lang !== 'auto'
      ? EDGE_VOICES.filter(function (v) { return v.language === lang; })
      : EDGE_VOICES;
    var pool = byLang.length ? byLang : EDGE_VOICES;
    if (g) {
      var exact = pool.find(function (v) { return v.gender === g; });
      if (exact) return exact.value;
    }
    return pool[0] ? pool[0].value : DEFAULT_EDGE_VOICE;
  }
  return DEFAULT_GEMINI_VOICE;
}

function normalizeCartesiaModelId(modelId) {
  var raw = typeof modelId === 'string' ? modelId.trim() : '';
  if (!raw || RETIRED_CARTESIA_MODELS.has(raw)) return DEFAULT_CARTESIA_MODEL;
  return raw;
}

function normalizeTtsModel(modelId) {
  if (typeof modelId !== 'string') return DEFAULT_GEMINI_TTS_MODEL;
  var trimmed = modelId.trim();
  if (!trimmed) return DEFAULT_GEMINI_TTS_MODEL;
  if (trimmed.indexOf('cartesia:') === 0) {
    var inner = trimmed.slice('cartesia:'.length);
    return 'cartesia:' + normalizeCartesiaModelId(inner);
  }
  if (trimmed.indexOf('edge:') === 0) {
    return trimmed || DEFAULT_EDGE_TTS_MODEL;
  }
  if (trimmed.indexOf('silero:') === 0) {
    return trimmed || DEFAULT_SILERO_TTS_MODEL;
  }
  if (trimmed.indexOf('openai:') === 0) {
    var innerOa = trimmed.slice('openai:'.length).trim();
    return 'openai:' + (innerOa || DEFAULT_OPENAI_TTS_MODEL);
  }
  return trimmed;
}

function normalizeSpeechRate(raw) {
  var n = typeof raw === 'number' ? raw : parseFloat(raw);
  if (!isFinite(n)) return 1;
  return Math.max(0.5, Math.min(2.5, Math.round(n * 100) / 100));
}

var VOICE_PREVIEW_PHRASES_RU = Object.freeze([
  'Привет! Вот так звучит этот голос в обычном спокойном разговоре.',
  'Доброе утро! За окном прохладно, но день обещает быть солнечным и лёгким.',
  'Знаешь, иногда самое лучшее решение приходит, когда просто сделаешь паузу и выдохнешь.',
  'Проверка дикции и ударений: замки в старинном замке открываются ровно в полночь.',
  'У меня всё готово! Можем прямо сейчас разобраться с задачей или просто поболтать.',
  'Интересно, какую интонацию ты услышишь, когда я задам тебе короткий вопрос?',
  'На улице шёл мягкий вечерний дождь, а в комнате тепло пахло свежим кофе и корицей.',
  'Коротко по делу: три шага, пятнадцать минут, и результат будет аккуратно сохранён.',
  'Ого, вот это неожиданный поворот! Расскажи, пожалуйста, подробнее, что случилось.',
  'Не торопись, я внимательно тебя слушаю и запомню все важные детали.',
  'Лёгкий ветерок шевелил зелёные листья берёзы, и над озером плыло тихое эхо.',
  'Если понадобится помощь с кодом, заметками или планами на неделю — смело зови.',
  'Считаю вместе с тобой: раз, два, три, четыре, пять — слышно ли меня чётко и ровно?',
  'Хорошая новость: всё прошло без ошибок, и теперь можно спокойно двигаться дальше.',
  'Иногда тишина в начале фразы помогает почувствовать тембр, глубину и теплоту голоса.',
  'Надеюсь, тебе приятно меня слушать — давай вместе сделаем этот день продуктивным!',
]);

var VOICE_PREVIEW_PHRASES_EN = Object.freeze([
  'Hello! This is how this voice sounds in a calm, natural conversation.',
  'Good morning! It is cool outside, yet the day promises to be bright and clear.',
  'Sometimes the best idea arrives right after you pause, breathe, and look closer.',
  'Here is a quick question: does this tone feel warm, clear, and easy to follow?',
  'Everything is ready on my end — we can tackle your task or just chat for a minute.',
  'Rain tapped softly against the window while the room smelled faintly of fresh coffee.',
  'Quick summary: three small steps, fifteen minutes, and your work is safely saved.',
  'Oh, that is a surprising twist! Tell me a bit more about how it happened.',
  'Take your time, I am listening closely and will remember the details that matter.',
  'Counting clearly with you: one, two, three, four, five — how does the pacing feel?',
]);

function pickVoicePreviewPhrase(lastIndex, language, randomFn) {
  var lang = String(language || 'ru').trim().toLowerCase();
  var pool = lang.indexOf('en') === 0 ? VOICE_PREVIEW_PHRASES_EN : VOICE_PREVIEW_PHRASES_RU;
  var rng = typeof randomFn === 'function' ? randomFn : Math.random;
  if (!pool.length) return { index: 0, text: '' };
  if (pool.length === 1) return { index: 0, text: pool[0] };
  var idx = Math.floor(rng() * pool.length);
  if (idx < 0) idx = 0;
  if (idx >= pool.length) idx = pool.length - 1;
  if (idx === lastIndex) idx = (idx + 1) % pool.length;
  return { index: idx, text: pool[idx] };
}

function parseWhisperModel(modelId, fallback) {
  var fb = fallback || DEFAULT_WHISPER_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('faster-whisper:') === 0) {
    return s.slice('faster-whisper:'.length).trim() || fb;
  }
  return s && s.toLowerCase() !== 'auto' ? s : fb;
}

function isTinyAsrModel(modelId) {
  return typeof modelId === 'string' && modelId.trim().toLowerCase().indexOf('tinyasr:') === 0;
}

function parseTinyAsrModel(modelId, fallback) {
  var fb = fallback || DEFAULT_TINYASR_MODEL;
  var s = String(modelId || '').trim();
  if (s.toLowerCase().indexOf('tinyasr:') === 0) {
    return s.slice('tinyasr:'.length).trim() || fb;
  }
  return s && s.toLowerCase() !== 'auto' ? s : fb;
}

function normalizeVadSensitivity(val) {
  var n = Number(val);
  if (!isFinite(n)) return DEFAULT_VAD_SENSITIVITY;
  return Math.max(0, Math.min(1, Math.round(n * 100) / 100));
}

function normalizeUtterancePauseMs(val) {
  var n = Number(val);
  if (!isFinite(n)) return DEFAULT_UTTERANCE_PAUSE_MS;
  return Math.max(1000, Math.min(5000, Math.round(n / 100) * 100));
}

function computeBargeInThreshold(playEnergy, speakerMuted, vadSensitivity) {
  var s = normalizeVadSensitivity(vadSensitivity);
  var pe = (typeof playEnergy === 'number' && isFinite(playEnergy) && playEnergy > 0) ? playEnergy : 0;
  var strict = 1 - s;
  if (speakerMuted) {
    return 0.012 + strict * 0.028;
  }
  var baseFloor = 0.016 + strict * 0.044;
  var base = 0.012 + strict * 0.036;
  var echoGain = 0.018 + strict * 0.08;
  return Math.max(baseFloor, base + pe * echoGain);
}

module.exports = {
  DEFAULT_GEMINI_TTS_MODEL: DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_STT_MODEL: DEFAULT_GEMINI_STT_MODEL,
  DEFAULT_GEMINI_VOICE: DEFAULT_GEMINI_VOICE,
  DEFAULT_CARTESIA_MODEL: DEFAULT_CARTESIA_MODEL,
  DEFAULT_EDGE_TTS_MODEL: DEFAULT_EDGE_TTS_MODEL,
  DEFAULT_EDGE_VOICE: DEFAULT_EDGE_VOICE,
  DEFAULT_SILERO_TTS_MODEL: DEFAULT_SILERO_TTS_MODEL,
  DEFAULT_SILERO_VOICE: DEFAULT_SILERO_VOICE,
  DEFAULT_OPENAI_TTS_MODEL: DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_STT_MODEL: DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_VOICE: DEFAULT_OPENAI_VOICE,
  DEFAULT_WHISPER_MODEL: DEFAULT_WHISPER_MODEL,
  DEFAULT_TINYASR_MODEL: DEFAULT_TINYASR_MODEL,
  DEFAULT_VAD_SENSITIVITY: DEFAULT_VAD_SENSITIVITY,
  DEFAULT_UTTERANCE_PAUSE_MS: DEFAULT_UTTERANCE_PAUSE_MS,
  CARTESIA_VOICES_VERSION: CARTESIA_VOICES_VERSION,
  CARTESIA_TTS_VERSION: CARTESIA_TTS_VERSION,
  DEFAULT_SAMPLE_RATE: DEFAULT_SAMPLE_RATE,
  GEMINI_TTS_MODELS: GEMINI_TTS_MODELS,
  CARTESIA_TTS_MODELS: CARTESIA_TTS_MODELS,
  EDGE_TTS_MODELS: EDGE_TTS_MODELS,
  EDGE_VOICES: EDGE_VOICES,
  SILERO_TTS_MODELS: SILERO_TTS_MODELS,
  OPENAI_TTS_MODELS: OPENAI_TTS_MODELS,
  OPENAI_STT_MODELS: OPENAI_STT_MODELS,
  OPENAI_VOICES: OPENAI_VOICES,
  SILERO_VOICES: SILERO_VOICES,
  RETIRED_CARTESIA_MODELS: RETIRED_CARTESIA_MODELS,
  GEMINI_VOICES: GEMINI_VOICES,
  SUPPORTED_GEMINI_VOICE_NAMES: SUPPORTED_GEMINI_VOICE_NAMES,
  GEMINI_VOICE_GENDERS: GEMINI_VOICE_GENDERS,
  VOICE_PREVIEW_PHRASES_RU: VOICE_PREVIEW_PHRASES_RU,
  VOICE_PREVIEW_PHRASES_EN: VOICE_PREVIEW_PHRASES_EN,
  pickVoicePreviewPhrase: pickVoicePreviewPhrase,
  CARTESIA_FALLBACK_VOICES: CARTESIA_FALLBACK_VOICES,
  FALLBACK_LANGUAGES: FALLBACK_LANGUAGES,
  isCartesiaModel: isCartesiaModel,
  isEdgeModel: isEdgeModel,
  isSileroModel: isSileroModel,
  isOpenAiTtsModel: isOpenAiTtsModel,
  parseOpenAiTtsModel: parseOpenAiTtsModel,
  isOpenAiSttModel: isOpenAiSttModel,
  parseOpenAiSttModel: parseOpenAiSttModel,
  ttsProviderOf: ttsProviderOf,
  pickFallbackVoice: pickFallbackVoice,
  normalizeCartesiaModelId: normalizeCartesiaModelId,
  normalizeTtsModel: normalizeTtsModel,
  normalizeSpeechRate: normalizeSpeechRate,
  parseWhisperModel: parseWhisperModel,
  isTinyAsrModel: isTinyAsrModel,
  parseTinyAsrModel: parseTinyAsrModel,
  normalizeVadSensitivity: normalizeVadSensitivity,
  normalizeUtterancePauseMs: normalizeUtterancePauseMs,
  computeBargeInThreshold: computeBargeInThreshold,
};
    }
  },
  "packages/shared/defaults.js": {
    deps: {},
    fn: function (module, exports, require, __dirname) {
'use strict';

var PLUGIN_ID = 'dsh-voice-live';
var SETTINGS_FILE_NAME = 'voice-live-settings.json';
var LEGACY_SETTINGS_FILE_NAME = 'voice-mode-settings.json';
var CALLS_DIR_NAME = 'voice-calls';
var CALL_COMMAND_NAME = 'voice-call';
var SIDEBAR_TAB_ID = PLUGIN_ID + '/call-summary';
var SIDEBAR_TAB_KIND = 'voice-call-summary';
var SIDEBAR_CONTENT_PREFIX = 'sidebar://' + SIDEBAR_TAB_KIND + '/content/';

var SPEECH_RATES = Object.freeze([0.75, 1, 1.25, 1.5, 1.75, 2]);

var TIMING = Object.freeze({
  TOKEN_TTL_MS: 60000,
  COALESCE_WINDOW_MS: 1500,
  UTTERANCE_COMMIT_DELAY_MS: 1800,
  UTTERANCE_MAX_HOLD_MS: 60000,
  SPEAK_CAP: 3,
  QUEUE_ABS_CAP: 20,
  THROTTLE_MS: 8000,
  CAPTIONS_MAX: 50,
  ROUTER_TIMEOUT_MS: 8000,
  VOICE_CHAT_TIMEOUT_MS: 12000,
  VOICE_CHAT_OUTPUT_TOKENS: 360,
  VOICE_CHAT_HISTORY_TURNS: 8,
  VOICE_CHAT_MAX_INPUT_CHARS: 4000,
  MODEL_RECONNECT_GRACE_MS: 5000,
  MODEL_RECONNECT_RETRY_MS: 2000,
  MODEL_RETRY_BACKOFF_MS: Object.freeze([15000, 30000, 60000, 120000]),
  MODEL_RETRY_MAX_ATTEMPTS: 3,
  MODEL_RETRY_PASSIVE_INTERVAL_MS: 120000,
  MODEL_RETRY_PASSIVE_MAX_MS: 30 * 60 * 1000,
  MODEL_RETRY_MAX_DELAY_MS: 120000,
  CARTESIA_VOICES_TTL_MS: 5 * 60 * 1000,
  STT_STATUS_TTL_MS: 60 * 1000,
  HELPER_READY_TIMEOUT_MS: 5000,
  REPLY_WATCH_MAX_MS: 20 * 60 * 1000,
  REPLY_MAX_CHARS: 1100,
  CALL_SUMMARY_TIMEOUT_MS: 15000,
  IDLE_WARN_MS: 10 * 60 * 1000,
  IDLE_DROP_MS: 2 * 60 * 1000,
  BARGE_IN_GRACE_MS: 350,
  BARGE_IN_HOLD_MS: 128,
  BARGE_IN_PREROLL_MAX: 12,
  BARGE_IN_VERIFY_MS: 2600,
});

var WHISPER_MODEL_SIZES = Object.freeze({
  'large-v3': '~3 ГБ',
  small: '~460 МБ',
  base: '~145 МБ',
  tiny: '~75 МБ',
});

var TINYASR_MODEL_SIZES = Object.freeze({
  'en-ru-uk': '~34 МБ',
});

var VOICE_DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'ptt',
  voiceName: 'Aoede',
  ttsModel: 'gemini-3.8-flash-lite-tts',
  language: 'ru',
  ttsGenderFilter: 'all',
  speakerMuted: false,
  speechRate: 1,
  sttModel: 'gemini-transcribe-live-1',
  sttLanguage: undefined,
  vadSensitivity: 0.85,
  utterancePauseMs: 1800,
  vadEngine: 'energy',
  bargeInEnabled: true,
  dailyCreditCap: undefined,
  autoSpeakReports: false,
  fastChat: true,
  hotkey: '',
});

var VOICE_TYPES = Object.freeze({
  enabled: { type: 'boolean', description: 'Master switch for the voice layer' },
  mode: { type: 'string', description: 'push-to-talk or always-on (v1: ptt)' },
  voiceName: { type: 'string', description: 'TTS voice name or provider voice ID' },
  ttsModel: { type: 'string', description: 'TTS model: Gemini model id or cartesia:<callable model>' },
  language: { type: 'string', description: 'TTS language code (e.g. ru, en, de, fr, ...) or auto' },
  ttsGenderFilter: { type: 'string', description: 'Voice picker gender filter and grammatical gender: all, female or male' },
  speakerMuted: { type: 'boolean', description: 'Mute TTS speaker playback in client dock' },
  speechRate: { type: 'number', description: 'TTS playback speed multiplier (0.5..2.5, default 1)' },
  sttModel: { type: 'string', description: 'STT model: gemini-transcribe-live-1, auto, faster-whisper:<size>, or tinyasr:<model>' },
  sttLanguage: { type: 'string', description: 'Optional STT language hint' },
  vadSensitivity: { type: 'number', description: 'Voice activity detection sensitivity 0..1' },
  utterancePauseMs: { type: 'number', description: 'Silence wait (ms) after user speech before sending the combined utterance (1000..5000)' },
  vadEngine: { type: 'string', description: 'VAD engine for local STT and client barge-in: off, energy or silero' },
  bargeInEnabled: { type: 'boolean', description: 'Interrupt TTS playback automatically when the user starts speaking' },
  dailyCreditCap: { type: 'number', description: 'Optional daily credit cap in credits' },
  autoSpeakReports: { type: 'boolean', description: 'Speak thread/goal status announcements' },
  fastChat: { type: 'boolean', description: 'Live voice uses a fast conversational model call; explicit work is delegated to the agent' },
  hotkey: { type: 'string', description: 'Global push-to-talk / live-call hotkey' },
});

var ENV_KEYS = Object.freeze({
  SETTINGS_PATH: 'DSH_VOICE_LIVE_SETTINGS_PATH',
  LEGACY_SETTINGS_PATH: 'DSH_VOICE_SETTINGS_PATH',
  CALLS_DIR: 'DSH_VOICE_LIVE_CALLS_DIR',
  LEGACY_CALLS_DIR: 'DSH_VOICE_CALLS_DIR',
  VOICE_NAME: 'DSH_VOICE_LIVE_VOICE_NAME',
  LEGACY_VOICE_NAME: 'GEMINI_VOICE_NAME',
  TTS_MODEL: 'DSH_VOICE_LIVE_TTS_MODEL',
  LEGACY_TTS_MODEL: 'GEMINI_TTS_MODEL',
  STT_MODEL: 'DSH_VOICE_LIVE_STT_MODEL',
  LEGACY_STT_MODEL: 'GEMINI_STT_MODEL',
  TTS_LANGUAGE: 'DSH_VOICE_LIVE_TTS_LANGUAGE',
  LEGACY_TTS_LANGUAGE: 'GEMINI_TTS_LANGUAGE',
  TTS_GENDER_FILTER: 'DSH_VOICE_LIVE_TTS_GENDER_FILTER',
  TTS_FALLBACK: 'DSH_VOICE_LIVE_TTS_FALLBACK',
  WHISPER_MODEL: 'DSH_WHISPER_MODEL',
  WHISPER_PYTHON: 'DSH_WHISPER_PYTHON',
  TINYASR_DIR: 'DSH_TINYASR_DIR',
  VAD_ENGINE: 'DSH_VOICE_LIVE_VAD_ENGINE',
});

module.exports = {
  PLUGIN_ID: PLUGIN_ID,
  SETTINGS_FILE_NAME: SETTINGS_FILE_NAME,
  LEGACY_SETTINGS_FILE_NAME: LEGACY_SETTINGS_FILE_NAME,
  CALLS_DIR_NAME: CALLS_DIR_NAME,
  CALL_COMMAND_NAME: CALL_COMMAND_NAME,
  SIDEBAR_TAB_ID: SIDEBAR_TAB_ID,
  SIDEBAR_TAB_KIND: SIDEBAR_TAB_KIND,
  SIDEBAR_CONTENT_PREFIX: SIDEBAR_CONTENT_PREFIX,
  SPEECH_RATES: SPEECH_RATES,
  TIMING: TIMING,
  WHISPER_MODEL_SIZES: WHISPER_MODEL_SIZES,
  TINYASR_MODEL_SIZES: TINYASR_MODEL_SIZES,
  VOICE_DEFAULTS: VOICE_DEFAULTS,
  VOICE_TYPES: VOICE_TYPES,
  ENV_KEYS: ENV_KEYS,
};
    }
  },
  "packages/shared/protocol.js": {
    deps: {},
    fn: function (module, exports, require, __dirname) {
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
    }
  },
  "packages/shared/text-utils.js": {
    deps: {"./catalog.js":"packages/shared/catalog.js","./defaults.js":"packages/shared/defaults.js","./protocol.js":"packages/shared/protocol.js"},
    fn: function (module, exports, require, __dirname) {
'use strict';

var { GEMINI_VOICE_GENDERS } = require('./catalog.js');
var { TIMING } = require('./defaults.js');
var { VERBS } = require('./protocol.js');

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function resolveUiLocale(raw) {
  var s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s && s.split(/[-_]/)[0] === 'ru') return 'ru';
  return 'en';
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function clampInt(v, lo, hi, fallback) {
  if (typeof v !== 'number' || !isFinite(v)) return fallback === undefined ? lo : fallback;
  var n = Math.floor(v);
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}

var COMMIT_HASH_RE = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*[0-9])[0-9a-f]+\b/i;
var TECH_NOISE_RE = /(?:[A-Za-z]:\\|\/[\w.-]+\/|\b[\w-]+\.(?:js|cjs|mjs|ts|tsx|jsx|json|md|yml|yaml|ps1|py|css|html|log)\b|\b[A-Za-z_][A-Za-z0-9_]*\(\)|```|^\s*[-*+]\s+|^\s*\d+\.\s+)/m;
var SESSION_CONTEXT_QUESTION_RE = /(?:на\s+ч[её]м\s+(?:мы\s+)?остановил|где\s+(?:мы\s+)?остановил|что\s+(?:мы\s+)?делал|какая\s+(?:была\s+)?(?:последн[а-яё]*\s+)?задач|продолжим|продолжить|напомни.*(?:задач|делал|говор|останов)|о\s+ч[её]м\s+(?:мы\s+)?говор|предыдущ[а-яё]*\s+(?:задач|переписк|разговор|сообщен)|такую\s+же(?:\s+задач)?|аналогичн[а-яё]*(?:\s+задач)?|как\s+в\s+прошл[а-яё]*\s+раз|повтори(?:\s+[а-яё]+){0,2}\s+задач|то\s+же\s+самое|истори[юяей]\s+(?:чата|разговора|переписки)|what\s+were\s+we\s+doing|where\s+did\s+we\s+leave\s+off|last\s+task|previous\s+(?:task|chat|conversation)|(?:repeat|same)(?:\s+the)?\s+task|like\s+last\s+time|continue\s+where)/i;
var STT_RESET_RE = /the operation was aborted|\b1008\b|\b1011\b|high demand|overloaded|service unavailable|try again later/i;

function isTransientSttReset(text) {
  return STT_RESET_RE.test(String(text || ''));
}

function isSessionContextQuestion(text) {
  return isNonEmptyString(text) && SESSION_CONTEXT_QUESTION_RE.test(String(text));
}

function sanitizeSpeech(text, maxChars) {
  if (!isNonEmptyString(text)) return '';
  var limit = typeof maxChars === 'number' && maxChars > 0 ? maxChars : TIMING.REPLY_MAX_CHARS;
  var t = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~>|#]/g, ' ')
    .replace(/^\s*[-+]\s+/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > limit) t = t.slice(0, limit) + ' …';
  return t;
}

function needsSpeechSummary(rawText) {
  if (!isNonEmptyString(rawText)) return false;
  var s = String(rawText).trim();
  if (s.length > 220) return true;
  if (COMMIT_HASH_RE.test(s)) return true;
  if (TECH_NOISE_RE.test(s)) return true;
  return false;
}

function compactSpeechFallback(rawText) {
  if (!isNonEmptyString(rawText)) return '';
  var t = String(rawText)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[A-Za-z]:\\[^\s,;)]+/g, ' ')
    .replace(/(?:\/[\w.-]+){2,}/g, ' ')
    .replace(/\b[\w-]+\.(?:js|cjs|mjs|ts|tsx|jsx|json|md|yml|yaml|ps1|py|css|html|log)\b/gi, ' ')
    .replace(new RegExp(COMMIT_HASH_RE.source, 'gi'), ' ')
    .replace(/\b[A-Za-z_][A-Za-z0-9_]*\(\)/g, ' ')
    .replace(/[*_~>|#]/g, ' ')
    .replace(/^\s*[-+*]\s+/gm, ' ')
    .replace(/\s*,\s*(?:,\s*)+/g, ', ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/[,—–:-]\s*([.!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.:;—–-]+|[\s,:;—–-]+$/g, '')
    .trim();
  if (!t) return 'Готово, задача выполнена.';
  var sentences = t.split(/(?<=[.!?])\s+/).filter(Boolean);
  var picked = '';
  for (var i = 0; i < sentences.length && i < 2; i++) {
    var next = (picked ? (picked + ' ') : '') + sentences[i].trim();
    if (picked && next.length > 260) break;
    picked = next;
  }
  if (picked.length > 260) {
    var cut = picked.slice(0, 260);
    var sp = cut.lastIndexOf(' ');
    picked = (sp > 120 ? cut.slice(0, sp) : cut).trim() + '…';
  }
  return picked || 'Готово, задача выполнена.';
}

function isGoodbyePhrase(transcript) {
  if (!isNonEmptyString(transcript)) return false;
  var t = transcript.trim().toLowerCase().replace(/^["'«»„“]+|["'«»„“]+$/g, '').replace(/[.!?,…;:—–-]+$/g, '').trim();
  t = t.replace(/^(?:(?:ну|ладно|окей|ок|хорошо|вс[её]|давай|так|понятно|ясно|отлично|супер|спасибо(?:\s+большое)?|большое\s+спасибо|благодарю|извини|прости|ok|okay|alright|well|thanks|thank\s+you)[,.\s]+)+/i, '').trim();
  t = t.replace(/(?:[,.\s]+(?:спасибо(?:\s+большое)?|большое\s+спасибо|благодарю|пока[\s-]+пока|пока|хорошего\s+(?:дня|вечера)|удачи|всего\s+доброго|всего\s+хорошего|спокойной\s+ночи|доброй\s+ночи|до\s+связи|до\s+встречи|до\s+скорого|до\s+завтра|счастливо|давай|ага|угу|thanks|thank\s+you|bye[\s-]+bye|bye))+$/i, '').trim();
  return /^(?:пока|пока[\s-]+пока|до\s+связи|до\s+свидания|до\s+завтра|до\s+встречи|до\s+скорого|прощай(?:те)?|всего\s+доброго|всего\s+хорошего|хорошего\s+(?:дня|вечера)|увидимся|услышимся|созвонимся|спишемся|счастливо|спокойной\s+ночи|доброй\s+ночи|бывай|отбой|конец\s+связи|закругляемся|хватит\s+на\s+сегодня|на\s+сегодня\s+вс[её]|отключайся|отключись|выключайся|выключись|можешь\s+отключаться|можешь\s+выключаться|ложись\s+спать|заверши(?:ть|м)?\s+(?:разговор|лайв(?:\s+чат)?|звонок|вызов|сессию|диалог)|выключи(?:ть|м)?\s+(?:лайв(?:\s+чат)?|звонок|вызов|голос)|положи(?:ть)?\s+трубку|сбрось\s+(?:звонок|вызов)|bye|bye[\s-]+bye|goodbye|good\s+bye|see\s+you(?:\s+(?:later|soon|tomorrow))?|talk\s+to\s+you\s+later|good\s+night|have\s+a\s+(?:good|nice)\s+(?:day|night|evening)|hang\s+up|end\s+(?:the\s+)?(?:voice|call|live|chat))$/.test(t);
}

function goodbyeReplyText(language) {
  var lang = typeof language === 'string' ? language.trim().toLowerCase().split('-')[0] : 'ru';
  if (lang === 'en') return 'Bye! Let me know whenever you need me.';
  return 'До связи! Если понадоблюсь — зови.';
}

var GOODBYE_ACTIVE_TASK_RU = Object.freeze([
  'До связи — но задача ещё выполняется, и после отбоя она продолжит идти. Если нужно её остановить, так и скажи; если оставляем — просто подтверди, и расходимся.',
  'Пока не прощаюсь: текущая работа ещё не закончена и пойдёт дальше в фоне. Могу остановить её по команде — или подтверди, и завершим звонок.',
  'Ладно, на связи — только учти, задача сейчас в процессе и продолжит работу без звонка. Остановить её или всё-таки расходимся?',
  'Хорошо, можем заканчивать, но задача пока идёт и останется работать в фоне. Скажи, если её нужно прервать, либо подтверди, что расходимся.',
]);

var GOODBYE_ACTIVE_TASK_EN = Object.freeze([
  'Before we hang up: a task is still running and will continue in the background. Tell me if you want me to stop it, or confirm and we will wrap up.',
  'Just a heads-up before we say bye — your current task is still in progress and will keep going. Say stop if I should cancel it, or confirm and we can end the call.',
  'Got it, though a task is still active and will carry on after the call. Want me to stop it, or should we go ahead and disconnect?',
]);

function pickGoodbyeWithActiveTaskText(language, lastIndex) {
  var lang = typeof language === 'string' ? language.trim().toLowerCase().split('-')[0] : 'ru';
  var list = lang === 'en' ? GOODBYE_ACTIVE_TASK_EN : GOODBYE_ACTIVE_TASK_RU;
  if (list.length <= 1) return { index: 0, text: list[0] };
  var idx = Math.floor(Math.random() * list.length);
  if (typeof lastIndex === 'number' && idx === lastIndex) {
    idx = (idx + 1 + Math.floor(Math.random() * (list.length - 1))) % list.length;
  }
  return { index: idx, text: list[idx] };
}

function isGoodbyeConfirmPhrase(transcript) {
  if (!isNonEmptyString(transcript)) return false;
  var t = transcript.trim().toLowerCase().replace(/^["'«»„“]+|["'«»„“]+$/g, '').replace(/[.!?,…;:—–-]+$/g, '').trim();
  return /^(?:(?:да|ага|угу|ок|окей|ладно|хорошо|подтверждаю|конечно|верно|именно|yes|yeah|yep|ok|okay|sure|confirm(?:ed)?)[,.\s]+)*(?:да|ага|угу|ок|окей|ладно|хорошо|подтверждаю|конечно|верно|именно|расходимся|прощаемся|оставляем|оставь(?:те)?(?:\s+(?:е[её]|работать|в\s+фоне|идти))?|пусть\s+(?:идёт|идет|работает|доделывает(?:ся)?|выполняется)|не\s+надо\s+останавливать|вс[её]\s+равно\s+(?:пока|завершай|выключай|расходимся)|завершай(?:те)?|завершаем|заканчивай(?:те)?|заканчиваем|отключай(?:ся|тесь)|давайте?\s+расходиться|пока(?:[\s-]+пока)?|до\s+связи|до\s+свидания|yes|yeah|yep|ok|okay|sure|confirm(?:ed)?|leave\s+it|keep\s+it\s+running|let\s+it\s+run|go\s+ahead|wrap\s+up|end\s+(?:the\s+)?call)(?:[,.\s]+(?:расходимся|прощаемся|оставляем|пусть\s+(?:идёт|идет|работает)|пока(?:[\s-]+пока)?|завершай(?:те)?|завершаем|bye|wrap\s+up))*$/.test(t);
}

function isGoodbyeStopTaskPhrase(transcript) {
  if (!isNonEmptyString(transcript)) return false;
  var t = transcript.trim().toLowerCase().replace(/^["'«»„“]+|["'«»„“]+$/g, '').replace(/[.!?,…;:—–-]+$/g, '').trim();
  return /^(?:(?:да|ага|угу|окей|ок|ладно|хорошо|пожалуйста|yes|yeah|yep|ok|okay|please)[,.\s]+)*(?:(?:да|ну)[,.\s]+)?(?:(?:задачу|е[её]|работу|выполнение|процесс)\s+(?:надо|нужно|стоит)\s+(?:остановить|прервать|отменить|выключить|завершить|закрыть)|(?:надо|нужно)\s+(?:остановить|прервать|отменить|завершить|закрыть)(?:\s+(?:задачу|е[её]|работу|выполнение|процесс))?|(?:останови(?:те|ть)?|прерви(?:те)?|отмени(?:те|ть)?|выключи(?:те)?|прекрати(?:те)?|стоп)(?:\s+(?:е[её]|эту|текущую|активную|задачу|работу|выполнение|процесс|и\s+(?:заверши|отключи|выключай|расходимся)(?:\s+(?:звонок|диалог|разговор))?))*|(?:заверши(?:те|ть)?|завершай(?:те)?|закрой(?:те)?|выруби(?:те)?|сбрось(?:те)?)\s+(?:е[её]|эту|текущую|активную|задачу|работу|выполнение|процесс)(?:\s+и\s+(?:заверши|отключи|выключай|расходимся)(?:\s+(?:звонок|диалог|разговор))?)?|(?:stop|cancel|interrupt|abort|kill|finish|end)(?:\s+(?:it|the\s+task|task|that|the\s+job))?)(?:[,\s]+(?:пожалуйста|please|и\s+(?:заверши(?:м|ть)?|расходимся|отключайся)(?:\s+(?:звонок|диалог|разговор))?))?$/.test(t);
}

function classifyNonSpeech(text) {
  if (!isNonEmptyString(text)) return 'noise';
  var s = String(text).trim().toLowerCase();
  if (!s) return 'noise';
  if (!/[a-zа-яё0-9]/i.test(s)) return 'noise';
  var compact = s.replace(/[\[\](){}*.,!?…—–-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!compact) return 'noise';
  if (/^(?:апчхи+|апчи+|пчхи+|чхи+|achoo+|bless me|sneeze|чих|чихнул|чихнула)$/i.test(compact)) {
    return 'sneeze';
  }
  if (/^(?:cough|coughing|throat ?clear|clear(?:ing)? throat|noise|static|silence|music|applause|laughter|laugh|gasp|sigh|snort|snore|burp|hiccup|grunt|groan|кашель|кашлянул|кашлянула|покашливани[ея]|шум|тишина|музыка|смех|вздох|кхм+|кхе+|кха+|пфф+|фью+|хм+)$/i.test(compact)) {
    return 'noise';
  }
  return null;
}

function isNonSpeechText(text) {
  return classifyNonSpeech(text) === 'noise';
}

function blessYouText(language) {
  var lang = typeof language === 'string' ? language.trim().toLowerCase().split('-')[0] : 'ru';
  return lang === 'en' ? 'Bless you!' : 'Будьте здоровы!';
}

function resolveVoiceGender(state) {
  var v = (state && state.voice) || {};
  var filter = typeof v.ttsGenderFilter === 'string' ? v.ttsGenderFilter.trim().toLowerCase() : 'all';
  if (filter === 'female' || filter === 'male') return filter;
  var voiceName = typeof v.voiceName === 'string' ? v.voiceName.trim() : '';
  if (!voiceName) return '';
  if (GEMINI_VOICE_GENDERS[voiceName]) return GEMINI_VOICE_GENDERS[voiceName];
  var catalog = state && state.voiceCatalog && Array.isArray(state.voiceCatalog.voices)
    ? state.voiceCatalog.voices : null;
  if (catalog) {
    for (var i = 0; i < catalog.length; i++) {
      var item = catalog[i];
      if (item && item.id === voiceName && (item.gender === 'female' || item.gender === 'male')) {
        return item.gender;
      }
    }
  }
  return '';
}

function buildVoicePersonaInstruction(state) {
  var v = (state && state.voice) || {};
  var lang = typeof v.language === 'string' ? v.language.trim().toLowerCase() : 'ru';
  var baseLang = lang ? lang.split('-')[0] : '';
  var gender = resolveVoiceGender(state);
  var parts = [];
  if (lang && lang !== 'auto') {
    parts.push(baseLang === 'ru'
      ? 'Язык ответа: русский (ru).'
      : ('Язык ответа: ' + lang + '.'));
  }
  if (gender === 'female') {
    if (baseLang === 'ru') {
      parts.push('Говори от первого лица строго в женском роде для всех глаголов (включая прошедшее время), причастий и кратких прилагательных: например «я сделала», «я запомнила», «я проверила», «я нашла», «я поняла», «я готова». Не используй мужской род от первого лица («сделал», «запомнил», «понял», «готов»).');
    } else if (!lang || lang === 'auto') {
      parts.push('Если отвечаешь на языке с грамматическим родом (например, русском), говори от первого лица строго в женском роде (например: «я сделала», «я запомнила», «я поняла», «я готова»).');
    } else {
      parts.push('Если в выбранном языке есть грамматический род, говори от первого лица в женском роде (feminine).');
    }
  } else if (gender === 'male') {
    if (baseLang === 'ru') {
      parts.push('Говори от первого лица строго в мужском роде для всех глаголов (включая прошедшее время), причастий и кратких прилагательных: например «я сделал», «я запомнил», «я проверил», «я нашёл», «я понял», «я готов». Не используй женский род от первого лица («сделала», «запомнила», «поняла», «готова»).');
    } else if (!lang || lang === 'auto') {
      parts.push('Если отвечаешь на языке с грамматическим родом (например, русском), говори от первого лица строго в мужском роде (например: «я сделал», «я запомнил», «я понял», «я готов»).');
    } else {
      parts.push('Если в выбранном языке есть грамматический род, говори от первого лица в мужском роде (masculine).');
    }
  }
  return parts.join(' ');
}

function parseVoiceChatReply(raw) {
  if (!isNonEmptyString(raw)) return null;
  var cleaned = String(raw).trim();
  var fence = cleaned.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fence) cleaned = fence[1].trim();
  if (cleaned.charAt(0) !== '{') {
    var start = cleaned.indexOf('{');
    var end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) cleaned = cleaned.slice(start, end + 1);
  }
  var obj = null;
  try { obj = JSON.parse(cleaned); } catch (e) { obj = null; }
  if (obj && typeof obj === 'object' && typeof obj.action === 'string') {
    var action = obj.action.toLowerCase();
    if (action === 'delegate') {
      var task = typeof obj.task === 'string' ? obj.task.trim() : '';
      var ack = typeof obj.ack === 'string' ? obj.ack.trim() : '';
      if (task) {
        return {
          action: 'delegate',
          ack: ack || 'Хорошо, сейчас займусь этим и скажу, когда будет готово.',
          task: task,
        };
      }
    } else if (action === 'interrupt') {
      var intAck = typeof obj.ack === 'string' ? obj.ack.trim() : '';
      return {
        action: 'interrupt',
        ack: intAck || 'Хорошо, останавливаю текущую задачу.',
      };
    } else if (action === 'goodbye') {
      var gbText = typeof obj.text === 'string' ? obj.text.trim() : '';
      return {
        action: 'goodbye',
        text: gbText,
      };
    } else if (action === 'answer' && typeof obj.text === 'string' && obj.text.trim()) {
      return { action: 'answer', text: obj.text.trim() };
    }
  }
  var plain = cleaned.replace(/^```(?:json|JSON)?\s*/, '').replace(/```$/, '').trim();
  if (plain && plain.charAt(0) !== '{') return { action: 'answer', text: plain };
  return null;
}

function parseRouterJson(raw) {
  if (!isNonEmptyString(raw)) return null;
  var cleaned = raw.trim();
  var m = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (m) cleaned = m[1].trim();
  var start = cleaned.indexOf('{');
  var end = cleaned.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  var obj = null;
  try { obj = JSON.parse(cleaned.slice(start, end + 1)); } catch (e) { return null; }
  if (!obj || typeof obj !== 'object' || VERBS.indexOf(obj.verb) < 0) return null;
  return {
    verb: obj.verb,
    threadTitle: isNonEmptyString(obj.threadTitle) ? obj.threadTitle : undefined,
    text: isNonEmptyString(obj.text) ? obj.text : undefined,
  };
}

function deterministicRoute(transcript) {
  if (!isNonEmptyString(transcript)) return null;
  var text = transcript.trim();
  var polite = '(?:(?:please|can you|could you|would you)\\s+)';

  var createRe = new RegExp('^' + polite + '?(?:start|create|open|launch|spawn|make)\\s+(?:(?:a|an|another|new)\\s+)?(?:thread|task|chat|session)\\b', 'i');
  if (createRe.test(text) || /^(?:new|another)\s+(?:thread|task|chat|session)\b/i.test(text)) {
    var named = text.match(/\b(?:called|named)\s+(.+?)(?=\s+(?:to|for|that|which)\s+|[,.!?]|$)/i);
    return {
      verb: 'create_thread',
      threadTitle: named && isNonEmptyString(named[1]) ? named[1].trim() : undefined,
      text: text,
    };
  }

  // Explicit speech-only silence commands must never cancel a running agent task.
  if (/^(?:(?:пожалуйста|please)[,\s]+)?(?:замолчи(?:те)?|помолчи(?:те)?|тихо|тише|не\s+говори(?:те)?|хватит\s+говорить|перестань\s+говорить|прерви\s+речь|останови\s+озвучку|выключи\s+звук|quiet|be\s+quiet|shut\s+up|stop\s+talking|shush|hush)(?:[,\s]+(?:пожалуйста|please))?[.!?]*$/i.test(text)) {
    return { verb: 'interrupt', speechOnly: true };
  }

  var stopRe = new RegExp('^' + polite + '?(?:stop|cancel|interrupt|halt|pause)(?:\\s+(?:the|this))?(?:\\s+(?:current|active))?(?:\\s+(?:thread|task|agent|work|session))?(?:\\s+(?:called|named|about))?(?:\\s+(.+?))?[.!?]*$', 'i');
  var stop = text.match(stopRe);
  if (stop && (/^(?:please\s+)?(?:stop|cancel|interrupt|halt|pause)[.!?]*$/i.test(text) || /\b(?:thread|task|agent|work|session)\b/i.test(text))) {
    var hasEnTarget = /\b(?:thread|task|agent|work|session)\b/i.test(text);
    return Object.assign(
      { verb: 'interrupt', threadTitle: isNonEmptyString(stop[1]) ? stop[1].trim() : undefined },
      hasEnTarget ? { explicit: true } : {}
    );
  }

  var statusRe = new RegExp('^' + polite + '?(?:' +
    'status|(?:any\\s+)?progress|progress update|status update|any updates?|' +
    '(?:check|show|tell|give|report)(?:\\s+me)?(?:\\s+the)?\\s+(?:status|progress)|' +
    'what(?:[\\x27’]s| is)\\s+(?:the\\s+)?(?:status|progress)|' +
    'what(?:[\\x27’]s| is)\\s+(?:running|happening)|' +
    'how\\s+(?:is|are)\\b.+\\bgoing|' +
    'when\\s+there(?:[\\x27’]s| is)\\s+progress' +
    ')[.!?]*$', 'i');
  if (statusRe.test(text)) return { verb: 'status' };
  if (/^(?:(?:please|can you|could you|would you)\s+)?(?:tell|notify|update)(?:\s+me)?(?:,\s*(?:um|uh),?)?\s+when\s+there(?:['’]s| is)\s+progress[.!?]*$/i.test(text)) {
    return { verb: 'status' };
  }
  var ruStopM = text.match(/^(?:пожалуйста[,\s]+)?(?:стоп|хватит|прерви(?:те)?|останови(?:те|ть)?|отмени(?:те|ть)?|прекрати(?:те|ть)?|перестань(?:те)?|не\s+делай(?:те)?)(?:\s+(?:уже|всё|все|выполнять|работать))?(?:\s+(?:текущую|активную|эту|последнюю))?(?:\s+(задачу|тред|агента|сессию|работу|действие|выполнение))?(?:[,\s]+пожалуйста)?[.!?]*$/i);
  if (ruStopM) {
    return ruStopM[1] ? { verb: 'interrupt', explicit: true } : { verb: 'interrupt' };
  }
  if (/^(?:пожалуйста[,\s]+)?(?:заверши(?:те|ть)?|завершай(?:те)?|закрой(?:те)?)\s+(?:(?:эту|текущую|активную|последнюю)\s+)?(?:задачу|тред|агента|работу|выполнение|процесс)(?:[,\s]+пожалуйста)?[.!?]*$/i.test(text)) {
    return { verb: 'interrupt', explicit: true };
  }
  if (/^(?:пожалуйста[,\s]+)?(?:статус|какой\s+статус|что\s+(?:сейчас\s+)?(?:происходит|запущено|работает|идёт|идет)|есть\s+прогресс|как\s+дела\s+с\s+(?:задачей|тредом))(?:[,\s]+пожалуйста)?[.!?]*$/i.test(text)) {
    return { verb: 'status' };
  }
  return null;
}

module.exports = {
  hasOwn: hasOwn,
  isNonEmptyString: isNonEmptyString,
  resolveUiLocale: resolveUiLocale,
  clampInt: clampInt,
  COMMIT_HASH_RE: COMMIT_HASH_RE,
  TECH_NOISE_RE: TECH_NOISE_RE,
  STT_RESET_RE: STT_RESET_RE,
  isTransientSttReset: isTransientSttReset,
  isSessionContextQuestion: isSessionContextQuestion,
  sanitizeSpeech: sanitizeSpeech,
  needsSpeechSummary: needsSpeechSummary,
  compactSpeechFallback: compactSpeechFallback,
  isGoodbyePhrase: isGoodbyePhrase,
  goodbyeReplyText: goodbyeReplyText,
  pickGoodbyeWithActiveTaskText: pickGoodbyeWithActiveTaskText,
  isGoodbyeConfirmPhrase: isGoodbyeConfirmPhrase,
  isGoodbyeStopTaskPhrase: isGoodbyeStopTaskPhrase,
  GOODBYE_ACTIVE_TASK_RU: GOODBYE_ACTIVE_TASK_RU,
  GOODBYE_ACTIVE_TASK_EN: GOODBYE_ACTIVE_TASK_EN,
  classifyNonSpeech: classifyNonSpeech,
  isNonSpeechText: isNonSpeechText,
  blessYouText: blessYouText,
  resolveVoiceGender: resolveVoiceGender,
  buildVoicePersonaInstruction: buildVoicePersonaInstruction,
  parseVoiceChatReply: parseVoiceChatReply,
  parseRouterJson: parseRouterJson,
  deterministicRoute: deterministicRoute,
};
    }
  }
};
  var __cache = Object.create(null);
  function __dvlRequire(id) {
    if (Object.prototype.hasOwnProperty.call(__cache, id)) return __cache[id].exports;
    var mod = __modules[id];
    if (!mod) return __hostRequire(id);
    var rec = { exports: {} };
    __cache[id] = rec;
    function localRequire(spec) {
      if (Object.prototype.hasOwnProperty.call(mod.deps, spec)) return __dvlRequire(mod.deps[spec]);
      return __hostRequire(spec);
    }
    mod.fn(rec, rec.exports, localRequire, __pkgDir);
    return rec.exports;
  }
  return __dvlRequire("packages/orchestrator/src/index.js");
})(require, __dirname);
