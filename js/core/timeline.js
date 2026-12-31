/**
 * Unified Multimodal Semantic Timeline for Social Cortex.
 *
 * Synchronizes transcripts, word timestamps, speaker assignments,
 * visual behaviors, screen/slide changes, robot actions, participant
 * arrivals/departures, and correlated reactions on the shared session clock.
 * Supports late-arriving event insertion and retroactive corrections.
 */

const TIMELINE_TOPICS = new Set([
  'person.entered',
  'person.departed',
  'person.reappeared',
  'person.introduced',
  'person.speaking.started',
  'person.speaking.ended',
  'transcript.final',
  'behavior.detected',
  'context.reaction',
  'conversation.reaction',
  'screen.capture.started',
  'screen.capture.stopped',
  'screen.content.changed',
  'presentation.slide.changed',
  'presentation.text.detected',
  'robot.speech.started',
  'robot.speech.ended',
  'robot.gesture',
  'attention.target.changed',
  'meeting.decision',
  'meeting.action_item',
  'meeting.facilitator.suggestion',
  'annotation.feedback',
]);

export class MultimodalTimeline {
  /**
   * @param {import('./event-bus.js').CortexEventBus} bus
   * @param {Object} [options={}]
   */
  constructor(bus, options = {}) {
    this.bus = bus;
    this.maxEvents = options.maxEvents || 3000;
    this._events = [];
    this._byId = new Map();
    this._unsub = this.bus.subscribe('*', (evt) => this._ingest(evt));
  }

  _ingest(evt) {
    if (!TIMELINE_TOPICS.has(evt.type)) return;

    // Handle retroactive correction / confidence update
    if (evt.supersedes && this._byId.has(evt.supersedes)) {
      const prior = this._byId.get(evt.supersedes);
      prior.supersededBy = evt.id;
    }

    this._byId.set(evt.id, evt);

    // Maintain chronological ordering by startTime (handles late-arriving events)
    const len = this._events.length;
    if (len === 0 || this._events[len - 1].startTime <= evt.startTime) {
      this._events.push(evt);
    } else {
      let idx = len - 1;
      while (idx >= 0 && this._events[idx].startTime > evt.startTime) {
        idx -= 1;
      }
      this._events.splice(idx + 1, 0, evt);
    }

    if (this._events.length > this.maxEvents) {
      const dropped = this._events.shift();
      this._byId.delete(dropped.id);
    }
  }

  /**
   * Query timeline events by window, types, participant, or search text.
   */
  query({
    startMs = 0,
    endMs = Infinity,
    types = null,
    participantId = null,
    includeSuperseded = false,
    searchText = null,
    limit = 500,
  } = {}) {
    const typeSet = Array.isArray(types) ? new Set(types) : null;
    const needle = searchText ? searchText.toLowerCase() : null;

    const results = [];
    for (const evt of this._events) {
      if (evt.startTime < startMs || evt.startTime > endMs) continue;
      if (!includeSuperseded && evt.supersededBy) continue;
      if (typeSet && !typeSet.has(evt.type)) continue;
      if (participantId && evt.participantId !== participantId) continue;
      if (needle) {
        const hay = JSON.stringify(evt.data).toLowerCase();
        if (!hay.includes(needle) && !evt.type.toLowerCase().includes(needle)) continue;
      }
      results.push(evt);
    }
    return results.slice(-limit);
  }

  /**
   * Fetch recent events within `windowMs` before `nowMs`.
   */
  getWindow(nowMs, windowMs = 30000, options = {}) {
    return this.query({
      ...options,
      startMs: Math.max(0, nowMs - windowMs),
      endMs: nowMs,
    });
  }

  /**
   * Retrieve an event by ID.
   */
  getById(id) {
    return this._byId.get(id) || null;
  }

  /**
   * Apply a human annotation/correction to an existing timeline event.
   */
  annotate(eventId, { status, correctedLabel = null, notes = '' } = {}) {
    const target = this._byId.get(eventId);
    if (!target) return null;
    target.annotation = {
      status, // 'confirmed' | 'rejected' | 'corrected'
      correctedLabel,
      notes,
      annotatedAt: Date.now(),
    };
    return this.bus.publish('annotation.feedback', {
      targetEventId: eventId,
      targetType: target.type,
      status,
      correctedLabel,
      notes,
    }, {
      source: 'human-annotator',
      participantId: target.participantId,
      relatedEvents: [eventId],
      epistemic: 'confirmed',
    });
  }

  /**
   * Return all timeline events.
   */
  getAll() {
    return [...this._events];
  }

  clear() {
    this._events = [];
    this._byId.clear();
  }

  destroy() {
    if (this._unsub) this._unsub();
  }
}
