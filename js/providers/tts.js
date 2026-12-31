import { KokoroEngine } from './kokoro.js';

/**
 * Pluggable Text-to-Speech (TTS) Provider with Real-Time Lip-Sync Envelope.
 *
 * Supports:
 * - Optional Kokoro neural TTS running locally in a Web Worker
 * - Browser Web Speech API (`speechSynthesis`) with word-boundary & procedural syllable mouth envelope
 * - Optional Deepgram Aura TTS via `./api/tts-proxy.php` with Web Audio Analyser amplitude lip-sync
 * - Silent / Headless mock timing mode (for deterministic tests & muted studio debugging)
 *
 * Emits:
 * - `robot.speech.started`
 * - `robot.speech.amplitude` (drives synchronized mouth articulation)
 * - `robot.speech.ended` (includes `interrupted` + `remainingText` for turn resumption)
 */

export class TTSProvider {
  /**
   * @param {import('../core/event-bus.js').CortexEventBus} bus
   * @param {import('../core/session-clock.js').SessionClock} clock
   * @param {Object} [options={}]
   */
  constructor(bus, clock, options = {}) {
    this.bus = bus;
    this.clock = clock;
    this.mode = options.mode || 'browser'; // 'browser' | 'kokoro' | 'deepgram-proxy' | 'silent'
    this.proxyEndpoint = options.proxyEndpoint || './api/tts-proxy.php';
    this.muted = Boolean(options.muted);
    this.kokoro = options.kokoro?.synthesize ? options.kokoro : new KokoroEngine(options.kokoro);
    this.simulatedDurationMs = options.simulatedDurationMs ?? null;

    this._speaking = false;
    this._currentText = '';
    this._charIndex = 0;
    this._interrupted = false;
    this._lipTimer = null;
    this._audioEl = null;
    this._resolveActive = null;
  }

  isSpeaking() {
    return this._speaking;
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
  }

  setMode(mode) {
    this.mode = mode;
  }

  /**
   * Speak text with synchronized mouth amplitude events.
   */
  async speak(text, { rate = 1.0, pitch = 1.0, personality = 'grouchy', targetId = null } = {}) {
    if (this._speaking) this.interrupt();

    this._speaking = true;
    this._currentText = text;
    this._charIndex = 0;
    this._interrupted = false;

    const startTime = this.clock.now();
    this.bus.publish('robot.speech.started', {
      text,
      personality,
      targetId,
      rate,
      pitch,
    }, { source: 'tts', startTime, epistemic: 'action' });

    const useSilent = this.muted || this.mode === 'silent' || typeof window === 'undefined' || !('speechSynthesis' in window);

    if (this.mode === 'deepgram-proxy' && !this.muted && typeof Audio !== 'undefined') {
      try {
        await this._speakViaProxy(text);
        return this._finish();
      } catch (err) {
        console.warn('[TTSProvider] Deepgram proxy failed, falling back to browser TTS:', err.message);
      }
    }

    // Until the model has loaded, the browser voice below covers for it
    if (this.mode === 'kokoro' && !this.muted && this.kokoro.ready) {
      try {
        await this._speakViaKokoro(text, { personality, rate });
        return this._finish();
      } catch (err) {
        console.warn('[TTSProvider] Kokoro failed, falling back to browser TTS:', err.message);
      }
    }

    if (useSilent) {
      await this._speakSimulated(text, rate);
      return this._finish();
    }

    await this._speakWebSpeech(text, rate, pitch);
    return this._finish();
  }

  _speakWebSpeech(text, rate, pitch) {
    return new Promise((resolve) => {
      this._resolveActive = resolve;
      const synth = window.speechSynthesis;
      synth.cancel();

      const utter = new SpeechSynthesisUtterance(text);
      utter.rate = Math.min(1.5, Math.max(0.65, rate));
      utter.pitch = Math.min(1.6, Math.max(0.5, pitch));

      // Drive smooth syllable-like mouth opening while speaking
      let phase = 0;
      let boundaryBoost = 0;
      utter.onboundary = (e) => {
        if (typeof e.charIndex === 'number') this._charIndex = e.charIndex;
        boundaryBoost = 0.45;
      };

      this._lipTimer = setInterval(() => {
        if (!this._speaking) return;
        phase += 0.55 * rate;
        boundaryBoost *= 0.72;
        const amp = Math.min(1, Math.max(0.08, 0.25 + Math.abs(Math.sin(phase)) * 0.42 + boundaryBoost));
        this.bus.publish('robot.speech.amplitude', { open: Number(amp.toFixed(3)) }, { source: 'tts', mirrorLarc: false });
      }, 45);

      const done = () => {
        clearInterval(this._lipTimer);
        this._lipTimer = null;
        this._resolveActive = null;
        resolve();
      };

      utter.onend = done;
      utter.onerror = done;

      // Safety timeout in case browser speechSynthesis stalls without firing onend
      const estMs = Math.max(2500, (text.length / Math.max(0.5, rate)) * 95 + 2000);
      setTimeout(() => {
        if (this._resolveActive === resolve) done();
      }, estMs);

      synth.speak(utter);
    });
  }

  async _speakViaKokoro(text, { personality, rate }) {
    // interrupt() must be able to end the wait while audio is still being synthesized
    let cancelled = false;
    const interrupted = new Promise((resolve) => {
      this._resolveActive = () => { cancelled = true; resolve(); };
    });
    const synthesis = this.kokoro.synthesize(text, { personality, speed: rate });
    const blob = await Promise.race([synthesis, interrupted]);
    if (cancelled) {
      synthesis.catch(() => {});
      return;
    }
    await this._playBlob(blob);
  }

  async _speakViaProxy(text) {
    const res = await fetch(this.proxyEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) throw new Error(`TTS proxy HTTP ${res.status}`);
    await this._playBlob(await res.blob());
  }

  /** Play synthesized audio, driving the mouth from its real amplitude. */
  _playBlob(blob) {
    const url = URL.createObjectURL(blob);

    return new Promise((resolve, reject) => {
      const audio = new Audio(url);
      this._audioEl = audio;
      this._resolveActive = resolve;

      // Web Audio Analyser for real audio-amplitude lip-sync
      let ctx = null;
      let analyser = null;
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        ctx = new AudioCtx();
        ctx.resume().catch(() => {});
        const src = ctx.createMediaElementSource(audio);
        analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
        analyser.connect(ctx.destination);
      } catch {
        analyser = null;
      }

      const data = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
      this._lipTimer = setInterval(() => {
        if (!this._speaking) return;
        let amp = 0.35;
        if (analyser && data) {
          analyser.getByteTimeDomainData(data);
          let peak = 0;
          for (let i = 0; i < data.length; i += 1) {
            peak = Math.max(peak, Math.abs(data[i] - 128) / 128);
          }
          amp = Math.min(1, peak * 2.2);
        }
        this.bus.publish('robot.speech.amplitude', { open: Number(amp.toFixed(3)) }, { source: 'tts', mirrorLarc: false });
      }, 40);

      const cleanup = () => {
        clearInterval(this._lipTimer);
        this._lipTimer = null;
        URL.revokeObjectURL(url);
        if (ctx) ctx.close().catch(() => {});
        this._audioEl = null;
        this._resolveActive = null;
      };

      audio.onended = () => { cleanup(); resolve(); };
      audio.onerror = (e) => { cleanup(); reject(e); };
      audio.play().catch((e) => { cleanup(); reject(e); });
    });
  }

  _speakSimulated(text, rate = 1.0) {
    return new Promise((resolve) => {
      this._resolveActive = resolve;
      const durationMs = this.simulatedDurationMs !== null
        ? this.simulatedDurationMs
        : Math.min(2800, Math.max(450, Math.round((text.length * 36) / Math.max(0.5, rate))));
      const start = Date.now();
      let step = 0;

      this._lipTimer = setInterval(() => {
        const elapsed = Date.now() - start;
        const progress = Math.min(1, elapsed / Math.max(1, durationMs));
        this._charIndex = Math.floor(progress * text.length);
        step += 0.65;
        const amp = Math.min(0.95, 0.2 + Math.abs(Math.sin(step)) * 0.65);
        this.bus.publish('robot.speech.amplitude', { open: Number(amp.toFixed(3)) }, { source: 'tts', mirrorLarc: false });

        if (elapsed >= durationMs || !this._speaking) {
          clearInterval(this._lipTimer);
          this._lipTimer = null;
          this._resolveActive = null;
          resolve();
        }
      }, Math.min(45, Math.max(10, Math.floor(durationMs / 3))));
    });
  }

  /**
   * Immediately yield speech when interrupted by a participant.
   */
  interrupt() {
    if (!this._speaking) return;
    this._interrupted = true;
    this._speaking = false;
    if (this._lipTimer) {
      clearInterval(this._lipTimer);
      this._lipTimer = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
    }
    if (this._audioEl) {
      try { this._audioEl.pause(); } catch { /* ignore */ }
    }
    if (this._resolveActive) {
      const r = this._resolveActive;
      this._resolveActive = null;
      r();
    }
  }

  _finish() {
    const remainingText = this._interrupted && this._charIndex < this._currentText.length
      ? this._currentText.slice(this._charIndex).trim()
      : '';
    this._speaking = false;
    this.bus.publish('robot.speech.amplitude', { open: 0 }, { source: 'tts', mirrorLarc: false });
    this.bus.publish('robot.speech.ended', {
      text: this._currentText,
      interrupted: this._interrupted,
      remainingText,
    }, { source: 'tts', epistemic: 'action' });
  }
}
