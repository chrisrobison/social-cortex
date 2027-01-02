/**
 * Conversational Turn Management State Machine for Social Cortex.
 *
 * States:
 *   IDLE | OBSERVING | LISTENING | THINKING | SPEAKING | YIELDING | INTERRUPTED
 *
 * Responsibilities:
 * - Track who holds the conversational floor
 * - Distinguish short backchannels ("uh-huh", "yeah", "right") from true interruptions
 * - Yield gracefully when interrupted and remember interrupted thought for resumption
 * - Respond to `lean_forward` / `preparing_to_speak` first with nonverbal gaze/pause,
 *   never immediately cutting off an active speaker
 * - Queue newcomer acknowledgments until a natural conversational pause
 */

export const CONVERSATION_STATES = Object.freeze({
  IDLE: 'IDLE',
  OBSERVING: 'OBSERVING',
  LISTENING: 'LISTENING',
  THINKING: 'THINKING',
  SPEAKING: 'SPEAKING',
  YIELDING: 'YIELDING',
  INTERRUPTED: 'INTERRUPTED',
});

const BACKCHANNEL_REGEX = /^(uh[- ]?huh|mm[- ]?hmm|yeah|yep|right|okay|ok|sure|got it|true|interesting|mhm)\.?$/i;

export class TurnManager {
  /**
   * @param {import('../core/event-bus.js').CortexEventBus} bus
   * @param {import('../core/session-clock.js').SessionClock} clock
   * @param {import('../core/world-state.js').WorldState} worldState
   * @param {Object} [options={}]
   */
  constructor(bus, clock, worldState, options = {}) {
    this.bus = bus;
    this.clock = clock;
    this.worldState = worldState;

    this.state = CONVERSATION_STATES.IDLE;
    this.floorHolderId = null;
    this.autonomousEnabled = options.autonomousEnabled ?? true;
    this.interruptionMinMs = options.interruptionMinMs ?? 550;

    this.pendingNewcomers = []; // Queue of unnamed newcomers awaiting a natural pause
    this.interruptedThought = null;
    this._interruptStartedAt = null;
    this._lastHumanSpeechEnd = 0;

    this._unsubs = [];
    this._bindEvents();
  }

  _bindEvents() {
    this._unsubs.push(
      this.bus.subscribe('person.entered', (evt) => this._onPersonEntered(evt)),
      this.bus.subscribe('person.introduced', (evt) => {
        this.pendingNewcomers = this.pendingNewcomers.filter((id) => id !== evt.participantId);
      }),
      this.bus.subscribe('person.speaking.started', (evt) => this._onSpeakingStarted(evt)),
      this.bus.subscribe('person.speaking.ended', (evt) => this._onSpeakingEnded(evt)),
      this.bus.subscribe('behavior.detected', (evt) => this._onBehavior(evt)),
      this.bus.subscribe('robot.speech.started', (evt) => this._onRobotSpeechStarted(evt)),
      this.bus.subscribe('robot.speech.ended', (evt) => this._onRobotSpeechEnded(evt)),
    );
  }

  setAutonomous(enabled) {
    this.autonomousEnabled = Boolean(enabled);
  }

  transition(nextState, reason = '', meta = {}) {
    if (this.state === nextState && !meta.force) return;
    const prevState = this.state;
    this.state = nextState;
    this.bus.publish('conversation.state.changed', {
      state: nextState,
      previousState: prevState,
      floorHolderId: this.floorHolderId,
      reason,
      ...meta,
    }, {
      source: 'turn-manager',
      retain: true,
      epistemic: 'derived',
    });
  }

  _onPersonEntered(evt) {
    const presentCount = this.worldState.getParticipants({ presentOnly: true }).length;
    if (this.state === CONVERSATION_STATES.IDLE) {
      this.transition(CONVERSATION_STATES.OBSERVING, 'participant_present');
    }
    // Queue newcomer acknowledgment when someone joins an ongoing room (or unnamed newcomer)
    const p = this.worldState.participants.get(evt.participantId);
    if (!p?.name && presentCount >= 2 && !this.pendingNewcomers.includes(evt.participantId)) {
      this.pendingNewcomers.push(evt.participantId);
      this.bus.publish('turn.newcomer.queued', {
        participantId: evt.participantId,
      }, { source: 'turn-manager', participantId: evt.participantId });
    }
  }

  _onSpeakingStarted(evt) {
    const speakerId = evt.participantId;
    if (this.state === CONVERSATION_STATES.SPEAKING) {
      // Someone turned away is talking to a neighbour, not interrupting
      const yaw = this.worldState.participants.get(speakerId)?.headPose?.yaw ?? 0;
      if (Math.abs(yaw) > 28) return;
      // Potential interruption — wait briefly before yielding to filter out brief backchannels
      this._interruptStartedAt = evt.startTime;
      this.transition(CONVERSATION_STATES.INTERRUPTED, 'speech_during_robot_turn', {
        interrupterId: speakerId,
      });
      this.bus.publish('turn.interruption.detected', {
        interrupterId: speakerId,
      }, { source: 'turn-manager', participantId: speakerId, startTime: evt.startTime });
      return;
    }

    this.floorHolderId = speakerId;
    this.transition(CONVERSATION_STATES.LISTENING, 'human_speaking', { speakerId });
  }

  _onSpeakingEnded(evt) {
    this._lastHumanSpeechEnd = evt.startTime;
    if (this.floorHolderId === evt.participantId) {
      this.floorHolderId = null;
    }
    if (this.state === CONVERSATION_STATES.LISTENING || this.state === CONVERSATION_STATES.INTERRUPTED) {
      this.transition(CONVERSATION_STATES.OBSERVING, 'human_finished_speaking');
    }
  }

  _onBehavior(evt) {
    const b = evt.data.behavior;
    // Nonverbal turn-request cue: prompt gaze shift / brief yield rather than verbal interruption
    if (b === 'preparing_to_speak' || b === 'lean_forward' || b === 'hand_raise') {
      this.bus.publish('turn.cue.detected', {
        participantId: evt.participantId,
        behavior: b,
        recommendedAction: this.state === CONVERSATION_STATES.SPEAKING ? 'brief_pause_and_gaze' : 'shift_gaze_nonverbal_ack',
      }, { source: 'turn-manager', participantId: evt.participantId, startTime: evt.startTime });

      if (this.state === CONVERSATION_STATES.SPEAKING && b === 'hand_raise') {
        this.transition(CONVERSATION_STATES.YIELDING, 'participant_raised_hand', {
          participantId: evt.participantId,
        });
      }
    }
  }

  _onRobotSpeechStarted(evt) {
    this.floorHolderId = 'robot';
    this.transition(CONVERSATION_STATES.SPEAKING, 'robot_speaking', {
      text: evt.data.text,
    });
  }

  _onRobotSpeechEnded(evt) {
    if (this.floorHolderId === 'robot') this.floorHolderId = null;
    if (evt.data.interrupted && evt.data.remainingText) {
      this.interruptedThought = {
        text: evt.data.remainingText,
        originalText: evt.data.text,
        savedAt: evt.startTime,
      };
      this.transition(CONVERSATION_STATES.YIELDING, 'yielded_to_interrupter');
    } else if (this.state === CONVERSATION_STATES.SPEAKING || this.state === CONVERSATION_STATES.YIELDING) {
      const hasPeople = this.worldState.getParticipants({ presentOnly: true }).length > 0;
      this.transition(hasPeople ? CONVERSATION_STATES.OBSERVING : CONVERSATION_STATES.IDLE, 'robot_finished_speaking');
    }
  }

  /**
   * Decide whether a transcript is merely a conversational backchannel ("yeah", "uh-huh")
   * vs a substantive turn requiring a response.
   */
  isBackchannel(text) {
    return BACKCHANNEL_REGEX.test((text || '').trim());
  }

  /**
   * Check whether it is currently a natural pause to take the floor (e.g., to greet a newcomer).
   */
  canInitiateNow() {
    if (!this.autonomousEnabled) return false;
    if (this.floorHolderId && this.floorHolderId !== 'robot') return false;
    return this.state === CONVERSATION_STATES.OBSERVING || this.state === CONVERSATION_STATES.IDLE;
  }

  /**
   * Pop next unnamed newcomer waiting for a greeting.
   */
  popPendingNewcomer() {
    while (this.pendingNewcomers.length > 0) {
      const id = this.pendingNewcomers.shift();
      const p = this.worldState.participants.get(id);
      if (p && p.present && !p.name) return id;
    }
    return null;
  }

  consumeInterruptedThought() {
    const thought = this.interruptedThought;
    this.interruptedThought = null;
    return thought;
  }

  reset() {
    this.state = CONVERSATION_STATES.IDLE;
    this.floorHolderId = null;
    this.pendingNewcomers = [];
    this.interruptedThought = null;
  }

  destroy() {
    for (const u of this._unsubs) u();
  }
}
