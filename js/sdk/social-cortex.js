/**
 * Social Cortex Developer SDK — Embodiment-Independent Context Engine Facade.
 *
 * Example usage:
 *   const cortex = new SocialCortex();
 *   await cortex.start({ camera: true, microphone: true, screen: false });
 *   cortex.on('person.entered', (event) => console.log(event));
 *   cortex.on('behavior.detected', (event) => console.log(event));
 *   cortex.on('context.reaction', (event) => console.log(event));
 *   const context = cortex.getContext({ window: 30000, format: 'compact', maxTokens: 2000 });
 *
 * Downstream clients (Virtual/Physical Robot Controller, Cortex Meet, Presentation
 * Coach, or external WebSocket AI agents) all consume this same Context Engine.
 */

import { SessionClock } from '../core/session-clock.js';
import { CortexEventBus } from '../core/event-bus.js';
import { WorldState } from '../core/world-state.js';
import { MultimodalTimeline } from '../core/timeline.js';
import { MultimodalCorrelator } from '../core/correlator.js';
import { ContextCompiler } from '../core/context-compiler.js';
import { TieredMemory } from '../core/memory.js';
import { CortexMetrics } from '../core/metrics.js';
import { VisualPerception } from '../perception/vision.js';
import { ParticipantTracker } from '../perception/participant-tracker.js';
import { TemporalBehaviorDetector } from '../perception/behavior-detector.js';
import { AudioPerception } from '../perception/audio.js';
import { ActiveSpeakerAttributor } from '../perception/active-speaker.js';
import { ScreenPerception } from '../perception/screen.js';
import { DeepgramProvider } from '../providers/deepgram.js';

export class SocialCortex {
  constructor(options = {}) {
    this.options = options;

    this.clock = new SessionClock({ virtualMode: Boolean(options.virtualClock) });
    this.bus = new CortexEventBus({
      clock: this.clock,
      enableLarcBridge: options.enableLarcBridge ?? true,
    });
    this.memory = new TieredMemory({
      ...(options.memory || {}),
      t3OptIn: Boolean(options.longTermMemoryOptIn),
    });
    this.worldState = new WorldState(this.bus, this.clock);
    this.timeline = new MultimodalTimeline(this.bus);
    this.correlator = new MultimodalCorrelator(this.bus, this.timeline, this.worldState);
    this.compiler = new ContextCompiler(this.timeline, this.worldState, this.clock);
    this.metrics = new CortexMetrics(this.bus);

    // Perception modules (fast loop)
    this.vision = new VisualPerception(this.bus, this.clock, this.memory, options.vision || {});
    this.tracker = new ParticipantTracker(this.bus, this.clock, this.memory, options.tracker || {});
    this.behaviorDetector = new TemporalBehaviorDetector(this.bus, this.clock, this.tracker, options.behavior || {});

    const deepgram = options.deepgram?.enabled
      ? new DeepgramProvider(this.bus, this.clock, options.deepgram)
      : null;
    this.audio = new AudioPerception(this.bus, this.clock, {
      asrProvider: deepgram,
      ...(options.audio || {}),
    });
    this.activeSpeaker = new ActiveSpeakerAttributor(this.bus, this.clock, this.worldState);
    this.screen = new ScreenPerception(this.bus, this.clock, options.screen || {});

    // Keep T1 working memory populated with significant timeline events
    this._t1Unsub = this.bus.subscribe('*', (evt) => {
      if (evt.type !== 'vision.frame' && evt.type !== 'audio.level' && evt.type !== 'robot.pose' && evt.type !== 'attention.gaze.updated') {
        this.memory.pushWorking(evt);
      }
    });

    this._externalWs = null;
    this._externalWsUnsub = null;
  }

  /**
   * Start selected perception modalities (explicit user authorization required per modality).
   */
  async start({
    camera = false,
    microphone = false,
    screen = false,
    videoEl = null,
    screenVideoEl = null,
  } = {}) {
    await this.memory.ready();
    const results = { camera: false, microphone: false, screen: false, errors: [] };

    if (camera) {
      try {
        await this.vision.start(videoEl);
        results.camera = true;
      } catch (err) {
        results.errors.push(`Camera: ${err.message}`);
      }
    }
    if (microphone) {
      try {
        await this.audio.start();
        results.microphone = true;
      } catch (err) {
        results.errors.push(`Microphone: ${err.message}`);
      }
    }
    if (screen) {
      try {
        await this.screen.start(screenVideoEl);
        results.screen = true;
      } catch (err) {
        results.errors.push(`Screen: ${err.message}`);
      }
    }

    return results;
  }

  stop() {
    this.vision.stop();
    this.audio.stop();
    this.screen.stop();
  }

  /**
   * Subscribe to any Social Cortex universal event topic or wildcard (e.g. "person.*", "behavior.detected").
   */
  on(topicPattern, handler, options = {}) {
    return this.bus.subscribe(topicPattern, handler, options);
  }

  /**
   * Compile concise, budget-constrained contextual output for an LLM or external agent.
   */
  getContext({ window = 30000, format = 'compact', maxTokens = 2000, includeEventIds = false } = {}) {
    return this.compiler.compile({ window, format, maxTokens, includeEventIds });
  }

  /**
   * Return current live World State snapshot.
   */
  getWorldState() {
    return this.worldState.getSnapshot();
  }

  /**
   * Stream Context Engine events over WebSocket to an external application or AI agent.
   */
  connectExternalEventStream(wsUrl, topicFilter = '*') {
    if (this._externalWs) this.disconnectExternalEventStream();
    const ws = new WebSocket(wsUrl);
    this._externalWs = ws;
    ws.onopen = () => {
      this._externalWsUnsub = this.bus.subscribe(topicFilter, (evt) => {
        if (evt.type === 'vision.frame' || evt.type === 'audio.level') return;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(evt));
        }
      });
    };
    return ws;
  }

  disconnectExternalEventStream() {
    if (this._externalWsUnsub) this._externalWsUnsub();
    this._externalWsUnsub = null;
    if (this._externalWs) {
      try { this._externalWs.close(); } catch { /* ignore */ }
      this._externalWs = null;
    }
  }

  resetSession() {
    this.clock.reset();
    this.bus.clear();
    this.worldState.reset();
    this.timeline.clear();
    this.tracker.reset();
    this.behaviorDetector.reset();
    this.activeSpeaker.reset();
  }

  destroy() {
    this.stop();
    this.disconnectExternalEventStream();
    if (this._t1Unsub) this._t1Unsub();
    this.worldState.destroy();
    this.timeline.destroy();
    this.correlator.destroy();
    this.metrics.destroy();
    this.tracker.destroy();
    this.behaviorDetector.destroy();
    this.activeSpeaker.destroy();
  }
}
