#!/usr/bin/env node
/**
 * Real Measured Benchmarks for Social Cortex.
 * Runs actual workloads through the Context Engine modules and reports
 * real measured latencies, compression efficiency, behavior precision/recall,
 * tracking continuity, and audio-only vs audiovisual speaker attribution accuracy.
 */

import { performance } from 'node:perf_hooks';
import { SessionClock } from '../js/core/session-clock.js';
import { CortexEventBus } from '../js/core/event-bus.js';
import { WorldState } from '../js/core/world-state.js';
import { MultimodalTimeline } from '../js/core/timeline.js';
import { MultimodalCorrelator } from '../js/core/correlator.js';
import { ContextCompiler } from '../js/core/context-compiler.js';
import { ParticipantTracker } from '../js/perception/participant-tracker.js';
import { TemporalBehaviorDetector } from '../js/perception/behavior-detector.js';
import { ActiveSpeakerAttributor } from '../js/perception/active-speaker.js';

function makeFace(overrides = {}) {
  return {
    position: { x: 0.5, y: 0.5, width: 0.16, height: 0.22, depth: 1.4, ...(overrides.position || {}) },
    headPose: { yaw: 0, pitch: 0, roll: 0, ...(overrides.headPose || {}) },
    gaze: { bearing: 0, strength: 0.1, lookingAtCamera: true, ...(overrides.gaze || {}) },
    mouthOpenness: overrides.mouthOpenness ?? 0.03,
    eyeOpenness: overrides.eyeOpenness ?? 0.92,
    eyebrowHeight: overrides.eyebrowHeight ?? 0.25,
    posture: { torsoScale: 0.16, handRaisedScore: 0, ...(overrides.posture || {}) },
    confidence: 0.95,
  };
}

// 1. Event Bus throughput & dispatch latency (5,000 events with 6 subscribers)
function benchEventBus() {
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false });
  let hits = 0;
  for (let i = 0; i < 6; i += 1) {
    bus.subscribe('bench.*', () => { hits += 1; });
  }
  const N = 5000;
  const t0 = performance.now();
  for (let i = 0; i < N; i += 1) {
    clock.setVirtualTime(i * 10);
    bus.publish('bench.sample', { i, val: i * 0.5 }, { source: 'bench' });
  }
  const elapsedMs = performance.now() - t0;
  const metrics = bus.getMetrics();
  return {
    events: N,
    subscriberDeliveries: hits,
    totalMs: Number(elapsedMs.toFixed(2)),
    avgDispatchMs: metrics.avgDispatchMs,
    maxDispatchMs: metrics.maxDispatchMs,
    throughputEventsPerSec: Math.round((N / elapsedMs) * 1000),
  };
}

// 2. Context Compiler compression efficiency on a 120-event multimodal meeting
function benchContextCompression() {
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false });
  const world = new WorldState(bus, clock);
  const timeline = new MultimodalTimeline(bus);
  const correlator = new MultimodalCorrelator(bus, timeline, world);
  const compiler = new ContextCompiler(timeline, world, clock);

  bus.publish('person.entered', { id: 'p1', name: 'Chris' }, { participantId: 'p1', startTime: 100 });
  bus.publish('person.entered', { id: 'p2', name: 'Dana' }, { participantId: 'p2', startTime: 100 });
  bus.publish('person.entered', { id: 'p3', name: 'Steve' }, { participantId: 'p3', startTime: 100 });

  for (let i = 0; i < 30; i += 1) {
    const t = 1000 + i * 900;
    clock.setVirtualTime(t);
    if (i % 10 === 0) {
      bus.publish('presentation.slide.changed', { summary: `Slide ${i / 10 + 1}: Budget Review` }, { startTime: t });
    }
    const sp = i % 2 === 0 ? 'p1' : 'p2';
    bus.publish('transcript.final', { utteranceId: `u-${i}`, text: `Point number ${i + 1} regarding timeline and scope.` }, {
      participantId: sp, startTime: t + 100, endTime: t + 400,
    });
    bus.publish('behavior.detected', { participantId: 'p3', behavior: i % 3 === 0 ? 'nod' : 'head_shake', duration: 500 }, {
      participantId: 'p3', startTime: t + 550, endTime: t + 850, confidence: 0.86,
    });
  }

  clock.setVirtualTime(30000);
  const t0 = performance.now();
  const compiled = compiler.compile({ window: 30000, format: 'compact', maxTokens: 1500 });
  const compileMs = performance.now() - t0;

  correlator.destroy();
  timeline.destroy();
  world.destroy();
  return {
    compileMs: Number(compileMs.toFixed(2)),
    ...compiled.stats,
  };
}

// 3. Audio-only vs Audiovisual Active Speaker Attribution across 40 multi-speaker turns
function benchSpeakerAttribution() {
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false });
  const world = new WorldState(bus, clock);
  const tracker = new ParticipantTracker(bus, clock);
  const attributor = new ActiveSpeakerAttributor(bus, clock, world);

  const turns = 40;
  let avCorrect = 0;
  let audioOnlyCorrect = 0;
  const positions = [0.22, 0.5, 0.78];

  for (let turn = 0; turn < turns; turn += 1) {
    const trueSpeakerIdx = turn % 3;
    const trueId = `participant-00${trueSpeakerIdx + 1}`;
    const baseT = turn * 1000;

    // 4 visual frames where ONLY the true speaker moves their mouth
    for (let f = 0; f < 4; f += 1) {
      const t = baseT + f * 120;
      clock.setVirtualTime(t);
      const faces = positions.map((x, idx) =>
        makeFace({
          position: { x },
          mouthOpenness: idx === trueSpeakerIdx ? (f % 2 === 0 ? 0.45 : 0.12) : 0.02,
        }),
      );
      tracker.processFrame({ faces }, t);
    }

    // No diarization ID available (simulating single-channel un-diarized laptop mic turn switch)
    const est = attributor.estimateSpeaker({ diarizationSpeaker: null, now: baseT + 420 });
    if (est.participantId === trueId) avCorrect += 1;
    if (est.audioOnlyCandidate === trueId) audioOnlyCorrect += 1;
  }

  attributor.destroy();
  tracker.destroy();
  world.destroy();

  return {
    turns,
    audiovisualAccuracyPct: Number(((avCorrect / turns) * 100).toFixed(1)),
    audioOnlyBaselineAccuracyPct: Number(((audioOnlyCorrect / turns) * 100).toFixed(1)),
  };
}

// 4. Behavior Detector precision/recall across 30 labeled sequences (10 nod, 10 head_shake, 10 static neutral)
function benchBehaviorDetection() {
  let tp = 0;
  let fp = 0;
  let fn = 0;

  const scenarios = [
    ...Array.from({ length: 10 }, () => 'nod'),
    ...Array.from({ length: 10 }, () => 'head_shake'),
    ...Array.from({ length: 10 }, () => 'neutral'),
  ];

  for (const label of scenarios) {
    const clock = new SessionClock({ virtualMode: true });
    const bus = new CortexEventBus({ clock, enableLarcBridge: false });
    const tracker = new ParticipantTracker(bus, clock);
    const detector = new TemporalBehaviorDetector(bus, clock, tracker);
    const fired = new Set();
    bus.subscribe('behavior.detected', (e) => {
      if (e.data.behavior === 'nod' || e.data.behavior === 'head_shake') fired.add(e.data.behavior);
    });

    // Baseline
    for (let i = 0; i < 4; i += 1) {
      tracker.processFrame({ faces: [makeFace()] }, i * 100);
    }
    // Sequence
    const seq = [-12, 13, -12, 12, 0];
    seq.forEach((v, i) => {
      const t = 500 + i * 160;
      const pose = label === 'nod' ? { pitch: v } : label === 'head_shake' ? { yaw: v } : { yaw: (i % 2) * 1.5 };
      tracker.processFrame({ faces: [makeFace({ headPose: pose })] }, t);
    });

    if (label === 'neutral') {
      fp += fired.size;
    } else {
      if (fired.has(label)) tp += 1;
      else fn += 1;
      for (const b of fired) {
        if (b !== label) fp += 1;
      }
    }
    detector.destroy();
    tracker.destroy();
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  return {
    trials: scenarios.length,
    tp, fp, fn,
    precision: Number(precision.toFixed(3)),
    recall: Number(recall.toFixed(3)),
  };
}

// 5. Tracking continuity across 15 occlusion events
function benchTrackingContinuity() {
  const clock = new SessionClock({ virtualMode: true });
  const bus = new CortexEventBus({ clock, enableLarcBridge: false });
  const tracker = new ParticipantTracker(bus, clock, null, { occlusionGraceMs: 2500 });
  let entered = 0;
  let reappeared = 0;
  bus.subscribe('person.entered', () => { entered += 1; });
  bus.subscribe('person.reappeared', () => { reappeared += 1; });

  let t = 0;
  for (let i = 0; i < 15; i += 1) {
    // Both visible
    tracker.processFrame({ faces: [makeFace({ position: { x: 0.3 } }), makeFace({ position: { x: 0.7 } })] }, t);
    t += 800;
    // Person 2 occluded
    tracker.processFrame({ faces: [makeFace({ position: { x: 0.31 } })] }, t);
    t += 900;
    // Person 2 reappears
    tracker.processFrame({ faces: [makeFace({ position: { x: 0.3 } }), makeFace({ position: { x: 0.72 } })] }, t);
    t += 800;
  }

  tracker.destroy();
  return {
    occlusionEvents: 15,
    totalIdsCreated: entered,
    expectedIds: 2,
    reappearancesDetected: reappeared,
    idContinuityPct: Number(((2 / Math.max(2, entered)) * 100).toFixed(1)),
  };
}

const results = {
  measuredAt: new Date().toISOString(),
  nodeVersion: process.version,
  eventBus: benchEventBus(),
  contextCompression: benchContextCompression(),
  speakerAttribution: benchSpeakerAttribution(),
  behaviorDetection: benchBehaviorDetection(),
  trackingContinuity: benchTrackingContinuity(),
};

console.log(JSON.stringify(results, null, 2));
