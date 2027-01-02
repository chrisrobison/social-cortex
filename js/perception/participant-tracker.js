/**
 * Multi-Participant Spatial Continuity Tracker for Social Cortex.
 *
 * Assigns stable session IDs (participant-001, participant-002, ...) across
 * live visual frames using spatial + scale continuity and face descriptor
 * similarity. A recognized face keeps its ID for the whole session, however long
 * it was away. Descriptors stay in memory; saving them across sessions is still
 * opt-in (T3). Without descriptors only recent positions can be matched.
 */

import { faceSimilarity, SAME_PERSON, DIFFERENT_PERSON } from './face-similarity.js';

const GALLERY_SIZE = 8; // Face samples kept per person (different angles / lighting)
const CONTINUITY_MS = 1000; // Within this gap, position outweighs a poor descriptor
const CONFIRM_FRAMES = 4; // Frames an unrecognized face needs while someone known is missing

export class ParticipantTracker {
  /**
   * @param {import('../core/event-bus.js').CortexEventBus} bus
   * @param {import('../core/session-clock.js').SessionClock} clock
   * @param {import('../core/memory.js').TieredMemory} [memory]
   * @param {Object} [options={}]
   */
  constructor(bus, clock, memory = null, options = {}) {
    this.bus = bus;
    this.clock = clock;
    this.memory = memory;

    this.maxMatchDistance = options.maxMatchDistance ?? 0.24;
    this.occlusionGraceMs = options.occlusionGraceMs ?? 3500; // Still considered "occluded", not departed
    this.reappearWindowMs = options.reappearWindowMs ?? 15000; // Can re-associate after brief departure
    this.featureBufferMs = options.featureBufferMs ?? 12000;

    this._counter = 0;
    this._tracks = new Map(); // id -> track state
    this._pending = []; // unrecognized faces awaiting confirmation
    this._unsub = this.bus.subscribe('vision.frame', (evt) => this.processFrame(evt.data, evt.startTime));
  }

  /**
   * Process a normalized visual frame (`faces` array) and update tracks.
   * @param {Object} frame
   * @param {number} [timestamp]
   */
  processFrame(frame, timestamp = this.clock.now()) {
    const faces = Array.isArray(frame?.faces) ? frame.faces : [];
    const isFresh = frame?.isFreshDetection !== false;
    const matchedTrackIds = new Set();
    const unmatchedFaces = [];

    // Build candidate pairs between active/occluded tracks and detected faces
    const pairs = [];
    for (let fi = 0; fi < faces.length; fi += 1) {
      const f = faces[fi];
      for (const track of this._tracks.values()) {
        const dt = timestamp - track.lastSeen;
        const dist = this._computeMatchCost(track, f, dt);
        const limit = track.state === 'present' ? this.maxMatchDistance : this.maxMatchDistance * 1.45;
        if (dist <= limit) {
          pairs.push({ fi, trackId: track.id, cost: dist });
        }
      }
    }

    // Greedy minimum-cost bipartite assignment
    pairs.sort((a, b) => a.cost - b.cost);
    const assignedFaceIdx = new Set();
    for (const pair of pairs) {
      if (assignedFaceIdx.has(pair.fi) || matchedTrackIds.has(pair.trackId)) continue;
      assignedFaceIdx.add(pair.fi);
      matchedTrackIds.add(pair.trackId);

      const track = this._tracks.get(pair.trackId);
      const face = faces[pair.fi];
      this._updateTrack(track, face, timestamp, isFresh);
    }

    // One face and one person just seen: it's the same person who moved fast or
    // leaned in, not a newcomer.
    if (faces.length === 1 && assignedFaceIdx.size === 0) {
      const recent = [...this._tracks.values()].filter((t) => timestamp - t.lastSeen <= this.occlusionGraceMs);
      if (recent.length === 1 && !this._isDifferentFace(recent[0], faces[0], timestamp - recent[0].lastSeen)) {
        assignedFaceIdx.add(0);
        matchedTrackIds.add(recent[0].id);
        this._updateTrack(recent[0], faces[0], timestamp, isFresh);
      }
    }

    for (let fi = 0; fi < faces.length; fi += 1) {
      if (!assignedFaceIdx.has(fi)) unmatchedFaces.push(faces[fi]);
    }

    // Create new tracks for genuinely new detections
    for (const face of unmatchedFaces) {
      if ((face.confidence ?? 1) < 0.45) continue;
      // A blurred or turned face can fail to match for a few frames; don't mint a new ID yet.
      const someoneMissing = this._tracks.size > matchedTrackIds.size;
      if (face.embedding && someoneMissing && !this._confirmNewFace(face, timestamp, isFresh)) continue;
      this._createTrack(face, timestamp, isFresh);
    }

    // Check tracks missing in this frame for occlusion vs departure
    for (const track of this._tracks.values()) {
      if (matchedTrackIds.has(track.id)) continue;
      const missingMs = timestamp - track.lastSeen;
      if (track.state !== 'departed' && missingMs > this.occlusionGraceMs) {
        track.state = 'departed';
        this.bus.publish('person.departed', {
          id: track.id,
          name: track.name,
          lastPosition: { ...track.position },
          missingMs,
        }, {
          source: 'participant-tracker',
          participantId: track.id,
          startTime: timestamp,
          epistemic: 'observed',
        });
      } else if (track.state === 'present' && missingMs > 600) {
        track.state = 'occluded';
      }
    }
  }

  _computeMatchCost(track, face, dt) {
    // A recognized face wins over position and has no time limit
    const sim = this._trackSimilarity(track, face);
    if (sim !== null && sim >= SAME_PERSON) return (1 - sim) * 0.1;
    if (this._isDifferentFace(track, face, dt) || dt > this.reappearWindowMs) return Infinity;

    // Predict position slightly using smoothed velocity for fast movers
    const dtSec = Math.min(1.5, Math.max(0, dt / 1000));
    const predX = track.position.x + (track.velocity.x * dtSec * 0.5);
    const predY = track.position.y + (track.velocity.y * dtSec * 0.5);

    const dx = face.position.x - predX;
    const dy = face.position.y - predY;
    const spatialDist = Math.hypot(dx, dy);

    const scaleDiff = Math.abs((face.position.width || 0.15) - (track.position.width || 0.15));
    return spatialDist + scaleDiff * 0.6;
  }

  /** Best similarity against a person's face samples, or null if either side has none. */
  _trackSimilarity(track, face) {
    if (!face.embedding?.length || !track.gallery.length) return null;
    return Math.max(...track.gallery.map((g) => faceSimilarity(g, face.embedding)));
  }

  _isDifferentFace(track, face, dt) {
    const sim = this._trackSimilarity(track, face);
    return sim !== null && sim < DIFFERENT_PERSON && dt > CONTINUITY_MS;
  }

  _confirmNewFace(face, timestamp, isFresh) {
    this._pending = this._pending.filter((p) => timestamp - p.lastSeen <= CONTINUITY_MS);
    let entry = this._pending.find((p) => Math.hypot(
      p.position.x - face.position.x, p.position.y - face.position.y,
    ) <= this.maxMatchDistance);
    if (!entry) {
      entry = { count: 0 };
      this._pending.push(entry);
    }
    entry.position = { ...face.position };
    entry.lastSeen = timestamp;
    if (isFresh) entry.count += 1;
    if (entry.count < CONFIRM_FRAMES) return false;
    this._pending.splice(this._pending.indexOf(entry), 1);
    return true;
  }

  /** Keep varied samples: skip near-duplicates and anything not clearly this person. */
  _learnFace(track, embedding) {
    if (!embedding?.length) return;
    const sim = this._trackSimilarity(track, { embedding });
    if (sim !== null && (sim < SAME_PERSON || sim > 0.85)) return;
    track.gallery.push(embedding);
    // The first sample is the anchor and is never evicted
    if (track.gallery.length > GALLERY_SIZE) track.gallery.splice(1, 1);
  }

  _createTrack(face, timestamp, isFresh) {
    this._counter += 1;
    const id = `participant-${String(this._counter).padStart(3, '0')}`;

    const matchedName = this._recallName(face.embedding);

    const track = {
      id,
      name: matchedName,
      consent: matchedName ? { source: 'recalled' } : null, // null: not asked yet
      state: 'present',
      firstSeen: timestamp,
      lastSeen: timestamp,
      position: { ...face.position },
      velocity: { x: 0, y: 0 },
      headPose: { ...(face.headPose || { yaw: 0, pitch: 0, roll: 0 }) },
      gaze: { ...(face.gaze || { bearing: 0, strength: 0, lookingAtCamera: false }) },
      posture: { ...(face.posture || {}) },
      embedding: face.embedding || null,
      gallery: [],
      buffer: [],
    };
    this._tracks.set(id, track);
    this._learnFace(track, face.embedding);
    this._appendFeature(track, face, timestamp, isFresh);

    this.bus.publish('person.entered', {
      id,
      name: matchedName,
      position: { ...track.position },
      headPose: { ...track.headPose },
      gaze: { ...track.gaze },
    }, {
      source: 'participant-tracker',
      participantId: id,
      startTime: timestamp,
      confidence: face.confidence ?? 0.9,
      epistemic: 'observed',
    });

    if (matchedName) {
      this._remember(track); // restarts the expiry clock
      this._publishRecall(id, matchedName, timestamp);
    }
  }

  /** Name saved from an earlier visit (opt-in only), unless someone here already has it. */
  _recallName(embedding) {
    if (!this.memory?.t3OptIn || !embedding) return null;
    const name = this.memory.matchOptInFace(embedding)?.name;
    if (!name || [...this._tracks.values()].some((t) => t.name === name)) return null;
    return name;
  }

  _publishRecall(id, name, timestamp) {
    this.bus.publish('person.introduced', { id, name, source: 'opt-in-memory' }, {
      source: 'participant-tracker',
      participantId: id,
      startTime: timestamp,
      epistemic: 'inferred',
    });
  }

  /** Save everyone already named, for when remembering is switched on mid-session. */
  rememberNamed() {
    for (const track of this._tracks.values()) {
      if (track.name) this._remember(track);
    }
  }

  _remember(track) {
    const faceDescriptor = track.gallery[0] || track.embedding;
    if (!track.consent || !faceDescriptor) return;
    const consent = track.consent.source === 'recalled' ? null : track.consent; // keep the original date
    this.memory?.rememberParticipant(track.name, { faceDescriptor, consent });
  }

  /** Record this person's own answer. Only a yes is ever stored. */
  setConsent(participantId, granted, source = 'spoken') {
    const track = this._tracks.get(participantId);
    if (!track) return;
    track.consent = granted ? { source, at: this.memory?.now() } : false;
    if (granted && track.name) this._remember(track);
  }

  /** null = never asked, false = declined, object = granted */
  getConsent(participantId) {
    return this._tracks.get(participantId)?.consent ?? null;
  }

  /** "Forget me": delete what is stored and stop saving. Session ID and name remain. */
  async forget(participantId) {
    const track = this._tracks.get(participantId);
    if (!track) return 0;
    track.consent = false;
    return (await this.memory?.forgetPerson({ name: track.name, descriptors: track.gallery })) ?? 0;
  }

  _updateTrack(track, face, timestamp, isFresh) {
    const wasMissing = track.state === 'occluded' || track.state === 'departed';
    const dtSec = Math.max(0.016, (timestamp - track.lastSeen) / 1000);

    // Exponentially smooth velocity
    const vx = (face.position.x - track.position.x) / dtSec;
    const vy = (face.position.y - track.position.y) / dtSec;
    track.velocity.x = track.velocity.x * 0.65 + vx * 0.35;
    track.velocity.y = track.velocity.y * 0.65 + vy * 0.35;

    track.position = { ...face.position };
    track.headPose = { ...(face.headPose || track.headPose) };
    track.gaze = { ...(face.gaze || track.gaze) };
    track.posture = { ...(face.posture || track.posture) };
    if (face.embedding) {
      track.embedding = face.embedding;
      this._learnFace(track, face.embedding);
    }
    // The first view of someone is often too poor to recognize; keep trying while unnamed
    if (!track.name) {
      const name = this._recallName(face.embedding);
      if (name) {
        track.name = name;
        track.consent = { source: 'recalled' };
        this._remember(track);
        this._publishRecall(track.id, name, timestamp);
      }
    }
    track.lastSeen = timestamp;
    track.state = 'present';

    this._appendFeature(track, face, timestamp, isFresh);

    if (wasMissing) {
      this.bus.publish('person.reappeared', {
        id: track.id,
        name: track.name,
        position: { ...track.position },
        headPose: { ...track.headPose },
      }, {
        source: 'participant-tracker',
        participantId: track.id,
        startTime: timestamp,
        confidence: face.confidence ?? 0.9,
        epistemic: 'observed',
      });
    }

    this.bus.publish('person.position.updated', {
      id: track.id,
      position: { ...track.position },
      headPose: { ...track.headPose },
      gaze: { ...track.gaze },
      posture: { ...track.posture },
      mouthOpenness: face.mouthOpenness ?? 0,
      eyeOpenness: face.eyeOpenness ?? 1,
      eyebrowHeight: face.eyebrowHeight ?? 0.25,
      isFreshDetection: isFresh,
    }, {
      source: 'participant-tracker',
      participantId: track.id,
      startTime: timestamp,
      confidence: face.confidence ?? 0.9,
      epistemic: 'observed',
    });
  }

  _appendFeature(track, face, timestamp, isFresh) {
    track.buffer.push({
      timestamp,
      isFresh,
      position: { ...face.position },
      headPose: { ...(face.headPose || { yaw: 0, pitch: 0, roll: 0 }) },
      gaze: { ...(face.gaze || { bearing: 0, strength: 0, lookingAtCamera: false }) },
      mouthOpenness: face.mouthOpenness ?? 0,
      eyeOpenness: face.eyeOpenness ?? 1,
      eyebrowHeight: face.eyebrowHeight ?? 0.25,
      posture: { ...(face.posture || {}) },
      confidence: face.confidence ?? 0.9,
    });
    const cutoff = timestamp - this.featureBufferMs;
    while (track.buffer.length > 0 && track.buffer[0].timestamp < cutoff) {
      track.buffer.shift();
    }
  }

  /**
   * Associate a voluntary name with a participant's session track.
   */
  introduce(participantId, name, source = 'speech') {
    const track = this._tracks.get(participantId);
    // A manual correction replaces what was saved under the old name
    if (source === 'manual' && track?.name && track.name.toLowerCase() !== name.toLowerCase()) {
      // Their consent carries over to the corrected name
      const record = this.memory?.t3LongTerm.get(track.name.trim().toLowerCase());
      if (record?.consentAt && track.consent) track.consent = { source: record.consentSource, at: record.consentAt };
      this.memory?.forgetParticipant(track.name);
    }
    if (track) track.name = name;
    this.bus.publish('person.introduced', {
      id: participantId,
      name,
      source,
    }, {
      source: 'participant-tracker',
      participantId,
      epistemic: 'confirmed',
    });

    if (track) this._remember(track); // no-op unless opted in
  }

  /**
   * Retrieve rolling visual feature buffer for temporal behavior analysis.
   */
  getFeatureBuffer(participantId) {
    return this._tracks.get(participantId)?.buffer || [];
  }

  getTrack(participantId) {
    return this._tracks.get(participantId) || null;
  }

  reset() {
    this._counter = 0;
    this._tracks.clear();
    this._pending = [];
  }

  destroy() {
    if (this._unsub) this._unsub();
  }
}
