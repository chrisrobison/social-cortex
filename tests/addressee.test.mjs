import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAddressee, segmentUtterance } from '../js/intelligence/addressee.js';
import { SessionClock } from '../js/core/session-clock.js';
import { CortexEventBus } from '../js/core/event-bus.js';
import { ConversationManager } from '../js/intelligence/conversation.js';

const classify = (text, evidence = {}, context = {}) => classifyAddressee(
  segmentUtterance({ text }).map((s) => ({ ...s, ...evidence })), context,
);

test('an aside to a friend is dropped from an answer', () => {
  const r = classify('Hi! my name is Joe. now they know my name!', {}, { answering: true });
  assert.equal(r.directed, 'Hi! my name is Joe.');
  assert.equal(r.aside, 'now they know my name!');
  assert.equal(classify('that is so weird', { facing: 0, level: 0.3 }).directed, '');
});

test('explaining a request to the room is not part of the request, until the robot is named', () => {
  const r = classify('show me the pricing slide so what we\'ve done here is asked the AI to pull it up');
  assert.equal(r.directed, 'show me the pricing slide');
  assert.equal(r.narrating, true);
  assert.equal(classify('and it does this in real time', {}, { narrating: true }).directed, '');
  assert.equal(classify('Robot, go to the next one', { facing: 0 }, { narrating: true }).directed, 'Robot, go to the next one');
});

test('word timings separate a turned-away aside inside one transcript', () => {
  const w = (word, startMs, speaker = 0) => ({ word, startMs, endMs: startMs + 200, speaker });
  const segments = segmentUtterance({ words: [w('I\'m', 0), w('Joe.', 250), w('cool', 1600), w('huh', 1850), w('totally', 2100, 1)] });
  assert.deepEqual(segments.map((s) => s.text), ['I\'m Joe.', 'cool huh', 'totally']);
  const r = classifyAddressee(segments.map((s, i) => ({ ...s, facing: i ? 0 : 1 })));
  assert.equal(r.directed, 'I\'m Joe.');
});

function conversation() {
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false });
  const named = [];
  const spoken = [];
  const consent = [];
  const forgotten = [];
  const tracker = {
    memory: { t3OptIn: true },
    introduce: (id, name) => named.push([id, name]),
    getFeatureBuffer: () => [],
    getTrack: () => ({}),
    getConsent: () => null,
    setConsent: (id, yes) => consent.push([id, yes]),
    forget: async (id) => forgotten.push(id),
  };
  const manager = new ConversationManager({
    bus,
    clock,
    tracker,
    worldState: { participants: new Map(), getParticipants: () => [{ id: 'joe' }, { id: 'ann' }], getDisplayName: (id) => id },
    turnManager: { autonomousEnabled: false, pendingNewcomers: [], isBackchannel: () => false, canInitiateNow: () => false },
    attention: { focus() {}, followActiveSpeaker() {} },
    personality: { getProfile: () => ({}), getLateGreeting: (n) => `Hello ${n}.` },
    tts: { speak: async (t) => spoken.push(t), isSpeaking: () => false },
  });
  const say = (participantId, text, attributionMode = 'audiovisual') => manager._onTranscriptFinal({
    participantId, startTime: 1000, endTime: 2000, data: { text, attributionMode },
  });
  const ask = () => { manager.awaitingNameForId = 'joe'; return manager.speak('What is your name?', { targetId: 'joe' }); };
  return { manager, say, ask, named, spoken, consent, forgotten };
}

test('only the person who was asked can answer, and consent must come from them', async () => {
  const c = conversation();
  await c.ask();
  await c.say('ann', "I'm Ann");
  assert.deepEqual(c.named, []);
  await c.say('joe', 'my name is Joe');
  assert.deepEqual(c.named, [['joe', 'Joe']]);
  assert.match(c.spoken.at(-1), /remember your face/);

  await c.say('ann', 'yes');
  assert.deepEqual(c.consent, []);
  await c.say('joe', 'okay can you show me the pricing slide from last week');
  assert.deepEqual(c.consent, []);
  c.manager.expecting = { id: 'joe', kind: 'consent', strict: true, until: 1e9 };
  await c.say('joe', 'yes please');
  assert.deepEqual(c.consent, [['joe', true]]);
  c.manager.destroy();
});

test('"forget me" deletes only when the speaker is known; "don\'t forget me" does not', async () => {
  const c = conversation();
  await c.say('joe', "don't forget me");
  await c.say('joe', 'please forget me', 'audio-only');
  assert.deepEqual(c.forgotten, []);
  await c.say('joe', 'please forget me');
  assert.deepEqual(c.forgotten, ['joe']);
  c.manager.destroy();
});
