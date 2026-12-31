/**
 * Deterministic Replay Engine for Social Cortex.
 *
 * Replays recorded or fixture-defined multimodal event scenarios on the exact
 * same Event Bus, Participant Tracker, Behavior Detector, Correlator, Attention
 * Controller, Turn Manager, Conversation Manager, and Virtual/Physical Robot
 * pipelines — enabling reliable demonstrations, debugging, and automated tests
 * without requiring a live camera or microphone.
 */

export class DeterministicReplay {
  /**
   * @param {Object} deps
   * @param {import('../sdk/social-cortex.js').SocialCortex} deps.cortex
   * @param {import('../intelligence/attention.js').AttentionController} [deps.attention]
   * @param {import('../intelligence/conversation.js').ConversationManager} [deps.conversation]
   */
  constructor({ cortex, attention = null, conversation = null }) {
    this.cortex = cortex;
    this.attention = attention;
    this.conversation = conversation;
    this.playing = false;
    this.speed = 1.0;
    this._timers = [];
    this._currentFixture = null;
  }

  /**
   * Play a fixture scenario in real-time (scaled by `speed`) or synchronously (`instant: true` for tests).
   */
  async play(fixture, { speed = 1.0, instant = false, reset = true } = {}) {
    this.stop();
    this._currentFixture = fixture;
    this.speed = Math.max(0.25, speed);

    if (reset) {
      this.cortex.resetSession();
      this.attention?.reset();
      this.conversation?.reset();
    }

    this.playing = true;
    const steps = Array.isArray(fixture?.steps) ? fixture.steps : [];

    this.cortex.bus.publish('replay.started', {
      name: fixture.name || 'Unnamed Fixture',
      stepCount: steps.length,
      speed: this.speed,
    }, { source: 'replay' });

    if (instant) {
      this.cortex.clock.setVirtualMode(true, 0);
      for (const step of steps) {
        this.cortex.clock.setVirtualTime(step.atMs);
        await this._executeStep(step);
        this.attention?.tick(step.atMs);
      }
      this.playing = false;
      this.cortex.bus.publish('replay.completed', { name: fixture.name }, { source: 'replay' });
      return;
    }

    return new Promise((resolve) => {
      let maxAt = 0;
      for (const step of steps) {
        const delay = Math.round(step.atMs / this.speed);
        if (delay > maxAt) maxAt = delay;
        const tid = setTimeout(() => {
          if (!this.playing) return;
          this._executeStep(step);
        }, delay);
        this._timers.push(tid);
      }

      const endTid = setTimeout(() => {
        this.playing = false;
        this.cortex.bus.publish('replay.completed', { name: fixture.name }, { source: 'replay' });
        resolve();
      }, maxAt + 1200);
      this._timers.push(endTid);
    });
  }

  async _executeStep(step) {
    const now = this.cortex.clock.now();
    switch (step.kind) {
      case 'vision_frame':
        this.cortex.bus.publish('vision.frame', {
          timestamp: now,
          frameWidth: 640,
          frameHeight: 480,
          isFreshDetection: true,
          faces: step.faces || [],
          bodies: [],
          hands: [],
        }, { source: 'replay-camera', startTime: now, epistemic: 'observed' });
        break;

      case 'introduce':
        this.cortex.tracker.introduce(step.participantId, step.name, 'replay');
        break;

      case 'transcript':
        this.cortex.audio.injectTranscript(step.text, {
          participantId: step.participantId || null,
          diarizationSpeaker: step.diarizationSpeaker ?? null,
          confidence: step.confidence ?? 0.95,
          startTime: now,
        });
        break;

      case 'behavior':
        this.cortex.bus.publish('behavior.detected', {
          participantId: step.participantId,
          behavior: step.behavior,
          timestamp: now,
          duration: step.duration ?? 650,
          confidence: step.confidence ?? 0.88,
          evidence: step.evidence || { source: 'replay' },
        }, {
          source: 'replay-behavior',
          participantId: step.participantId,
          startTime: Math.max(0, now - (step.duration ?? 650)),
          endTime: now,
          confidence: step.confidence ?? 0.88,
          epistemic: 'derived',
        });
        break;

      case 'slide':
        this.cortex.screen.announceSlide(step.summary, step.text || step.summary);
        break;

      case 'telemetry':
        this.cortex.bus.publish('hardware.telemetry.simulated', step.data || {}, { source: 'replay' });
        break;

      default:
        if (step.type) {
          this.cortex.bus.publish(step.type, step.data || {}, {
            source: 'replay',
            participantId: step.participantId || null,
            startTime: now,
          });
        }
    }
  }

  stop() {
    this.playing = false;
    for (const tid of this._timers) clearTimeout(tid);
    this._timers = [];
  }
}
