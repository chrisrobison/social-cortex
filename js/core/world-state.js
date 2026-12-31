/**
 * Shared World State (Room State) for Social Cortex.
 *
 * Maintains the live, continuously updated representation of the environment
 * SEPARATELY from historical event logs. Emits diff-aware state updates so
 * downstream consumers are not spammed with unchanged observations.
 */

export class WorldState {
  /**
   * @param {import('./event-bus.js').CortexEventBus} bus
   * @param {import('./session-clock.js').SessionClock} clock
   */
  constructor(bus, clock) {
    this.bus = bus;
    this.clock = clock;

    this.participants = new Map();
    this.activeSpeakerId = null;
    this.estimatedAddresseeId = null;
    this.robotFocus = {
      lookingAt: null,
      listeningTo: null,
      addressing: null,
      mode: 'group-conversation',
    };
    this.conversationState = 'IDLE';
    this.activeTopic = null;
    this.screenContext = {
      capturing: false,
      currentSlideSummary: null,
      detectedText: '',
      lastSlideChangeAt: null,
      slideCount: 0,
      lastEventId: null,
    };
    this.recentStatements = [];
    this.outstandingQuestions = [];
    this.decisions = [];
    this.actionItems = [];
    this.significantObjects = [];
    this.lastRobotAction = null;

    this._lastStateHash = '';
    this._unsubs = [];
    this._bindEvents();
  }

  _bindEvents() {
    this._unsubs.push(
      this.bus.subscribe('person.entered', (evt) => this._onPersonEntered(evt)),
      this.bus.subscribe('person.reappeared', (evt) => this._onPersonReappeared(evt)),
      this.bus.subscribe('person.departed', (evt) => this._onPersonDeparted(evt)),
      this.bus.subscribe('person.introduced', (evt) => this._onPersonIntroduced(evt)),
      this.bus.subscribe('person.position.updated', (evt) => this._onPersonUpdated(evt)),
      this.bus.subscribe('person.attention.updated', (evt) => this._onAttentionUpdated(evt)),
      this.bus.subscribe('person.speaking.started', (evt) => this._onSpeakingStarted(evt)),
      this.bus.subscribe('person.speaking.ended', (evt) => this._onSpeakingEnded(evt)),
      this.bus.subscribe('behavior.detected', (evt) => this._onBehaviorDetected(evt)),
      this.bus.subscribe('transcript.final', (evt) => this._onTranscriptFinal(evt)),
      this.bus.subscribe('attention.target.changed', (evt) => this._onRobotFocusChanged(evt)),
      this.bus.subscribe('conversation.state.changed', (evt) => {
        this.conversationState = evt.data.state || this.conversationState;
        this._emitStateIfChanged();
      }),
      this.bus.subscribe('conversation.topic.updated', (evt) => {
        this.activeTopic = evt.data.topic || null;
        this._emitStateIfChanged();
      }),
      this.bus.subscribe('screen.capture.started', () => {
        this.screenContext.capturing = true;
        this._emitStateIfChanged();
      }),
      this.bus.subscribe('screen.capture.stopped', () => {
        this.screenContext.capturing = false;
        this._emitStateIfChanged();
      }),
      this.bus.subscribe('presentation.slide.changed', (evt) => {
        this.screenContext.slideCount += 1;
        this.screenContext.lastSlideChangeAt = evt.startTime;
        this.screenContext.lastEventId = evt.id;
        if (evt.data.summary) this.screenContext.currentSlideSummary = evt.data.summary;
        if (evt.data.text) this.screenContext.detectedText = evt.data.text;
        this._emitStateIfChanged();
      }),
      this.bus.subscribe('presentation.text.detected', (evt) => {
        if (evt.data.summary) this.screenContext.currentSlideSummary = evt.data.summary;
        if (evt.data.text) this.screenContext.detectedText = evt.data.text;
        this.screenContext.lastEventId = evt.id;
        this._emitStateIfChanged();
      }),
      this.bus.subscribe('robot.speech.started', (evt) => {
        this.lastRobotAction = { type: 'speech', text: evt.data.text, timestamp: evt.startTime };
        this._emitStateIfChanged();
      }),
      this.bus.subscribe('meeting.decision', (evt) => {
        this.decisions.push({ id: evt.id, text: evt.data.text, timestamp: evt.startTime, speakerId: evt.participantId });
        if (this.decisions.length > 30) this.decisions.shift();
        this._emitStateIfChanged();
      }),
      this.bus.subscribe('meeting.action_item', (evt) => {
        this.actionItems.push({ id: evt.id, text: evt.data.text, owner: evt.data.owner || null, timestamp: evt.startTime });
        if (this.actionItems.length > 30) this.actionItems.shift();
        this._emitStateIfChanged();
      }),
      this.bus.subscribe('meeting.question.resolved', (evt) => {
        const qId = evt.data.questionId;
        this.outstandingQuestions = this.outstandingQuestions.filter((q) => q.id !== qId);
        this._emitStateIfChanged();
      }),
    );
  }

  _ensureParticipant(id, ts = this.clock.now()) {
    if (!this.participants.has(id)) {
      this.participants.set(id, {
        id,
        name: null,
        present: true,
        firstSeen: ts,
        lastSeen: ts,
        position: { x: 0.5, y: 0.5, width: 0.15, height: 0.2, depth: 1.0 },
        headPose: { yaw: 0, pitch: 0, roll: 0 },
        gaze: { bearing: 0, strength: 0, lookingAtCamera: false },
        posture: { leaningForward: false, torsoScale: 1.0, handRaised: false },
        speakingProbability: 0,
        isSpeaking: false,
        speakingTimeMs: 0,
        _speakingStartedAt: null,
        attentionPriority: 0,
        observations: [],
        conversationHistory: [],
        metadata: {},
      });
    }
    return this.participants.get(id);
  }

  _onPersonEntered(evt) {
    const id = evt.participantId || evt.data.id;
    const p = this._ensureParticipant(id, evt.startTime);
    p.present = true;
    p.firstSeen = p.firstSeen || evt.startTime;
    p.lastSeen = evt.startTime;
    if (evt.data.name) p.name = evt.data.name;
    if (evt.data.position) p.position = { ...p.position, ...evt.data.position };
    if (evt.data.headPose) p.headPose = { ...p.headPose, ...evt.data.headPose };
    if (evt.data.gaze) p.gaze = { ...p.gaze, ...evt.data.gaze };
    this._emitStateIfChanged();
  }

  _onPersonReappeared(evt) {
    const id = evt.participantId || evt.data.id;
    const p = this._ensureParticipant(id, evt.startTime);
    p.present = true;
    p.lastSeen = evt.startTime;
    if (evt.data.position) p.position = { ...p.position, ...evt.data.position };
    this._emitStateIfChanged();
  }

  _onPersonDeparted(evt) {
    const id = evt.participantId || evt.data.id;
    const p = this.participants.get(id);
    if (!p) return;
    p.present = false;
    p.isSpeaking = false;
    p.speakingProbability = 0;
    if (p._speakingStartedAt !== null) {
      p.speakingTimeMs += Math.max(0, evt.startTime - p._speakingStartedAt);
      p._speakingStartedAt = null;
    }
    if (this.activeSpeakerId === id) this.activeSpeakerId = null;
    this._emitStateIfChanged();
  }

  _onPersonIntroduced(evt) {
    const id = evt.participantId || evt.data.id;
    if (!id) return;
    const p = this._ensureParticipant(id, evt.startTime);
    p.name = evt.data.name;
    if (evt.data.source) p.metadata.namedBy = evt.data.source;
    this._emitStateIfChanged();
  }

  _onPersonUpdated(evt) {
    const id = evt.participantId || evt.data.id;
    if (!id) return;
    const p = this._ensureParticipant(id, evt.startTime);
    p.present = true;
    p.lastSeen = evt.startTime;
    if (evt.data.position) p.position = { ...p.position, ...evt.data.position };
    if (evt.data.headPose) p.headPose = { ...p.headPose, ...evt.data.headPose };
    if (evt.data.gaze) p.gaze = { ...p.gaze, ...evt.data.gaze };
    if (evt.data.posture) p.posture = { ...p.posture, ...evt.data.posture };
    if (typeof evt.data.speakingProbability === 'number') {
      p.speakingProbability = evt.data.speakingProbability;
    }
  }

  _onAttentionUpdated(evt) {
    const id = evt.participantId || evt.data.id;
    const p = this.participants.get(id);
    if (!p) return;
    if (typeof evt.data.attentionPriority === 'number') {
      p.attentionPriority = evt.data.attentionPriority;
    }
  }

  _onSpeakingStarted(evt) {
    const id = evt.participantId || evt.data.participantId;
    if (!id) return;
    const p = this._ensureParticipant(id, evt.startTime);
    p.isSpeaking = true;
    p.speakingProbability = Math.max(p.speakingProbability, evt.confidence || 0.8);
    if (p._speakingStartedAt === null) {
      p._speakingStartedAt = evt.startTime;
    }
    this.activeSpeakerId = id;
    this.robotFocus.listeningTo = id;

    // Estimate addressee from gaze/head yaw
    this.estimatedAddresseeId = this._estimateAddressee(p);
    this._emitStateIfChanged();
  }

  _onSpeakingEnded(evt) {
    const id = evt.participantId || evt.data.participantId;
    const p = this.participants.get(id);
    if (p) {
      p.isSpeaking = false;
      p.speakingProbability = 0.05;
      if (p._speakingStartedAt !== null) {
        p.speakingTimeMs += Math.max(0, evt.startTime - p._speakingStartedAt);
        p._speakingStartedAt = null;
      }
    }
    if (this.activeSpeakerId === id) {
      this.activeSpeakerId = null;
    }
    this._emitStateIfChanged();
  }

  _onBehaviorDetected(evt) {
    const id = evt.participantId || evt.data.participantId;
    if (!id) return;
    const p = this._ensureParticipant(id, evt.startTime);
    p.observations.push({
      id: evt.id,
      behavior: evt.data.behavior,
      timestamp: evt.startTime,
      duration: evt.data.duration || (evt.endTime - evt.startTime),
      confidence: evt.confidence,
      evidence: evt.data.evidence || {},
    });
    if (p.observations.length > 25) p.observations.shift();

    if (evt.data.behavior === 'hand_raise') p.posture.handRaised = true;
    if (evt.data.behavior === 'lean_forward') p.posture.leaningForward = true;
    this._emitStateIfChanged();
  }

  _onTranscriptFinal(evt) {
    const text = (evt.data.text || '').trim();
    if (!text) return;
    const id = evt.participantId || this.activeSpeakerId || 'unknown';
    const entry = {
      id: evt.id,
      utteranceId: evt.data.utteranceId || evt.id,
      participantId: id,
      speakerName: this.getDisplayName(id),
      text,
      timestamp: evt.startTime,
      confidence: evt.confidence,
    };
    this.recentStatements.push(entry);
    if (this.recentStatements.length > 30) this.recentStatements.shift();

    const p = this.participants.get(id);
    if (p) {
      p.conversationHistory.push(entry);
      if (p.conversationHistory.length > 30) p.conversationHistory.shift();
    }

    // Track explicit questions
    if (text.endsWith('?') || /^(who|what|when|where|why|how|should|could|would|can|do we|is it|are we)\b/i.test(text)) {
      this.outstandingQuestions.push({
        id: evt.id,
        participantId: id,
        speakerName: this.getDisplayName(id),
        text,
        timestamp: evt.startTime,
      });
      if (this.outstandingQuestions.length > 15) this.outstandingQuestions.shift();
    }

    this._emitStateIfChanged();
  }

  _onRobotFocusChanged(evt) {
    if (evt.data.targetId !== undefined) this.robotFocus.lookingAt = evt.data.targetId;
    if (evt.data.mode) this.robotFocus.mode = evt.data.mode;
    if (evt.data.addressing !== undefined) this.robotFocus.addressing = evt.data.addressing;
    this._emitStateIfChanged();
  }

  _estimateAddressee(speaker) {
    // If speaker looks near the camera/robot (|yaw| < 18 deg), assume addressing robot or group
    const yaw = speaker.headPose?.yaw ?? 0;
    if (Math.abs(yaw) < 18) return 'robot';
    // Otherwise pick nearest present participant in gaze direction
    let best = 'group';
    let bestScore = Infinity;
    for (const other of this.participants.values()) {
      if (!other.present || other.id === speaker.id) continue;
      const dx = other.position.x - speaker.position.x;
      if ((yaw > 0 && dx > 0) || (yaw < 0 && dx < 0)) {
        const dist = Math.abs(dx);
        if (dist < bestScore) {
          bestScore = dist;
          best = other.id;
        }
      }
    }
    return best;
  }

  /**
   * Manually set a participant's name (fallback / UI action).
   */
  setParticipantName(participantId, name, source = 'manual') {
    if (!this.participants.has(participantId)) return false;
    this.bus.publish('person.introduced', {
      id: participantId,
      name: name.trim(),
      source,
    }, {
      source: 'world-state',
      participantId,
      epistemic: 'confirmed',
    });
    return true;
  }

  /**
   * Get human-friendly display name for a participant ID.
   */
  getDisplayName(participantId) {
    if (!participantId) return 'Unknown';
    if (participantId === 'robot' || participantId === 'agent') return 'AGENT';
    const p = this.participants.get(participantId);
    if (!p) return participantId;
    return p.name || p.id;
  }

  /**
   * Return array of all participants (optionally only present ones).
   */
  getParticipants({ presentOnly = false } = {}) {
    const list = Array.from(this.participants.values());
    return presentOnly ? list.filter((p) => p.present) : list;
  }

  /**
   * Return a serializable snapshot of current world state.
   */
  getSnapshot() {
    const now = this.clock.now();
    const participants = this.getParticipants().map((p) => {
      const liveSpeakingMs = p._speakingStartedAt !== null
        ? p.speakingTimeMs + Math.max(0, now - p._speakingStartedAt)
        : p.speakingTimeMs;
      return {
        id: p.id,
        name: p.name,
        present: p.present,
        firstSeen: p.firstSeen,
        lastSeen: p.lastSeen,
        position: { ...p.position },
        headPose: { ...p.headPose },
        gaze: { ...p.gaze },
        posture: { ...p.posture },
        speakingProbability: Number(p.speakingProbability.toFixed(2)),
        isSpeaking: p.isSpeaking,
        speakingTimeMs: liveSpeakingMs,
        attentionPriority: Number(p.attentionPriority.toFixed(3)),
        recentObservations: p.observations.slice(-5),
      };
    });

    return {
      timestamp: now,
      conversationState: this.conversationState,
      activeSpeakerId: this.activeSpeakerId,
      estimatedAddresseeId: this.estimatedAddresseeId,
      robotFocus: { ...this.robotFocus },
      activeTopic: this.activeTopic,
      screenContext: { ...this.screenContext },
      participants,
      presentCount: participants.filter((p) => p.present).length,
      outstandingQuestions: this.outstandingQuestions.slice(-5),
      decisions: this.decisions.slice(-5),
      actionItems: this.actionItems.slice(-5),
      lastRobotAction: this.lastRobotAction,
    };
  }

  _emitStateIfChanged() {
    const snapshot = this.getSnapshot();
    const hash = JSON.stringify({
      cs: snapshot.conversationState,
      as: snapshot.activeSpeakerId,
      ea: snapshot.estimatedAddresseeId,
      rf: snapshot.robotFocus,
      at: snapshot.activeTopic,
      sc: snapshot.screenContext.currentSlideSummary,
      p: snapshot.participants.map((p) => [p.id, p.name, p.present, p.isSpeaking]),
      q: snapshot.outstandingQuestions.length,
      d: snapshot.decisions.length,
    });
    if (hash === this._lastStateHash) return;
    this._lastStateHash = hash;
    this.bus.publish('world.state.updated', snapshot, {
      source: 'world-state',
      retain: true,
      epistemic: 'derived',
    });
  }

  reset() {
    this.participants.clear();
    this.activeSpeakerId = null;
    this.estimatedAddresseeId = null;
    this.robotFocus = { lookingAt: null, listeningTo: null, addressing: null, mode: 'group-conversation' };
    this.conversationState = 'IDLE';
    this.activeTopic = null;
    this.screenContext = {
      capturing: false,
      currentSlideSummary: null,
      detectedText: '',
      lastSlideChangeAt: null,
      slideCount: 0,
      lastEventId: null,
    };
    this.recentStatements = [];
    this.outstandingQuestions = [];
    this.decisions = [];
    this.actionItems = [];
    this._lastStateHash = '';
  }

  destroy() {
    for (const unsub of this._unsubs) unsub();
    this._unsubs = [];
  }
}
