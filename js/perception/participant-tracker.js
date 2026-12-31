/**
 * Multi-Participant Spatial Continuity Tracker for Social Cortex.
 *
 * Assigns stable session IDs (participant-001, participant-002, ...) across
 * live visual frames using spatial + scale continuity and optional opt-in face
 * descriptor similarity. Handles brief occlusions gracefully so a person
 * passing behind another emits `person.reappeared` rather than creating a new ID.
 */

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
        if (dt > this.reappearWindowMs) continue;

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
      if (recent.length === 1) {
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
    // Predict position slightly using smoothed velocity for fast movers
    const dtSec = Math.min(1.5, Math.max(0, dt / 1000));
    const predX = track.position.x + (track.velocity.x * dtSec * 0.5);
    const predY = track.position.y + (track.velocity.y * dtSec * 0.5);

    const dx = face.position.x - predX;
    const dy = face.position.y - predY;
    const spatialDist = Math.hypot(dx, dy);

    const scaleDiff = Math.abs((face.position.width || 0.15) - (track.position.width || 0.15));
    let cost = spatialDist + scaleDiff * 0.6;

    // Optional opt-in embedding bonus when descriptors exist
    if (track.embedding && face.embedding && track.embedding.length === face.embedding.length) {
      const sim = cosineSim(track.embedding, face.embedding);
      if (sim > 0.65) cost *= 0.55;
      else if (sim < 0.35) cost += 0.2;
    }
    return cost;
  }

  _createTrack(face, timestamp, isFresh) {
    this._counter += 1;
    const id = `participant-${String(this._counter).padStart(3, '0')}`;

    // Check optional opt-in T3 memory match (only when explicitly enabled by user)
    let matchedName = null;
    if (this.memory?.t3OptIn && face.embedding) {
      const match = this.memory.matchOptInFace(face.embedding);
      if (match) matchedName = match.name;
    }

    const track = {
      id,
      name: matchedName,
      state: 'present',
      firstSeen: timestamp,
      lastSeen: timestamp,
      position: { ...face.position },
      velocity: { x: 0, y: 0 },
      headPose: { ...(face.headPose || { yaw: 0, pitch: 0, roll: 0 }) },
      gaze: { ...(face.gaze || { bearing: 0, strength: 0, lookingAtCamera: false }) },
      posture: { ...(face.posture || {}) },
      embedding: face.embedding || null,
      buffer: [],
    };
    this._tracks.set(id, track);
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
      this.bus.publish('person.introduced', {
        id,
        name: matchedName,
        source: 'opt-in-memory',
      }, {
        source: 'participant-tracker',
        participantId: id,
        startTime: timestamp,
        epistemic: 'inferred',
      });
    }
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
    if (face.embedding) track.embedding = face.embedding;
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

    if (this.memory?.t3OptIn && track) {
      this.memory.rememberParticipant(name, {
        faceDescriptor: track.embedding,
      });
    }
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
  }

  destroy() {
    if (this._unsub) this._unsub();
  }
}

function cosineSim(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d > 0 ? dot / d : 0;
}
