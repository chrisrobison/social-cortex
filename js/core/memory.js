/**
 * Tiered Contextual Memory for Social Cortex.
 *
 *   T0 — Sensory:    Short-lived raw sensor & visual/acoustic feature buffers (in-memory ring)
 *   T1 — Working:    Current room state & recent significant timeline events
 *   T2 — Episodic:   Summarized conversation episodes & meetings (IndexedDB or memory)
 *   T3 — Long-term:  Explicitly opt-in participant identities, preferences & supporting refs
 *
 * Privacy-first: T3 persistent identity/memory is disabled until explicitly opted in,
 * retains references to supporting observations, and supports one-click full deletion.
 */

import { faceSimilarity, SAME_PERSON } from '../perception/face-similarity.js';

const DAY_MS = 86400000;
const DB_NAME = 'social_cortex_memory_v1';
const DB_VERSION = 1;

export class TieredMemory {
  constructor(options = {}) {
    this.t0RetentionMs = options.t0RetentionMs ?? 15000;
    this.t0MaxEntries = options.t0MaxEntries ?? 400;
    this.t1RetentionMs = options.t1RetentionMs ?? 180000;
    this.t3OptIn = Boolean(options.t3OptIn);
    // Stored people expire after this long unseen, and consent must be renewed after maxAge
    this.retentionMs = (options.retentionDays ?? 365) * DAY_MS;
    this.maxAgeMs = (options.maxAgeDays ?? 1095) * DAY_MS;
    this.groupId = options.groupId ?? 'default'; // Only this group/event can recall them
    this.now = options.now ?? (() => Date.now());

    // T0: Short-lived sensory ring buffer
    this.t0Sensory = [];
    // T1: Working significant events
    this.t1Working = [];
    // T2: Episodic summaries (in-memory mirror + IndexedDB)
    this.t2Episodes = [];
    // T3: Opt-in long-term participant records (in-memory mirror + IndexedDB)
    this.t3LongTerm = new Map();

    this._db = null;
    this._readyPromise = this._openDb().catch(() => null);
  }

  async _openDb() {
    if (typeof indexedDB === 'undefined') return null;
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('episodes')) {
          db.createObjectStore('episodes', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('participants')) {
          db.createObjectStore('participants', { keyPath: 'key' });
        }
      };
      req.onsuccess = async () => {
        this._db = req.result;
        await this._hydrateFromDb();
        resolve(this._db);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async _hydrateFromDb() {
    if (!this._db) return;
    const episodes = await this._idbGetAll('episodes');
    this.t2Episodes = episodes.sort((a, b) => a.createdAt - b.createdAt);
    const people = await this._idbGetAll('participants');
    for (const p of people) {
      this.t3LongTerm.set(p.key, p);
    }
    await this.purgeExpired();
  }

  _idbDelete(storeName, key) {
    return new Promise((resolve) => {
      if (!this._db) return resolve();
      const tx = this._db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  _idbGetAll(storeName) {
    return new Promise((resolve) => {
      if (!this._db) return resolve([]);
      const tx = this._db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
  }

  _idbPut(storeName, record) {
    return new Promise((resolve) => {
      if (!this._db) return resolve(false);
      const tx = this._db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(record);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  }

  _idbClear(storeName) {
    return new Promise((resolve) => {
      if (!this._db) return resolve(false);
      const tx = this._db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  }

  async ready() {
    await this._readyPromise;
  }

  /**
   * T0: Store a raw sensory feature vector and prune stale entries.
   */
  pushSensory(sample) {
    this.t0Sensory.push(sample);
    const cutoff = (sample.timestamp || 0) - this.t0RetentionMs;
    while (this.t0Sensory.length > this.t0MaxEntries || (this.t0Sensory.length && this.t0Sensory[0].timestamp < cutoff)) {
      this.t0Sensory.shift();
    }
  }

  /**
   * T0: Retrieve recent sensory frames for a participant or modality.
   */
  getSensory({ modality = null, participantId = null, sinceMs = 0 } = {}) {
    return this.t0Sensory.filter((s) => {
      if (sinceMs && s.timestamp < sinceMs) return false;
      if (modality && s.modality !== modality) return false;
      if (participantId && s.participantId !== participantId) return false;
      return true;
    });
  }

  /**
   * T1: Push a significant working-memory event.
   */
  pushWorking(event) {
    this.t1Working.push(event);
    const cutoff = (event.startTime || 0) - this.t1RetentionMs;
    while (this.t1Working.length > 500 || (this.t1Working.length && this.t1Working[0].startTime < cutoff)) {
      this.t1Working.shift();
    }
  }

  /**
   * T2: Save a summarized conversational episode or meeting snapshot.
   */
  async saveEpisode({ title, summary, participants = [], decisions = [], questions = [], sourceEventIds = [] }) {
    const episode = {
      id: `ep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      createdAt: Date.now(),
      title: title || 'Session Episode',
      summary,
      participants,
      decisions,
      questions,
      sourceEventIds,
    };
    this.t2Episodes.push(episode);
    await this._idbPut('episodes', episode);
    return episode;
  }

  /**
   * T3: Enable or disable persistent cross-session participant memory (explicit opt-in).
   */
  setLongTermOptIn(enabled) {
    this.t3OptIn = Boolean(enabled);
  }

  /**
   * T3: Store authorized participant info with supporting observation references.
   */
  async rememberParticipant(name, { preferences = {}, faceDescriptor = null, supportingEventIds = [], consent = null } = {}) {
    if (!this.t3OptIn || !name) return null;
    const key = name.trim().toLowerCase();
    const existing = this.t3LongTerm.get(key);
    // Nothing is stored without this person's own consent
    const consentAt = consent ? (consent.at ?? this.now()) : existing?.consentAt;
    if (!consentAt) return null;
    const record = {
      key,
      name: name.trim(),
      consentAt,
      consentSource: consent?.source || existing?.consentSource,
      groupId: this.groupId,
      lastSeenAt: this.now(),
      firstRememberedAt: existing?.firstRememberedAt || Date.now(),
      updatedAt: Date.now(),
      preferences: { ...(existing?.preferences || {}), ...preferences },
      faceDescriptor: faceDescriptor || existing?.faceDescriptor || null,
      supportingEventIds: Array.from(new Set([...(existing?.supportingEventIds || []), ...supportingEventIds])).slice(-50),
    };
    this.t3LongTerm.set(key, record);
    await this._idbPut('participants', record);
    return record;
  }

  isExpired(record) {
    const now = this.now();
    if (now - (record.lastSeenAt ?? record.updatedAt) > this.retentionMs) return true;
    return Boolean(record.consentAt) && now - record.consentAt > this.maxAgeMs;
  }

  /** Consented, unexpired and belonging to this group. */
  isUsable(record) {
    return Boolean(record.consentAt) && record.groupId === this.groupId && !this.isExpired(record);
  }

  async purgeExpired() {
    for (const record of [...this.t3LongTerm.values()]) {
      if (this.isExpired(record)) await this.forgetParticipant(record.name);
    }
  }

  /** Delete every stored record matching this name or face. */
  async forgetPerson({ name = null, descriptors = [] } = {}) {
    const wanted = String(name || '').trim().toLowerCase();
    const keys = [...this.t3LongTerm.values()].filter((r) => r.key === wanted
      || descriptors.some((d) => faceSimilarity(d, r.faceDescriptor) >= SAME_PERSON)).map((r) => r.key);
    for (const key of keys) await this.forgetParticipant(key);
    return keys.length;
  }

  /**
   * T3: Delete one stored person. Allowed whether or not opt-in is currently on.
   */
  async forgetParticipant(name) {
    const key = String(name || '').trim().toLowerCase();
    if (!this.t3LongTerm.delete(key)) return false;
    await this._idbDelete('participants', key);
    return true;
  }

  /**
   * T3: Match a face descriptor against explicitly opted-in long-term profiles.
   */
  matchOptInFace(descriptor, threshold = SAME_PERSON) {
    if (!this.t3OptIn || !Array.isArray(descriptor) || descriptor.length === 0) return null;
    let best = null;
    let bestSim = threshold;
    for (const record of this.t3LongTerm.values()) {
      if (!this.isUsable(record)) continue;
      if (!Array.isArray(record.faceDescriptor) || record.faceDescriptor.length !== descriptor.length) continue;
      const sim = faceSimilarity(descriptor, record.faceDescriptor);
      if (sim > bestSim) {
        bestSim = sim;
        best = { name: record.name, similarity: Number(sim.toFixed(3)), record };
      }
    }
    return best;
  }

  /**
   * Delete all stored session and persistent data (privacy control).
   */
  async wipeAll() {
    this.t0Sensory = [];
    this.t1Working = [];
    this.t2Episodes = [];
    this.t3LongTerm.clear();
    await this._idbClear('episodes');
    await this._idbClear('participants');
  }

  getStats() {
    return {
      t0Count: this.t0Sensory.length,
      t1Count: this.t1Working.length,
      t2Count: this.t2Episodes.length,
      t3Count: this.t3LongTerm.size,
      t3OptIn: this.t3OptIn,
    };
  }
}
