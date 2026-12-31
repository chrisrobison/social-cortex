/**
 * Universal Event Schema (v1) for Social Cortex.
 * Enforces consistent, versioned event envelopes with separate occurrence
 * and receipt timestamps, deduplication keys, confidence, and corrections.
 */

export const EVENT_SCHEMA_VERSION = 1;

let eventCounter = 0;

/**
 * Generate a monotonic event ID.
 * @param {string} [prefix='evt']
 * @returns {string}
 */
export function nextEventId(prefix = 'evt') {
  eventCounter += 1;
  return `${prefix}-${String(eventCounter).padStart(5, '0')}`;
}

/**
 * Reset event ID counter (for deterministic tests/replays).
 */
export function resetEventCounter() {
  eventCounter = 0;
}

/**
 * Normalize any event payload into the Universal Event Schema v1.
 * @param {Object} params
 * @param {string} params.type - Event topic/type (e.g. "behavior.detected")
 * @param {Object} [params.data={}] - Event-specific payload
 * @param {string} [params.source='system'] - Producing module or sensor ID
 * @param {number} [params.startTime] - Occurrence start in session ms
 * @param {number} [params.endTime] - Occurrence end in session ms
 * @param {number} [params.receivedAt] - Bus receipt time in session ms
 * @param {string|null} [params.participantId=null] - Primary participant ID if applicable
 * @param {number} [params.confidence=1.0] - Confidence in [0, 1]
 * @param {string[]} [params.relatedEvents=[]] - Related event IDs
 * @param {string} [params.id] - Optional explicit ID
 * @param {string|null} [params.dedupeKey=null] - Optional deduplication key
 * @param {string|null} [params.supersedes=null] - Prior event ID if this is a correction/update
 * @param {boolean} [params.isCorrection=false] - Whether this corrects an earlier event
 * @param {boolean} [params.epistemic='observed'] - 'observed' | 'derived' | 'inferred' | 'action' | 'confirmed'
 * @returns {Object}
 */
export function createEvent({
  type,
  data = {},
  source = 'system',
  startTime = 0,
  endTime = startTime,
  receivedAt = startTime,
  participantId = null,
  confidence = 1.0,
  relatedEvents = [],
  id = null,
  dedupeKey = null,
  supersedes = null,
  isCorrection = false,
  epistemic = 'observed',
}) {
  if (!type || typeof type !== 'string') {
    throw new Error('Event requires a non-empty string "type".');
  }

  const clampedConfidence = Number.isFinite(confidence)
    ? Math.min(1, Math.max(0, Number(confidence)))
    : 1.0;

  return {
    version: EVENT_SCHEMA_VERSION,
    id: id || nextEventId(),
    type,
    source,
    startTime: Math.round(startTime),
    endTime: Math.round(Math.max(startTime, endTime ?? startTime)),
    receivedAt: Math.round(receivedAt),
    participantId: participantId ?? null,
    confidence: Number(clampedConfidence.toFixed(4)),
    epistemic,
    data: data && typeof data === 'object' ? data : { value: data },
    relatedEvents: Array.isArray(relatedEvents) ? [...relatedEvents] : [],
    ...(dedupeKey ? { dedupeKey } : {}),
    ...(supersedes ? { supersedes } : {}),
    ...(isCorrection ? { isCorrection: true } : {}),
  };
}

/**
 * Validate whether an object conforms to Universal Event Schema v1.
 * @param {any} evt
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateEvent(evt) {
  const errors = [];
  if (!evt || typeof evt !== 'object') {
    return { valid: false, errors: ['Event must be an object'] };
  }
  if (evt.version !== EVENT_SCHEMA_VERSION) errors.push(`Unsupported version: ${evt.version}`);
  if (typeof evt.id !== 'string' || !evt.id) errors.push('Missing string id');
  if (typeof evt.type !== 'string' || !evt.type) errors.push('Missing string type');
  if (typeof evt.source !== 'string') errors.push('Missing string source');
  if (typeof evt.startTime !== 'number') errors.push('Missing numeric startTime');
  if (typeof evt.endTime !== 'number') errors.push('Missing numeric endTime');
  if (typeof evt.receivedAt !== 'number') errors.push('Missing numeric receivedAt');
  if (typeof evt.confidence !== 'number' || evt.confidence < 0 || evt.confidence > 1) {
    errors.push('confidence must be a number in [0, 1]');
  }
  return { valid: errors.length === 0, errors };
}
