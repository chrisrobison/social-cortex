/**
 * Shared monotonic session clock for Social Cortex.
 * Keeps event occurrence times consistent across visual, acoustic,
 * screen, and external providers, and supports deterministic replay.
 */
export class SessionClock {
  constructor(options = {}) {
    this._nowFn = options.nowFn || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this._originPerf = this._nowFn();
    this._originEpoch = Date.now();
    this._paused = false;
    this._pausedAt = 0;
    this._pauseOffset = 0;
    this._virtualMode = Boolean(options.virtualMode);
    this._virtualTime = 0;
    this._providerOffsets = new Map();
  }

  /**
   * Reset the session clock to 0 ms.
   */
  reset() {
    this._originPerf = this._nowFn();
    this._originEpoch = Date.now();
    this._paused = false;
    this._pausedAt = 0;
    this._pauseOffset = 0;
    this._virtualTime = 0;
    this._providerOffsets.clear();
  }

  /**
   * Returns current elapsed session time in milliseconds (monotonic).
   * @returns {number}
   */
  now() {
    if (this._virtualMode) {
      return Math.round(this._virtualTime);
    }
    if (this._paused) {
      return Math.round(this._pausedAt);
    }
    return Math.max(0, Math.round(this._nowFn() - this._originPerf - this._pauseOffset));
  }

  /**
   * Returns wall-clock epoch ms corresponding to a session timestamp.
   * @param {number} [sessionMs]
   * @returns {number}
   */
  toEpochMs(sessionMs = this.now()) {
    return this._originEpoch + sessionMs;
  }

  /**
   * Convert an epoch timestamp (e.g. Date.now()) into session time.
   * @param {number} epochMs
   * @returns {number}
   */
  fromEpochMs(epochMs) {
    return Math.max(0, Math.round(epochMs - this._originEpoch));
  }

  /**
   * Register a provider's stream start time in session coordinates so
   * provider-relative timestamps (e.g. Deepgram word start seconds) map accurately.
   * @param {string} providerId
   * @param {number} [sessionStartMs]
   */
  anchorProvider(providerId, sessionStartMs = this.now()) {
    this._providerOffsets.set(providerId, sessionStartMs);
  }

  /**
   * Translate a provider-relative offset (in ms) into shared session time.
   * @param {string} providerId
   * @param {number} providerOffsetMs
   * @returns {number}
   */
  fromProviderMs(providerId, providerOffsetMs) {
    const anchor = this._providerOffsets.get(providerId) ?? 0;
    return Math.max(0, Math.round(anchor + providerOffsetMs));
  }

  /**
   * Pause the clock (useful for replay or inspection).
   */
  pause() {
    if (!this._paused) {
      this._pausedAt = this.now();
      this._paused = true;
    }
  }

  /**
   * Resume the clock after pausing.
   */
  resume() {
    if (this._paused) {
      if (!this._virtualMode) {
        const raw = this._nowFn() - this._originPerf;
        this._pauseOffset = raw - this._pausedAt;
      }
      this._paused = false;
    }
  }

  /**
   * Enable or disable virtual clock mode for deterministic tests/replay.
   * @param {boolean} enabled
   * @param {number} [initialMs=0]
   */
  setVirtualMode(enabled, initialMs = 0) {
    this._virtualMode = Boolean(enabled);
    if (this._virtualMode) {
      this._virtualTime = Math.max(0, initialMs);
    } else {
      this._originPerf = this._nowFn() - initialMs;
      this._pauseOffset = 0;
    }
  }

  /**
   * Set exact virtual time in ms (only affects virtual mode).
   * @param {number} ms
   */
  setVirtualTime(ms) {
    this._virtualTime = Math.max(0, ms);
  }

  /**
   * Advance virtual time by deltaMs.
   * @param {number} deltaMs
   */
  advance(deltaMs) {
    this._virtualTime = Math.max(0, this._virtualTime + deltaMs);
    return this.now();
  }

  /**
   * Format a session timestamp in seconds (e.g. "14.2").
   * @param {number} [ms]
   * @returns {string}
   */
  formatSeconds(ms = this.now()) {
    return (ms / 1000).toFixed(1);
  }
}
