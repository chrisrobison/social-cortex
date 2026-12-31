import test from 'node:test';
import assert from 'node:assert/strict';

import { SessionClock } from '../js/core/session-clock.js';
import { CortexEventBus } from '../js/core/event-bus.js';
import { validateEvent, resetEventCounter } from '../js/core/event-schema.js';
import { WorldState } from '../js/core/world-state.js';
import { MultimodalTimeline } from '../js/core/timeline.js';
import { MultimodalCorrelator } from '../js/core/correlator.js';
import { ContextCompiler } from '../js/core/context-compiler.js';

test('SessionClock anchors providers and translates timestamps deterministically', () => {
  const clock = new SessionClock({ virtualMode: true });
  clock.setVirtualTime(10000);
  clock.anchorProvider('deepgram', 10000);
  assert.equal(clock.fromProviderMs('deepgram', 2450), 12450);
  assert.equal(clock.formatSeconds(12450), '12.4');
});

test('CortexEventBus enforces Universal Schema v1, wildcards, deduplication, and late-arrival tagging', () => {
  resetEventCounter();
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false, dedupeWindowMs: 100 });

  const received = [];
  bus.subscribe('person.*', (evt) => received.push(evt));

  clock.setVirtualTime(500);
  const e1 = bus.publish('person.entered', { id: 'participant-001' }, { source: 'cam-1', dedupeKey: 'p1' });
  assert.equal(validateEvent(e1).valid, true);
  assert.equal(received.length, 1);

  // Deduplicate within 100ms window
  clock.setVirtualTime(550);
  const dup = bus.publish('person.entered', { id: 'participant-001' }, { source: 'cam-1', dedupeKey: 'p1' });
  assert.equal(dup, null);
  assert.equal(received.length, 1);

  // Late arrival detection (startTime/endTime much earlier than receivedAt)
  clock.setVirtualTime(1500);
  const late = bus.publish('person.reappeared', { id: 'participant-001' }, { startTime: 900, endTime: 950 });
  assert.equal(late.lateArrivalMs, 550);
  assert.equal(received.length, 2);
});

test('MultimodalCorrelator & ContextCompiler associate reactions without claiming causation and respect token budget', () => {
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false });
  const world = new WorldState(bus, clock);
  const timeline = new MultimodalTimeline(bus);
  const correlator = new MultimodalCorrelator(bus, timeline, world);
  const compiler = new ContextCompiler(timeline, world, clock);

  const reactions = [];
  bus.subscribe('context.reaction', (evt) => reactions.push(evt));

  clock.setVirtualTime(1000);
  bus.publish('person.entered', { id: 'p1', name: 'Chris' }, { participantId: 'p1', startTime: 1000 });
  bus.publish('person.entered', { id: 'p2', name: 'Steve' }, { participantId: 'p2', startTime: 1000 });

  clock.setVirtualTime(12000);
  bus.publish('presentation.slide.changed', { summary: 'Pricing proposal, $50/month.' }, { startTime: 12000 });

  clock.setVirtualTime(13200);
  bus.publish('transcript.final', { utteranceId: 'utterance-042', text: 'We should charge fifty dollars a month.' }, {
    participantId: 'p1',
    startTime: 13200,
    endTime: 14000,
  });

  clock.setVirtualTime(14380);
  bus.publish('behavior.detected', { participantId: 'p2', behavior: 'head_shake', duration: 600 }, {
    participantId: 'p2',
    startTime: 14380,
    endTime: 14980,
    confidence: 0.91,
  });

  assert.equal(reactions.length, 1);
  assert.equal(reactions[0].data.observation, 'head_shake');
  assert.equal(reactions[0].data.possibleInterpretation, 'possible_disagreement');
  assert.equal(reactions[0].data.relatedUtterance, 'utterance-042');
  assert.equal(reactions[0].data.temporalOffsetMs, 380);
  assert.ok(reactions[0].data.alternativeInterpretations.includes('confusion'));
  assert.equal(reactions[0].epistemic, 'inferred');

  const compiled = compiler.compile({ window: 30000, format: 'compact', maxTokens: 500 });
  assert.match(compiled.text, /12\.0 SCREEN: Pricing proposal, \$50\/month\./);
  assert.match(compiled.text, /CHRIS: "We should charge fifty dollars a month\."/);
  assert.match(compiled.text, /STEVE: Shakes head\./);
  assert.ok(compiled.stats.compressionRatio > 1.5, `Expected compression > 1.5x, got ${compiled.stats.compressionRatio}x`);

  // Strict tight budget keeps most recent lines
  const tiny = compiler.compile({ window: 30000, format: 'compact', maxTokens: 60, includeStateHeader: false });
  assert.ok(tiny.stats.compiledTokens <= 65);

  correlator.destroy();
  timeline.destroy();
  world.destroy();
});
