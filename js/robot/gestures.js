/**
 * Expressive Pose Library & Procedural Gesture Sequencer.
 * Modulates gesture amplitude with active personality `gestureIntensity`.
 */

export const EXPRESSION_PRESETS = {
  neutral: {
    eyebrows: { left: 0, right: 0 },
    mouth: { smile: 0.05 },
    headRoll: 0,
  },
  curious: {
    eyebrows: { left: 0.55, right: 0.25 },
    mouth: { smile: 0.12 },
    headRoll: 0.28,
  },
  skeptical: {
    eyebrows: { left: -0.45, right: 0.65 },
    mouth: { smile: -0.22 },
    headRoll: -0.14,
  },
  happy: {
    eyebrows: { left: 0.35, right: 0.35 },
    mouth: { smile: 0.78 },
    headRoll: 0.08,
  },
  surprised: {
    eyebrows: { left: 0.9, right: 0.9 },
    mouth: { smile: 0.0, openBoost: 0.25 },
    headRoll: 0,
  },
  smug: {
    eyebrows: { left: -0.2, right: 0.55 },
    mouth: { smile: 0.45 },
    headRoll: -0.18,
  },
  worried: {
    eyebrows: { left: 0.45, right: 0.45 },
    mouth: { smile: -0.45 },
    headRoll: 0.12,
  },
  sleepy: {
    eyebrows: { left: -0.35, right: -0.35 },
    mouth: { smile: -0.1 },
    headRoll: 0.22,
    blinkFloor: 0.38,
  },
  thinking: {
    eyebrows: { left: -0.25, right: 0.45 },
    mouth: { smile: -0.05 },
    headRoll: -0.22,
    eyeOffset: { yaw: 0.32, pitch: 0.26 },
  },
  grouchy: {
    eyebrows: { left: -0.55, right: 0.35 },
    mouth: { smile: -0.32 },
    headRoll: -0.08,
  },
};

export class GestureSequencer {
  constructor() {
    this._activeGesture = null; // { name, startedAt, durationMs, intensity, fn }
  }

  /**
   * Trigger a procedural overlay gesture (nod, shake, blink, acknowledge).
   */
  trigger(name, now, intensity = 0.75) {
    const scale = Math.min(1.2, Math.max(0.25, intensity));
    if (name === 'nod') {
      this._activeGesture = {
        name: 'nod',
        startedAt: now,
        durationMs: 780,
        evaluate: (t) => ({
          headPitchDelta: -Math.sin(t * Math.PI * 3) * 0.32 * scale,
        }),
      };
    } else if (name === 'shake' || name === 'shakeHead') {
      this._activeGesture = {
        name: 'shake',
        startedAt: now,
        durationMs: 820,
        evaluate: (t) => ({
          headYawDelta: Math.sin(t * Math.PI * 4) * 0.36 * scale,
        }),
      };
    } else if (name === 'blink') {
      this._activeGesture = {
        name: 'blink',
        startedAt: now,
        durationMs: 190,
        evaluate: (t) => ({
          blinkOverride: Math.sin(t * Math.PI),
        }),
      };
    } else if (name === 'acknowledge') {
      this._activeGesture = {
        name: 'acknowledge',
        startedAt: now,
        durationMs: 520,
        evaluate: (t) => ({
          headPitchDelta: -Math.sin(t * Math.PI) * 0.2 * scale,
          browDelta: Math.sin(t * Math.PI) * 0.35 * scale,
        }),
      };
    }
  }

  /**
   * Sample the current procedural gesture delta at time `now`.
   */
  sample(now) {
    if (!this._activeGesture) return {};
    const elapsed = now - this._activeGesture.startedAt;
    if (elapsed >= this._activeGesture.durationMs) {
      this._activeGesture = null;
      return {};
    }
    const t = Math.max(0, elapsed / this._activeGesture.durationMs);
    return this._activeGesture.evaluate(t);
  }
}
