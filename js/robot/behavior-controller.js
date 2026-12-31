/**
 * Robot Behavior Controller for Social Cortex.
 *
 * Synthesizes fast-loop Attention gaze angles, Turn Manager state, Personality
 * expression/idle styles, procedural Gestures, and real-time TTS mouth amplitude
 * into unified versioned `robot.pose` commands published on the LARC Event Bus.
 *
 * The exact same `robot.pose` stream drives:
 *   - `<robot-head>` virtual SVG/Three.js renderer
 *   - Physical Robot WebSocket Hardware Bridge
 *   - Session Recorder
 *   - Developer Studio visualizations
 */

import { createPoseCommand, clamp } from './articulation.js';
import { EXPRESSION_PRESETS, GestureSequencer } from './gestures.js';

export class RobotBehaviorController {
  /**
   * @param {Object} deps
   */
  constructor({ bus, clock, personality }) {
    this.bus = bus;
    this.clock = clock;
    this.personality = personality;

    this.gestures = new GestureSequencer();
    this.gaze = { head: { yaw: 0, pitch: 0, roll: 0 }, eyes: { yaw: 0, pitch: 0 } };
    this.mouthOpen = 0;
    this.expression = personality?.getProfile()?.defaultExpression || 'neutral';
    this.conversationState = 'IDLE';
    this.manualOverride = null; // Optional studio slider override

    this._nextBlinkAt = 2400;
    this._running = false;
    this._timerId = null;
    this._lastPublishedPose = null;

    this._unsubs = [
      this.bus.subscribe('attention.gaze.updated', (evt) => {
        if (evt.data.head) this.gaze.head = { ...evt.data.head };
        if (evt.data.eyes) this.gaze.eyes = { ...evt.data.eyes };
      }),
      this.bus.subscribe('robot.speech.amplitude', (evt) => {
        this.mouthOpen = evt.data.open ?? 0;
      }),
      this.bus.subscribe('conversation.state.changed', (evt) => {
        this.conversationState = evt.data.state;
        if (this.conversationState === 'THINKING') {
          this.expression = 'thinking';
        } else if (this.conversationState === 'LISTENING') {
          this.expression = 'curious';
        } else if (this.conversationState === 'OBSERVING' || this.conversationState === 'IDLE') {
          this.expression = this.personality?.getProfile()?.defaultExpression || 'neutral';
        }
      }),
      this.bus.subscribe('personality.changed', (evt) => {
        this.expression = evt.data.profile?.defaultExpression || 'neutral';
      }),
      this.bus.subscribe('robot.gesture', (evt) => {
        const g = evt.data.gesture;
        const intensity = this.personality?.getProfile()?.gestureIntensity ?? 0.7;
        if (g === 'express' && evt.data.expression) {
          this.expression = evt.data.expression;
        } else if (g) {
          this.gestures.trigger(g, this.clock.now(), intensity);
        }
      }),
      this.bus.subscribe('turn.cue.detected', (evt) => {
        if (evt.data.behavior === 'lean_forward' || evt.data.behavior === 'preparing_to_speak') {
          const intensity = this.personality?.getProfile()?.gestureIntensity ?? 0.7;
          this.gestures.trigger('acknowledge', this.clock.now(), intensity * 0.8);
        }
      }),
    ];
  }

  setExpression(name) {
    if (EXPRESSION_PRESETS[name]) {
      this.expression = name;
    }
  }

  triggerGesture(name) {
    const intensity = this.personality?.getProfile()?.gestureIntensity ?? 0.75;
    this.gestures.trigger(name, this.clock.now(), intensity);
  }

  /**
   * Apply manual articulation override from Studio controls (pass null to return to autonomous).
   */
  setManualOverride(posePartial) {
    this.manualOverride = posePartial;
    this.tick(this.clock.now());
  }

  start(intervalMs = 50) {
    if (this._running) return;
    this._running = true;
    const loop = () => {
      if (!this._running) return;
      this.tick(this.clock.now());
      this._timerId = setTimeout(loop, intervalMs);
    };
    loop();
  }

  stop() {
    this._running = false;
    if (this._timerId) clearTimeout(this._timerId);
    this._timerId = null;
  }

  tick(now = this.clock.now()) {
    const profile = this.personality?.getProfile() || { gestureIntensity: 0.7, idleBehavior: 'bored' };
    const preset = EXPRESSION_PRESETS[this.expression] || EXPRESSION_PRESETS.neutral;

    // Periodic natural blinking
    if (now >= this._nextBlinkAt) {
      this.gestures.trigger('blink', now, 1.0);
      const jitter = 2400 + Math.random() * 3400;
      this._nextBlinkAt = now + jitter;
    }

    const gDelta = this.gestures.sample(now);

    // Subtle idle breathing/sway modulated by personality idleBehavior
    const idleFreq = profile.idleBehavior === 'bouncy' ? 0.0024 : profile.idleBehavior === 'sleepy' ? 0.0008 : 0.0014;
    const idleAmp = profile.idleBehavior === 'bouncy' ? 0.045 : 0.022;
    const idlePitch = Math.sin(now * idleFreq) * idleAmp;
    const idleRoll = Math.cos(now * idleFreq * 0.7) * idleAmp * 0.8;

    const headYaw = clamp((this.gaze.head.yaw || 0) + (gDelta.headYawDelta || 0), -1, 1);
    const headPitch = clamp((this.gaze.head.pitch || 0) + (gDelta.headPitchDelta || 0) + idlePitch, -1, 1);
    const headRoll = clamp((preset.headRoll || 0) * (profile.gestureIntensity ?? 0.7) + idleRoll, -1, 1);

    const eyeYaw = clamp((this.gaze.eyes.yaw || 0) + (preset.eyeOffset?.yaw || 0), -1, 1);
    const eyePitch = clamp((this.gaze.eyes.pitch || 0) + (preset.eyeOffset?.pitch || 0), -1, 1);
    const blink = clamp(Math.max(preset.blinkFloor || 0, gDelta.blinkOverride || 0), 0, 1);

    const browLeft = clamp((preset.eyebrows?.left || 0) + (gDelta.browDelta || 0), -1, 1);
    const browRight = clamp((preset.eyebrows?.right || 0) + (gDelta.browDelta || 0), -1, 1);
    const mouthOpen = clamp(Math.max(this.mouthOpen, preset.mouth?.openBoost || 0), 0, 1);
    const mouthSmile = clamp(preset.mouth?.smile || 0, -1, 1);

    const base = {
      timestamp: now,
      durationMs: 75,
      head: { yaw: headYaw, pitch: headPitch, roll: headRoll },
      eyes: { yaw: eyeYaw, pitch: eyePitch, blink },
      eyebrows: { left: browLeft, right: browRight },
      mouth: { open: mouthOpen, smile: mouthSmile },
      expression: this.expression,
    };

    if (this.manualOverride) {
      if (this.manualOverride.head) Object.assign(base.head, this.manualOverride.head);
      if (this.manualOverride.eyes) Object.assign(base.eyes, this.manualOverride.eyes);
      if (this.manualOverride.eyebrows) Object.assign(base.eyebrows, this.manualOverride.eyebrows);
      if (this.manualOverride.mouth) Object.assign(base.mouth, this.manualOverride.mouth);
    }

    const pose = createPoseCommand(base);
    this._lastPublishedPose = pose;

    this.bus.publish('robot.pose', pose, {
      source: 'behavior-controller',
      startTime: now,
      epistemic: 'action',
      mirrorLarc: false, // High-rate 20Hz motor stream; Studio & Bridge subscribe directly
    });

    return pose;
  }

  getLastPose() {
    return this._lastPublishedPose;
  }

  destroy() {
    this.stop();
    for (const u of this._unsubs) u();
  }
}
