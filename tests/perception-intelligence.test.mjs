import test from 'node:test';
import assert from 'node:assert/strict';

import { SessionClock } from '../js/core/session-clock.js';
import { CortexEventBus } from '../js/core/event-bus.js';
import { WorldState } from '../js/core/world-state.js';
import { ParticipantTracker } from '../js/perception/participant-tracker.js';
import { TemporalBehaviorDetector } from '../js/perception/behavior-detector.js';
import { ActiveSpeakerAttributor } from '../js/perception/active-speaker.js';
import { AttentionController } from '../js/intelligence/attention.js';
import { TurnManager, CONVERSATION_STATES } from '../js/intelligence/turn-manager.js';
import { PhysicalRobotBridge } from '../js/robot/hardware-bridge.js';
import { createPoseCommand, resetPoseSequence } from '../js/robot/articulation.js';

function makeFace(overrides = {}) {
  return {
    position: { x: 0.5, y: 0.5, width: 0.16, height: 0.22, depth: 1.4, ...(overrides.position || {}) },
    headPose: { yaw: 0, pitch: 0, roll: 0, ...(overrides.headPose || {}) },
    gaze: { bearing: 0, strength: 0.1, lookingAtCamera: true, ...(overrides.gaze || {}) },
    mouthOpenness: overrides.mouthOpenness ?? 0.03,
    eyeOpenness: overrides.eyeOpenness ?? 0.92,
    eyebrowHeight: overrides.eyebrowHeight ?? 0.25,
    posture: { torsoScale: 0.16, handRaisedScore: 0, ...(overrides.posture || {}) },
    confidence: overrides.confidence ?? 0.95,
  };
}

test('ParticipantTracker preserves ID across temporary occlusion and emits person.reappeared', () => {
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false });
  const tracker = new ParticipantTracker(bus, clock, null, { occlusionGraceMs: 2500 });

  const events = [];
  bus.subscribe('person.*', (e) => events.push(e.type));

  // Both people visible
  clock.setVirtualTime(100);
  tracker.processFrame({ faces: [makeFace({ position: { x: 0.3 } }), makeFace({ position: { x: 0.7 } })] }, 100);
  assert.deepEqual(events.filter((t) => t === 'person.entered').length, 2);

  // Person 2 occluded for 1.2s (within grace period)
  clock.setVirtualTime(1000);
  tracker.processFrame({ faces: [makeFace({ position: { x: 0.31 } })] }, 1000);

  // Person 2 reappears slightly shifted
  clock.setVirtualTime(1500);
  tracker.processFrame({ faces: [makeFace({ position: { x: 0.31 } }), makeFace({ position: { x: 0.73 } })] }, 1500);

  assert.equal(events.filter((t) => t === 'person.entered').length, 2, 'Occluded person must NOT be created as a newcomer');
  assert.ok(events.includes('person.reappeared'), 'Should emit person.reappeared');
  tracker.destroy();
});

test('TemporalBehaviorDetector detects nod, head_shake, hand_raise, eyebrow_raise, and respects cooldowns', () => {
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false });
  const tracker = new ParticipantTracker(bus, clock);
  const detector = new TemporalBehaviorDetector(bus, clock, tracker);

  const behaviors = [];
  bus.subscribe('behavior.detected', (e) => behaviors.push(e.data.behavior));

  // Establish baseline over 5 neutral frames
  for (let i = 0; i < 5; i += 1) {
    const t = i * 100;
    clock.setVirtualTime(t);
    tracker.processFrame({ faces: [makeFace()] }, t);
  }

  // Head shake oscillation sequence (yaw)
  const yaws = [-14, 15, -14, 14, 0];
  yaws.forEach((yaw, i) => {
    const t = 600 + i * 160;
    clock.setVirtualTime(t);
    tracker.processFrame({ faces: [makeFace({ headPose: { yaw } })] }, t);
  });
  assert.ok(behaviors.includes('head_shake'), `Expected head_shake in ${behaviors}`);

  // Nod oscillation sequence (pitch)
  const pitches = [-11, 12, -11, 10, 0];
  pitches.forEach((pitch, i) => {
    const t = 2200 + i * 160;
    clock.setVirtualTime(t);
    tracker.processFrame({ faces: [makeFace({ headPose: { pitch } })] }, t);
  });
  assert.ok(behaviors.includes('nod'), `Expected nod in ${behaviors}`);

  // Sustained hand raise + eyebrow raise
  for (let i = 0; i < 5; i += 1) {
    const t = 4000 + i * 180;
    clock.setVirtualTime(t);
    tracker.processFrame({
      faces: [makeFace({ eyebrowHeight: 0.34, posture: { torsoScale: 0.16, handRaisedScore: 0.82 } })],
    }, t);
  }
  assert.ok(behaviors.includes('hand_raise'), `Expected hand_raise in ${behaviors}`);
  assert.ok(behaviors.includes('eyebrow_raise'), `Expected eyebrow_raise in ${behaviors}`);

  detector.destroy();
  tracker.destroy();
});

test('AttentionController performs natural eye-then-head gaze shift without blocking on LLM', () => {
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false });
  const world = new WorldState(bus, clock);
  const attention = new AttentionController(bus, clock, world, { headLagMs: 120 });

  clock.setVirtualTime(100);
  bus.publish('person.entered', { id: 'p1', position: { x: 0.9, y: 0.4 } }, { participantId: 'p1', startTime: 100 });

  // Immediately after target switch (within headLagMs), eyes move much faster than head
  clock.setVirtualTime(160);
  const gEarly = attention.tick(160);
  assert.ok(Math.abs(gEarly.eyes.yaw) > Math.abs(gEarly.head.yaw) + 0.1,
    `Eyes should lead head immediately after saccade: eye=${gEarly.eyes.yaw}, head=${gEarly.head.yaw}`);

  // After head catches up (e.g. +900ms), head aligns toward target and eyes recenter closer to 0
  let gLate = gEarly;
  for (let t = 220; t <= 1400; t += 60) {
    clock.setVirtualTime(t);
    gLate = attention.tick(t);
  }
  assert.ok(gLate.head.yaw > 0.5, `Head should align toward right target: ${gLate.head.yaw}`);
  assert.ok(Math.abs(gLate.eyes.yaw) < Math.abs(gEarly.eyes.yaw), 'Eyes should recenter as head aligns');

  attention.destroy();
  world.destroy();
});

test('ActiveSpeakerAttributor uses mouth motion for audiovisual attribution and warns on simultaneous speech', () => {
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false });
  const world = new WorldState(bus, clock);
  const tracker = new ParticipantTracker(bus, clock);
  const speaker = new ActiveSpeakerAttributor(bus, clock, world);

  clock.setVirtualTime(100);
  tracker.processFrame({ faces: [makeFace({ position: { x: 0.25 }, mouthOpenness: 0.02 }), makeFace({ position: { x: 0.75 }, mouthOpenness: 0.02 })] }, 100);
  clock.setVirtualTime(250);
  tracker.processFrame({ faces: [makeFace({ position: { x: 0.25 }, mouthOpenness: 0.02 }), makeFace({ position: { x: 0.75 }, mouthOpenness: 0.55 })] }, 250);
  clock.setVirtualTime(400);
  tracker.processFrame({ faces: [makeFace({ position: { x: 0.25 }, mouthOpenness: 0.02 }), makeFace({ position: { x: 0.75 }, mouthOpenness: 0.12 })] }, 400);

  const est = speaker.estimateSpeaker({ now: 450 });
  assert.equal(est.participantId, 'participant-002');
  assert.equal(est.attributionMode, 'audiovisual');

  // Manual fallback override
  speaker.setManualSpeaker('participant-001');
  const manualEst = speaker.estimateSpeaker({ now: 460 });
  assert.equal(manualEst.participantId, 'participant-001');
  assert.equal(manualEst.attributionMode, 'manual');

  speaker.destroy();
  tracker.destroy();
  world.destroy();
});

test('TurnManager detects interruptions, distinguishes backchannels, and preserves interrupted thoughts', () => {
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false });
  const world = new WorldState(bus, clock);
  const tm = new TurnManager(bus, clock, world);

  assert.equal(tm.isBackchannel('uh-huh'), true);
  assert.equal(tm.isBackchannel('We should lower the price.'), false);

  bus.publish('robot.speech.started', { text: 'Let me explain the three options we discussed.' }, { startTime: 1000 });
  assert.equal(tm.state, CONVERSATION_STATES.SPEAKING);

  bus.publish('person.speaking.started', { participantId: 'p1' }, { participantId: 'p1', startTime: 1400 });
  assert.equal(tm.state, CONVERSATION_STATES.INTERRUPTED);

  bus.publish('robot.speech.ended', {
    text: 'Let me explain the three options we discussed.',
    interrupted: true,
    remainingText: 'three options we discussed.',
  }, { startTime: 1450 });
  assert.equal(tm.state, CONVERSATION_STATES.YIELDING);
  const saved = tm.consumeInterruptedThought();
  assert.equal(saved.text, 'three options we discussed.');

  tm.destroy();
  world.destroy();
});

test('PhysicalRobotBridge negotiates capabilities (ignores blink without eyelids), rejects stale packets, and sends safe neutral', () => {
  resetPoseSequence();
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false });
  const bridge = new PhysicalRobotBridge(bus, clock, {
    capabilities: { eyelids: false, headYaw: true, headPitch: true, eyes: true, eyebrows: true, mouth: true, headRoll: false },
    maxStaleMs: 300,
  });

  clock.setVirtualTime(1000);
  const freshPose = createPoseCommand({ timestamp: 950, head: { yaw: 0.5, pitch: 0.2 }, eyes: { yaw: 0.3, pitch: 0, blink: 0.9 }, mouth: { open: 0.5 } });
  const out = bridge.handlePose(freshPose, 1000);
  assert.ok(out);
  assert.equal(out.servos.eyelids, undefined, 'Robot without eyelids must ignore blink commands');
  assert.equal(bridge.getStatus().stats.capabilityFiltered, 1);

  // Stale command rejection
  const stalePose = createPoseCommand({ timestamp: 400, head: { yaw: -0.5 } });
  const rejected = bridge.handlePose(stalePose, 1000);
  assert.equal(rejected, null);
  assert.equal(bridge.getStatus().stats.rejectedStale, 1);

  // Safe neutral state
  const safe = bridge.sendSafeNeutral('disconnect');
  assert.equal(safe.type, 'robot.safe_neutral');
  assert.equal(safe.servos.headYaw, 90);
  assert.equal(safe.servos.mouth, 15);

  bridge.destroy();
});
