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
import { classifyAddressee, segmentUtterance } from './addressee.js';

const ANSWER_WINDOW_MS = 15000;
const NARRATION_GAP_MS = 6000;
const FORGET_ME = /(?<!(?:don't|do not|never|won't) )\b(forget (about )?me\b|forget my (face|name|info|information|data)|(don't|do not) remember me\b|delete my (data|info|information|face|record))/i;
const YES = /^(um+[,\s]+|oh[,\s]+)?(yes|yeah|yep|yup|sure|okay|ok|please do|go ahead|absolutely|of course|sounds good|that's fine)\b/i;
const NEGATION = /\b(no|nope|not|don't|do not|never|rather not)\b/i;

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
    this.expecting = null; // { id, kind: 'answer' | 'consent', until }
    this._levels = []; // recent microphone loudness
    this._usualLevel = new Map(); // participantId -> loudness when talking to the robot
    this._narrating = new Map(); // participantId -> time they were last explaining to the room

    this._unsubs = [
      this.bus.subscribe('audio.level', (evt) => {
        this._levels.push({ t: evt.startTime, rms: evt.data.rms, voiced: evt.data.vadActive });
        if (this._levels.length > 450) this._levels.shift(); // ~30s
      }),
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
    const heard = (evt.data.text || '').trim();
    if (!heard) return;
    if (this.expecting && this.clock.now() > this.expecting.until) this._stopExpecting();

    if (FORGET_ME.test(heard)) {
      await this._forgetMe(evt);
      return;
    }

    const { speakerId, text } = this._directedSpeech(evt);
    if (!text) return;
    evt = { ...evt, participantId: speakerId, data: { ...evt.data, text } };

    const expected = this.expecting;
    if (expected?.id === speakerId) this.expecting = null;
    if (expected?.kind === 'consent' && expected.id === speakerId) {
      if (await this._handleConsent(evt)) return;
    }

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
      this.expecting = null;
      if (this.tracker && targetId) {
        this.tracker.introduce(targetId, introducedName, 'speech');
      } else if (targetId) {
        this.worldState.setParticipantName(targetId, introducedName, 'speech');
      }

      if (awaitingForSpeaker || wasUnnamedNewcomer) {
        // Focus on newcomer, deliver personality-driven response, then return attention
        if (targetId) this.attention.focus(targetId, { lock: true });
        const ask = this._shouldAskConsent(targetId);
        const reply = this.personality.getLateGreeting(introducedName)
          + (ask ? ' Would you like me to remember your face and name for next time? You can say "forget me" any time.' : '');
        await this.speak(reply, { targetId, expression: this.personality.getProfile().defaultExpression });
        if (ask) this.expecting = { id: targetId, kind: 'consent', strict: true, until: this.clock.now() + ANSWER_WINDOW_MS };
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

      if (response.text && !/^\W*<silent>/i.test(response.text)) {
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
    if (this.expecting && this.clock.now() > this.expecting.until) this._stopExpecting();
    if (!this.enabled || this._busy || this.awaitingNameForId || this.expecting?.strict) return;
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

    // A question puts the floor with the person asked; others are not answering it
    // (Only when clearly aimed at them: asking their name, or using it. Others can answer open questions.)
    if (targetId && clean.includes('?')) {
      const name = this.worldState.participants.get(targetId)?.name;
      const strict = this.awaitingNameForId === targetId || Boolean(name && clean.includes(name));
      this.expecting = { id: targetId, kind: 'answer', strict, until: this.clock.now() + ANSWER_WINDOW_MS };
    }
  }

  _stopExpecting() {
    this.expecting = null;
    this.awaitingNameForId = null;
  }

  /** Who said it, and only the part meant for the robot. */
  _directedSpeech(evt) {
    const expected = this.expecting;
    let speakerId = evt.participantId;
    const named = /\b(robot|cortex|hey ai)\b/i.test(evt.data.text);

    // A newcomer may introduce themselves while someone else is being asked something other than a name
    const newcomerIntro = !this.awaitingNameForId && speakerId
      && !this.worldState.participants.get(speakerId)?.name
      && Boolean(extractIntroducedName(evt.data.text));

    if (expected?.strict && !newcomerIntro) {
      const moved = this._mouthMoved(expected.id, evt.startTime, evt.endTime);
      const sure = ['audiovisual', 'manual', 'explicit'].includes(evt.data.attributionMode);
      if (moved === true) speakerId = expected.id;
      // Someone else: ignore unless they call the robot by name
      else if ((sure && speakerId !== expected.id) || (moved === false && speakerId === expected.id && !sure)) {
        if (!named) return this._ignore(speakerId, evt.data.text, ['not_the_person_asked']);
      }
    }

    const segments = segmentUtterance({
      text: evt.data.text, words: evt.data.words, startTime: evt.startTime, endTime: evt.endTime,
    }).map((s) => ({
      ...s,
      facing: this._facing(speakerId, s.startTime, s.endTime),
      level: this._relativeLevel(speakerId, s.startTime, s.endTime),
    }));
    const lastNarration = this._narrating.get(speakerId);
    const result = classifyAddressee(segments, {
      answering: expected?.id === speakerId || newcomerIntro,
      narrating: lastNarration !== undefined && evt.startTime - lastNarration < NARRATION_GAP_MS,
    });

    if (result.narrating) this._narrating.set(speakerId, evt.endTime ?? evt.startTime);
    else this._narrating.delete(speakerId);

    for (const s of result.segments.filter((x) => x.directed)) {
      const rms = this._rms(s.startTime, s.endTime);
      if (rms === null) continue;
      const usual = this._usualLevel.get(speakerId);
      this._usualLevel.set(speakerId, usual ? usual * 0.7 + rms * 0.3 : rms);
    }

    if (result.aside) {
      this._ignore(speakerId, result.aside, [...new Set(result.segments.filter((s) => !s.directed).flatMap((s) => s.reasons))]);
    }
    return { speakerId, text: result.directed };
  }

  _ignore(speakerId, text, reasons) {
    this.bus.publish('conversation.speech.ignored', { participantId: speakerId, text, reasons }, {
      source: 'conversation-manager', participantId: speakerId, epistemic: 'inferred',
    });
    return { speakerId, text: '' };
  }

  _samples(id, start, end = start) {
    return (this.tracker?.getFeatureBuffer?.(id) || [])
      .filter((s) => s.isFresh && s.timestamp >= start - 200 && s.timestamp <= end + 100);
  }

  _facing(id, start, end) {
    const samples = this._samples(id, start, end);
    if (samples.length < 2) return null;
    return samples.filter((s) => Math.abs(s.headPose.yaw) < 22 && Math.abs(s.headPose.pitch) < 25).length / samples.length;
  }

  /** true/false when the camera saw enough to tell, otherwise null. */
  _mouthMoved(id, start, end) {
    const m = this._samples(id, start, end).map((s) => s.mouthOpenness);
    if (m.length < 5) return null;
    const mean = m.reduce((a, b) => a + b, 0) / m.length;
    const spread = Math.sqrt(m.reduce((a, b) => a + (b - mean) ** 2, 0) / m.length);
    return spread >= 0.03;
  }

  _rms(start, end = start) {
    const v = this._levels.filter((l) => l.voiced && l.t >= start && l.t <= end).map((l) => l.rms);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  }

  _relativeLevel(id, start, end) {
    const rms = this._rms(start, end);
    const usual = this._usualLevel.get(id);
    return rms === null || !usual ? null : rms / usual;
  }

  /** Whether we know who spoke well enough to act on their data. */
  _sureWhoSpoke(evt) {
    const present = this.worldState.getParticipants({ presentOnly: true });
    return (present.length === 1 && present[0].id === evt.participantId)
      || ['audiovisual', 'manual', 'explicit'].includes(evt.data.attributionMode)
      || this._mouthMoved(evt.participantId, evt.startTime, evt.endTime) === true;
  }

  _shouldAskConsent(id) {
    return Boolean(id && this.tracker?.memory?.t3OptIn && this.tracker.getTrack(id) && this.tracker.getConsent(id) === null);
  }

  /** Returns true if the reply was a yes or no. Anything unclear stores nothing. */
  async _handleConsent(evt) {
    const text = evt.data.text;
    // A longer sentence is about something else, even if it opens with "okay"
    if (text.split(/\s+/).length > 8) return false;
    const no = NEGATION.test(text);
    const yes = !no && YES.test(text) && this._sureWhoSpoke(evt);
    if (!yes && !no) return false;
    this.tracker.setConsent(evt.participantId, yes, 'spoken');
    await this.speak(yes ? "Done. I'll remember you." : "No problem. I won't save anything.", { targetId: evt.participantId });
    return true;
  }

  async _forgetMe(evt) {
    const id = evt.participantId;
    if (!this.tracker?.getTrack?.(id) || !this._sureWhoSpoke(evt)) {
      await this.speak("I'm not sure who asked. Please say it again facing me, or use Forget on your card.");
      return;
    }
    if (this.expecting?.id === id) this._stopExpecting();
    await this.tracker.forget(id);
    await this.speak("Okay. I've deleted anything I had saved about you, and I won't save it again.", { targetId: id });
  }

  reset() {
    this._stopExpecting();
    this._levels = [];
    this._usualLevel.clear();
    this._narrating.clear();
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
