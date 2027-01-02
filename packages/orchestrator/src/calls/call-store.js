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
