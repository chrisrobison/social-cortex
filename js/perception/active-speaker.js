/**
 * Audiovisual Active Speaker Attribution for Social Cortex.
 *
 * Correlates acoustic VAD + ASR speaker diarization labels with per-participant
 * visual lip-movement activity (`visible_speaking` / mouth openness variance)
 * to estimate who is speaking.
 *
 * Important caveat enforced explicitly in metadata:
 * A single mixed laptop microphone stream provides active speaker attribution,
 * NOT reliable acoustic source separation of simultaneous speakers.
 * Includes a reliable manual override fallback (`setManualSpeaker`).
 */

import { SelfEchoFilter } from './self-echo.js';

let utteranceSeq = 0;

export class ActiveSpeakerAttributor {
  /**
   * @param {import('../core/event-bus.js').CortexEventBus} bus
   * @param {import('../core/session-clock.js').SessionClock} clock
   * @param {import('../core/world-state.js').WorldState} worldState
   */
  constructor(bus, clock, worldState) {
    this.bus = bus;
    this.clock = clock;
    this.worldState = worldState;
    this.selfEcho = new SelfEchoFilter(bus, clock);

    this._mouthActivity = new Map(); // participantId -> { score, lastTs }
    this._diarizationToParticipant = new Map(); // diarization speaker ID -> participantId
    this._manualOverrideId = null;
    this._currentSpeakerId = null;
    this._vadActive = false;
    this._lastAudioOnlyEstimate = null;

    this._unsubs = [
      this.bus.subscribe('person.position.updated', (evt) => this._onVisualMouth(evt)),
      this.bus.subscribe('behavior.detected', (evt) => {
        if (evt.data.behavior === 'visible_speaking') {
          this._mouthActivity.set(evt.participantId, {
            score: Math.max(0.75, evt.confidence || 0.8),
            lastTs: evt.startTime,
          });
        }
      }),
      this.bus.subscribe('audio.vad.started', (evt) => this._onVadStarted(evt)),
      this.bus.subscribe('audio.vad.ended', (evt) => this._onVadEnded(evt)),
      this.bus.subscribe('transcript.raw', (evt) => this._onRawTranscript(evt)),
    ];
  }

  _onVisualMouth(evt) {
    const id = evt.participantId;
    if (!id) return;
    const prev = this._mouthActivity.get(id) || { score: 0, lastMouth: 0, lastTs: evt.startTime };
    const mouth = evt.data.mouthOpenness ?? 0;
    const delta = Math.abs(mouth - (prev.lastMouth ?? mouth));
    // Smooth mouth motion energy
    const instant = Math.min(1, delta * 6 + Math.max(0, mouth - 0.12) * 1.4);
    const score = prev.score * 0.65 + instant * 0.35;
    this._mouthActivity.set(id, { score, lastMouth: mouth, lastTs: evt.startTime });
  }

  /**
   * Manually assign active speaker (reliable fallback when automatic attribution is uncertain).
   */
  setManualSpeaker(participantId) {
    this._manualOverrideId = participantId || null;
  }

  /**
   * Estimate the active speaker using both audiovisual and audio-only baselines
   * so we can measure audiovisual vs audio-only attribution performance.
   */
  estimateSpeaker({ diarizationSpeaker = null, explicitParticipantId = null, now = this.clock.now() } = {}) {
    if (explicitParticipantId) {
      return {
        participantId: explicitParticipantId,
        confidence: 0.96,
        attributionMode: 'explicit',
        audioOnlyCandidate: explicitParticipantId,
        simultaneousSpeechWarning: false,
      };
    }

    if (this._manualOverrideId) {
      return {
        participantId: this._manualOverrideId,
        confidence: 1.0,
        attributionMode: 'manual',
        audioOnlyCandidate: this._manualOverrideId,
        simultaneousSpeechWarning: false,
      };
    }

    const present = this.worldState.getParticipants({ presentOnly: true });
    if (present.length === 0) {
      return {
        participantId: 'participant-unknown',
        confidence: 0.25,
        attributionMode: 'audio-only',
        audioOnlyCandidate: 'participant-unknown',
        simultaneousSpeechWarning: false,
      };
    }

    // Audio-only baseline: diarization map or most recently seen participant
    const audioOnlyCandidate =
      (diarizationSpeaker !== null && this._diarizationToParticipant.get(diarizationSpeaker)) ||
      this._currentSpeakerId ||
      present[0].id;

    // Single present participant: high confidence audiovisual match
    if (present.length === 1) {
      const only = present[0];
      if (diarizationSpeaker !== null) this._diarizationToParticipant.set(diarizationSpeaker, only.id);
      return {
        participantId: only.id,
        confidence: 0.9,
        attributionMode: 'audiovisual',
        audioOnlyCandidate,
        simultaneousSpeechWarning: false,
      };
    }

    // Multi-participant audiovisual scoring
    const scored = present.map((p) => {
      const m = this._mouthActivity.get(p.id);
      const freshMouth = m && now - m.lastTs < 1400 ? m.score : 0;
      const diarBonus = diarizationSpeaker !== null && this._diarizationToParticipant.get(diarizationSpeaker) === p.id ? 0.25 : 0;
      const gazeBonus = p.gaze?.lookingAtCamera ? 0.1 : 0;
      const total = freshMouth * 0.7 + diarBonus + gazeBonus;
      return { id: p.id, score: total, mouth: freshMouth };
    }).sort((a, b) => b.score - a.score);

    const best = scored[0];
    const second = scored[1];
    const simultaneousSpeechWarning = Boolean(best && second && best.mouth > 0.35 && second.mouth > 0.35);

    if (best && best.mouth > 0.14) {
      if (diarizationSpeaker !== null && !simultaneousSpeechWarning) {
        this._diarizationToParticipant.set(diarizationSpeaker, best.id);
      }
      const margin = second ? Math.max(0, best.score - second.score) : best.score;
      const confidence = Math.min(0.92, Math.max(0.45, 0.55 + margin * 0.7 - (simultaneousSpeechWarning ? 0.2 : 0)));
      return {
        participantId: best.id,
        confidence: Number(confidence.toFixed(2)),
        attributionMode: 'audiovisual',
        audioOnlyCandidate,
        simultaneousSpeechWarning,
      };
    }

    // Fall back to audio-only when mouth motion isn't visually distinct
    return {
      participantId: audioOnlyCandidate,
      confidence: 0.48,
      attributionMode: 'audio-only',
      audioOnlyCandidate,
      simultaneousSpeechWarning,
    };
  }

  _onVadStarted(evt) {
    this._vadActive = true;
    const est = this.estimateSpeaker({ now: evt.startTime });
    if (this._currentSpeakerId && this._currentSpeakerId !== est.participantId) {
      this.bus.publish('person.speaking.ended', {
        participantId: this._currentSpeakerId,
      }, { source: 'active-speaker', participantId: this._currentSpeakerId, startTime: evt.startTime });
    }
    this._currentSpeakerId = est.participantId;
    this.bus.publish('person.speaking.started', {
      participantId: est.participantId,
      attributionMode: est.attributionMode,
      simultaneousSpeechWarning: est.simultaneousSpeechWarning,
      audioOnlyCandidate: est.audioOnlyCandidate,
    }, {
      source: 'active-speaker',
      participantId: est.participantId,
      startTime: evt.startTime,
      confidence: est.confidence,
      epistemic: est.attributionMode === 'manual' ? 'confirmed' : 'inferred',
    });
  }

  _onVadEnded(evt) {
    this._vadActive = false;
    if (this._currentSpeakerId) {
      const prev = this._currentSpeakerId;
      this._currentSpeakerId = null;
      this.bus.publish('person.speaking.ended', {
        participantId: prev,
      }, { source: 'active-speaker', participantId: prev, startTime: evt.startTime });
    }
  }

  _onRawTranscript(evt) {
    const text = (evt.data.text || '').trim();
    if (!text) return;
    // Typed and replayed text can't be an echo; microphone transcripts can
    if (evt.data.provider !== 'injected' && this.selfEcho.isEcho(text)) return;

    const est = this.estimateSpeaker({
      diarizationSpeaker: evt.data.diarizationSpeaker ?? null,
      explicitParticipantId: evt.participantId || evt.data.participantId || null,
      now: evt.startTime,
    });

    utteranceSeq += 1;
    const utteranceId = `utterance-${String(utteranceSeq).padStart(3, '0')}`;

    // Ensure speaking lifecycle events exist even if transcript arrived via replay/injection without VAD
    if (!this._vadActive && est.participantId) {
      this.bus.publish('person.speaking.started', {
        participantId: est.participantId,
        attributionMode: est.attributionMode,
        simultaneousSpeechWarning: est.simultaneousSpeechWarning,
      }, {
        source: 'active-speaker',
        participantId: est.participantId,
        startTime: evt.startTime,
        confidence: est.confidence,
      });
    }

    this.bus.publish('transcript.final', {
      utteranceId,
      text,
      participantId: est.participantId,
      attributionMode: est.attributionMode,
      audioOnlyCandidate: est.audioOnlyCandidate,
      simultaneousSpeechWarning: est.simultaneousSpeechWarning,
      diarizationSpeaker: evt.data.diarizationSpeaker ?? null,
      words: evt.data.words || [],
      provider: evt.data.provider || 'unknown',
    }, {
      source: 'active-speaker',
      participantId: est.participantId,
      startTime: evt.startTime,
      endTime: evt.endTime,
      confidence: Number(Math.min(evt.confidence || 0.9, est.confidence).toFixed(2)),
      relatedEvents: [evt.id],
      epistemic: 'observed',
    });

    if (!this._vadActive && est.participantId) {
      this.bus.publish('person.speaking.ended', {
        participantId: est.participantId,
      }, {
        source: 'active-speaker',
        participantId: est.participantId,
        startTime: evt.endTime,
      });
    }
  }

  reset() {
    this._mouthActivity.clear();
    this._diarizationToParticipant.clear();
    this._manualOverrideId = null;
    this._currentSpeakerId = null;
    this._vadActive = false;
  }

  destroy() {
    for (const u of this._unsubs) u();
    this.selfEcho.destroy();
  }
}
