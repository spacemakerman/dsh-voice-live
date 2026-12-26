'use strict';

var { parseCallMarkerArgs } = require('../services/calls.js');
var { rpc } = require('../transport/rpc.js');
var { formatCallClock, formatCallDurationLabel } = require('../utils/format.js');

function createCallCardComponents(React, el, icons, rt) {
  function VoiceCallCommandCard(props) {
    var s = rt.useStore();
    var node = props && props.node;
    var meta = parseCallMarkerArgs(node && node.args);
    var callId = meta.callId ? String(meta.callId) : '';
    var cardSessionId = (meta.sessionId && String(meta.sessionId)) || (props && props.sessionId ? String(props.sessionId) : '');
    var cached = callId && s.callSummariesById ? s.callSummariesById[callId] : null;
    var fallbackOpenState = React.useState(false);
    var fallbackOpen = fallbackOpenState[0];
    var setFallbackOpen = fallbackOpenState[1];
    var loadedRef = React.useRef('');
    var outcomeText = node && node.outcome && typeof node.outcome.text === 'string' ? node.outcome.text : '';
    var summaryText = (cached && cached.summary) || outcomeText || '';
    var isPending = !summaryText && (!node || node.outcome === null) && (!cached || cached.status === 'pending');
    var count = (cached && cached.count) || meta.count || (cached && Array.isArray(cached.entries) ? cached.entries.length : 0);
    var startedAt = (cached && cached.startedAt) || meta.startedAt || (node && node.time) || 0;
    var endedAt = (cached && cached.endedAt) || meta.endedAt || startedAt;
    var entries = (cached && Array.isArray(cached.entries)) ? cached.entries : [];

    React.useEffect(function () {
      if (!callId || loadedRef.current === callId) return;
      if (cached && cached.status === 'ready') { loadedRef.current = callId; return; }
      if (node && node.outcome && outcomeText && !fallbackOpen) return;
      loadedRef.current = callId;
      rpc('voice.calls.get', { id: callId }).then(function (res) {
        if (res && res.ok && res.call) rt.calls.cacheCallSummary(res.call);
      });
    }, [callId, !!(cached && cached.status === 'ready'), fallbackOpen]);

    var showSummaryHint = !(s.seenHints && s.seenHints.summary) && !!s.lastCallSummary && s.lastCallSummary.id === callId;

    var onOpen = function () {
      if (typeof rt.markHintSeen === 'function') rt.markHintSeen('summary');
      if (rt.calls.openVoiceSummaryInSidebar(cardSessionId, callId)) return;
      setFallbackOpen(!fallbackOpen);
      if (callId && (!cached || !Array.isArray(cached.entries) || !cached.entries.length)) {
        rpc('voice.calls.get', { id: callId }).then(function (res) {
          if (res && res.ok && res.call) rt.calls.cacheCallSummary(res.call);
        });
      }
    };

    var metaParts = [];
    if (count) metaParts.push(String(count) + ' репл.');
    if (startedAt && endedAt && endedAt >= startedAt) metaParts.push(formatCallDurationLabel(startedAt, endedAt));
    if (endedAt) metaParts.push(formatCallClock(endedAt));

    return el('div', {
      className: 'dvl-chat-call-card dvl-chat-call-clickable',
      'data-dvl-call-id': callId || undefined,
      role: 'button',
      tabIndex: 0,
      onClick: onOpen,
      onKeyDown: function (e) { if (e && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(); } },
    },
      el('div', { className: 'dvl-chat-call-head' },
        el('span', { className: 'dvl-chat-call-icon', 'aria-hidden': 'true' }, icons.IconWave(14)),
        el('span', { className: 'dvl-chat-call-title' }, 'Голосовой звонок'),
        metaParts.length ? el('span', { className: 'dvl-chat-call-meta' }, metaParts.join(' · ')) : null,
        el('span', { className: 'dvl-acc-spacer' }),
        el('span', { className: 'dvl-onboard-anchor' },
          el('button', {
            type: 'button',
            className: 'dvl-text-btn dvl-chat-call-open' + (showSummaryHint ? ' dvl-onboard-glow' : ''),
            onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); onOpen(); },
          }, s.sidebarRightReady ? 'Открыть в боковой панели' : (fallbackOpen ? 'Скрыть текст' : 'Показать текст')),
          showSummaryHint ? el('span', {
            className: 'dvl-onboard-tip',
            role: 'note',
            onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); if (typeof rt.markHintSeen === 'function') rt.markHintSeen('summary'); },
          }, el('span', { className: 'dvl-onboard-tip-dot', 'aria-hidden': 'true' }), 'Здесь итог и транскрипт звонка') : null
        )
      ),
      el('div', { className: 'dvl-chat-call-body' },
        summaryText ? summaryText : (isPending ? el('span', { className: 'dvl-shimmer' }, 'Готовлю итог разговора…') : 'Сводка голосового звонка')
      ),
      (fallbackOpen && entries.length) ? el('div', { className: 'dvl-hist-list dvl-summary-transcript' },
        entries.map(function (e, i) {
          var who = e.role === 'assistant' ? 'ИИ' : (e.kind === 'typed' ? 'Вы (текст)' : 'Вы');
          return el('div', { key: i, className: 'dvl-hist-row dvl-hist-' + (e.role === 'assistant' ? 'tts' : 'transcript') },
            el('span', { className: 'dvl-hist-role' }, (e.timeLabel || formatCallClock(e.ts)) + ' · ' + who),
            el('span', { className: 'dvl-hist-text' }, String(e.text || ''))
          );
        })
      ) : null
    );
  }

  function SessionCallsHeaderButton(props) {
    var s = rt.useStore();
    var sessionId = props && props.sessionId ? String(props.sessionId) : '';
    React.useEffect(function () {
      if (!sessionId) return;
      rt.calls.loadCallsForSession(sessionId);
    }, [sessionId, s.callsVersion]);
    if (!sessionId || !s.sidebarRightReady) return null;
    var calls = (s.callsBySession && Array.isArray(s.callsBySession[sessionId])) ? s.callsBySession[sessionId] : [];
    if (!calls.length) return null;
    var showHeaderHint = !(s.seenHints && s.seenHints.summary);
    return el('span', { className: 'dvl-onboard-anchor' },
      el('button', {
        type: 'button',
        className: 'dvl-header-calls-btn' + (showHeaderHint ? ' dvl-onboard-glow' : ''),
        title: 'Открыть сводки звонков этого чата в боковой панели',
        'aria-label': 'Сводки звонков (' + calls.length + ')',
        onClick: function () {
          if (typeof rt.markHintSeen === 'function') rt.markHintSeen('summary');
          if (calls.length === 1) rt.calls.openVoiceSummaryInSidebar(sessionId, calls[0].id);
          else rt.calls.openVoiceSummaryInSidebar(sessionId, '');
        },
      }, icons.IconVoiceDoc(14), el('span', null, 'Сводки (' + calls.length + ')')),
      showHeaderHint ? el('span', {
        className: 'dvl-onboard-tip dvl-onboard-tip-below',
        role: 'note',
        onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); if (typeof rt.markHintSeen === 'function') rt.markHintSeen('summary'); },
      }, el('span', { className: 'dvl-onboard-tip-dot', 'aria-hidden': 'true' }), 'Сводки звонков здесь') : null
    );
  }

  return {
    VoiceCallCommandCard: VoiceCallCommandCard,
    SessionCallsHeaderButton: SessionCallsHeaderButton,
  };
}

module.exports = { createCallCardComponents: createCallCardComponents };
