import test from 'node:test';
import assert from 'node:assert/strict';
import { ParticipantTracker } from '../js/perception/participant-tracker.js';

const vec = (...v) => v.map((n) => n * 20); // far enough apart to read as different people
const alice = vec(1, 0, 0);
const bob = vec(0, 1, 0);
const face = (embedding, x = 0.5) => ({ position: { x, y: 0.5, width: 0.2, height: 0.2 }, confidence: 0.9, embedding });

function setup() {
  const events = [];
  const bus = { subscribe: () => () => {}, publish: (type, data) => events.push({ type, id: data.id }) };
  const tracker = new ParticipantTracker(bus, { now: () => 0 });
  let t = 0;
  const run = (faces, ms = 500) => {
    for (const end = t + ms; t < end; t += 100) tracker.processFrame({ faces }, t);
  };
  const entered = () => events.filter((e) => e.type === 'person.entered').map((e) => e.id);
  return { run, entered, events };
}

test('a returning face keeps its ID after a long absence, in a new position', () => {
  const { run, entered, events } = setup();
  run([face(alice, 0.2)]);
  run([], 120000);
  run([face(alice, 0.8)]);
  assert.deepEqual(entered(), ['participant-001']);
  assert.ok(events.some((e) => e.type === 'person.reappeared'));
});

test('a different face in the same spot gets its own ID, and the first is still remembered', () => {
  const { run, entered } = setup();
  run([face(alice)]);
  run([], 5000);
  run([face(bob)]);
  run([], 30000);
  run([face(alice)]);
  assert.deepEqual(entered(), ['participant-001', 'participant-002']);
});

test('a momentary bad descriptor does not create a new person', () => {
  const { run, entered } = setup();
  run([face(alice, 0.2)]);
  run([], 20000);
  run([face(bob, 0.8)], 200);
  run([face(alice, 0.8)]);
  assert.deepEqual(entered(), ['participant-001']);
});
