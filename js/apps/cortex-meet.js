/**
 * Cortex Meet — Reference Meeting Assistant Consuming the Social Cortex Context Engine.
 *
 * Modes:
 * - 'observer' (default): Silently monitors the meeting and tracks speaking time,
 *   outstanding questions, decisions, action items, slide context, observable
 *   requests to speak, topic-linked reactions, and searchable history.
 * - 'facilitator' (explicit opt-in): Generates non-intrusive facilitation prompts
 *   (e.g., inviting someone with an unacknowledged raised hand, flagging a
 *   possible point of skepticism/confusion, reminding of unresolved questions).
 *   Never auto-interrupts speech solely because of an uncertain social cue.
 */

const DECISION_PATTERN = /\b(let's go with|we decided|agreed|decision is|we'll charge|final answer|let's lock in|sounds like a plan)\b/i;
const ACTION_PATTERN = /\b(i will|i'll|can you|please send|follow up|action item|by friday|by monday|next step|take care of)\b/i;

export class CortexMeet {
  /**
   * @param {import('../sdk/social-cortex.js').SocialCortex} cortex
   * @param {Object} [options={}]
   */
  constructor(cortex, options = {}) {
    this.cortex = cortex;
    this.mode = options.mode || 'observer'; // 'observer' | 'facilitator'
    this.agenda = options.agenda || [];
    this.suggestions = [];
    this.speakRequests = []; // Observable hand_raise / preparing_to_speak not yet acknowledged
    this.topicReactions = [];
    this._unsubs = [];
    this._bind();
  }

  setMode(mode) {
    this.mode = mode === 'facilitator' ? 'facilitator' : 'observer';
    this.cortex.bus.publish('meeting.mode.changed', { mode: this.mode }, { source: 'cortex-meet', retain: true });
  }

  setAgenda(items) {
    this.agenda = Array.isArray(items) ? items : [];
  }

  _bind() {
    this._unsubs.push(
      this.cortex.on('transcript.final', (evt) => this._onTranscript(evt)),
      this.cortex.on('behavior.detected', (evt) => this._onBehavior(evt)),
      this.cortex.on('context.reaction', (evt) => this._onReaction(evt)),
      this.cortex.on('person.speaking.started', (evt) => {
        // Mark any pending speak request for this person as fulfilled
        this.speakRequests = this.speakRequests.filter((r) => r.participantId !== evt.participantId);
      }),
    );
  }

  _onTranscript(evt) {
    const text = (evt.data.text || '').trim();
    if (!text) return;
    const speakerName = this.cortex.worldState.getDisplayName(evt.participantId);

    if (DECISION_PATTERN.test(text)) {
      this.cortex.bus.publish('meeting.decision', {
        text,
        speakerName,
      }, { source: 'cortex-meet', participantId: evt.participantId, startTime: evt.startTime, relatedEvents: [evt.id] });
    }

    if (ACTION_PATTERN.test(text)) {
      this.cortex.bus.publish('meeting.action_item', {
        text,
        owner: speakerName,
      }, { source: 'cortex-meet', participantId: evt.participantId, startTime: evt.startTime, relatedEvents: [evt.id] });
    }
  }

  _onBehavior(evt) {
    const b = evt.data.behavior;
    if (b === 'hand_raise' || b === 'preparing_to_speak') {
      const name = this.cortex.worldState.getDisplayName(evt.participantId);
      const req = {
        id: evt.id,
        participantId: evt.participantId,
        name,
        behavior: b,
        timestamp: evt.startTime,
        confidence: evt.confidence,
        acknowledged: false,
      };
      this.speakRequests.push(req);
      if (this.speakRequests.length > 10) this.speakRequests.shift();

      if (this.mode === 'facilitator' && b === 'hand_raise') {
        this._emitSuggestion({
          kind: 'invite_speaker',
          participantId: evt.participantId,
          message: `${name} raised their hand (observed, ${Math.round(evt.confidence * 100)}% conf). Consider inviting them at the next pause.`,
          suggestedPrompt: `${name}, it looks like you had your hand up—would you like to jump in?`,
          sourceEventIds: [evt.id],
          autoInterrupt: false,
        });
      }
    }
  }

  _onReaction(evt) {
    const name = this.cortex.worldState.getDisplayName(evt.participantId);
    const entry = {
      id: evt.id,
      participantId: evt.participantId,
      name,
      observation: evt.data.observation,
      possibleInterpretation: evt.data.possibleInterpretation,
      confidence: evt.confidence,
      phrase: evt.data.context?.phrase || null,
      slide: evt.data.screenSummary || null,
      timestamp: evt.startTime,
    };
    this.topicReactions.push(entry);
    if (this.topicReactions.length > 25) this.topicReactions.shift();

    if (
      this.mode === 'facilitator' &&
      (evt.data.possibleInterpretation === 'possible_disagreement' || evt.data.possibleInterpretation === 'possible_surprise_or_skepticism') &&
      evt.confidence >= 0.55
    ) {
      const topicRef = entry.phrase ? `"${entry.phrase}"` : entry.slide || 'the current point';
      this._emitSuggestion({
        kind: 'clarify_reaction',
        participantId: evt.participantId,
        message: `Observed ${entry.observation.replace(/_/g, ' ')} from ${name} near ${topicRef} (possible ${entry.possibleInterpretation.replace(/_/g, ' ')}, ${Math.round(evt.confidence * 100)}% conf).`,
        suggestedPrompt: `${name}, did you want to weigh in on ${topicRef}?`,
        sourceEventIds: [evt.id, ...(evt.relatedEvents || [])],
        autoInterrupt: false,
      });
    }
  }

  _emitSuggestion(suggestion) {
    const full = {
      id: `sug-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      timestamp: this.cortex.clock.now(),
      ...suggestion,
    };
    this.suggestions.push(full);
    if (this.suggestions.length > 20) this.suggestions.shift();

    this.cortex.bus.publish('meeting.facilitator.suggestion', full, {
      source: 'cortex-meet',
      participantId: suggestion.participantId || null,
      relatedEvents: suggestion.sourceEventIds || [],
      epistemic: 'inferred',
    });
  }

  /**
   * Search synchronized meeting history across transcripts, behaviors, reactions, and slides.
   */
  searchHistory(queryText) {
    return this.cortex.timeline.query({ searchText: queryText, limit: 100 });
  }

  /**
   * Return full structured Observer/Facilitator summary for UI or export.
   */
  getSummary() {
    const snap = this.cortex.getWorldState();
    const totalSpeakMs = snap.participants.reduce((sum, p) => sum + (p.speakingTimeMs || 0), 0);
    const speakingBreakdown = snap.participants.map((p) => ({
      id: p.id,
      name: p.name || p.id,
      speakingTimeMs: p.speakingTimeMs || 0,
      sharePct: totalSpeakMs > 0 ? Math.round(((p.speakingTimeMs || 0) / totalSpeakMs) * 100) : 0,
      present: p.present,
    }));

    return {
      mode: this.mode,
      speakingBreakdown,
      outstandingQuestions: snap.outstandingQuestions,
      decisions: snap.decisions,
      actionItems: snap.actionItems,
      screenContext: snap.screenContext,
      speakRequests: [...this.speakRequests],
      topicReactions: this.topicReactions.slice(-10),
      suggestions: this.suggestions.slice(-8),
    };
  }

  reset() {
    this.suggestions = [];
    this.speakRequests = [];
    this.topicReactions = [];
  }

  destroy() {
    for (const u of this._unsubs) u();
  }
}
