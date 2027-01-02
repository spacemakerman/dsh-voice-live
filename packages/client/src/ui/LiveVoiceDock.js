'use strict';

var { phaseKeyOf, phaseLabelOf, getActiveHintStep } = require('../store.js');
var { normalizeSpeechRate, formatSpeechRate, formatDuration, formatPendingStatus } = require('../utils/format.js');
var { rpc } = require('../transport/rpc.js');
var { createSpokenCaption } = require('./SpokenCaption.js');
var { renderTtsSettingsSection } = require('./TtsSettingsSection.js');
var { renderSttSettingsSection } = require('./SttSettingsSection.js');
var { renderSpeedPopover } = require('./SpeedPopover.js');
var { renderGlowPopover } = require('./GlowPopover.js');

// Host panels can replace the conversation or cover a still-mounted dock.
function watchDockVisibility(rt, pop, trigger, win, doc) {
  var blurred = !doc.hasFocus();
  function sync() {
    var away = blurred || doc.hidden || !!doc.querySelector(
      '[data-global-panel="true"], [data-shortcut-modal="settings"], [aria-modal="true"]:not([hidden]), dialog[open]'
    );
    if (away) {
      rt.store.set({ glowPopOpen: false, speedOpen: false, glowSuspended: true });
    } else if (rt.store.get().glowSuspended) {
      rt.store.set({ glowSuspended: false });
      rt.glow.refreshGlow();
    }
  }
  function down(ev) {
    if (!rt.store.get().glowPopOpen) return;
    if (pop.current && pop.current.contains(ev.target)) return;
    if (trigger.current && trigger.current.contains(ev.target)) return;
    rt.store.set({ glowPopOpen: false });
  }
  var events = [
    [win, 'blur', function () { blurred = true; sync(); }],
    [win, 'focus', function () { blurred = false; sync(); }],
    [doc, 'visibilitychange', sync],
    [doc, 'pointerdown', down, { capture: true }],
    [doc, 'keydown', function (ev) {
      if (ev.key === 'Escape') rt.store.set({ glowPopOpen: false });
    }, { capture: true }],
  ];
  var observer = new win.MutationObserver(sync);
  observer.observe(doc.body, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['data-global-panel', 'data-shortcut-modal', 'aria-modal', 'hidden', 'open'],
  });
  events.forEach(function (e) { e[0].addEventListener(e[1], e[2], e[3]); });
  sync();
  return function () {
    observer.disconnect();
    events.forEach(function (e) { e[0].removeEventListener(e[1], e[2], e[3]); });
  };
}

function createLiveVoiceDock(React, el, icons, rt) {
  var SpokenCaption = createSpokenCaption(el);

  return function LiveVoiceDock(props) {
    var s = rt.useStore();
    var sessionId = props && props.sessionId ? String(props.sessionId) : '';
    var wrapRef = React.useRef(null);
    var speedPopRef = React.useRef(null);
    var speedBtnRef = React.useRef(null);
    var glowPopRef = React.useRef(null);
    var statusGrpRef = React.useRef(null);
    var prevGlowOpenRef = React.useRef(false);
    var glowOpenedInStepRef = React.useRef(false);
    var activeHint = s.glowSuspended ? null : getActiveHintStep(s);

    React.useEffect(function () {
      var prev = prevGlowOpenRef.current;
      prevGlowOpenRef.current = !!s.glowPopOpen;
      if (activeHint === 'glow') {
        if (s.glowPopOpen) {
          glowOpenedInStepRef.current = true;
        } else if (prev && !s.glowPopOpen && glowOpenedInStepRef.current) {
          glowOpenedInStepRef.current = false;
          if (typeof rt.markHintSeen === 'function') rt.markHintSeen('glow');
        }
      } else {
        glowOpenedInStepRef.current = false;
      }
    }, [s.glowPopOpen, activeHint]);

    React.useEffect(function () {
      if (!s.speedOpen || typeof document === 'undefined') return;
      var onPointerDown = function (ev) {
        var target = ev && ev.target;
        if (speedPopRef.current && speedPopRef.current.contains(target)) return;
        if (speedBtnRef.current && speedBtnRef.current.contains(target)) return;
        rt.store.set({ speedOpen: false });
      };
      var onKeyDown = function (ev) { if (ev && ev.key === 'Escape') rt.store.set({ speedOpen: false }); };
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('keydown', onKeyDown, true);
      return function () {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
      };
    }, [s.speedOpen]);

    var isCallOrigin = !s.liveActive || !s.callSessionId || !sessionId || sessionId === s.callSessionId;

    var visible = isCallOrigin && (s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.drawerOpen || !!s.errorText || !!s.switchStatus);
    React.useEffect(function () {
      if (!visible || typeof document === 'undefined') return;
      var dispose = watchDockVisibility(rt, glowPopRef, statusGrpRef, window, document);
      var resize = null;
      if (wrapRef.current && typeof ResizeObserver === 'function') {
        resize = new ResizeObserver(rt.glow.refreshGlow);
        resize.observe(wrapRef.current);
      }
      return function () {
        if (resize) resize.disconnect();
        dispose();
        rt.store.set({ glowPopOpen: false, speedOpen: false, glowSuspended: false });
      };
    }, [visible, sessionId]);

    React.useEffect(function () {
      if (sessionId) rt.session.bindActiveSession(sessionId);
    }, [sessionId]);

    React.useEffect(function () {
      if (!isCallOrigin) return;
      rt.store.set({ dockCount: rt.store.get().dockCount + 1 });
      return function () { rt.store.set({ dockCount: Math.max(0, rt.store.get().dockCount - 1) }); };
    }, [sessionId, isCallOrigin]);

    React.useEffect(function () {
      if (visible && (s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.phase === 'thinking')) {
        rt.glow.ensureWaveformLoop();
      }
    }, [visible, sessionId, s.liveActive, s.phase]);

    React.useEffect(function () {
      if (s.providers && s.providers.cartesia && s.ttsVoices === null && !s.ttsVoicesLoading && !s.ttsVoicesError) {
        rt.catalog.loadTtsVoices(false);
      }
    }, [s.providers && s.providers.cartesia, s.drawerOpen]);

    React.useEffect(function () {
      if (s.drawerOpen && s.sttStatus === null && !s.sttStatusLoading) {
        rt.catalog.loadSttStatus(false);
      }
    }, [s.drawerOpen]);

    React.useEffect(function () {
      var node = wrapRef.current;
      if (!node || typeof getComputedStyle !== 'function') return;
      var syncGap = function () {
        var prev = node.previousElementSibling;
        if (!prev) { node.style.marginTop = ''; return; }
        var mb = parseFloat(getComputedStyle(prev).marginBottom || '0');
        node.style.marginTop = (isFinite(mb) && mb < 0) ? (-mb + 2) + 'px' : '';
      };
      syncGap();
      var parent = node.parentElement;
      if (!parent || typeof MutationObserver !== 'function') return;
      var mo = new MutationObserver(syncGap);
      mo.observe(parent, { childList: true });
      return function () { mo.disconnect(); };
    }, [sessionId, isCallOrigin]);

    if (!visible) return null;

    var pk = phaseKeyOf(s);
    var label = phaseLabelOf(s);
    var activeTasks = Array.isArray(s.tasks) ? s.tasks.filter(function (t) { return t && t.active === true; }) : [];
    var primaryTask = activeTasks.length === 1 ? activeTasks[0] : null;
    var busyMap = (s.taskActionBusy && typeof s.taskActionBusy === 'object') ? s.taskActionBusy : {};
    var taskStopping = !!(primaryTask && (primaryTask.status === 'stopping' || busyMap[primaryTask.taskId] === true));
    var taskCanStop = !!(primaryTask && !taskStopping && primaryTask.cancelable === true);
    var showSettingsOpenHint = s.liveActive && activeHint === 'settings_open';
    var showSettingsCloseHint = s.liveActive && activeHint === 'settings_close';
    var showSettingsHint = showSettingsOpenHint || showSettingsCloseHint;
    var showGlowHint = s.liveActive && activeHint === 'glow' && !s.glowPopOpen;
    var showHintResetHint = s.liveActive && activeHint === 'hint_reset';

    var captionNode = null;
    if (s.phase === 'speaking') {
      captionNode = el(SpokenCaption, { text: s.speakingText, progress: s.speakProgress });
    } else if (s.phase === 'thinking') {
      var progText = (s.chatProgress && s.chatProgress.text)
        ? s.chatProgress.text
        : ((s.agentProgress && s.agentProgress.text) ? s.agentProgress.text : 'Формулирую ответ…');
      captionNode = el('div', { className: 'dvl-caption dvl-caption-think' },
        s.lastCommitted ? el('span', { className: 'dvl-committed' }, s.lastCommitted) : null,
        el('span', { className: 'dvl-shimmer' }, progText),
        el('button', {
          type: 'button',
          className: 'dvl-text-btn',
          disabled: primaryTask ? !taskCanStop : false,
          title: primaryTask
            ? (taskStopping ? 'Останавливаем…' : (taskCanStop ? 'Остановить текущий шаг задачи' : (primaryTask.cancelReason || 'Безопасная остановка недоступна')))
            : 'Остановить текущий шаг агента',
          onClick: function () {
            if (primaryTask) {
              if (taskCanStop) rt.session.cancelTask(primaryTask.taskId);
            } else {
              rpc('voice.agent.cancel', { id: sessionId || s.activeSessionId });
            }
          },
        }, taskStopping ? 'Останавливаем…' : 'Прервать')
      );
    } else if (s.liveActive && s.pendingTurn && s.pendingTurn.status === 'reconnecting') {
      captionNode = el('div', { className: 'dvl-caption dvl-caption-think' },
        el('span', { className: 'dvl-shimmer' }, 'Короткая заминка — пробую восстановить связь с моделью…')
      );
    } else if (s.liveActive && s.pendingTurn) {
      captionNode = el('div', { className: 'dvl-caption dvl-caption-muted' }, 'Голосовой ввод приостановлен — жду отклика рабочей модели или её смены.');
    } else if (s.liveActive && s.userMuted) {
      captionNode = el('div', { className: 'dvl-caption dvl-caption-muted' }, 'Микрофон на паузе — нажмите на иконку микрофона, чтобы продолжить.');
    } else if (s.phase === 'connecting') {
      captionNode = el('div', { className: 'dvl-caption dvl-caption-muted' }, s.switchStatus ? 'Подключаюсь…' : 'Подключаю Gemini Live и микрофон…');
    } else if (s.liveActive) {
      captionNode = s.partial
        ? el('div', { className: 'dvl-caption dvl-caption-live' }, s.partial, el('span', { className: 'dvl-caret' }))
        : el('div', { className: 'dvl-caption dvl-caption-muted' },
            s.speakingText
              ? s.speakingText
              : [s.lastCommitted ? el('span', { key: 'l', className: 'dvl-last-dim' }, s.lastCommitted + ' · ') : null, 'Говорите — я слушаю…']);
    }

    function accordionHead(title, isOpen, onToggle) {
      return el('button', {
        type: 'button',
        className: 'dvl-acc-head',
        'aria-expanded': isOpen ? 'true' : 'false',
        onClick: onToggle,
      },
        el('span', { className: 'dvl-drawer-label' }, title),
        el('span', { className: 'dvl-acc-spacer' }),
        el('span', { className: 'dvl-acc-toggle', title: isOpen ? 'Свернуть' : 'Развернуть' }, icons.IconChevron(isOpen, 13))
      );
    }

    var drawerNode = s.drawerOpen ? el('div', { className: 'dvl-drawer' },
      el('div', { className: 'dvl-drawer-section' },
        accordionHead('TTS-модель', s.secTtsOpen, function () { rt.store.set({ secTtsOpen: !rt.store.get().secTtsOpen }); }),
        s.secTtsOpen ? renderTtsSettingsSection(el, rt, s) : null
      ),
      el('div', { className: 'dvl-drawer-section dvl-acc-sep' },
        accordionHead('Голосовой ввод (STT)', s.secSttOpen, function () { rt.store.set({ secSttOpen: !rt.store.get().secSttOpen }); }),
        s.secSttOpen ? renderSttSettingsSection(el, rt, s) : null
      )
    ) : null;

    return el('div', {
      className: 'dvl-dock-wrap',
      ref: function (n) { wrapRef.current = n; rt.glow.refs.glowTarget = n; },
      'data-dvl-phase': pk,
      'data-dvl-glow-mode': s.glowStyle || 'grid',
    },
      el('div', { className: 'dvl-dock-ambient', 'aria-hidden': 'true' }),
      renderGlowPopover(el, rt, s, glowPopRef),
      renderSpeedPopover(el, rt, s, speedPopRef),
      el('div', { className: 'dvl-dock-panel' },
        el('div', { className: 'dvl-dock-bg', style: s.glowSuspended ? { visibility: 'hidden' } : undefined, 'aria-hidden': 'true' },
          (s.glowStyle === 'grid' || s.glowStyle === 'hybrid' || !s.glowStyle) ? el('canvas', {
            ref: function (n) { rt.glow.refs.dockDotsCanvas = n; },
            className: 'dvl-dock-dots-canvas',
            'aria-hidden': 'true',
          }) : null,
          (s.glowStyle === 'aurora' || s.glowStyle === 'hybrid') ? el('div', { className: 'dvl-aurora', 'aria-hidden': 'true' }) : null,
          (s.glowStyle === 'aurora' || s.glowStyle === 'hybrid') ? el('div', { className: 'dvl-aurora-2', 'aria-hidden': 'true' }) : null
        ),
        el('div', { className: 'dvl-dock-head' },
          el('span', { className: 'dvl-onboard-anchor' },
            el('div', {
              className: 'dvl-status-group' + (showGlowHint ? ' dvl-onboard-glow' : ''),
              ref: statusGrpRef,
              title: 'Двойной клик — настройки подсветки',
              onDoubleClick: function (e) {
                if (e && typeof e.preventDefault === 'function') e.preventDefault();
                var next = !rt.store.get().glowPopOpen;
                rt.store.set({ glowPopOpen: next, speedOpen: false });
              },
            },
              el('span', { className: 'dvl-dots dvl-dots-' + pk, 'aria-hidden': 'true' },
                el('span', { key: 'a', className: 'dvl-dot-p' }),
                el('span', { key: 'b', className: 'dvl-dot-p' }),
                el('span', { key: 'c', className: 'dvl-dot-p' })
              ),
              el('span', { className: 'dvl-status-label' }, label),
              s.liveActive ? el('span', { className: 'dvl-timer' }, formatDuration(s.callElapsedSec)) : null
            ),
            showGlowHint ? el('span', {
              className: 'dvl-onboard-tip dvl-onboard-tip-left',
              role: 'note',
              onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); if (typeof rt.markHintSeen === 'function') rt.markHintSeen('glow'); },
            }, el('span', { className: 'dvl-onboard-tip-dot', 'aria-hidden': 'true' }), 'Двойной клик — настройка подсветки') : null
          ),
          el('div', { className: 'dvl-spacer', 'aria-hidden': 'true' }),
          el('div', { className: 'dvl-actions' },
            s.liveActive ? el('button', {
              type: 'button',
              className: 'dvl-icon-btn' + ((s.userMuted || !!s.pendingTurn) ? ' dvl-icon-btn-muted' : ''),
              disabled: !!s.pendingTurn,
              title: s.pendingTurn ? 'Голосовой ввод приостановлен до ответа или смены модели' : (s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон'),
              'aria-label': s.pendingTurn ? 'Голосовой ввод приостановлен' : (s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон'),
              onClick: rt.session.toggleUserMute,
            }, (s.userMuted || !!s.pendingTurn) ? icons.IconMicOff(15) : icons.IconMic(15)) : null,
            (s.liveActive || s.phase === 'speaking' || s.drawerOpen) ? el('button', {
              type: 'button',
              className: 'dvl-icon-btn' + (s.speakerMuted ? ' dvl-icon-btn-muted' : ''),
              title: s.speakerMuted ? 'Включить звук ответа' : 'Заглушить звук ответа',
              'aria-label': s.speakerMuted ? 'Включить звук ответа' : 'Заглушить звук ответа',
              'aria-pressed': s.speakerMuted ? 'true' : 'false',
              onClick: rt.session.toggleSpeakerMute,
            }, s.speakerMuted ? icons.IconVolumeOff(15) : icons.IconVolume(15)) : null,
            (s.liveActive || s.phase === 'speaking' || s.drawerOpen) ? el('button', {
              type: 'button',
              ref: speedBtnRef,
              className: 'dvl-icon-btn dvl-speed-btn' + ((s.speedOpen || normalizeSpeechRate(s.speechRate) !== 1) ? ' dvl-icon-btn-active' : ''),
              title: 'Скорость речи: ' + formatSpeechRate(s.speechRate),
              'aria-label': 'Скорость речи ' + formatSpeechRate(s.speechRate),
              'aria-expanded': s.speedOpen ? 'true' : 'false',
              onClick: function () { rt.store.set({ speedOpen: !rt.store.get().speedOpen }); },
            }, icons.IconSpeed(15), icons.IconChevronUp(s.speedOpen, 11)) : null,
            el('span', { className: 'dvl-onboard-anchor' },
              el('button', {
                type: 'button',
                className: 'dvl-icon-btn dvl-settings-btn' + (s.drawerOpen ? ' dvl-icon-btn-active dvl-settings-btn-open' : '') + (showSettingsHint ? ' dvl-onboard-glow' : ''),
                title: s.drawerOpen ? 'Свернуть настройки' : 'Настройки',
                'aria-label': s.drawerOpen ? 'Свернуть настройки' : 'Настройки',
                'aria-expanded': s.drawerOpen ? 'true' : 'false',
                'aria-pressed': s.drawerOpen ? 'true' : 'false',
                onClick: function () {
                  var next = !rt.store.get().drawerOpen;
                  if (typeof rt.markHintSeen === 'function') {
                    if (next) rt.markHintSeen('settings_open');
                    else rt.markHintSeen('settings_close');
                  }
                  rt.store.set({ drawerOpen: next, speedOpen: false });
                  if (next) rt.session.refreshThreads();
                },
              }, icons.IconSettings(15)),
              showSettingsHint ? el('span', {
                className: 'dvl-onboard-tip',
                role: 'note',
                onClick: function (e) {
                  if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
                  if (showSettingsOpenHint) {
                    if (typeof rt.markHintsSeen === 'function') rt.markHintsSeen(['settings_open', 'settings_close']);
                    else if (typeof rt.markHintSeen === 'function') { rt.markHintSeen('settings_open'); rt.markHintSeen('settings_close'); }
                  } else if (typeof rt.markHintSeen === 'function') {
                    rt.markHintSeen('settings_close');
                  }
                },
              }, el('span', { className: 'dvl-onboard-tip-dot', 'aria-hidden': 'true' }), showSettingsCloseHint ? 'Нажмите снова, чтобы закрыть настройки' : 'Голос и модель озвучки') : null
            ),
            s.liveActive ? el('span', { className: 'dvl-vsep', 'aria-hidden': 'true' }) : null,
            s.liveActive ? el('button', {
              type: 'button',
              className: 'dvl-end-pill',
              title: 'Завершить звонок',
              'aria-label': 'Завершить звонок',
              onClick: function () { rt.session.stopLive(); },
            }, icons.IconClose(13), el('span', null, 'Завершить')) : el('button', {
              type: 'button',
              className: 'dvl-icon-btn',
              title: 'Скрыть панель',
              'aria-label': 'Скрыть панель',
              onClick: function () { rt.store.set({ drawerOpen: false, glowPopOpen: false, speedOpen: false, errorText: '' }); },
            }, icons.IconClose(15))
          )
        ),
        captionNode,
        s.pendingTurn ? (s.pendingTurn.status === 'reconnecting'
          ? el('div', { className: 'dvl-pending-bar dvl-pending-reconnecting', role: 'status', 'aria-live': 'polite' },
              el('div', { className: 'dvl-pending-row' },
                el('span', { className: 'dvl-reconnect-spinner', 'aria-hidden': 'true' }),
                el('span', { className: 'dvl-pending-text' }, formatPendingStatus(s.pendingTurn)),
                el('button', {
                  type: 'button',
                  className: 'dvl-icon-btn dvl-icon-btn-sm',
                  title: 'Отменить сохранённое сообщение',
                  'aria-label': 'Отменить сохранённое сообщение',
                  onClick: rt.session.dismissPendingTurn,
                }, icons.IconClose(12))
              ),
              el('div', { className: 'dvl-reconnect-track', 'aria-hidden': 'true' },
                el('div', { className: 'dvl-reconnect-fill' })
              )
            )
          : el('div', { className: 'dvl-pending-bar', role: 'status', 'aria-live': 'polite' },
              el('div', { className: 'dvl-pending-main' },
                el('div', { className: 'dvl-pending-row' },
                  el('span', { className: 'dvl-pending-dot' + (s.pendingTurn.status === 'exhausted' ? ' dvl-pending-dot-paused' : ''), 'aria-hidden': 'true' }),
                  el('span', {
                    className: 'dvl-pending-text',
                    title: s.pendingTurn.lastError || undefined,
                  }, formatPendingStatus(s.pendingTurn))
                ),
                el('div', { className: 'dvl-pending-hint' },
                  s.pendingTurn.status === 'exhausted'
                    ? 'Голосовые команды приостановлены. Выберите другую модель внизу чата или скопируйте текст.'
                    : 'Голосовые команды приостановлены. Проверяю модель в фоне — отвечу сразу или после смены модели внизу чата.'
                )
              ),
              el('div', { className: 'dvl-pending-actions' },
                s.pendingTurn.status !== 'retrying' ? el('button', {
                  type: 'button',
                  className: 'dvl-text-btn',
                  onClick: rt.session.retryPendingTurn,
                }, 'Повторить сейчас') : null,
                s.pendingTurn.text ? el('button', {
                  type: 'button',
                  className: 'dvl-text-btn',
                  title: 'Скопировать текст в буфер обмена',
                  onClick: rt.session.takePendingToCompose,
                }, 'Скопировать') : null,
                el('button', {
                  type: 'button',
                  className: 'dvl-icon-btn dvl-icon-btn-sm',
                  title: 'Отменить сохранённое сообщение',
                  'aria-label': 'Отменить сохранённое сообщение',
                  onClick: rt.session.dismissPendingTurn,
                }, icons.IconClose(12))
              )
            )
        ) : null,
        s.switchStatus && !s.errorText ? el('div', { className: 'dvl-switch-bar', role: 'status', 'aria-live': 'polite' },
          el('span', { className: 'dvl-switch-dot', 'aria-hidden': 'true' }),
          el('span', { className: 'dvl-switch-text' }, s.switchStatus)
        ) : null,
        s.errorText ? el('div', { className: 'dvl-error-bar' },
          el('span', { className: 'dvl-error-text' }, s.errorText),
          !s.liveActive ? el('button', {
            type: 'button',
            className: 'dvl-text-btn',
            onClick: function () { rt.session.startLive(sessionId); },
          }, 'Повторить') : null,
          el('button', {
            type: 'button',
            className: 'dvl-icon-btn dvl-icon-btn-sm',
            title: 'Закрыть',
            onClick: rt.session.dismissError,
          }, icons.IconClose(12))
        ) : null,
        drawerNode,
        el('div', {
          className: 'dvl-hint-reset-corner' + (showHintResetHint ? ' dvl-hint-reset-corner-active' : ''),
          'aria-hidden': showHintResetHint ? undefined : 'true',
          title: 'Двойной клик — включить или выключить подсказки',
          onDoubleClick: function (e) {
            if (e && typeof e.preventDefault === 'function') e.preventDefault();
            var enabled = false;
            if (typeof rt.toggleHints === 'function') enabled = rt.toggleHints();
            else if (typeof rt.resetHints === 'function') { rt.resetHints(); enabled = true; }
            var notice = enabled ? 'Подсказки интерфейса включены снова.' : 'Подсказки интерфейса выключены.';
            rt.store.set({ switchStatus: notice });
            rt.ctx.timeout(function () {
              if (rt.store.get().switchStatus === notice) rt.store.set({ switchStatus: '' });
            }, 2200);
          },
        },
          showHintResetHint ? el('span', {
            className: 'dvl-onboard-tip',
            role: 'note',
            onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); if (typeof rt.markHintSeen === 'function') rt.markHintSeen('hint_reset'); },
          }, el('span', { className: 'dvl-onboard-tip-dot', 'aria-hidden': 'true' }), 'Двойной клик — вкл/выкл подсказки') : null
        )
      )
    );
  };
}

module.exports = { watchDockVisibility: watchDockVisibility, createLiveVoiceDock: createLiveVoiceDock };
