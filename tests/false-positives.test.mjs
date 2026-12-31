import test from 'node:test';
import assert from 'node:assert/strict';
import { ParticipantTracker } from '../js/perception/participant-tracker.js';
import { TemporalBehaviorDetector } from '../js/perception/behavior-detector.js';
import { extractVisualFeatures } from '../js/perception/vision.js';

// Face centred at (0.5, 0.4), 0.25 wide and 0.33 tall, in a 640x480 frame
const score = (handX, handY) => extractVisualFeatures({
  face: [{ box: [240, 112, 160, 160] }],
  hand: [{ box: [handX * 640 - 30, handY * 480 - 30, 60, 60], score: 0.9 }],
}, 640, 480, 0).faces[0].posture.handRaisedScore;

test('a chin rest or a low hand is not a raised hand', () => {
  assert.equal(score(0.52, 0.55), 0); // chin rest
  assert.equal(score(0.8, 0.8), 0); // hand down at desk height
  assert.ok(score(0.78, 0.35) > 0.35); // hand up beside the head
});

test('a held hand is reported once, and again only after lowering it', () => {
  let buffer = [];
  let reports = 0;
  const bus = { subscribe: () => () => {}, publish: () => { reports += 1; return {}; } };
  const detector = new TemporalBehaviorDetector(bus, { now: () => 0 }, { getFeatureBuffer: () => buffer });
  detector.detectors = detector.detectors.filter((d) => d.name === 'hand_raise');

  const run = (from, to, raised) => {
    for (let t = from; t <= to; t += 100) {
      buffer.push({ timestamp: t, headPose: {}, position: { width: 0.2 }, posture: { handRaisedScore: raised ? 0.8 : 0 } });
      detector.analyzeParticipant('p', t);
    }
  };
  run(0, 20000, true);
  assert.equal(reports, 1);
  run(20100, 26000, false);
  run(26100, 30000, true);
  assert.equal(reports, 2);
});

test('a lone person jumping across the frame keeps the same ID', () => {
  const published = [];
  const bus = { subscribe: () => () => {}, publish: (type) => published.push(type) };
  const tracker = new ParticipantTracker(bus, { now: () => 0 });
  const face = (x, width) => ({ position: { x, y: 0.5, width, height: width }, confidence: 0.9 });

  tracker.processFrame({ faces: [face(0.2, 0.15)] }, 0);
  tracker.processFrame({ faces: [face(0.75, 0.4)] }, 500);

  assert.equal(published.filter((type) => type === 'person.entered').length, 1);
});
