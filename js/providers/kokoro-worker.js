/**
 * Runs Kokoro TTS off the main thread so synthesis doesn't stall perception.
 * Text stays in the browser; only the model files are downloaded.
 */

const KOKORO_CDN = 'https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/+esm';
const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';

let tts = null;

self.onmessage = async ({ data }) => {
  const { type, id } = data;
  try {
    if (type === 'load') {
      const { KokoroTTS } = await import(KOKORO_CDN);
      tts = await KokoroTTS.from_pretrained(MODEL_ID, { dtype: data.dtype, device: data.device });
      self.postMessage({ type: 'ready', id });
    } else if (type === 'generate') {
      const audio = await tts.generate(data.text, { voice: data.voice, speed: data.speed });
      self.postMessage({ type: 'audio', id, blob: audio.toBlob() });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id, error: String(err?.message || err) });
  }
};
