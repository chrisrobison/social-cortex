/**
 * Multimodal Event Correlator for Social Cortex.
 *
 * Associates observed nonverbal behaviors with recent utterances and screen/slide
 * changes within plausible human reaction latency windows.
 *
 * Epistemic discipline:
 * - Strictly separates direct observations from candidate interpretations.
 * - Never claims causality or knowledge of internal emotional states.
 * - Always includes alternative interpretations and temporal offset evidence.
 */

const INTERPRETATION_MAP = {
  head_shake: {
    primary: 'possible_disagreement',
    alternatives: ['confusion', 'emphatic_negation', 'unrelated_movement'],
    baseConfidence: 0.72,
  },
  nod: {
    primary: 'possible_agreement_or_acknowledgment',
    alternatives: ['active_listening_backchannel', 'unrelated_movement'],
    baseConfidence: 0.78,
  },
  eyebrow_raise: {
    primary: 'possible_surprise_or_skepticism',
    alternatives: ['heightened_interest', 'confusion', 'visual_adjustment'],
    baseConfidence: 0.64,
  },
  head_tilt: {
    primary: 'possible_curiosity_or_uncertainty',
    alternatives: ['evaluating_statement', 'postural_shift'],
    baseConfidence: 0.60,
  },
  lean_forward: {
    primary: 'increased_engagement_or_intent_to_speak',
    alternatives: ['reading_screen_closer', 'postural_adjustment'],
    baseConfidence: 0.68,
  },
  hand_raise: {
    primary: 'possible_request_to_speak',
    alternatives: ['pointing_or_gesturing', 'physical_adjustment'],
    baseConfidence: 0.84,
  },
  preparing_to_speak: {
    primary: 'possible_turn_request',
    alternatives: ['hesitation', 'subvocalization'],
    baseConfidence: 0.70,
  },
  looking_away: {
    primary: 'possible_disengagement_or_distraction',
    alternatives: ['checking_notes_or_screen', 'thinking_gaze_aversion'],
    baseConfidence: 0.52,
  },
};

export class MultimodalCorrelator {
  /**
   * @param {import('./event-bus.js').CortexEventBus} bus
   * @param {import('./timeline.js').MultimodalTimeline} timeline
   * @param {import('./world-state.js').WorldState} worldState
   * @param {Object} [options={}]
   */
  constructor(bus, timeline, worldState, options = {}) {
    this.bus = bus;
    this.timeline = timeline;
    this.worldState = worldState;
    this.minLatencyMs = options.minLatencyMs ?? 120;
    this.maxUtteranceWindowMs = options.maxUtteranceWindowMs ?? 5500;
    this.maxScreenWindowMs = options.maxScreenWindowMs ?? 8000;
    this._unsub = this.bus.subscribe('behavior.detected', (evt) => this._correlateBehavior(evt));
  }

  _correlateBehavior(behaviorEvt) {
    const behavior = behaviorEvt.data?.behavior;
    const mapping = INTERPRETATION_MAP[behavior];
    if (!mapping) return;

    const now = behaviorEvt.startTime;
    const participantId = behaviorEvt.participantId;

    // Look for recent utterances (preferring utterances from OTHER speakers or robot)
    const recentUtterances = this.timeline.query({
      startMs: Math.max(0, now - this.maxUtteranceWindowMs),
      endMs: now,
      types: ['transcript.final', 'robot.speech.started'],
    });

    let matchedUtterance = null;
    for (let i = recentUtterances.length - 1; i >= 0; i -= 1) {
      const u = recentUtterances[i];
      const offset = now - u.endTime;
      const startOffset = now - u.startTime;
      if (startOffset >= this.minLatencyMs && u.participantId !== participantId) {
        matchedUtterance = { event: u, offsetMs: Math.max(0, offset >= 0 ? offset : startOffset) };
        break;
      }
    }

    // Look for recent screen/slide changes
    const recentScreens = this.timeline.query({
      startMs: Math.max(0, now - this.maxScreenWindowMs),
      endMs: now,
      types: ['presentation.slide.changed', 'screen.content.changed', 'presentation.text.detected'],
    });
    const matchedScreen = recentScreens.length > 0 ? recentScreens[recentScreens.length - 1] : null;

    if (!matchedUtterance && !matchedScreen && behavior !== 'hand_raise' && behavior !== 'preparing_to_speak') {
      return;
    }

    // Compute calibrated reaction confidence incorporating detection confidence & temporal decay
    const temporalOffsetMs = matchedUtterance
      ? matchedUtterance.offsetMs
      : matchedScreen
        ? Math.max(0, now - matchedScreen.startTime)
        : 0;

    const decay = Math.exp(-temporalOffsetMs / 4500);
    const combinedConfidence = Number(
      Math.min(0.95, Math.max(0.25, mapping.baseConfidence * (behaviorEvt.confidence || 0.8) * (0.65 + 0.35 * decay))).toFixed(2)
    );

    const relatedEvents = [behaviorEvt.id];
    if (matchedUtterance) relatedEvents.push(matchedUtterance.event.id);
    if (matchedScreen) relatedEvents.push(matchedScreen.id);

    const contextPayload = matchedUtterance
      ? {
          speakerId: matchedUtterance.event.participantId || 'robot',
          speakerName: this.worldState.getDisplayName(matchedUtterance.event.participantId || 'robot'),
          utteranceId: matchedUtterance.event.data?.utteranceId || matchedUtterance.event.id,
          phrase: matchedUtterance.event.data?.text || '',
          reactionLatencyMs: temporalOffsetMs,
        }
      : null;

    const reactionPayload = {
      participantId,
      observation: behavior,
      possibleInterpretation: mapping.primary,
      interpretation: mapping.primary,
      confidence: combinedConfidence,
      relatedUtterance: matchedUtterance ? (matchedUtterance.event.data?.utteranceId || matchedUtterance.event.id) : null,
      relatedScreenEvent: matchedScreen ? matchedScreen.id : null,
      screenSummary: matchedScreen?.data?.summary || null,
      temporalOffsetMs,
      alternativeInterpretations: [...mapping.alternatives],
      context: contextPayload,
      epistemicNote: 'Candidate temporal correlation — not proof of causation or internal state.',
    };

    // Publish canonical Context Engine event
    this.bus.publish('context.reaction', reactionPayload, {
      source: 'correlator',
      participantId,
      startTime: behaviorEvt.startTime,
      endTime: behaviorEvt.endTime,
      confidence: combinedConfidence,
      relatedEvents,
      epistemic: 'inferred',
    });

    // Publish conversation-domain alias for backward compatibility with original spec
    this.bus.publish('conversation.reaction', reactionPayload, {
      source: 'correlator',
      participantId,
      startTime: behaviorEvt.startTime,
      endTime: behaviorEvt.endTime,
      confidence: combinedConfidence,
      relatedEvents,
      epistemic: 'inferred',
    });
  }

  destroy() {
    if (this._unsub) this._unsub();
  }
}
