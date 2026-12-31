/**
 * Screen & Presentation Awareness Module for Social Cortex.
 *
 * Uses the browser Screen Capture API (`navigator.mediaDevices.getDisplayMedia`)
 * with downscaled perceptual frame differencing so unchanged frames are never
 * re-analyzed. Emits concise slide/content change events and optionally invokes
 * a configurable OCR or Vision LLM describer.
 */

export class ScreenPerception {
  /**
   * @param {import('../core/event-bus.js').CortexEventBus} bus
   * @param {import('../core/session-clock.js').SessionClock} clock
   * @param {Object} [options={}]
   */
  constructor(bus, clock, options = {}) {
    this.bus = bus;
    this.clock = clock;
    this.sampleIntervalMs = options.sampleIntervalMs ?? 1200;
    this.changeThreshold = options.changeThreshold ?? 0.065; // ~6.5% mean luminance delta
    this.slideChangeThreshold = options.slideChangeThreshold ?? 0.14;
    this.visionDescriber = options.visionDescriber || null; // async (dataUrl) => { summary, text }

    this.running = false;
    this.stream = null;
    this.videoEl = null;
    this._canvas = null;
    this._ctx = null;
    this._prevSignature = null;
    this._timerId = null;
    this._slideIndex = 0;
  }

  setVisionDescriber(fn) {
    this.visionDescriber = fn;
  }

  /**
   * Request explicit user authorization to capture a screen, window, or tab.
   */
  async start(previewVideoEl = null) {
    if (this.running) return this.stream;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('Screen Capture API (getDisplayMedia) unavailable in this browser.');
    }

    this.stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 5, max: 10 } },
      audio: false,
    });

    this.videoEl = previewVideoEl || document.createElement('video');
    this.videoEl.srcObject = this.stream;
    this.videoEl.muted = true;
    this.videoEl.playsInline = true;
    await this.videoEl.play();

    this._canvas = document.createElement('canvas');
    this._canvas.width = 64;
    this._canvas.height = 36;
    this._ctx = this._canvas.getContext('2d', { willReadFrequently: true });
    this._prevSignature = null;
    this.running = true;

    const track = this.stream.getVideoTracks()[0];
    if (track) {
      track.addEventListener('ended', () => this.stop(), { once: true });
    }

    this.bus.publish('screen.capture.started', {
      label: track?.label || 'Shared Screen',
    }, { source: 'screen-01', retain: true });

    this._schedule();
    return this.stream;
  }

  _schedule() {
    if (!this.running) return;
    this._timerId = setTimeout(() => this._sample(), this.sampleIntervalMs);
  }

  async _sample() {
    if (!this.running || !this.videoEl || this.videoEl.readyState < 2) {
      this._schedule();
      return;
    }

    this._ctx.drawImage(this.videoEl, 0, 0, this._canvas.width, this._canvas.height);
    const img = this._ctx.getImageData(0, 0, this._canvas.width, this._canvas.height);
    const signature = computeLuminanceSignature(img.data);

    const diff = this._prevSignature ? computeSignatureDiff(this._prevSignature, signature) : 1.0;

    if (diff >= this.changeThreshold) {
      this._prevSignature = signature;
      const now = this.clock.now();
      const isSlideChange = diff >= this.slideChangeThreshold || this._slideIndex === 0;
      if (isSlideChange) this._slideIndex += 1;

      const eventType = isSlideChange ? 'presentation.slide.changed' : 'screen.content.changed';
      let summary = isSlideChange
        ? `Slide/view #${this._slideIndex} displayed (${Math.round(diff * 100)}% visual change).`
        : `Screen content updated (${Math.round(diff * 100)}% visual change).`;
      let extractedText = '';

      // Optional OCR / Vision describer (only triggered on real visual changes)
      if (this.visionDescriber) {
        try {
          const snapCanvas = document.createElement('canvas');
          snapCanvas.width = Math.min(960, this.videoEl.videoWidth || 960);
          snapCanvas.height = Math.round(snapCanvas.width * ((this.videoEl.videoHeight || 540) / (this.videoEl.videoWidth || 960)));
          snapCanvas.getContext('2d').drawImage(this.videoEl, 0, 0, snapCanvas.width, snapCanvas.height);
          const dataUrl = snapCanvas.toDataURL('image/jpeg', 0.65);
          const described = await this.visionDescriber(dataUrl);
          if (described?.summary) summary = described.summary;
          if (described?.text) extractedText = described.text;
        } catch (err) {
          console.warn('[ScreenPerception] Vision describer skipped:', err.message);
        }
      }

      const evt = this.bus.publish(eventType, {
        slideNumber: this._slideIndex,
        changeScore: Number(diff.toFixed(3)),
        summary,
        text: extractedText,
      }, { source: 'screen-01', startTime: now, epistemic: 'observed' });

      if (extractedText) {
        this.bus.publish('presentation.text.detected', {
          slideNumber: this._slideIndex,
          summary,
          text: extractedText,
        }, { source: 'screen-01', startTime: now, relatedEvents: evt ? [evt.id] : [] });
      }
    }

    this._schedule();
  }

  /**
   * Manually announce slide/presentation context (useful for demos, replay, or testing).
   */
  announceSlide(summary, text = '') {
    this._slideIndex += 1;
    const now = this.clock.now();
    this.bus.publish('presentation.slide.changed', {
      slideNumber: this._slideIndex,
      changeScore: 1.0,
      summary,
      text: text || summary,
    }, { source: 'screen-01', startTime: now, epistemic: 'observed' });
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    if (this._timerId) clearTimeout(this._timerId);
    this._timerId = null;
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.videoEl) this.videoEl.srcObject = null;
    this._prevSignature = null;
    this.bus.publish('screen.capture.stopped', {}, { source: 'screen-01', retain: true });
  }
}

export function computeLuminanceSignature(rgbaBytes) {
  const len = rgbaBytes.length / 4;
  const sig = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    const p = i * 4;
    sig[i] = (0.299 * rgbaBytes[p] + 0.587 * rgbaBytes[p + 1] + 0.114 * rgbaBytes[p + 2]) / 255;
  }
  return sig;
}

export function computeSignatureDiff(a, b) {
  if (!a || !b || a.length !== b.length) return 1;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / a.length;
}
