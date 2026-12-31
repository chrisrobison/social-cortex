/**
 * Main-thread client for the Kokoro TTS worker.
 */

// One distinct voice per personality
const PERSONALITY_VOICES = {
  grouchy: 'bm_george',
  curious: 'af_heart',
  lazy: 'am_michael',
  'know-it-all': 'bm_fable',
  hypochondriac: 'bf_emma',
  existentialist: 'am_fenrir',
  enthusiastic: 'af_bella',
  sarcastic: 'am_puck',
};

export class KokoroEngine {
  constructor({ device, dtype, voices = {}, createWorker } = {}) {
    // GPU (326 MB model) where the browser supports it, else CPU (92 MB, slower)
    this.device = device || (globalThis.navigator?.gpu ? 'webgpu' : 'wasm');
    this.dtype = dtype || (this.device === 'webgpu' ? 'fp32' : 'q8');
    this.voices = { ...PERSONALITY_VOICES, ...voices };
    this.ready = false;
    this._createWorker = createWorker
      || (() => new Worker(new URL('./kokoro-worker.js', import.meta.url), { type: 'module' }));
    this._worker = null;
    this._loading = null;
    this._pending = new Map();
    this._seq = 0;
  }

  /** Download and initialize the model. Safe to call repeatedly. */
  load() {
    if (!this._loading) {
      this._loading = this._request({ type: 'load', device: this.device, dtype: this.dtype })
        // The first GPU synthesis compiles shaders; do it now, not on the first real line
        .then(() => (this.device === 'webgpu' ? this.synthesize('Hello.') : null))
        .then(() => { this.ready = true; })
        .catch((err) => {
          this._reset(err);
          throw err;
        });
    }
    return this._loading;
  }

  /** @returns {Promise<Blob>} WAV audio */
  async synthesize(text, { personality = 'grouchy', speed = 1 } = {}) {
    const voice = this.voices[personality] || 'af_heart';
    const res = await this._request({ type: 'generate', text, voice, speed });
    return res.blob;
  }

  _request(message) {
    if (!this._worker) {
      this._worker = this._createWorker();
      this._worker.onmessage = ({ data }) => {
        const job = this._pending.get(data.id);
        if (!job) return;
        this._pending.delete(data.id);
        if (data.type === 'error') job.reject(new Error(data.error));
        else job.resolve(data);
      };
      this._worker.onerror = (e) => this._reset(new Error(e.message || 'Kokoro worker failed'));
    }
    const id = ++this._seq;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this._worker.postMessage({ ...message, id });
    });
  }

  /** Drop a broken worker so the next load() starts clean. */
  _reset(err) {
    this._worker?.terminate();
    this._worker = null;
    this._loading = null;
    this.ready = false;
    for (const job of this._pending.values()) job.reject(err);
    this._pending.clear();
  }
}
