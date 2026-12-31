/**
 * Deepgram Live Streaming Speech Recognition Provider.
 *
 * Uses short-lived ephemeral JWTs minted by `api/deepgram-token.php` so the
 * master Deepgram API key is NEVER exposed in client-side browser code.
 * Connects to `wss://api.deepgram.com/v1/listen` via the `['token', jwt]`
 * WebSocket subprotocol with interim results, word-level timestamps, smart
 * formatting, and speaker diarization enabled.
 */

export class DeepgramProvider {
  /**
   * @param {import('../core/event-bus.js').CortexEventBus} bus
   * @param {import('../core/session-clock.js').SessionClock} clock
   * @param {Object} [options={}]
   */
  constructor(bus, clock, options = {}) {
    this.bus = bus;
    this.clock = clock;
    this.tokenEndpoint = options.tokenEndpoint || './api/deepgram-token.php';
    this.apiKey = options.apiKey || null; // Optional dev-only direct key; prefer tokenEndpoint
    this.model = options.model || 'nova-3';
    this.language = options.language || 'en-US';
    this.diarize = options.diarize ?? true;

    this.socket = null;
    this.mediaRecorder = null;
    this._keepAliveId = null;
    this._connected = false;
  }

  async _fetchToken() {
    if (this.tokenEndpoint) {
      const res = await fetch(this.tokenEndpoint, { method: 'POST' });
      if (res.ok) {
        const json = await res.json();
        if (json.access_token) return json.access_token;
      }
    }
    if (this.apiKey) return this.apiKey;
    throw new Error('No Deepgram ephemeral token or API key configured.');
  }

  async start(mediaStream) {
    const token = await this._fetchToken();
    const params = new URLSearchParams({
      model: this.model,
      language: this.language,
      smart_format: 'true',
      interim_results: 'true',
      punctuate: 'true',
      diarize: String(this.diarize),
      utterance_end_ms: '1000',
    });

    const url = `wss://api.deepgram.com/v1/listen?${params.toString()}`;
    this.socket = new WebSocket(url, ['token', token]);

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Deepgram WebSocket connection timeout')), 10000);

      this.socket.onopen = () => {
        clearTimeout(timeout);
        this._connected = true;
        this.clock.anchorProvider('deepgram', this.clock.now());

        const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : 'audio/webm';
        this.mediaRecorder = new MediaRecorder(mediaStream, { mimeType });
        this.mediaRecorder.ondataavailable = (ev) => {
          if (ev.data.size > 0 && this.socket?.readyState === WebSocket.OPEN) {
            this.socket.send(ev.data);
          }
        };
        this.mediaRecorder.start(250);

        this._keepAliveId = setInterval(() => {
          if (this.socket?.readyState === WebSocket.OPEN) {
            this.socket.send(JSON.stringify({ type: 'KeepAlive' }));
          }
        }, 8000);

        this.bus.publish('asr.connected', { provider: 'deepgram', model: this.model }, { source: 'deepgram' });
        resolve();
      };

      this.socket.onmessage = (event) => this._handleMessage(event.data);

      this.socket.onerror = (err) => {
        clearTimeout(timeout);
        reject(new Error(`Deepgram WebSocket error: ${err?.message || 'connection failed'}`));
      };

      this.socket.onclose = () => {
        this._connected = false;
        this.bus.publish('asr.disconnected', { provider: 'deepgram' }, { source: 'deepgram' });
      };
    });
  }

  _handleMessage(rawData) {
    let msg;
    try {
      msg = JSON.parse(rawData);
    } catch {
      return;
    }

    if (msg.type !== 'Results') return;
    const alt = msg.channel?.alternatives?.[0];
    const transcript = (alt?.transcript || '').trim();
    if (!transcript) return;

    const words = (alt.words || []).map((w) => ({
      word: w.punctuated_word || w.word,
      startMs: this.clock.fromProviderMs('deepgram', (w.start || 0) * 1000),
      endMs: this.clock.fromProviderMs('deepgram', (w.end || 0) * 1000),
      confidence: w.confidence ?? 0.9,
      speaker: w.speaker ?? null,
    }));

    const startTime = words.length > 0
      ? words[0].startMs
      : this.clock.fromProviderMs('deepgram', (msg.start || 0) * 1000);
    const endTime = words.length > 0
      ? words[words.length - 1].endMs
      : startTime + Math.round((msg.duration || 0.5) * 1000);

    // Majority diarization speaker across words
    let diarizationSpeaker = null;
    const speakerCounts = new Map();
    for (const w of words) {
      if (w.speaker !== null && w.speaker !== undefined) {
        speakerCounts.set(w.speaker, (speakerCounts.get(w.speaker) || 0) + 1);
      }
    }
    if (speakerCounts.size > 0) {
      diarizationSpeaker = [...speakerCounts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }

    const topic = msg.is_final ? 'transcript.raw' : 'transcript.interim';
    this.bus.publish(topic, {
      text: transcript,
      isFinal: Boolean(msg.is_final),
      speechFinal: Boolean(msg.speech_final),
      confidence: alt.confidence ?? 0.85,
      diarizationSpeaker,
      words,
      provider: 'deepgram',
    }, {
      source: 'deepgram',
      startTime,
      endTime,
      confidence: alt.confidence ?? 0.85,
      epistemic: 'observed',
    });
  }

  stop() {
    if (this._keepAliveId) clearInterval(this._keepAliveId);
    this._keepAliveId = null;
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      try { this.mediaRecorder.stop(); } catch { /* ignore */ }
    }
    this.mediaRecorder = null;
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      try { this.socket.send(JSON.stringify({ type: 'CloseStream' })); } catch { /* ignore */ }
      this.socket.close();
    }
    this.socket = null;
    this._connected = false;
  }
}
