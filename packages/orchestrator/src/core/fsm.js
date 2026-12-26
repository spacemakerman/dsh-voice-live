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
  if (state.agentProgress && (!id || state.agentProgress.sessionId === id)) {
    state.agentProgress = null;
  }
  var paused = !!(state.pendingTurns && typeof state.pendingTurns.hasActivePause === 'function' && state.pendingTurns.hasActivePause());
  if (state.fsm && state.fsm.phase === 'thinking') {
    state.fsm.transition((!paused && (state.listening || state.liveMode)) ? 'listening' : (state.conn ? 'ready' : 'disconnected'), reason || 'thinking-done');
  }
}

module.exports = {
  Fsm: Fsm,
  releaseThinking: releaseThinking,
};
