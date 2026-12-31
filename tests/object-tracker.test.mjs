import test from 'node:test';
import assert from 'node:assert/strict';
import { ObjectTracker } from '../js/perception/object-tracker.js';
import { extractVisualFeatures } from '../js/perception/vision.js';

const cup = (x) => ({ label: 'cup', score: 0.8, box: [x, 0.5, 0.1, 0.1] });

test('keeps object ID and trail while it moves and through a brief miss', () => {
  const tracker = new ObjectTracker();
  const [first] = tracker.update([cup(0.2)], 0);
  tracker.update([], 500);
  const tracks = tracker.update([cup(0.25)], 900);
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].id, first.id);
  assert.equal(tracks[0].trail.length, 2);
});

test('separates labels and expires stale tracks', () => {
  const tracker = new ObjectTracker();
  tracker.update([cup(0.2)], 0);
  assert.equal(tracker.update([{ ...cup(0.2), label: 'book' }], 100).length, 2);
  assert.equal(tracker.update([], 5000).length, 0);
});

test('extractVisualFeatures normalizes object boxes', () => {
  const frame = extractVisualFeatures({ object: [{ label: 'cup', score: 0.91234, box: [64, 48, 128, 96] }] }, 640, 480, 1);
  assert.deepEqual(frame.objects, [{ label: 'cup', score: 0.912, box: [0.1, 0.1, 0.2, 0.2] }]);
});
