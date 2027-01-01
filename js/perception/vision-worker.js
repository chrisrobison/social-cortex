/**
 * Optional Web Worker for Human.js visual perception.
 * Runs inference off the main thread when OffscreenCanvas + WebGL/WASM worker
 * support is available.
 */

import { extractVisualFeatures } from './vision.js';

const HUMAN_CDN = 'https://cdn.jsdelivr.net/npm/@vladmandic/human@3.4.1/dist/human.esm.js';

let human = null;
let canvas = null;
let ctx = null;

self.onmessage = async (event) => {
  const { type } = event.data;
  try {
    if (type === 'init') {
      const mod = await import(HUMAN_CDN);
      const HumanCtor = mod.Human || mod.default;
      const cfg = event.data.config || {};
      human = new HumanCtor({
        backend: 'webgl',
        modelBasePath: cfg.modelBasePath,
        face: {
          enabled: true,
          detector: { rotation: true, maxDetected: 6, return: false },
          mesh: { enabled: true },
          iris: { enabled: true },
          description: { enabled: Boolean(cfg.enableDescription) },
          emotion: { enabled: false },
        },
        body: { enabled: Boolean(cfg.enableBody), maxDetected: 6 },
        hand: { enabled: Boolean(cfg.enableHand), maxDetected: 4, landmarks: false },
        object: { enabled: Boolean(cfg.enableObject), maxDetected: 10, minConfidence: 0.35 },
        gesture: { enabled: false },
        segmentation: { enabled: false },
      });
      await human.load();
      await human.warmup();
      self.postMessage({ type: 'ready' });
    } else if (type === 'objects' && human) {
      human.config.object.enabled = event.data.enabled;
    } else if (type === 'detect' && human) {
      const { bitmap, width, height } = event.data;
      if (!canvas || canvas.width !== width || canvas.height !== height) {
        canvas = new OffscreenCanvas(width, height);
        ctx = canvas.getContext('2d');
      }
      ctx.drawImage(bitmap, 0, 0, width, height);
      bitmap.close();
      const t0 = performance.now();
      const result = await human.detect(canvas);
      const inferenceMs = performance.now() - t0;
      const features = extractVisualFeatures(result, width, height, Math.round(performance.now()));
      self.postMessage({ type: 'result', features, inferenceMs });
    }
  } catch (err) {
    self.postMessage({ type: 'error', error: String(err?.message || err) });
  }
};
