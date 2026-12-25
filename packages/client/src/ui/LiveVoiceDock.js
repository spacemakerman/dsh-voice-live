'use strict';

var { phaseKeyOf, phaseLabelOf } = require('../store.js');
var { normalizeSpeechRate, formatSpeechRate, formatDuration } = require('../utils/format.js');
var { rpc } = require('../transport/rpc.js');
var { createSpokenCaption } = require('./SpokenCaption.js');
var { renderTtsSettingsSection } = require('./TtsSettingsSection.js');
var { renderSttSettingsSection } = require('./SttSettingsSection.js');
var { renderSpeedPopover } = require('./SpeedPopover.js');

function createLiveVoiceDock(React, el, icons, rt) {
  var SpokenCaption = createSpokenCaption(el);

  return function LiveVoiceDock(props) {
    var s = rt.useStore();
    var sessionId = props && props.sessionId ? String(props.sessionId) : '';
    var wrapRef = React.useRef(null);
    var speedPopRef = React.useRef(null);
    var speedBtnRef = React.useRef(null);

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

    React.useEffect(function () {
      rt.store.set({ dockCount: rt.store.get().dockCount + 1 });
      if (sessionId) rt.session.bindActiveSession(sessionId);
      return function () { rt.store.set({ dockCount: Math.max(0, rt.store.get().dockCount - 1) }); };
    }, [sessionId]);

    React.useEffect(function () {
      if (s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.phase === 'thinking') {
        rt.glow.ensureWaveformLoop();
      }
    }, [s.liveActive, s.phase]);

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
    });

    var visible = s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.drawerOpen || !!s.errorText || !!s.switchStatus;
    if (!visible) return null;

    var pk = phaseKeyOf(s);
    var label = phaseLabelOf(s);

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
          title: 'Остановить текущий шаг агента',
          onClick: function () {
            rpc('voice.agent.cancel', { id: sessionId || s.activeSessionId });
            rt.store.markLocal({ phase: s.userMuted ? 'ready' : 'listening', agentProgress: null, chatProgress: null });
            if (s.liveActive && !s.userMuted) rt.session.ensureSttListening();
          },
        }, 'Прервать')
      );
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
    },
      el('div', { className: 'dvl-dock-ambient', 'aria-hidden': 'true' }),
      renderSpeedPopover(el, rt, s, speedPopRef),
      el('div', { className: 'dvl-dock-panel' },
        el('div', { className: 'dvl-aurora', 'aria-hidden': 'true' }),
        el('div', { className: 'dvl-aurora-2', 'aria-hidden': 'true' }),
        el('div', { className: 'dvl-dock-head' },
          el('div', { className: 'dvl-status-group', onDoubleClick: rt.glow.toggleGlowStyle },
            el('span', { className: 'dvl-dots dvl-dots-' + pk, 'aria-hidden': 'true' },
              el('span', { key: 'a', className: 'dvl-dot-p' }),
              el('span', { key: 'b', className: 'dvl-dot-p' }),
              el('span', { key: 'c', className: 'dvl-dot-p' })
            ),
            el('span', { className: 'dvl-status-label' }, label),
            s.liveActive ? el('span', { className: 'dvl-timer' }, formatDuration(s.callElapsedSec)) : null
          ),
          el('div', { className: 'dvl-spacer', 'aria-hidden': 'true' }),
          el('div', { className: 'dvl-actions' },
            s.liveActive ? el('button', {
              type: 'button',
              className: 'dvl-icon-btn' + (s.userMuted ? ' dvl-icon-btn-muted' : ''),
              title: s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон',
              'aria-label': s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон',
              onClick: rt.session.toggleUserMute,
            }, s.userMuted ? icons.IconMicOff(14) : icons.IconMic(14)) : null,
            (s.liveActive || s.phase === 'speaking' || s.drawerOpen) ? el('button', {
              type: 'button',
              className: 'dvl-icon-btn' + (s.speakerMuted ? ' dvl-icon-btn-muted' : ''),
              title: s.speakerMuted ? 'Включить звук ответа' : 'Заглушить звук ответа',
              'aria-label': s.speakerMuted ? 'Включить звук ответа' : 'Заглушить звук ответа',
              'aria-pressed': s.speakerMuted ? 'true' : 'false',
              onClick: rt.session.toggleSpeakerMute,
            }, s.speakerMuted ? icons.IconVolumeOff(14) : icons.IconVolume(14)) : null,
            (s.liveActive || s.phase === 'speaking' || s.drawerOpen) ? el('button', {
              type: 'button',
              ref: speedBtnRef,
              className: 'dvl-icon-btn dvl-speed-btn' + ((s.speedOpen || normalizeSpeechRate(s.speechRate) !== 1) ? ' dvl-icon-btn-active' : ''),
              title: 'Скорость речи: ' + formatSpeechRate(s.speechRate),
              'aria-label': 'Скорость речи ' + formatSpeechRate(s.speechRate),
              'aria-expanded': s.speedOpen ? 'true' : 'false',
              onClick: function () { rt.store.set({ speedOpen: !rt.store.get().speedOpen }); },
            }, icons.IconSpeed(14), icons.IconChevronUp(s.speedOpen, 10)) : null,
            el('button', {
              type: 'button',
              className: 'dvl-icon-btn' + (s.drawerOpen ? ' dvl-icon-btn-active' : ''),
              title: 'Настройки',
              'aria-label': 'Настройки',
              onClick: function () {
                var next = !rt.store.get().drawerOpen;
                rt.store.set({ drawerOpen: next, speedOpen: false });
                if (next) rt.session.refreshThreads();
              },
            }, icons.IconSettings(14)),
            s.liveActive ? el('span', { className: 'dvl-vsep', 'aria-hidden': 'true' }) : null,
            s.liveActive ? el('button', {
              type: 'button',
              className: 'dvl-end-pill',
              title: 'Завершить лайв-чат',
              'aria-label': 'Завершить лайв-чат',
              onClick: rt.session.stopLive,
            }, icons.IconClose(12), el('span', null, 'Завершить')) : el('button', {
              type: 'button',
              className: 'dvl-icon-btn',
              title: 'Скрыть панель',
              'aria-label': 'Скрыть панель',
              onClick: function () { rt.store.set({ drawerOpen: false, errorText: '' }); },
            }, icons.IconClose(14))
          )
        ),
        captionNode,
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
        drawerNode
      )
    );
  };
}

module.exports = { createLiveVoiceDock: createLiveVoiceDock };
