'use strict';

var { parseCallIdFromAddress } = require('../services/calls.js');
var { rpc } = require('../transport/rpc.js');
var { formatCallClock, formatCallDateTime, formatCallDurationLabel, formatCallReasonLabel } = require('../utils/format.js');

function createCallSummarySidebarComponents(React, el, icons, rt) {
  function useVoiceTabMeta(props) {
    var tabInfo = null;
    try { if (props && typeof props.useTabInfo === 'function') tabInfo = props.useTabInfo(); } catch (e) { tabInfo = null; }
    var nav = tabInfo && tabInfo.tab && tabInfo.tab.navigation;
    var params = (nav && nav.params && typeof nav.params === 'object') ? nav.params : {};
    var address = (nav && typeof nav.address === 'string') ? nav.address : '';
    var callId = (params.callId ? String(params.callId) : '') || parseCallIdFromAddress(address) || '';
    var sessionId = (props && props.sessionId ? String(props.sessionId) : '') ||
      (params.sessionId ? String(params.sessionId) : '') ||
      rt.store.get().activeSessionId || '';
    return { callId: callId, sessionId: sessionId };
  }

  function VoiceSummarySidebarTitle(props) {
    var meta = useVoiceTabMeta(props);
    return el('span', { className: 'dvl-sb-title' },
      el('span', { className: 'dvl-sb-title-icon', 'aria-hidden': 'true' }, icons.IconVoiceDoc(14)),
      meta.callId ? 'Итог звонка' : 'Сводки звонков'
    );
  }

  function VoiceSummarySidebarTab(props) {
    var s = rt.useStore();
    var meta = useVoiceTabMeta(props);
    var viewState = React.useState(meta.callId);
    var selectedCallId = viewState[0];
    var setSelectedCallId = viewState[1];
    var listState = React.useState([]);
    var calls = listState[0];
    var setCalls = listState[1];
    var loadingListState = React.useState(false);
    var loadingList = loadingListState[0];
    var setLoadingList = loadingListState[1];
    var loadingDetailState = React.useState(false);
    var loadingDetail = loadingDetailState[0];
    var setLoadingDetail = loadingDetailState[1];
    var errorState = React.useState('');
    var error = errorState[0];
    var setError = errorState[1];
    var copyHintState = React.useState('');
    var copyHint = copyHintState[0];
    var setCopyHint = copyHintState[1];

    React.useEffect(function () { setSelectedCallId(meta.callId || ''); }, [meta.callId]);

    var activeCallId = selectedCallId || '';
    var detail = activeCallId && s.callSummariesById ? s.callSummariesById[activeCallId] : null;
    var cacheKey = Object.keys(s.callSummariesById || {}).length;

    React.useEffect(function () {
      if (activeCallId) return;
      var cancelled = false;
      setLoadingList(true);
      setError('');
      rpc('voice.calls.list', { sessionId: meta.sessionId || '' }).then(function (res) {
        if (cancelled) return;
        setLoadingList(false);
        if (!res || !res.ok) { setError((res && res.error && res.error.message) || 'Не удалось загрузить список звонков.'); return; }
        setCalls(Array.isArray(res.calls) ? res.calls : []);
      }, function () {
        if (cancelled) return;
        setLoadingList(false);
        setError('Не удалось загрузить список звонков.');
      });
      return function () { cancelled = true; };
    }, [activeCallId, meta.sessionId, cacheKey]);

    React.useEffect(function () {
      if (!activeCallId) return;
      if (detail && detail.status === 'ready' && Array.isArray(detail.entries) && detail.entries.length) return;
      var cancelled = false;
      setLoadingDetail(true);
      setError('');
      rpc('voice.calls.get', { id: activeCallId }).then(function (res) {
        if (cancelled) return;
        setLoadingDetail(false);
        if (!res || !res.ok || !res.call) { setError((res && res.error && res.error.message) || 'Сводка звонка не найдена.'); return; }
        rt.calls.cacheCallSummary(res.call);
      }, function () {
        if (cancelled) return;
        setLoadingDetail(false);
        setError('Не удалось загрузить сводку звонка.');
      });
      return function () { cancelled = true; };
    }, [activeCallId]);

    var copyTranscript = function (rec) {
      if (!rec) return;
      var lines = [
        'Итог голосового звонка',
        rec.startedAt ? ('Начало: ' + formatCallDateTime(rec.startedAt)) : '',
        rec.summary ? ('\nСуммаризация:\n' + rec.summary) : '',
      ];
      var ents = Array.isArray(rec.entries) ? rec.entries : [];
      if (ents.length) {
        lines.push('\nТранскрибация:');
        for (var i = 0; i < ents.length; i++) {
          var e = ents[i];
          var who = e.role === 'assistant' ? 'ИИ' : (e.kind === 'typed' ? 'Вы (текст)' : 'Вы');
          lines.push('[' + (e.timeLabel || formatCallClock(e.ts)) + '] ' + who + ': ' + String(e.text || ''));
        }
      }
      if (globalThis.navigator && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(lines.filter(Boolean).join('\n')).then(function () {
          setCopyHint('Скопировано');
          rt.ctx.timeout(function () { setCopyHint(''); }, 1800);
        }).catch(function () {});
      }
    };

    if (activeCallId) {
      var entries = (detail && Array.isArray(detail.entries)) ? detail.entries : [];
      var durLabel = (detail && detail.startedAt && detail.endedAt) ? formatCallDurationLabel(detail.startedAt, detail.endedAt) : '';
      return el('section', { className: 'dvl-sb-root', 'aria-label': 'Итог голосового звонка' },
        el('div', { className: 'dvl-sb-head' },
          el('div', { className: 'dvl-sb-heading' },
            el('span', { className: 'dvl-sb-heading-icon', 'aria-hidden': 'true' }, icons.IconWave(15)),
            el('span', null, 'Итог звонка')
          ),
          el('div', { className: 'dvl-sb-actions' },
            detail ? el('button', { type: 'button', className: 'dvl-text-btn', onClick: function () { copyTranscript(detail); } }, copyHint || 'Копировать') : null,
            el('button', { type: 'button', className: 'dvl-text-btn', onClick: function () { setSelectedCallId(''); } }, 'Все звонки')
          )
        ),
        error ? el('div', { className: 'dvl-sb-error' }, error) : null,
        (!detail && loadingDetail) ? el('div', { className: 'dvl-sb-empty' }, el('span', { className: 'dvl-shimmer' }, 'Загружаю сводку…')) : null,
        detail ? el('div', { className: 'dvl-sb-content' },
          el('div', { className: 'dvl-sb-meta' },
            detail.endedAt ? el('span', { className: 'dvl-sb-chip' }, formatCallDateTime(detail.endedAt)) : null,
            durLabel ? el('span', { className: 'dvl-sb-chip' }, durLabel) : null,
            el('span', { className: 'dvl-sb-chip' }, String(detail.count || entries.length) + ' репл.'),
            detail.reason ? el('span', { className: 'dvl-sb-chip' }, formatCallReasonLabel(detail.reason)) : null
          ),
          el('div', { className: 'dvl-sb-section' },
            el('div', { className: 'dvl-drawer-label' }, 'Суммаризация'),
            el('div', { className: 'dvl-sb-summary' },
              (detail.status === 'ready' && detail.summary)
                ? detail.summary
                : el('span', { className: 'dvl-shimmer' }, 'Готовлю итог разговора…')
            )
          ),
          el('div', { className: 'dvl-sb-section' },
            el('div', { className: 'dvl-drawer-label' }, 'Транскрибация'),
            entries.length
              ? el('div', { className: 'dvl-sb-transcript' },
                  entries.map(function (e, i) {
                    var isAi = e.role === 'assistant';
                    var who = isAi ? 'ИИ' : (e.kind === 'typed' ? 'Вы (текст)' : 'Вы');
                    return el('div', { key: i, className: 'dvl-sb-turn ' + (isAi ? 'dvl-sb-turn-ai' : 'dvl-sb-turn-user') },
                      el('div', { className: 'dvl-sb-turn-head' },
                        el('span', { className: 'dvl-sb-turn-role' }, who),
                        el('span', { className: 'dvl-sb-turn-time' }, e.timeLabel || formatCallClock(e.ts))
                      ),
                      el('div', { className: 'dvl-sb-turn-text' }, String(e.text || ''))
                    );
                  })
                )
              : el('div', { className: 'dvl-sb-empty' }, 'Реплики не найдены.')
          ),
          detail.fileName ? el('div', { className: 'dvl-sb-file' }, 'Файл: ' + detail.fileName) : null
        ) : null
      );
    }

    return el('section', { className: 'dvl-sb-root', 'aria-label': 'Сводки звонков этого чата' },
      el('div', { className: 'dvl-sb-head' },
        el('div', { className: 'dvl-sb-heading' },
          el('span', { className: 'dvl-sb-heading-icon', 'aria-hidden': 'true' }, icons.IconVoiceDoc(15)),
          el('span', null, 'Сводки звонков')
        ),
        el('div', { className: 'dvl-sb-actions' },
          el('button', {
            type: 'button',
            className: 'dvl-text-btn',
            title: 'Обновить список',
            onClick: function () {
              setLoadingList(true);
              rpc('voice.calls.list', { sessionId: meta.sessionId || '' }).then(function (res) {
                setLoadingList(false);
                if (res && res.ok) setCalls(Array.isArray(res.calls) ? res.calls : []);
              }, function () { setLoadingList(false); });
            },
          }, '↻')
        )
      ),
      error ? el('div', { className: 'dvl-sb-error' }, error) : null,
      loadingList && !calls.length ? el('div', { className: 'dvl-sb-empty' }, el('span', { className: 'dvl-shimmer' }, 'Загружаю звонки…')) : null,
      !loadingList && !calls.length ? el('div', { className: 'dvl-sb-empty' }, 'В этом чате пока нет завершённых голосовых звонков.') : null,
      calls.length ? el('div', { className: 'dvl-sb-list' },
        calls.map(function (c) {
          var dur = (c.startedAt && c.endedAt) ? formatCallDurationLabel(c.startedAt, c.endedAt) : '';
          return el('button', {
            key: c.id,
            type: 'button',
            className: 'dvl-sb-item',
            onClick: function () { setSelectedCallId(c.id); },
          },
            el('div', { className: 'dvl-sb-item-head' },
              el('span', { className: 'dvl-sb-item-date' }, c.endedAt ? formatCallDateTime(c.endedAt) : c.id),
              el('span', { className: 'dvl-sb-item-meta' }, [c.count ? (String(c.count) + ' репл.') : '', dur].filter(Boolean).join(' · '))
            ),
            el('div', { className: 'dvl-sb-item-summary' }, c.summary ? c.summary : 'Готовлю итог разговора…')
          );
        })
      ) : null
    );
  }

  return {
    VoiceSummarySidebarTitle: VoiceSummarySidebarTitle,
    VoiceSummarySidebarTab: VoiceSummarySidebarTab,
  };
}

module.exports = { createCallSummarySidebarComponents: createCallSummarySidebarComponents };
