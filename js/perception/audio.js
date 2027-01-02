/**
 * Audio Perception Pipeline for Social Cortex.
 *
 * Captures microphone audio via Web Audio API with echo cancellation,
 * computes real-time RMS energy, adaptive Voice Activity Detection (VAD),
 * coarse pitch / cadence estimates, gates out robot self-speech, and streams
 * audio to pluggable ASR providers (Deepgram live WebSocket, browser Web Speech
 * API fallback, or future microphone-array / DOA / beamforming providers).
 */

export class AudioPerception {
  /**
   * @param {import('../core/event-bus.js').CortexEventBus} bus
   * @param {import('../core/session-clock.js').SessionClock} clock
   * @param {Object} [options={}]
   */
  constructor(bus, clock, options = {}) {
    this.bus = bus;
    this.clock = clock;
    this.asrProvider = options.asrProvider || null; // DeepgramProvider or custom
    this.vadThreshold = options.vadThreshold ?? 0.022;
    this.vadHangoverMs = options.vadHangoverMs ?? 480;
    this.echoTailMs = options.echoTailMs ?? 380;

    this.running = false;
    this.stream = null;
    this.audioCtx = null;
    this.analyser = null;
    this._rafId = null;
    this._noiseFloor = 0.008;
    this._vadActive = false;
    this._lastVoiceTs = 0;
    this._robotSpeaking = false;
    this._robotSpeechEndedAt = 0;
    this._speechRecognition = null;
    this._lastLevelEmit = 0;

    this._unsubs = [
      this.bus.subscribe('robot.speech.started', () => {
        this._robotSpeaking = true;
      }),
      this.bus.subscribe('robot.speech.ended', (evt) => {
        this._robotSpeaking = false;
        this._robotSpeechEndedAt = evt.startTime;
      }),
    ];
  }

  /**
   * Attach or swap the speech recognition / mic-array provider at runtime.
   */
  setAsrProvider(provider) {
    this.asrProvider = provider;
  }

  /**
   * Start microphone capture, Web Audio VAD, and streaming ASR.
   */
  async start() {
    if (this.running) return this.stream;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone API unavailable in this browser.');
    }

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
      video: false,
    });

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.audioCtx = new AudioCtx();
    const source = this.audioCtx.createMediaStreamSource(this.stream);
    this.analyser = this.audioCtx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.5;
    source.connect(this.analyser);

    this.running = true;
    this.bus.publish('audio.started', {
      sampleRate: this.audioCtx.sampleRate,
      echoCancellation: true,
      singleMicCaveat: 'Single laptop microphone: supports active speaker attribution, not simultaneous speaker source separation.',
    }, { source: 'mic-01', retain: true });

    // Start Deepgram streaming if configured, else fallback to Web Speech API
    let asrStarted = false;
    if (this.asrProvider && typeof this.asrProvider.start === 'function') {
      try {
        await this.asrProvider.start(this.stream);
        asrStarted = true;
      } catch (err) {
        console.warn('[AudioPerception] Primary ASR provider failed, trying browser Web Speech fallback:', err.message);
      }
    }
    if (!asrStarted) {
      this._startWebSpeechFallback();
    }

    this._processLoop();
    return this.stream;
  }

  _processLoop() {
    if (!this.running || !this.analyser) return;
    const buf = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(buf);

    // Compute RMS energy and zero-crossing rate (coarse pitch indicator)
    let sumSq = 0;
    let zeroCrossings = 0;
    for (let i = 0; i < buf.length; i += 1) {
      sumSq += buf[i] * buf[i];
      if (i > 0 && ((buf[i - 1] >= 0 && buf[i] < 0) || (buf[i - 1] < 0 && buf[i] >= 0))) {
        zeroCrossings += 1;
      }
    }
    const rms = Math.sqrt(sumSq / buf.length);
    const zcrHz = (zeroCrossings * (this.audioCtx?.sampleRate || 48000)) / (2 * buf.length);
    const now = this.clock.now();

    const isRobotSelfAudio = this._robotSpeaking || (now - this._robotSpeechEndedAt < this.echoTailMs);

    // Adapt noise floor slowly during quiet non-robot intervals
    if (!this._vadActive && !isRobotSelfAudio) {
      this._noiseFloor = this._noiseFloor * 0.985 + rms * 0.015;
    }

    const dynamicThreshold = Math.max(this.vadThreshold, this._noiseFloor * 2.4);
    const speechEnergy = !isRobotSelfAudio && rms >= dynamicThreshold;

    if (speechEnergy) {
      this._lastVoiceTs = now;
      if (!this._vadActive) {
        this._vadActive = true;
        this.bus.publish('audio.vad.started', {
          rms: Number(rms.toFixed(4)),
          noiseFloor: Number(this._noiseFloor.toFixed(4)),
          estimatedPitchHz: Math.round(zcrHz),
          robotSelfSpeechSuppressed: false,
        }, { source: 'mic-01', startTime: now, epistemic: 'observed' });
      }
    } else if (this._vadActive && now - this._lastVoiceTs > this.vadHangoverMs) {
      this._vadActive = false;
      this.bus.publish('audio.vad.ended', {
        rms: Number(rms.toFixed(4)),
      }, { source: 'mic-01', startTime: now, epistemic: 'observed' });
    }

    // Emit audio meter level at ~15 Hz
    if (now - this._lastLevelEmit >= 65) {
      this._lastLevelEmit = now;
      this.bus.publish('audio.level', {
        rms: Number(rms.toFixed(4)),
        db: Number((20 * Math.log10(Math.max(1e-5, rms))).toFixed(1)),
        vadActive: this._vadActive,
        robotSelfAudio: isRobotSelfAudio,
        estimatedPitchHz: Math.round(zcrHz),
      }, { source: 'mic-01', startTime: now, epistemic: 'observed' });
    }

    this._rafId = setTimeout(() => this._processLoop(), 33);
  }

  _startWebSpeechFallback() {
    const SpeechRec = typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition);
    if (!SpeechRec) return;

    try {
      const rec = new SpeechRec();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = 'en-US';
      this.clock.anchorProvider('webspeech', this.clock.now());

      let phraseStart = null;
      rec.onresult = (event) => {
        if (this._robotSpeaking) return; // Ignore robot self-speech
        const now = this.clock.now();
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const res = event.results[i];
          const alt = res[0];
          const text = (alt?.transcript || '').trim();
          if (!text) continue;

          phraseStart ??= Math.max(0, now - 600);
          if (res.isFinal) {
            this.bus.publish('transcript.raw', {
              text,
              isFinal: true,
              confidence: alt.confidence || 0.85,
              diarizationSpeaker: null,
              words: [],
              provider: 'webspeech',
            }, { source: 'webspeech', startTime: phraseStart, endTime: now, confidence: alt.confidence || 0.85 });
            phraseStart = null;
          } else {
            this.bus.publish('transcript.interim', {
              text,
              isFinal: false,
              confidence: alt.confidence || 0.6,
              provider: 'webspeech',
            }, { source: 'webspeech', startTime: now, confidence: alt.confidence || 0.6 });
          }
        }
      };

      rec.onend = () => {
        if (this.running) {
          try { rec.start(); } catch { /* ignore restart race */ }
        }
      };

      rec.start();
      this._speechRecognition = rec;
    } catch (err) {
      console.warn('[AudioPerception] Web Speech fallback failed:', err.message);
    }
  }

  /**
   * Manually inject a transcript (used by demo text input, deterministic replay, or tests).
   */
  injectTranscript(text, { participantId = null, diarizationSpeaker = null, confidence = 0.95, startTime = null, words = [] } = {}) {
    const now = startTime ?? this.clock.now();
    this.bus.publish('transcript.raw', {
      text: text.trim(),
      isFinal: true,
      confidence,
      participantId,
      diarizationSpeaker,
      words,
      provider: 'injected',
    }, {
      source: 'mic-01',
      participantId,
      startTime: now,
      endTime: now + Math.max(300, text.length * 45),
      confidence,
      epistemic: 'observed',
    });
  }

  stop() {
    this.running = false;
    if (this._rafId) clearTimeout(this._rafId);
    this._rafId = null;
    if (this.asrProvider && typeof this.asrProvider.stop === 'function') {
      this.asrProvider.stop();
    }
    if (this._speechRecognition) {
      try { this._speechRecognition.stop(); } catch { /* ignore */ }
      this._speechRecognition = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this._vadActive = false;
    this.bus.publish('audio.stopped', {}, { source: 'mic-01', retain: true });
  }
}
