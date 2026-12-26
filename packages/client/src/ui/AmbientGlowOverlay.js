'use strict';

var { phaseKeyOf, phaseLabelOf, normalizeGlowStyle } = require('../store.js');
var { formatDuration, formatPendingStatus } = require('../utils/format.js');

function createOverlayComponents(el, icons, rt) {
  function AmbientGlowOverlay() {
    var s = rt.useStore();
    var isOrigin = !s.liveActive || !s.callSessionId || !s.activeSessionId || s.activeSessionId === s.callSessionId;
    var active = isOrigin && (s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.phase === 'thinking');
    if (!active) return null;
    var glowMode = normalizeGlowStyle(s.glowStyle);
    if (glowMode === 'off') return null;
    var showGrid = glowMode === 'grid' || glowMode === 'hybrid';
    var showBeams = glowMode === 'aurora' || glowMode === 'hybrid';
    var pk = s.errorText ? 'error' : (s.userMuted && s.phase !== 'speaking' ? 'muted' : phaseKeyOf(s));
    return el('div', {
      className: 'dvl-global-ambient',
      ref: function (n) { rt.glow.refs.ambient = n; },
      'data-dvl-phase': pk,
      'data-dvl-glow-mode': glowMode,
      'aria-hidden': 'true',
    },
      showBeams ? el('div', { className: 'dvl-global-beam' }) : null,
      showBeams ? el('div', { className: 'dvl-global-beam-2' }) : null,
      showGrid ? el('canvas', {
        ref: function (node) { rt.glow.refs.dotsCanvas = node; },
        className: 'dvl-dots-canvas',
        'aria-hidden': 'true',
      }) : null
    );
  }

  function FallbackPill() {
    var s = rt.useStore();
    if (s.dockCount > 0) return null;
    if (!s.liveActive && !s.errorText) return null;
    var pk = phaseKeyOf(s);
    if (s.liveActive) {
      var statusTip = 'Вернуться в чат звонка · ' + phaseLabelOf(s) + ' · ' + formatDuration(s.callElapsedSec);
      var composeOpen = s.quickComposeOpen === true;
      var draft = typeof s.quickComposeText === 'string' ? s.quickComposeText : '';
      var canSend = draft.trim().length > 0 && !s.quickComposeSending;
      var pending = s.pendingTurn && typeof s.pendingTurn === 'object' ? s.pendingTurn : null;
      var pendingReconnecting = !!(pending && pending.status === 'reconnecting');
      var orbCooldown = pending && !pendingReconnecting && s.phase !== 'speaking' && s.phase !== 'thinking';
      return el('div', { className: 'dvl-float-shell', 'data-dvl-phase': pk },
        pending ? (pendingReconnecting
          ? el('div', { className: 'dvl-pending-bar dvl-pending-float dvl-pending-reconnecting', role: 'status', 'aria-live': 'polite' },
              el('div', { className: 'dvl-pending-row' },
                el('span', { className: 'dvl-reconnect-spinner', 'aria-hidden': 'true' }),
                el('span', { className: 'dvl-pending-text' }, formatPendingStatus(pending)),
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
          : el('div', { className: 'dvl-pending-bar dvl-pending-float', role: 'status', 'aria-live': 'polite' },
              el('div', { className: 'dvl-pending-row' },
                el('span', { className: 'dvl-pending-dot' + (pending.status === 'exhausted' ? ' dvl-pending-dot-paused' : ''), 'aria-hidden': 'true' }),
                el('span', {
                  className: 'dvl-pending-text',
                  title: pending.lastError || undefined,
                }, formatPendingStatus(pending)),
                el('button', {
                  type: 'button',
                  className: 'dvl-icon-btn dvl-icon-btn-sm',
                  title: 'Отменить сохранённое сообщение',
                  'aria-label': 'Отменить сохранённое сообщение',
                  onClick: rt.session.dismissPendingTurn,
                }, icons.IconClose(12))
              ),
              el('div', { className: 'dvl-pending-hint' },
                pending.status === 'exhausted'
                  ? 'Голосовые команды приостановлены. Смените модель в чате или заберите текст.'
                  : 'Голосовые команды приостановлены — жду ответа или смены модели.'
              ),
              el('div', { className: 'dvl-pending-actions' },
                pending.status !== 'retrying' ? el('button', {
                  type: 'button',
                  className: 'dvl-text-btn',
                  onClick: rt.session.retryPendingTurn,
                }, 'Повторить сейчас') : null,
                pending.text ? el('button', {
                  type: 'button',
                  className: 'dvl-text-btn',
                  onClick: rt.session.takePendingToCompose,
                }, 'В поле ввода') : null,
                el('button', {
                  type: 'button',
                  className: 'dvl-text-btn',
                  onClick: rt.session.returnToCallSession,
                }, 'Открыть чат')
              )
            )
        ) : null,
        composeOpen ? el('div', { className: 'dvl-quick-compose', role: 'dialog', 'aria-label': 'Быстрое текстовое сообщение' },
          el('div', { className: 'dvl-quick-compose-bar' },
            el('input', {
              type: 'text',
              className: 'dvl-quick-compose-input',
              placeholder: 'Напишите сообщение в этот чат',
              'aria-label': 'Сообщение в активный голосовой чат',
              autoFocus: true,
              value: draft,
              disabled: !!s.quickComposeSending,
              onChange: function (e) { rt.session.setQuickComposeText(e && e.target ? e.target.value : ''); },
              onKeyDown: function (e) {
                if (!e) return;
                if (e.key === 'Escape') {
                  if (typeof e.preventDefault === 'function') e.preventDefault();
                  rt.session.closeQuickCompose();
                } else if (e.key === 'Enter' && !e.shiftKey) {
                  if (typeof e.preventDefault === 'function') e.preventDefault();
                  if (canSend) rt.session.sendQuickCompose();
                }
              },
            }),
            el('button', {
              type: 'button',
              className: 'dvl-quick-compose-send' + (canSend ? ' dvl-quick-compose-send-ready' : ''),
              title: 'Отправить сообщение',
              'aria-label': 'Отправить сообщение',
              disabled: !canSend,
              onClick: function () { if (canSend) rt.session.sendQuickCompose(); },
            }, s.quickComposeSending ? icons.IconSpinner(14) : icons.IconSendUp(15))
          ),
          s.quickComposeError ? el('div', { className: 'dvl-quick-compose-error', role: 'alert' }, s.quickComposeError) : null
        ) : null,
        el('div', { className: 'dvl-float-row' },
          el('span', { className: 'dvl-onboard-anchor' },
            el('button', {
              type: 'button',
              className: 'dvl-capsule-compose-btn' + (composeOpen ? ' dvl-capsule-compose-active' : '') + (!composeOpen && !(s.seenHints && s.seenHints.compose) ? ' dvl-onboard-glow' : ''),
              title: composeOpen ? 'Скрыть поле ввода' : 'Написать сообщение текстом',
              'aria-label': composeOpen ? 'Скрыть поле ввода' : 'Написать сообщение текстом',
              'aria-expanded': composeOpen ? 'true' : 'false',
              onClick: function () {
                if (typeof rt.markHintSeen === 'function') rt.markHintSeen('compose');
                rt.session.toggleQuickCompose();
              },
            }, icons.IconPencil(15)),
            (!composeOpen && !(s.seenHints && s.seenHints.compose)) ? el('span', {
              className: 'dvl-onboard-tip',
              role: 'note',
              onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); if (typeof rt.markHintSeen === 'function') rt.markHintSeen('compose'); },
            }, el('span', { className: 'dvl-onboard-tip-dot', 'aria-hidden': 'true' }), 'Написать текстом') : null
          ),
          el('div', { className: 'dvl-float-capsule', 'data-dvl-phase': pk, role: 'region', 'aria-label': 'Активный голосовой вызов' },
            el('button', {
              type: 'button',
              className: 'dvl-capsule-orb-btn dvl-capsule-orb-' + pk + (orbCooldown ? ' dvl-capsule-orb-cooldown' : ''),
              title: statusTip,
              'aria-label': statusTip,
              onClick: rt.session.returnToCallSession,
            }, (s.phase === 'connecting' || pendingReconnecting) ? icons.IconSpinner(16) : icons.IconWave(16)),
            el('button', {
              type: 'button',
              className: 'dvl-capsule-mic-btn' + ((s.userMuted || !!pending) ? ' dvl-capsule-mic-muted' : ''),
              disabled: !!pending,
              title: pending ? 'Голосовой ввод приостановлен до ответа или смены модели' : (s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон'),
              'aria-label': pending ? 'Голосовой ввод приостановлен' : (s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон'),
              'aria-pressed': (s.userMuted || !!pending) ? 'true' : 'false',
              onClick: rt.session.toggleUserMute,
            }, (s.userMuted || !!pending) ? icons.IconMicOff(15) : icons.IconMic(15)),
            el('button', {
              type: 'button',
              className: 'dvl-capsule-end-btn',
              title: 'Завершить диалог',
              'aria-label': 'Завершить диалог',
              onClick: rt.session.stopLive,
            }, icons.IconClose(15))
          )
        )
      );
    }
    return el('div', { className: 'dvl-float-pill', 'data-dvl-phase': pk },
      el('span', { className: 'dvl-orb dvl-orb-' + pk }),
      el('span', { className: 'dvl-float-label' }, s.errorText),
      el('button', {
        type: 'button',
        className: 'dvl-icon-btn',
        title: 'Закрыть',
        onClick: rt.session.dismissError,
      }, icons.IconClose(12))
    );
  }

  return {
    AmbientGlowOverlay: AmbientGlowOverlay,
    FallbackPill: FallbackPill,
  };
}

module.exports = { createOverlayComponents: createOverlayComponents };
