/**
 * Physical Robot WebSocket Hardware Bridge for Social Cortex.
 *
 * Consumes the exact same `robot.pose` v1 protocol commands as the virtual
 * robot and streams them to an external animatronic robot controller over WebSockets.
 *
 * Production safety & hardware abstraction features:
 * - Capability negotiation (`robot.hello` / `robot.capabilities`): e.g. omits/ignores
 *   eyelid blink commands if the physical robot has `capabilities.eyelids === false`
 * - Servo calibration (min/neutral/max degrees, inversion)
 * - Motion limits & velocity/acceleration clamping (slew-rate limiter)
 * - Stale-command rejection (sequence & timestamp age check)
 * - Automatic safe neutral state command on disconnect or safety alert
 */

import { createNeutralPose, validatePoseCommand, clamp } from './articulation.js';

export const DEFAULT_SERVO_CALIBRATION = {
  headYaw: { minDeg: 40, neutralDeg: 90, maxDeg: 140, invert: false },
  headPitch: { minDeg: 60, neutralDeg: 90, maxDeg: 120, invert: false },
  headRoll: { minDeg: 70, neutralDeg: 90, maxDeg: 110, invert: false },
  eyeYaw: { minDeg: 55, neutralDeg: 90, maxDeg: 125, invert: false },
  eyePitch: { minDeg: 65, neutralDeg: 90, maxDeg: 115, invert: false },
  eyelids: { minDeg: 20, neutralDeg: 20, maxDeg: 110, invert: false },
  browLeft: { minDeg: 65, neutralDeg: 90, maxDeg: 115, invert: false },
  browRight: { minDeg: 65, neutralDeg: 90, maxDeg: 115, invert: true },
  mouth: { minDeg: 15, neutralDeg: 15, maxDeg: 75, invert: false },
};

export class PhysicalRobotBridge {
  /**
   * @param {import('../core/event-bus.js').CortexEventBus} bus
   * @param {import('../core/session-clock.js').SessionClock} clock
   * @param {Object} [options={}]
   */
  constructor(bus, clock, options = {}) {
    this.bus = bus;
    this.clock = clock;
    this.url = options.url || 'ws://localhost:8765';
    this.maxStaleMs = options.maxStaleMs ?? 450;
    this.maxVelocityPerSec = options.maxVelocityPerSec ?? 2.8; // normalized units/sec
    this.maxAccelPerSec2 = options.maxAccelPerSec2 ?? 14.0;
    this.calibration = { ...DEFAULT_SERVO_CALIBRATION, ...(options.calibration || {}) };

    // Negotiated hardware capabilities (defaults to full set until robot replies)
    this.capabilities = {
      headYaw: true,
      headPitch: true,
      headRoll: false,
      eyes: true,
      eyelids: true,
      eyebrows: true,
      mouth: true,
      ...(options.capabilities || {}),
    };

    this.connected = false;
    this.socket = null;
    this._lastSeq = 0;
    this._lastSentAt = 0;
    this._currentState = createNeutralPose(0);
    this._currentVelocity = { headYaw: 0, headPitch: 0, headRoll: 0, eyeYaw: 0, eyePitch: 0 };
    this._safetyLocked = false;
    this._stats = { sent: 0, rejectedStale: 0, capabilityFiltered: 0 };

    this._unsubs = [
      this.bus.subscribe('robot.pose', (evt) => this.handlePose(evt.data)),
      this.bus.subscribe('hardware.safety.alert', () => {
        this._safetyLocked = true;
        this.sendSafeNeutral('safety_alert');
      }),
    ];
  }

  /**
   * Connect to an external WebSocket physical robot controller.
   */
  connect(url = this.url) {
    this.url = url;
    if (this.socket) this.disconnect();

    return new Promise((resolve, reject) => {
      try {
        const ws = new WebSocket(this.url);
        this.socket = ws;

        ws.onopen = () => {
          this.connected = true;
          this._safetyLocked = false;
          // Request capability negotiation handshake
          ws.send(JSON.stringify({
            version: 1,
            type: 'controller.handshake',
            client: 'social-cortex',
            timestamp: this.clock.now(),
          }));
          this.bus.publish('hardware.bridge.connected', { url: this.url }, { source: 'hardware-bridge', retain: true });
          resolve(true);
        };

        ws.onmessage = (event) => this._onRobotMessage(event.data);

        ws.onerror = (err) => {
          this.bus.publish('hardware.bridge.error', { url: this.url, error: 'WebSocket connection failed' }, { source: 'hardware-bridge' });
          reject(err);
        };

        ws.onclose = () => {
          this.connected = false;
          this._currentState = createNeutralPose(this.clock.now());
          this.bus.publish('hardware.bridge.disconnected', {
            url: this.url,
            safeStateApplied: true,
          }, { source: 'hardware-bridge', retain: true });
        };
      } catch (err) {
        reject(err);
      }
    });
  }

  _onRobotMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'robot.capabilities' && msg.capabilities) {
      this.capabilities = { ...this.capabilities, ...msg.capabilities };
      if (msg.calibration) {
        this.calibration = { ...this.calibration, ...msg.calibration };
      }
      this.bus.publish('hardware.capabilities.negotiated', {
        capabilities: this.capabilities,
      }, { source: 'hardware-bridge', retain: true });
    } else if (msg.type === 'robot.telemetry') {
      this.bus.publish('hardware.telemetry', msg, { source: 'hardware-bridge' });
    }
  }

  /**
   * Filter, rate-limit, calibrate, and validate a `robot.pose` command.
   * Returns the processed actuator payload (and sends over WebSocket if connected).
   */
  handlePose(pose, now = this.clock.now()) {
    if (!validatePoseCommand(pose)) return null;
    if (this._safetyLocked) return null;

    // 1. Stale command rejection (sequence rollback or excessive latency)
    const ageMs = now - pose.timestamp;
    if (pose.sequence <= this._lastSeq || ageMs > this.maxStaleMs) {
      this._stats.rejectedStale += 1;
      return null;
    }
    this._lastSeq = pose.sequence;

    const dtSec = Math.max(0.016, Math.min(0.25, (now - (this._lastSentAt || now - 50)) / 1000));
    this._lastSentAt = now;

    // 2. Apply velocity & acceleration limiting (smooth physical servo motion)
    const limited = {
      ...pose,
      head: {
        yaw: this._limitAxis('headYaw', this._currentState.head.yaw, pose.head.yaw, dtSec),
        pitch: this._limitAxis('headPitch', this._currentState.head.pitch, pose.head.pitch, dtSec),
        roll: this.capabilities.headRoll
          ? this._limitAxis('headRoll', this._currentState.head.roll, pose.head.roll, dtSec)
          : 0,
      },
      eyes: {
        yaw: this.capabilities.eyes ? this._limitAxis('eyeYaw', this._currentState.eyes.yaw, pose.eyes.yaw, dtSec) : 0,
        pitch: this.capabilities.eyes ? this._limitAxis('eyePitch', this._currentState.eyes.pitch, pose.eyes.pitch, dtSec) : 0,
        blink: this.capabilities.eyelids ? clamp(pose.eyes.blink, 0, 1) : undefined,
      },
      eyebrows: this.capabilities.eyebrows ? { ...pose.eyebrows } : undefined,
      mouth: this.capabilities.mouth ? { ...pose.mouth } : undefined,
    };

    if (!this.capabilities.eyelids && pose.eyes.blink > 0) {
      this._stats.capabilityFiltered += 1;
    }

    this._currentState = {
      ...pose,
      head: limited.head,
      eyes: { yaw: limited.eyes.yaw, pitch: limited.eyes.pitch, blink: limited.eyes.blink ?? 0 },
    };

    // 3. Map normalized values to calibrated servo degrees
    const servos = this.mapToServoAngles(limited);
    const packet = {
      version: 1,
      type: 'robot.pose',
      sequence: pose.sequence,
      timestamp: pose.timestamp,
      durationMs: pose.durationMs,
      normalized: limited,
      servos,
    };

    if (this.connected && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(packet));
      this._stats.sent += 1;
    }

    return packet;
  }

  _limitAxis(key, current, target, dtSec) {
    const desiredVel = clamp((target - current) / dtSec, -this.maxVelocityPerSec, this.maxVelocityPerSec);
    const prevVel = this._currentVelocity[key] || 0;
    const maxDeltaVel = this.maxAccelPerSec2 * dtSec;
    const nextVel = prevVel + clamp(desiredVel - prevVel, -maxDeltaVel, maxDeltaVel);
    this._currentVelocity[key] = nextVel;
    return Number(clamp(current + nextVel * dtSec, -1, 1).toFixed(3));
  }

  /**
   * Convert normalized joint targets to calibrated physical servo angles (degrees).
   */
  mapToServoAngles(pose) {
    const servos = {};
    if (this.capabilities.headYaw) servos.headYaw = mapSigned(pose.head.yaw, this.calibration.headYaw);
    if (this.capabilities.headPitch) servos.headPitch = mapSigned(pose.head.pitch, this.calibration.headPitch);
    if (this.capabilities.headRoll) servos.headRoll = mapSigned(pose.head.roll, this.calibration.headRoll);
    if (this.capabilities.eyes) {
      servos.eyeYaw = mapSigned(pose.eyes.yaw, this.calibration.eyeYaw);
      servos.eyePitch = mapSigned(pose.eyes.pitch, this.calibration.eyePitch);
    }
    if (this.capabilities.eyelids && pose.eyes.blink !== undefined) {
      servos.eyelids = mapUnsigned(pose.eyes.blink, this.calibration.eyelids);
    }
    if (this.capabilities.eyebrows && pose.eyebrows) {
      servos.browLeft = mapSigned(pose.eyebrows.left, this.calibration.browLeft);
      servos.browRight = mapSigned(pose.eyebrows.right, this.calibration.browRight);
    }
    if (this.capabilities.mouth && pose.mouth) {
      servos.mouth = mapUnsigned(pose.mouth.open, this.calibration.mouth);
    }
    return servos;
  }

  /**
   * Move physical robot to safe neutral pose (used on disconnect or safety alert).
   */
  sendSafeNeutral(reason = 'disconnect') {
    const neutral = createNeutralPose(this.clock.now());
    const servos = this.mapToServoAngles(neutral);
    const packet = {
      version: 1,
      type: 'robot.safe_neutral',
      reason,
      timestamp: neutral.timestamp,
      normalized: neutral,
      servos,
    };
    if (this.connected && this.socket?.readyState === WebSocket.OPEN) {
      try { this.socket.send(JSON.stringify(packet)); } catch { /* ignore */ }
    }
    this._currentState = neutral;
    return packet;
  }

  disconnect() {
    if (this.connected) {
      this.sendSafeNeutral('client_disconnect');
    }
    if (this.socket) {
      try { this.socket.close(); } catch { /* ignore */ }
      this.socket = null;
    }
    this.connected = false;
  }

  getStatus() {
    return {
      connected: this.connected,
      url: this.url,
      capabilities: { ...this.capabilities },
      safetyLocked: this._safetyLocked,
      stats: { ...this._stats },
    };
  }

  destroy() {
    this.disconnect();
    for (const u of this._unsubs) u();
  }
}

function mapSigned(val, cal) {
  const v = clamp(cal.invert ? -val : val, -1, 1);
  const deg = v >= 0
    ? cal.neutralDeg + v * (cal.maxDeg - cal.neutralDeg)
    : cal.neutralDeg + v * (cal.neutralDeg - cal.minDeg);
  return Number(clamp(deg, cal.minDeg, cal.maxDeg).toFixed(1));
}

function mapUnsigned(val, cal) {
  const v = clamp(cal.invert ? 1 - val : val, 0, 1);
  const deg = cal.minDeg + v * (cal.maxDeg - cal.minDeg);
  return Number(clamp(deg, cal.minDeg, cal.maxDeg).toFixed(1));
}
