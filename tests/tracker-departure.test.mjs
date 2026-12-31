import test from 'node:test';
import assert from 'node:assert/strict';
import { ParticipantTracker } from '../js/perception/participant-tracker.js';

test('a person who was occluded and never returns departs exactly once', () => {
  const published = [];
  const bus = { subscribe: () => () => {}, publish: (type) => published.push(type) };
  const tracker = new ParticipantTracker(bus, { now: () => 0 });
  const face = { position: { x: 0.5, y: 0.5, width: 0.2, height: 0.2 }, confidence: 0.9 };

  tracker.processFrame({ faces: [face] }, 0);
  for (let t = 100; t <= 6000; t += 100) tracker.processFrame({ faces: [] }, t);

  assert.equal(published.filter((type) => type === 'person.departed').length, 1);
});
