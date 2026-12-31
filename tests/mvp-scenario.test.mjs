import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { SocialCortex } from '../js/sdk/social-cortex.js';
import { PersonalityEngine } from '../js/intelligence/personality.js';
import { AttentionController } from '../js/intelligence/attention.js';
import { TurnManager } from '../js/intelligence/turn-manager.js';
import { ConversationManager } from '../js/intelligence/conversation.js';
import { LLMProvider } from '../js/providers/llm.js';
import { TTSProvider } from '../js/providers/tts.js';
import { RobotBehaviorController } from '../js/robot/behavior-controller.js';
import { PhysicalRobotBridge } from '../js/robot/hardware-bridge.js';
import { CortexMeet } from '../js/apps/cortex-meet.js';
import { SessionRecorder } from '../js/recording/recorder.js';
import { DeterministicReplay } from '../js/recording/replay.js';

const mvpFixture = JSON.parse(
  fs.readFileSync(new URL('../assets/fixtures/mvp-steve-scenario.json', import.meta.url), 'utf8'),
);

test('End-to-End 15-Step MVP Demonstration Scenario + Cortex Meet + Speech-Onset JSONL Export', async () => {
  const cortex = new SocialCortex({ enableLarcBridge: false, virtualClock: true });
  const personality = new PersonalityEngine(cortex.bus, 'grouchy');
  const attention = new AttentionController(cortex.bus, cortex.clock, cortex.worldState);
  const turnManager = new TurnManager(cortex.bus, cortex.clock, cortex.worldState, { autonomousEnabled: true });
  const llm = new LLMProvider({ mode: 'mock' });
  const tts = new TTSProvider(cortex.bus, cortex.clock, { mode: 'silent', muted: true, simulatedDurationMs: 30 });
  personality.current.responseDelayMs = 10;
  const conversation = new ConversationManager({
    bus: cortex.bus,
    clock: cortex.clock,
    worldState: cortex.worldState,
    compiler: cortex.compiler,
    attention,
    turnManager,
    personality,
    llm,
    tts,
    tracker: cortex.tracker,
  });
  const behaviorCtrl = new RobotBehaviorController({ bus: cortex.bus, clock: cortex.clock, personality });
  const bridge = new PhysicalRobotBridge(cortex.bus, cortex.clock);
  const meet = new CortexMeet(cortex, { mode: 'facilitator' });
  const recorder = new SessionRecorder(cortex.bus, cortex.clock, cortex.memory);

  // Recording requires explicit consent
  assert.throws(() => recorder.start(), /consent/i);
  recorder.setConsent(true);
  recorder.start();

  const robotUtterances = [];
  cortex.on('robot.speech.started', (e) => robotUtterances.push(e.data.text));

  const posesForwarded = [];
  const origHandlePose = bridge.handlePose.bind(bridge);
  bridge.handlePose = (pose, now) => {
    const out = origHandlePose(pose, now);
    if (out) posesForwarded.push(out);
    return out;
  };

  // Run fixture deterministically step-by-step while allowing async newcomer prompts & greetings
  const replay = new DeterministicReplay({ cortex, attention, conversation });
  cortex.clock.setVirtualMode(true, 0);

  for (const step of mvpFixture.steps) {
    cortex.clock.setVirtualTime(step.atMs);
    await replay._executeStep(step);
    attention.tick(step.atMs);
    behaviorCtrl.tick(step.atMs);

    // Let fast mock LLM/TTS settle between steps
    await new Promise((r) => setTimeout(r, 85));

    // Trigger newcomer pause check right after Steve enters (at 4200ms)
    if (step.atMs === 4200) {
      await conversation._checkNewcomerGreeting();
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  // Wait briefly for final simulated speech to finish
  await new Promise((r) => setTimeout(r, 200));

  const state = cortex.getWorldState();
  const names = state.participants.map((p) => p.name);
  assert.ok(names.includes('Chris'), 'Chris should be tracked');
  assert.ok(names.includes('Dana'), 'Dana should be tracked');
  assert.ok(names.includes('Steve'), 'Steve should be introduced and remembered for session');

  // Verify the iconic grouchy MVP line was delivered to Steve!
  assert.ok(
    robotUtterances.some((u) => u.includes("Well, Steve, you're late. Now sit down so we may continue.")),
    `Expected grouchy late greeting to Steve in: ${JSON.stringify(robotUtterances)}`,
  );

  // Verify Cortex Meet captured slide, question, decision, action item, and facilitator suggestions
  const summary = meet.getSummary();
  assert.equal(summary.screenContext.currentSlideSummary, 'Pricing proposal, $50/month.');
  assert.ok(summary.outstandingQuestions.length >= 1, 'Expected at least 1 captured question');
  assert.ok(summary.decisions.length >= 1, 'Expected at least 1 captured decision');
  assert.ok(summary.actionItems.length >= 1, 'Expected at least 1 captured action item');
  assert.ok(summary.topicReactions.length >= 1, 'Expected correlated reaction to pricing proposal');
  assert.ok(summary.suggestions.length >= 1, 'Expected non-intrusive facilitator suggestion');

  // Verify shared articulation events were consumable by physical robot bridge
  assert.ok(posesForwarded.length > 0, 'PhysicalRobotBridge should consume robot.pose events');

  // Verify JSONL recording export and auto-generated speech-onset candidate samples
  recorder.stop();
  const jsonl = recorder.exportJSONL();
  const lines = jsonl.trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.length > 10);
  assert.ok(
    lines.some((r) => r.recordType === 'candidate_training_example' && r.task === 'speech_onset_prediction'),
    'Recorder should auto-generate candidate speech-onset training examples',
  );

  // Cleanup
  meet.destroy();
  bridge.destroy();
  behaviorCtrl.destroy();
  conversation.destroy();
  turnManager.destroy();
  attention.destroy();
  cortex.destroy();
});
