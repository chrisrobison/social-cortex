/**
 * Shared Embodiment-Independent Robot Control Protocol (v1).
 *
 * Coordinate & Range Conventions:
 * - head.yaw:       [-1.0, +1.0]  (-1 = robot's left,  0 = center, +1 = robot's right)
 * - head.pitch:     [-1.0, +1.0]  (-1 = look down,     0 = level,  +1 = look up)
 * - head.roll:      [-1.0, +1.0]  (-1 = tilt CCW,      0 = level,  +1 = tilt CW)
 * - eyes.yaw:       [-1.0, +1.0]  (-1 = left,          0 = center, +1 = right)
 * - eyes.pitch:     [-1.0, +1.0]  (-1 = down,          0 = level,  +1 = up)
 * - eyes.blink:     [ 0.0, +1.0]  ( 0 = open,                      +1 = fully closed)
 * - eyebrows.left:  [-1.0, +1.0]  (-1 = furrowed/down, 0 = neutral,+1 = raised)
 * - eyebrows.right: [-1.0, +1.0]  (-1 = furrowed/down, 0 = neutral,+1 = raised)
 * - mouth.open:     [ 0.0, +1.0]  ( 0 = closed,                    +1 = wide open)
 * - mouth.smile:    [-1.0, +1.0]  (-1 = frown,         0 = neutral,+1 = smile)
 */

export const ROBOT_PROTOCOL_VERSION = 1;

let poseSequence = 0;

export function resetPoseSequence() {
  poseSequence = 0;
}

export function clamp(val, min, max) {
  if (!Number.isFinite(val)) return 0;
  return Math.min(max, Math.max(min, val));
}

export function createNeutralPose(timestamp = 0) {
  return createPoseCommand({
    timestamp,
    durationMs: 300,
    head: { yaw: 0, pitch: 0, roll: 0 },
    eyes: { yaw: 0, pitch: 0, blink: 0 },
    eyebrows: { left: 0, right: 0 },
    mouth: { open: 0, smile: 0 },
    expression: 'neutral',
  });
}

/**
 * Create a validated, normalized v1 `robot.pose` protocol message.
 */
export function createPoseCommand({
  timestamp = 0,
  durationMs = 120,
  head = {},
  eyes = {},
  eyebrows = {},
  mouth = {},
  expression = 'neutral',
  sequence = null,
} = {}) {
  poseSequence = sequence !== null ? sequence : poseSequence + 1;

  return {
    version: ROBOT_PROTOCOL_VERSION,
    type: 'robot.pose',
    sequence: poseSequence,
    timestamp: Math.round(timestamp),
    durationMs: Math.max(16, Math.round(durationMs)),
    head: {
      yaw: Number(clamp(head.yaw ?? 0, -1, 1).toFixed(3)),
      pitch: Number(clamp(head.pitch ?? 0, -1, 1).toFixed(3)),
      roll: Number(clamp(head.roll ?? 0, -1, 1).toFixed(3)),
    },
    eyes: {
      yaw: Number(clamp(eyes.yaw ?? 0, -1, 1).toFixed(3)),
      pitch: Number(clamp(eyes.pitch ?? 0, -1, 1).toFixed(3)),
      blink: Number(clamp(eyes.blink ?? 0, 0, 1).toFixed(3)),
    },
    eyebrows: {
      left: Number(clamp(eyebrows.left ?? 0, -1, 1).toFixed(3)),
      right: Number(clamp(eyebrows.right ?? 0, -1, 1).toFixed(3)),
    },
    mouth: {
      open: Number(clamp(mouth.open ?? 0, 0, 1).toFixed(3)),
      smile: Number(clamp(mouth.smile ?? 0, -1, 1).toFixed(3)),
    },
    expression,
  };
}

/**
 * Validate an incoming robot.pose packet.
 */
export function validatePoseCommand(cmd) {
  if (!cmd || typeof cmd !== 'object') return false;
  if (cmd.version !== ROBOT_PROTOCOL_VERSION) return false;
  if (cmd.type !== 'robot.pose') return false;
  if (typeof cmd.sequence !== 'number' || typeof cmd.timestamp !== 'number') return false;
  return Boolean(cmd.head && cmd.eyes && cmd.eyebrows && cmd.mouth);
}
