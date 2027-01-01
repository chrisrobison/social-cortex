/**
 * LARC-compatible Event Bus for Social Cortex.
 *
 * In browser environments, integrates directly with LARC.js (@larcjs/core)
 * <pan-bus> + PanClient so any native Web Component on the page can subscribe
 * via standard PAN topics. Also maintains a zero-latency in-process PAN router
 * with wildcard matching, retained state, deduplication, late-arrival tagging,
 * and request/reply so offline browsers and Node.js test suites work seamlessly.
 */

import { createEvent } from './event-schema.js';

const LARC_BUS_CDN = 'https://cdn.jsdelivr.net/npm/@larcjs/core@3.0.2/pan-bus.mjs';
const LARC_CLIENT_CDN = 'https://cdn.jsdelivr.net/npm/@larcjs/core@3.0.2/pan-client.mjs';

function withoutFaceData(event) {
  if (!event.data?.faces?.some((f) => f.embedding)) return event;
  const faces = event.data.faces.map(({ embedding, ...face }) => face);
  return { ...event, data: { ...event.data, faces } };
}

/**
 * Convert a PAN topic pattern (supporting '*' single-segment or trailing wildcards,
 * e.g. 'person.*', 'behavior.*', '*') into a RegExp.
 * @param {string} pattern
 * @returns {RegExp}
 */
export function compileTopicPattern(pattern) {
  if (pattern === '*' || pattern === '**') {
    return /^.+$/;
  }
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\.\*$/, '(?:\\..+)?')
    .replace(/\*/g, '[^.]+');
  return new RegExp(`^${escaped}$`);
}

export class CortexEventBus {
  /**
   * @param {Object} options
   * @param {import('./session-clock.js').SessionClock} options.clock
   * @param {number} [options.maxHistory=1000]
   * @param {number} [options.dedupeWindowMs=120]
   * @param {boolean} [options.enableLarcBridge=true]
   */
  constructor({ clock, maxHistory = 1000, dedupeWindowMs = 120, enableLarcBridge = true } = {}) {
    this.clock = clock;
    this.maxHistory = maxHistory;
    this.dedupeWindowMs = dedupeWindowMs;
    this._subscribers = new Set();
    this._retained = new Map();
    this._history = [];
    this._dedupeCache = new Map();
    this._metrics = {
      published: 0,
      deduplicated: 0,
      lateArrivals: 0,
      totalDispatchMs: 0,
      maxDispatchMs: 0,
      lastDispatchMs: 0,
      larcConnected: false,
    };
    this._larcClient = null;
    this._bridgeEnabled = enableLarcBridge;
    this._externalBridges = new Set();

    if (enableLarcBridge && typeof window !== 'undefined' && typeof document !== 'undefined') {
      this._initLarcBridge().catch(() => {
        // Fallback silently to local PAN-compatible router if CDN is unreachable.
      });
    }
  }

  /**
   * Initialize LARC <pan-bus> and PanClient in browser environments.
   */
  async _initLarcBridge() {
    if (!document.querySelector('pan-bus')) {
      const busEl = document.createElement('pan-bus');
      document.body?.appendChild(busEl);
    }
    await import(LARC_BUS_CDN);
    const { PanClient } = await import(LARC_CLIENT_CDN);
    const client = new PanClient(document);
    await client.ready();
    this._larcClient = client;
    this._metrics.larcConnected = true;

    // Forward external PAN component commands published directly onto <pan-bus>
    // into Social Cortex when tagged with external source.
    client.subscribe('cortex.command.*', (msg) => {
      if (msg?.data?.__fromCortexBus) return;
      this.publish(msg.topic, msg.data, { source: 'larc-component' });
    });
  }

  /**
   * Publish an event onto the bus using the Universal Event Schema v1.
   * @param {string} type - Event topic (e.g. "behavior.detected")
   * @param {Object} [data={}] - Payload
   * @param {Object} [meta={}] - Optional envelope fields (source, participantId, confidence, startTime, endTime, retain, dedupeKey, relatedEvents, supersedes, isCorrection, epistemic)
   * @returns {Object|null} The published event envelope, or null if deduplicated.
   */
  publish(type, data = {}, meta = {}) {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const nowMs = this.clock ? this.clock.now() : Date.now();

    const startTime = meta.startTime !== undefined ? meta.startTime : nowMs;
    const endTime = meta.endTime !== undefined ? meta.endTime : startTime;
    const receivedAt = meta.receivedAt !== undefined ? meta.receivedAt : nowMs;

    // Deduplication check
    if (meta.dedupeKey) {
      const prevTs = this._dedupeCache.get(meta.dedupeKey);
      if (prevTs !== undefined && nowMs - prevTs < this.dedupeWindowMs) {
        this._metrics.deduplicated += 1;
        return null;
      }
      this._dedupeCache.set(meta.dedupeKey, nowMs);
      if (this._dedupeCache.size > 500) {
        for (const [k, ts] of this._dedupeCache.entries()) {
          if (nowMs - ts > this.dedupeWindowMs * 4) this._dedupeCache.delete(k);
        }
      }
    }

    const event = createEvent({
      id: meta.id,
      type,
      data,
      source: meta.source || 'cortex',
      startTime,
      endTime,
      receivedAt,
      participantId: meta.participantId ?? data?.participantId ?? null,
      confidence: meta.confidence ?? data?.confidence ?? 1.0,
      relatedEvents: meta.relatedEvents || [],
      dedupeKey: meta.dedupeKey || null,
      supersedes: meta.supersedes || null,
      isCorrection: Boolean(meta.isCorrection),
      epistemic: meta.epistemic || 'observed',
    });

    // Tag late-arriving events (> 250ms between occurrence end and receipt)
    if (event.receivedAt - event.endTime > 250) {
      event.lateArrivalMs = event.receivedAt - event.endTime;
      this._metrics.lateArrivals += 1;
    }

    if (meta.retain) {
      this._retained.set(type, event);
    }

    this._history.push(event);
    if (this._history.length > this.maxHistory) {
      this._history.shift();
    }

    this._metrics.published += 1;

    // Dispatch to local subscribers
    for (const sub of this._subscribers) {
      if (sub.regex.test(type)) {
        try {
          sub.handler(event);
        } catch (err) {
          console.error(`[EventBus] Subscriber error on "${type}":`, err);
        }
      }
    }

    // Face descriptors are biometric data: in-process subscribers only, never mirrored or bridged
    const outbound = withoutFaceData(event);

    // Mirror onto LARC <pan-bus> for external Web Components
    if (this._larcClient && meta.mirrorLarc !== false) {
      try {
        this._larcClient.publish({
          topic: type,
          data: { ...outbound, __fromCortexBus: true },
          retain: Boolean(meta.retain),
        });
      } catch {
        // Ignore LARC mirror errors to keep fast loop isolated
      }
    }

    // Notify any attached external transport bridges (e.g. WebSocket SDK bridge)
    for (const bridgeFn of this._externalBridges) {
      try {
        bridgeFn(outbound);
      } catch {
        // Keep bus resilient
      }
    }

    const dt = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    this._metrics.lastDispatchMs = dt;
    this._metrics.totalDispatchMs += dt;
    if (dt > this._metrics.maxDispatchMs) this._metrics.maxDispatchMs = dt;

    return event;
  }

  /**
   * Subscribe to a topic or wildcard pattern (e.g. "person.*", "behavior.detected", "*").
   * @param {string} pattern
   * @param {(event: Object) => void} handler
   * @param {Object} [options={}]
   * @param {boolean} [options.retained=false] - Immediately replay matching retained events
   * @param {AbortSignal} [options.signal] - Optional abort signal for auto-cleanup
   * @returns {() => void} Unsubscribe function
   */
  subscribe(pattern, handler, options = {}) {
    const sub = {
      pattern,
      regex: compileTopicPattern(pattern),
      handler,
    };
    this._subscribers.add(sub);

    if (options.retained) {
      for (const [topic, evt] of this._retained.entries()) {
        if (sub.regex.test(topic)) {
          try {
            handler(evt);
          } catch (err) {
            console.error(`[EventBus] Retained subscriber error on "${topic}":`, err);
          }
        }
      }
    }

    const unsubscribe = () => {
      this._subscribers.delete(sub);
    };

    if (options.signal) {
      if (options.signal.aborted) {
        unsubscribe();
      } else {
        options.signal.addEventListener('abort', unsubscribe, { once: true });
      }
    }

    return unsubscribe;
  }

  /**
   * Alias for subscribe to match familiar EventEmitter / SDK ergonomics.
   */
  on(pattern, handler, options = {}) {
    return this.subscribe(pattern, handler, options);
  }

  /**
   * Register an external bridge callback (e.g. WebSocket broadcaster).
   * @param {(event: Object) => void} fn
   * @returns {() => void}
   */
  addExternalBridge(fn) {
    this._externalBridges.add(fn);
    return () => this._externalBridges.delete(fn);
  }

  /**
   * Get recent event history, optionally filtered by topic pattern or count.
   * @param {Object} [filter={}]
   * @returns {Object[]}
   */
  getHistory({ pattern = null, limit = 200, sinceMs = 0 } = {}) {
    const regex = pattern ? compileTopicPattern(pattern) : null;
    const filtered = this._history.filter((evt) => {
      if (sinceMs && evt.startTime < sinceMs) return false;
      if (regex && !regex.test(evt.type)) return false;
      return true;
    });
    return filtered.slice(-limit);
  }

  /**
   * Get retained event for an exact topic.
   * @param {string} topic
   */
  getRetained(topic) {
    return this._retained.get(topic) || null;
  }

  /**
   * Clear buffered history and deduplication state (e.g. session reset).
   */
  clear() {
    this._history = [];
    this._retained.clear();
    this._dedupeCache.clear();
  }

  /**
   * Return bus telemetry metrics.
   */
  getMetrics() {
    const avgDispatchMs = this._metrics.published > 0
      ? this._metrics.totalDispatchMs / this._metrics.published
      : 0;
    return {
      ...this._metrics,
      subscriberCount: this._subscribers.size,
      historySize: this._history.length,
      avgDispatchMs: Number(avgDispatchMs.toFixed(4)),
      maxDispatchMs: Number(this._metrics.maxDispatchMs.toFixed(4)),
    };
  }
}
