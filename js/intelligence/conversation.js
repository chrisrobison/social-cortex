/**
 * Slow-Loop Conversation Manager for Social Cortex.
 *
 * Orchestrates higher-level conversational intelligence using:
 * - Compiled semantic context from ContextCompiler (never raw frame landmarks)
 * - PersonalityEngine for tone, timing, cadence, and newcomer greetings
 * - TurnManager for natural floor management, yielding, and pause-aware greetings
 * - Pluggable LLMProvider + TTSProvider
 *
 * Crucially, LLM calls execute asynchronously in the slow loop so the fast loop
 * (participant tracking, attention gaze, blinking, gestures) never blocks.
 */

import { CONVERSATION_STATES } from './turn-manager.js';

const NAME_INTRO_PATTERNS = [
  /\b(?:my name is|i'm|i am|call me|this is|name's)\s+([A-Z][a-z]{1,20})\b/i,
  /^(?:hi|hey|hello)?[,\s]*(?:i'm|it's)?\s*([A-Z][a-z]{1,20})\.?$/i,
];

const NON_NAMES = new Set([
  'here', 'late', 'sorry', 'good', 'fine', 'ready', 'back', 'done', 'well',
  'going', 'thinking', 'talking', 'looking', 'listening', 'sure', 'okay', 'yes', 'no', 'the', 'that', 'this',
]);

export function extractIntroducedName(text, awaitingIntroduction = false) {
  const clean = (text || '').trim();
  if (!clean) return null;

  for (let i = 0; i < NAME_INTRO_PATTERNS.length; i += 1) {
    if (i === 1 && !awaitingIntroduction) continue;
    const match = clean.match(NAME_INTRO_PATTERNS[i]);
    if (match && match[1]) {
      const candidate = match[1].trim();
      if (!NON_NAMES.has(candidate.toLowerCase())) {
        return candidate.charAt(0).toUpperCase() + candidate.slice(1).toLowerCase();
      }
    }
  }
  return null;
}

export class ConversationManager {
  /**
   * @param {Object} deps
   */
  constructor({ bus, clock, worldState, compiler, attention, turnManager, personality, llm, tts, tracker }) {
    this.bus = bus;
    this.clock = clock;
    this.worldState = worldState;
    this.compiler = compiler;
    this.attention = attention;
    this.turnManager = turnManager;
    this.personality = personality;
    this.llm = llm;
    this.tts = tts;
    this.tracker = tracker;

    this.enabled = true;
    this.awaitingNameForId = null;
    this.previousConversationTargetId = null;
    this._busy = false;
    this._newcomerCheckTimer = null;

    this._unsubs = [
      this.bus.subscribe('transcript.final', (evt) => this._onTranscriptFinal(evt)),
      this.bus.subscribe('turn.interruption.detected', () => this._onInterruption()),
      this.bus.subscribe('turn.newcomer.queued', () => this._scheduleNewcomerCheck()),
      this.bus.subscribe('conversation.state.changed', (evt) => {
        if (evt.data.state === CONVERSATION_STATES.OBSERVING) {
          this._scheduleNewcomerCheck();
        }
      }),
    ];
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
  }

  async _onTranscriptFinal(evt) {
    if (!this.enabled) return;
    const text = (evt.data.text || '').trim();
    const speakerId = evt.participantId;
    if (!text) return;

    // 1. Check for voluntary self-introduction (even if robot is quiet or expecting a name)
    const awaitingForSpeaker = this.awaitingNameForId !== null;
    const speakerRecord = speakerId ? this.worldState.participants.get(speakerId) : null;
    const wasUnnamedNewcomer = Boolean(
      speakerId &&
      !speakerRecord?.name &&
      (this.turnManager.pendingNewcomers.includes(speakerId) || this.worldState.getParticipants({ presentOnly: true }).length >= 2)
    );
    const introducedName = extractIntroducedName(text, awaitingForSpeaker || wasUnnamedNewcomer);
    if (introducedName) {
      const targetId = this.awaitingNameForId || speakerId;
      this.awaitingNameForId = null;
      if (this.tracker && targetId) {
        this.tracker.introduce(targetId, introducedName, 'speech');
      } else if (targetId) {
        this.worldState.setParticipantName(targetId, introducedName, 'speech');
      }

      if (awaitingForSpeaker || wasUnnamedNewcomer) {
        // Focus on newcomer, deliver personality-driven response, then return attention
        if (targetId) this.attention.focus(targetId, { lock: true });
        const reply = this.personality.getLateGreeting(introducedName);
        await this.speak(reply, { targetId, expression: this.personality.getProfile().defaultExpression });
        // Return attention to prior conversation after greeting
        setTimeout(() => {
          this.attention.followActiveSpeaker();
          if (this.previousConversationTargetId) {
            this.attention.focus(this.previousConversationTargetId, { lock: false });
          }
        }, 700);
        return;
      }
    }

    // 2. Ignore short backchannels unless robot was directly addressed
    if (this.turnManager.isBackchannel(text)) {
      this.bus.publish('robot.gesture', {
        gesture: 'nod',
        description: `Nods briefly to ${this.worldState.getDisplayName(speakerId)}`,
      }, { source: 'conversation-manager', participantId: speakerId });
      return;
    }

    // 3. Respond via slow-loop LLM if autonomous speech is enabled and not already generating
    if (!this.turnManager.autonomousEnabled || this._busy) return;
    await this._respondToUtterance(evt);
  }

  async _respondToUtterance(evt) {
    this._busy = true;
    const speakerId = evt.participantId;
    const profile = this.personality.getProfile();

    try {
      this.turnManager.transition(CONVERSATION_STATES.THINKING, 'generating_response', {
        respondingTo: speakerId,
      });

      // Keep robot visually attentive to speaker while LLM thinks (fast loop stays alive!)
      if (speakerId) {
        this.attention.focus(speakerId, { lock: false });
      }

      // Personality-modulated brief natural pause before speaking
      if (profile.responseDelayMs > 0) {
        await sleep(Math.min(profile.responseDelayMs, 650));
      }

      const compiled = this.compiler.compile({
        window: 45000,
        format: 'robot',
        maxTokens: 1200,
      });

      const interrupted = this.turnManager.consumeInterruptedThought();
      const extraHint = interrupted
        ? `\nNote: Earlier you were interrupted while saying: "${interrupted.originalText}". Briefly weave it back in only if still relevant.`
        : '';

      const t0 = performance.now();
      const response = await this.llm.generate({
        systemPrompt: this.personality.buildSystemPrompt(),
        contextStream: compiled.text + extraHint,
        latestUtterance: evt.data.text,
        speakerName: this.worldState.getDisplayName(speakerId),
        personality: profile,
        worldState: compiled.stateSummary,
      });
      const latencyMs = performance.now() - t0;

      this.bus.publish('llm.metrics', {
        latencyMs: Number(latencyMs.toFixed(1)),
        compressionRatio: compiled.stats.compressionRatio,
        compiledTokens: compiled.stats.compiledTokens,
        provider: response.provider || 'llm',
      }, { source: 'conversation-manager' });

      if (response.text) {
        await this.speak(response.text, {
          targetId: speakerId,
          expression: response.expression || profile.defaultExpression,
        });
      } else {
        this.turnManager.transition(CONVERSATION_STATES.OBSERVING, 'empty_llm_reply');
      }
    } catch (err) {
      console.error('[ConversationManager] Response error:', err);
      this.turnManager.transition(CONVERSATION_STATES.OBSERVING, 'llm_error');
    } finally {
      this._busy = false;
      this._scheduleNewcomerCheck();
    }
  }

  _scheduleNewcomerCheck() {
    if (!this.enabled || !this.turnManager.autonomousEnabled) return;
    if (this._newcomerCheckTimer) clearTimeout(this._newcomerCheckTimer);
    this._newcomerCheckTimer = setTimeout(() => this._checkNewcomerGreeting(), 650);
  }

  async _checkNewcomerGreeting() {
    if (!this.enabled || this._busy || this.awaitingNameForId) return;
    if (!this.turnManager.canInitiateNow()) return;

    const newcomerId = this.turnManager.popPendingNewcomer();
    if (!newcomerId) return;

    this.previousConversationTargetId = this.attention.previousTargetId || this.attention.currentTargetId;
    this.awaitingNameForId = newcomerId;
    this.attention.focus(newcomerId, { lock: true });

    const prompt = this.personality.getNewcomerPrompt();
    await this.speak(prompt, {
      targetId: newcomerId,
      expression: 'curious',
    });
  }

  _onInterruption() {
    if (this.tts && this.tts.isSpeaking()) {
      this.tts.interrupt();
    }
  }

  /**
   * Speak text through configured TTS provider while publishing synchronized
   * `robot.speech.*` events and personality-tuned cadence.
   */
  async speak(text, { targetId = null, expression = null } = {}) {
    const clean = (text || '').trim();
    if (!clean) return;
    const profile = this.personality.getProfile();

    if (targetId) {
      this.bus.publish('attention.target.changed', {
        targetId,
        addressing: targetId,
        mode: this.attention.mode,
      }, { source: 'conversation-manager', participantId: targetId });
    }

    if (expression) {
      this.bus.publish('robot.gesture', {
        gesture: 'express',
        expression,
        description: `Expresses ${expression}`,
      }, { source: 'conversation-manager', participantId: targetId });
    }

    await this.tts.speak(clean, {
      rate: profile.speechRate,
      pitch: profile.speechPitch,
      personality: profile.name,
      targetId,
    });
  }

  reset() {
    this.awaitingNameForId = null;
    this.previousConversationTargetId = null;
    this._busy = false;
    if (this._newcomerCheckTimer) clearTimeout(this._newcomerCheckTimer);
  }

  destroy() {
    if (this._newcomerCheckTimer) clearTimeout(this._newcomerCheckTimer);
    for (const u of this._unsubs) u();
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
