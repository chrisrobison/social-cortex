import test from 'node:test';
import assert from 'node:assert/strict';
import { CortexEventBus } from '../js/core/event-bus.js';
import { TieredMemory } from '../js/core/memory.js';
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

test('only named, opted-in people are recognized in a later session', async () => {
  const bus = { subscribe: () => () => {}, publish: () => {} };
  const memory = new TieredMemory();
  const visit = (faces) => {
    const tracker = new ParticipantTracker(bus, { now: () => 0 }, memory);
    tracker.processFrame({ faces }, 0);
    return tracker;
  };

  visit([face(alice)]).introduce('participant-001', 'Alice');
  assert.equal(memory.t3LongTerm.size, 0); // switch off: nothing saved

  memory.setLongTermOptIn(true);
  const first = visit([face(alice, 0.2), face(bob, 0.8)]);
  first.introduce('participant-001', 'Alice');
  first.introduce('participant-002', 'Bob');
  assert.equal(memory.t3LongTerm.size, 0); // named, but nobody has agreed
  first.setConsent('participant-001', true);
  assert.equal(memory.t3LongTerm.size, 1); // Bob never agreed

  const later = visit([face(alice)]);
  assert.equal(later.getTrack('participant-001').name, 'Alice');

  later.introduce('participant-001', 'Alicia', 'manual');
  assert.deepEqual([...memory.t3LongTerm.keys()], ['alicia']);
});

test('face descriptors are stripped from bridged events', () => {
  const bus = new CortexEventBus({ enableLarcBridge: false });
  const local = [];
  const sent = [];
  bus.subscribe('vision.frame', (e) => local.push(e));
  bus.addExternalBridge((e) => sent.push(e));
  bus.publish('vision.frame', { faces: [face(alice)] });
  assert.ok(local[0].data.faces[0].embedding);
  assert.equal(sent[0].data.faces[0].embedding, undefined);
});

test('stored people expire, stay within their group, and can be forgotten', async () => {
  let now = 1e12;
  const day = 86400000;
  const memory = new TieredMemory({ t3OptIn: true, now: () => now });
  const save = () => memory.rememberParticipant('Alice', { faceDescriptor: alice, consent: { source: 'spoken' } });

  await save();
  memory.groupId = 'other-event';
  assert.equal(memory.matchOptInFace(alice), null);
  memory.groupId = 'default';
  assert.equal(memory.matchOptInFace(alice).name, 'Alice');

  now += 366 * day;
  assert.equal(memory.matchOptInFace(alice), null);
  await memory.purgeExpired();
  assert.equal(memory.t3LongTerm.size, 0);

  await save();
  assert.equal(await memory.forgetPerson({ descriptors: [alice] }), 1);
  assert.equal(memory.t3LongTerm.size, 0);
});
