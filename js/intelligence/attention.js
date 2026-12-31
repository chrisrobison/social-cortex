/**
 * Autonomous Fast-Loop Attention Controller for Social Cortex.
 *
 * Runs continuously (~15 Hz) WITHOUT waiting for LLM inference.
 * Computes multi-factor attention priority scores per participant (speaking,
 * addressing robot, recent arrival novelty, motion/gestures, explicit focus,
 * conversation context), applies decay, hysteresis, and minimum fixation
 * durations, and generates natural two-stage eye-then-head gaze kinematics:
 *   1. Rapid eye saccade toward target
 *   2. Slower head pan/tilt follows ~90ms later
 *   3. Eyes smoothly recenter (vestibulo-ocular reflex) as head aligns
 *   4. Continuous target tracking + subtle idle microsaccades & occasional blinks
 */

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

export class AttentionController {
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

    // Camera FOV calibration for mapping normalized image coords to yaw/pitch
    this.fovHorizontalDeg = options.fovHorizontalDeg ?? 62;
    this.fovVerticalDeg = options.fovVerticalDeg ?? 46;
    this.mirrorX = options.mirrorX ?? true; // Mirror webcam so robot looks toward physical side

    this.mode = 'group-conversation'; // 'group-conversation' | 'exclusive-conversation' | 'scan' | 'follow-speaker'
    this.forcedTargetId = null;
    this.currentTargetId = null;
    this.previousTargetId = null;
    this._targetLockedAt = 0;
    this.minFixationMs = options.minFixationMs ?? 900;
    this.hysteresisMargin = options.hysteresisMargin ?? 0.16;

    // Dynamic salience impulses (arrivals, gestures, motion) with exponential decay
    this._impulses = new Map(); // participantId -> [{ weight, createdAt, halfLifeMs, reason }]

    // Two-stage eye-then-head kinematic state (normalized [-1, 1])
    this.desiredAngle = { yaw: 0, pitch: 0 };
    this.headState = { yaw: 0, pitch: 0, roll: 0 };
    this.eyeState = { yaw: 0, pitch: 0 };
    this._saccadeStartedAt = 0;
    this.headLagMs = options.headLagMs ?? 110;
    this._scanPhase = 0;
    this._idleNoisePhase = 0;
    this._running = false;
    this._timerId = null;
    this._lastTickMs = 0;

    this._unsubs = [];
    this._bindEvents();
  }

  _bindEvents() {
    this._unsubs.push(
      this.bus.subscribe('person.entered', (evt) => {
        this._addImpulse(evt.participantId, 0.85, 5500, 'newcomer_arrival', evt.startTime);
      }),
      this.bus.subscribe('person.reappeared', (evt) => {
        this._addImpulse(evt.participantId, 0.45, 3000, 'reappeared', evt.startTime);
      }),
      this.bus.subscribe('person.speaking.started', (evt) => {
        this._addImpulse(evt.participantId, 0.9, 4000, 'speaking', evt.startTime);
      }),
      this.bus.subscribe('behavior.detected', (evt) => {
        const b = evt.data.behavior;
        if (b === 'hand_raise') this._addImpulse(evt.participantId, 0.85, 5000, 'hand_raise', evt.startTime);
        else if (b === 'preparing_to_speak') this._addImpulse(evt.participantId, 0.6, 3200, 'preparing_to_speak', evt.startTime);
        else if (b === 'lean_forward') this._addImpulse(evt.participantId, 0.42, 3000, 'lean_forward', evt.startTime);
        else if (b === 'head_shake' || b === 'nod') this._addImpulse(evt.participantId, 0.3, 2200, b, evt.startTime);
      }),
    );
  }

  _addImpulse(participantId, weight, halfLifeMs, reason, now = this.clock.now()) {
    if (!participantId) return;
    if (!this._impulses.has(participantId)) this._impulses.set(participantId, []);
    const list = this._impulses.get(participantId);
    list.push({ weight, createdAt: now, halfLifeMs, reason });
    if (list.length > 10) list.shift();
  }

  /**
   * Public Attention API matching specification.
   */
  focus(participantId, { lock = true } = {}) {
    this.forcedTargetId = lock ? participantId : null;
    this._switchTarget(participantId, 'explicit_focus');
  }

  followActiveSpeaker() {
    this.forcedTargetId = null;
    this.mode = 'follow-speaker';
  }

  scanRoom() {
    this.forcedTargetId = null;
    this.mode = 'scan';
    this.currentTargetId = null;
  }

  setMode(mode) {
    this.mode = mode;
    if (mode !== 'exclusive-conversation') {
      this.forcedTargetId = null;
    }
    this.bus.publish('attention.target.changed', {
      targetId: this.currentTargetId,
      mode: this.mode,
    }, { source: 'attention-controller' });
  }

  returnToPreviousTarget() {
    if (this.previousTargetId) {
      this.forcedTargetId = null;
      this._switchTarget(this.previousTargetId, 'return_to_previous');
    }
  }

  /**
   * Start autonomous fast-loop ticking (~16 Hz).
   */
  start(intervalMs = 60) {
    if (this._running) return;
    this._running = true;
    this._lastTickMs = this.clock.now();
    const run = () => {
      if (!this._running) return;
      this.tick(this.clock.now());
      this._timerId = setTimeout(run, intervalMs);
    };
    run();
  }

  stop() {
    this._running = false;
    if (this._timerId) clearTimeout(this._timerId);
    this._timerId = null;
  }

  /**
   * Single deterministic update step (called by fast loop or unit tests).
   */
  tick(now = this.clock.now()) {
    const dtMs = Math.max(16, Math.min(250, now - this._lastTickMs));
    this._lastTickMs = now;
    const dtSec = dtMs / 1000;

    const present = this.worldState.getParticipants({ presentOnly: true });

    // 1. Score every present participant
    const scores = new Map();
    for (const p of present) {
      const score = this._computePriority(p, now);
      scores.set(p.id, score);
      if (Math.abs(score - (p.attentionPriority || 0)) > 0.04) {
        this.bus.publish('person.attention.updated', {
          id: p.id,
          attentionPriority: Number(score.toFixed(3)),
        }, { source: 'attention-controller', participantId: p.id, startTime: now, dedupeKey: `attn-${p.id}` });
      }
    }

    // 2. Select attention target with hysteresis and minimum fixation duration
    let nextTarget = this.currentTargetId;
    if (this.forcedTargetId && present.some((p) => p.id === this.forcedTargetId)) {
      nextTarget = this.forcedTargetId;
    } else if (this.mode === 'scan' || present.length === 0) {
      nextTarget = null;
    } else {
      let bestId = null;
      let bestScore = -1;
      for (const [id, sc] of scores.entries()) {
        if (sc > bestScore) {
          bestScore = sc;
          bestId = id;
        }
      }

      const currentStillPresent = this.currentTargetId && scores.has(this.currentTargetId);
      const currentScore = currentStillPresent ? scores.get(this.currentTargetId) : -1;
      const fixationElapsed = now - this._targetLockedAt;

      if (!currentStillPresent) {
        nextTarget = bestId;
      } else if (
        bestId &&
        bestId !== this.currentTargetId &&
        fixationElapsed >= this.minFixationMs &&
        bestScore > currentScore + this.hysteresisMargin
      ) {
        nextTarget = bestId;
      }
    }

    if (nextTarget !== this.currentTargetId) {
      this._switchTarget(nextTarget, 'salience_shift', now);
    }

    // 3. Convert target screen position into calibrated target yaw/pitch
    const targetParticipant = present.find((p) => p.id === this.currentTargetId);
    if (targetParticipant) {
      const { yaw, pitch } = this.positionToGazeAngles(targetParticipant.position);
      this.desiredAngle = { yaw, pitch };
    } else {
      // Gentle room scanning when nobody is present or in scan mode
      this._scanPhase += dtSec * 0.45;
      this.desiredAngle = {
        yaw: Math.sin(this._scanPhase) * 0.42,
        pitch: Math.cos(this._scanPhase * 0.7) * 0.08,
      };
    }

    // 4. Natural eye-then-head coordinated gaze kinematics
    // Subtle idle eye microsaccades
    this._idleNoisePhase += dtSec * 1.3;
    const microYaw = Math.sin(this._idleNoisePhase * 1.7) * 0.025;
    const microPitch = Math.cos(this._idleNoisePhase * 1.1) * 0.018;

    const totalErrYaw = clamp(this.desiredAngle.yaw + microYaw - this.headState.yaw, -1, 1);
    const totalErrPitch = clamp(this.desiredAngle.pitch + microPitch - this.headState.pitch, -1, 1);

    // Stage 1: Eyes saccade rapidly toward the angular offset relative to current head pose
    const eyeSpeed = 1 - Math.exp(-16 * dtSec);
    this.eyeState.yaw += (clamp(totalErrYaw * 1.35, -1, 1) - this.eyeState.yaw) * eyeSpeed;
    this.eyeState.pitch += (clamp(totalErrPitch * 1.35, -1, 1) - this.eyeState.pitch) * eyeSpeed;

    // Stage 2 & 3: Head follows after brief physiological lag (~110ms), smoothly recentering eyes
    const sinceSaccade = now - this._saccadeStartedAt;
    if (sinceSaccade >= this.headLagMs || Math.abs(totalErrYaw) < 0.12) {
      const headSpeed = 1 - Math.exp(-4.2 * dtSec);
      this.headState.yaw += (this.desiredAngle.yaw - this.headState.yaw) * headSpeed;
      this.headState.pitch += (this.desiredAngle.pitch - this.headState.pitch) * headSpeed;
    }

    const gazeOutput = {
      targetId: this.currentTargetId,
      mode: this.mode,
      desired: { ...this.desiredAngle },
      head: {
        yaw: Number(clamp(this.headState.yaw, -1, 1).toFixed(3)),
        pitch: Number(clamp(this.headState.pitch, -1, 1).toFixed(3)),
        roll: Number(clamp(this.headState.roll, -1, 1).toFixed(3)),
      },
      eyes: {
        yaw: Number(clamp(this.eyeState.yaw, -1, 1).toFixed(3)),
        pitch: Number(clamp(this.eyeState.pitch, -1, 1).toFixed(3)),
      },
    };

    this.bus.publish('attention.gaze.updated', gazeOutput, {
      source: 'attention-controller',
      participantId: this.currentTargetId,
      startTime: now,
      epistemic: 'action',
    });

    return gazeOutput;
  }

  _computePriority(participant, now) {
    let score = 0.15;

    // Active speaking weight
    if (participant.isSpeaking || this.worldState.activeSpeakerId === participant.id) {
      score += 0.65;
    } else if (participant.speakingProbability > 0.3) {
      score += participant.speakingProbability * 0.4;
    }

    // Addressing robot (looking toward camera)
    if (participant.gaze?.lookingAtCamera) {
      score += 0.22;
    }

    // Recent arrival novelty boost (strong first 4s)
    const ageMs = now - (participant.firstSeen || 0);
    if (ageMs < 4500 && this.worldState.getParticipants({ presentOnly: true }).length > 1) {
      score += 0.55 * (1 - ageMs / 4500);
    }

    // Decaying behavioral/event impulses
    const impulses = this._impulses.get(participant.id) || [];
    const alive = [];
    for (const imp of impulses) {
      const dt = Math.max(0, now - imp.createdAt);
      const decayed = imp.weight * Math.pow(0.5, dt / imp.halfLifeMs);
      if (decayed > 0.03) {
        score += decayed;
        alive.push(imp);
      }
    }
    this._impulses.set(participant.id, alive);

    // Exclusive conversation dampens non-focused participants
    if (this.mode === 'exclusive-conversation' && this.currentTargetId && participant.id !== this.currentTargetId) {
      score *= 0.35;
    }

    return clamp(score, 0, 2.0);
  }

  _switchTarget(nextTargetId, reason, now = this.clock.now()) {
    if (this.currentTargetId && this.currentTargetId !== nextTargetId) {
      this.previousTargetId = this.currentTargetId;
    }
    this.currentTargetId = nextTargetId;
    this._targetLockedAt = now;
    this._saccadeStartedAt = now;

    this.bus.publish('attention.target.changed', {
      targetId: nextTargetId,
      previousTargetId: this.previousTargetId,
      reason,
      mode: this.mode,
    }, {
      source: 'attention-controller',
      participantId: nextTargetId,
      startTime: now,
      retain: true,
      epistemic: 'action',
    });
  }

  /**
   * Convert normalized camera coordinates [0..1] into calibrated normalized head/eye angles [-1..1].
   */
  positionToGazeAngles(pos) {
    const x = clamp(pos?.x ?? 0.5, 0, 1);
    const y = clamp(pos?.y ?? 0.5, 0, 1);
    // Horizontal offset from center (-0.5..+0.5) scaled by calibrated FOV
    const rawDx = (x - 0.5) * 2; // -1 left, +1 right
    const rawDy = (0.5 - y) * 2; // +1 up, -1 down
    const fovScaleX = this.fovHorizontalDeg / 65;
    const fovScaleY = this.fovVerticalDeg / 50;
    const yaw = clamp((this.mirrorX ? rawDx : -rawDx) * fovScaleX, -0.95, 0.95);
    const pitch = clamp(rawDy * fovScaleY * 0.75, -0.75, 0.75);
    return { yaw: Number(yaw.toFixed(3)), pitch: Number(pitch.toFixed(3)) };
  }

  reset() {
    this.forcedTargetId = null;
    this.currentTargetId = null;
    this.previousTargetId = null;
    this._impulses.clear();
    this.desiredAngle = { yaw: 0, pitch: 0 };
    this.headState = { yaw: 0, pitch: 0, roll: 0 };
    this.eyeState = { yaw: 0, pitch: 0 };
  }

  destroy() {
    this.stop();
    for (const u of this._unsubs) u();
  }
}
