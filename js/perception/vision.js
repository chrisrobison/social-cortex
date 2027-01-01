/**
 * Visual Perception Module powered by @vladmandic/human (Human.js).
 *
 * Processes live webcam video frames at an adaptive 10–15 FPS without
 * overlapping inference calls, distinguishes fresh detections from cached or
 * interpolated results, extracts facial/head/gaze/eyebrow/mouth/body/hand
 * features, and publishes normalized frame observations to the LARC Event Bus.
 */

const HUMAN_CDN = 'https://cdn.jsdelivr.net/npm/@vladmandic/human@3.4.1/dist/human.esm.js';
const HUMAN_MODELS_CDN = 'https://cdn.jsdelivr.net/npm/@vladmandic/human@3.4.1/models/';

function radToDeg(r) {
  return Number((((r || 0) * 180) / Math.PI).toFixed(2));
}

function dist2D(a, b) {
  if (!a || !b) return 0;
  const dx = (a[0] ?? a.x ?? 0) - (b[0] ?? b.x ?? 0);
  const dy = (a[1] ?? a.y ?? 0) - (b[1] ?? b.y ?? 0);
  return Math.hypot(dx, dy);
}

function avgPoint(points) {
  if (!Array.isArray(points) || points.length === 0) return null;
  let sx = 0;
  let sy = 0;
  for (const pt of points) {
    sx += pt[0] ?? 0;
    sy += pt[1] ?? 0;
  }
  return [sx / points.length, sy / points.length];
}

/**
 * Extract rich, normalized visual features from a raw Human.js detection result.
 * Exported as a pure function so unit tests and Web Workers can reuse it directly.
 */
export function extractVisualFeatures(result, frameWidth, frameHeight, timestamp) {
  const faces = Array.isArray(result?.face) ? result.face : [];
  const bodies = Array.isArray(result?.body) ? result.body : [];
  const hands = Array.isArray(result?.hand) ? result.hand : [];
  const w = Math.max(1, frameWidth || 640);
  const h = Math.max(1, frameHeight || 480);

  const normalizedBodies = bodies.map((b) => {
    const kpMap = {};
    for (const kp of (b.keypoints || [])) {
      if (kp.part) {
        kpMap[kp.part] = {
          x: (kp.position?.[0] ?? 0) / w,
          y: (kp.position?.[1] ?? 0) / h,
          score: kp.score ?? 0,
        };
      }
    }
    const ls = kpMap.leftShoulder;
    const rs = kpMap.rightShoulder;
    const shoulderWidth = ls && rs ? Math.hypot(ls.x - rs.x, ls.y - rs.y) : null;
    const shoulderCenter = ls && rs ? { x: (ls.x + rs.x) / 2, y: (ls.y + rs.y) / 2 } : null;
    return {
      score: b.score ?? 0,
      box: b.box ? [b.box[0] / w, b.box[1] / h, b.box[2] / w, b.box[3] / h] : null,
      keypoints: kpMap,
      shoulderWidth,
      shoulderCenter,
    };
  });

  const normalizedHands = hands.map((hd) => {
    const wrist = hd.keypoints?.[0]
      ? { x: hd.keypoints[0][0] / w, y: hd.keypoints[0][1] / h }
      : hd.box
        ? { x: (hd.box[0] + hd.box[2] / 2) / w, y: (hd.box[1] + hd.box[3] / 2) / h }
        : null;
    return {
      score: hd.score ?? 0,
      label: hd.label || 'hand',
      wrist,
      box: hd.box ? [hd.box[0] / w, hd.box[1] / h, hd.box[2] / w, hd.box[3] / h] : null,
    };
  });

  const observations = faces.map((face, idx) => {
    const [bx, by, bw, bh] = face.box || [0, 0, 0, 0];
    const cx = (bx + bw / 2) / w;
    const cy = (by + bh / 2) / h;
    const nw = bw / w;
    const nh = bh / h;

    const ann = face.annotations || {};
    const leftEyePts = ann.leftEyeIris || ann.leftEyeUpper0 || [];
    const rightEyePts = ann.rightEyeIris || ann.rightEyeUpper0 || [];
    const leftEyeCenter = avgPoint(leftEyePts);
    const rightEyeCenter = avgPoint(rightEyePts);
    const interOcular = leftEyeCenter && rightEyeCenter
      ? Math.max(8, dist2D(leftEyeCenter, rightEyeCenter))
      : Math.max(12, bw * 0.36);

    // Eye openness (Eye Aspect Ratio normalized by inter-ocular distance)
    const lUpper = avgPoint(ann.leftEyeUpper0);
    const lLower = avgPoint(ann.leftEyeLower0);
    const rUpper = avgPoint(ann.rightEyeUpper0);
    const rLower = avgPoint(ann.rightEyeLower0);
    const leftOpen = lUpper && lLower ? dist2D(lUpper, lLower) / interOcular : 0.16;
    const rightOpen = rUpper && rLower ? dist2D(rUpper, rLower) / interOcular : 0.16;
    const eyeOpenness = Number(Math.min(1, ((leftOpen + rightOpen) / 2) / 0.22).toFixed(3));

    // Mouth opening (Mouth Aspect Ratio normalized by inter-ocular distance)
    const lipsUpperInner = avgPoint(ann.lipsUpperInner || ann.lipsUpperOuter);
    const lipsLowerInner = avgPoint(ann.lipsLowerInner || ann.lipsLowerOuter);
    const mouthOpenRaw = lipsUpperInner && lipsLowerInner
      ? dist2D(lipsUpperInner, lipsLowerInner) / interOcular
      : 0;
    const mouthOpenness = Number(Math.min(1, mouthOpenRaw / 0.48).toFixed(3));

    // Eyebrow height relative to eye center, normalized by inter-ocular distance
    const lBrow = avgPoint(ann.leftEyebrowUpper || ann.leftEyebrow);
    const rBrow = avgPoint(ann.rightEyebrowUpper || ann.rightEyebrow);
    const leftBrowHeight = lBrow && leftEyeCenter ? (leftEyeCenter[1] - lBrow[1]) / interOcular : 0.25;
    const rightBrowHeight = rBrow && rightEyeCenter ? (rightEyeCenter[1] - rBrow[1]) / interOcular : 0.25;
    const eyebrowHeight = Number(((leftBrowHeight + rightBrowHeight) / 2).toFixed(3));

    // Head pose (radians -> degrees)
    const angle = face.rotation?.angle || {};
    const headPose = {
      yaw: radToDeg(angle.yaw),
      pitch: radToDeg(angle.pitch),
      roll: radToDeg(angle.roll),
      yawRad: angle.yaw || 0,
      pitchRad: angle.pitch || 0,
      rollRad: angle.roll || 0,
    };

    // Gaze
    const gazeRaw = face.rotation?.gaze || {};
    const gaze = {
      bearing: Number((gazeRaw.bearing || 0).toFixed(3)),
      strength: Number((gazeRaw.strength || 0).toFixed(3)),
      lookingAtCamera: Math.abs(headPose.yaw) < 18 && Math.abs(headPose.pitch) < 16 && (gazeRaw.strength || 0) < 0.45,
    };

    // Associate nearest body skeleton (within horizontal distance)
    let matchedBody = null;
    let bestBodyDist = 0.25;
    for (const body of normalizedBodies) {
      const refX = body.shoulderCenter?.x ?? (body.box ? body.box[0] + body.box[2] / 2 : null);
      if (refX === null) continue;
      const d = Math.abs(refX - cx);
      if (d < bestBodyDist) {
        bestBodyDist = d;
        matchedBody = body;
      }
    }

    // Associate raised wrist from body keypoints or hands. A raised hand is at
    // face height or higher and beside the face, so chin rests and face touches don't count.
    let wristRelativeToShoulder = null;
    let handRaisedScore = 0;
    const scoredShoulderY = (kp) => (kp && kp.score > 0.35 ? kp.y : null);
    const consider = (wrist, shoulderY) => {
      const dx = Math.abs(wrist.x - cx);
      if (wrist.y > cy + nh / 2 || dx < nw * 0.6 || dx > Math.max(0.32, nw * 2)) return;
      const rel = shoulderY - wrist.y; // positive = wrist above shoulder
      if (wristRelativeToShoulder === null || rel > wristRelativeToShoulder) {
        wristRelativeToShoulder = Number(rel.toFixed(3));
      }
    };
    const estimatedShoulderY = cy + nh * 0.9;
    for (const side of ['left', 'right']) {
      const wrist = matchedBody?.keypoints[`${side}Wrist`];
      if (wrist && wrist.score > 0.35) {
        consider(wrist, scoredShoulderY(matchedBody.keypoints[`${side}Shoulder`]) ?? estimatedShoulderY);
      }
    }
    for (const hand of normalizedHands) {
      if (hand.wrist) consider(hand.wrist, estimatedShoulderY);
    }
    if (wristRelativeToShoulder !== null && wristRelativeToShoulder > 0.04) {
      handRaisedScore = Number(Math.min(1, wristRelativeToShoulder / 0.22).toFixed(3));
    }

    // Subsampled mesh points for optional studio overlay rendering (avoid copying all 468 pts every event)
    const meshSample = Array.isArray(face.mesh)
      ? face.mesh.filter((_, i) => i % 6 === 0).map((pt) => [Number((pt[0] / w).toFixed(4)), Number((pt[1] / h).toFixed(4))])
      : [];

    return {
      detectionIndex: idx,
      timestamp,
      confidence: Number((face.boxScore ?? face.score ?? 0.8).toFixed(3)),
      position: {
        x: Number(cx.toFixed(4)),
        y: Number(cy.toFixed(4)),
        width: Number(nw.toFixed(4)),
        height: Number(nh.toFixed(4)),
        depth: Number((1 / Math.max(0.05, Math.sqrt(nw * nh))).toFixed(2)),
      },
      boxNorm: [Number((bx / w).toFixed(4)), Number((by / h).toFixed(4)), Number(nw.toFixed(4)), Number(nh.toFixed(4))],
      headPose,
      gaze,
      eyeOpenness,
      mouthOpenness,
      eyebrowHeight,
      posture: {
        torsoScale: Number((matchedBody?.shoulderWidth ?? nw).toFixed(4)),
        wristRelativeToShoulder,
        handRaisedScore,
        hasBody: Boolean(matchedBody),
      },
      embedding: Array.isArray(face.embedding) ? face.embedding : null,
      meshSample,
    };
  });

  const objects = (Array.isArray(result?.object) ? result.object : [])
    .filter((o) => o.box)
    .map((o) => ({
      label: o.label || 'object',
      score: Number((o.score ?? 0).toFixed(3)),
      box: [o.box[0] / w, o.box[1] / h, o.box[2] / w, o.box[3] / h].map((n) => Number(n.toFixed(4))),
    }));

  return {
    timestamp,
    frameWidth: w,
    frameHeight: h,
    faces: observations,
    bodies: normalizedBodies,
    hands: normalizedHands,
    objects,
  };
}

export class VisualPerception {
  /**
   * @param {import('../core/event-bus.js').CortexEventBus} bus
   * @param {import('../core/session-clock.js').SessionClock} clock
   * @param {import('../core/memory.js').TieredMemory} memory
   * @param {Object} [options={}]
   */
  constructor(bus, clock, memory, options = {}) {
    this.bus = bus;
    this.clock = clock;
    this.memory = memory;
    this.targetFps = options.targetFps ?? 12;
    this.minFps = options.minFps ?? 6;
    this.maxFps = options.maxFps ?? 15;
    this.enableBody = options.enableBody ?? true;
    this.enableHand = options.enableHand ?? true;
    this.enableObject = options.enableObject ?? true;
    this.objectsActive = this.enableObject; // Runtime toggle (dev view only)
    this.enableDescription = options.enableDescription ?? true; // Face embeddings; saved only with T3 opt-in
    this.useWorker = options.useWorker ?? false;

    this.human = null;
    this.videoEl = null;
    this.stream = null;
    this.running = false;
    this._inFlight = false;
    this._timerId = null;
    this._lastFrameTs = 0;
    this._lastFreshResult = null;
    this._fpsWindow = [];
    this._worker = null;
    this._offscreenCanvas = null;
    this._offscreenCtx = null;
    this.status = 'idle';
  }

  /**
   * Initialize Human.js (CDN ESM) or optional Worker.
   */
  async init() {
    if (this.human || this._worker) return;
    this.status = 'loading_models';
    this.bus.publish('vision.status', { status: this.status }, { source: 'camera-01' });

    if (this.useWorker && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined') {
      try {
        await this._initWorker();
        this.status = 'ready';
        this.bus.publish('vision.status', { status: this.status, backend: 'worker' }, { source: 'camera-01' });
        return;
      } catch (err) {
        console.warn('[VisualPerception] Worker init failed, falling back to main thread:', err);
      }
    }

    const mod = await import(HUMAN_CDN);
    const HumanCtor = mod.Human || mod.default;
    const config = {
      backend: 'webgl',
      modelBasePath: HUMAN_MODELS_CDN,
      cacheSensitivity: 0.7,
      filter: { enabled: true, equalization: false },
      face: {
        enabled: true,
        detector: { rotation: true, maxDetected: 6, return: false },
        mesh: { enabled: true },
        iris: { enabled: true },
        description: { enabled: this.enableDescription },
        emotion: { enabled: false }, // Avoid claiming internal emotions from static face classification
        antispoof: { enabled: false },
        liveness: { enabled: false },
      },
      body: { enabled: this.enableBody, maxDetected: 6 },
      hand: { enabled: this.enableHand, maxDetected: 4, landmarks: false },
      object: { enabled: this.enableObject, maxDetected: 10, minConfidence: 0.35 },
      gesture: { enabled: false },
      segmentation: { enabled: false },
    };

    this.human = new HumanCtor(config);
    await this.human.load();
    await this.human.warmup();
    this.setObjectDetection(this.objectsActive);
    this.status = 'ready';
    this.bus.publish('vision.status', { status: this.status, backend: this.human.config.backend }, { source: 'camera-01' });
  }

  async _initWorker() {
    return new Promise((resolve, reject) => {
      const workerUrl = new URL('./vision-worker.js', import.meta.url);
      const worker = new Worker(workerUrl, { type: 'module' });
      const timeout = setTimeout(() => reject(new Error('Vision worker timeout')), 20000);
      worker.onmessage = (e) => {
        if (e.data.type === 'ready') {
          clearTimeout(timeout);
          this._worker = worker;
          this.setObjectDetection(this.objectsActive);
          resolve();
        } else if (e.data.type === 'result') {
          this._handleWorkerResult(e.data);
        } else if (e.data.type === 'error') {
          clearTimeout(timeout);
          reject(new Error(e.data.error));
        }
      };
      worker.onerror = (err) => {
        clearTimeout(timeout);
        reject(err);
      };
      worker.postMessage({
        type: 'init',
        config: {
          modelBasePath: HUMAN_MODELS_CDN,
          enableBody: this.enableBody,
          enableHand: this.enableHand,
          enableObject: this.enableObject,
          enableDescription: this.enableDescription,
        },
      });
    });
  }

  /** Turn object identification on/off (skips inference when off). */
  setObjectDetection(enabled) {
    this.objectsActive = Boolean(enabled) && this.enableObject;
    if (this.human) this.human.config.object.enabled = this.objectsActive;
    this._worker?.postMessage({ type: 'objects', enabled: this.objectsActive });
  }

  /**
   * Request camera permission and begin live frame processing.
   * @param {HTMLVideoElement} [videoEl]
   */
  async start(videoEl = null) {
    if (this.running) return this.stream;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera API (navigator.mediaDevices.getUserMedia) unavailable in this browser.');
    }

    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
      audio: false,
    });

    this.videoEl = videoEl || document.createElement('video');
    this.videoEl.srcObject = this.stream;
    this.videoEl.muted = true;
    this.videoEl.playsInline = true;
    await this.videoEl.play();

    await this.init();

    this.running = true;
    this.status = 'running';
    this.bus.publish('vision.started', {
      width: this.videoEl.videoWidth || 640,
      height: this.videoEl.videoHeight || 480,
      targetFps: this.targetFps,
    }, { source: 'camera-01', retain: true });

    this._scheduleNext();
    return this.stream;
  }

  _scheduleNext() {
    if (!this.running) return;
    const intervalMs = Math.round(1000 / Math.max(this.minFps, Math.min(this.maxFps, this.targetFps)));
    this._timerId = setTimeout(() => this._tick(), intervalMs);
  }

  async _tick() {
    if (!this.running || !this.videoEl) return;
    if (this.videoEl.readyState < 2) {
      this._scheduleNext();
      return;
    }

    // Prevent overlapping inference calls; emit cached/interpolated frame marker if busy
    if (this._inFlight) {
      if (this._lastFreshResult) {
        const now = this.clock.now();
        this.bus.publish('vision.frame', {
          ...this._lastFreshResult,
          timestamp: now,
          isFreshDetection: false,
          interpolated: true,
        }, { source: 'camera-01', startTime: now, epistemic: 'derived' });
        this.bus.publish('vision.metrics', {
          fps: this._computeFps(),
          inferenceMs: 0,
          isFreshDetection: false,
        }, { source: 'camera-01' });
      }
      this._scheduleNext();
      return;
    }

    this._inFlight = true;
    const t0 = performance.now();
    try {
      const vw = this.videoEl.videoWidth || 640;
      const vh = this.videoEl.videoHeight || 480;

      if (this._worker) {
        const bitmap = await createImageBitmap(this.videoEl);
        this._worker.postMessage({ type: 'detect', bitmap, width: vw, height: vh, startedAt: t0 }, [bitmap]);
        // _inFlight released in _handleWorkerResult
        return;
      }

      const rawResult = await this.human.detect(this.videoEl);
      const inferenceMs = performance.now() - t0;
      const now = this.clock.now();
      const features = extractVisualFeatures(rawResult, vw, vh, now);
      this._emitFreshResult(features, inferenceMs);
    } catch (err) {
      console.error('[VisualPerception] Detection error:', err);
    } finally {
      if (!this._worker) {
        this._inFlight = false;
        this._scheduleNext();
      }
    }
  }

  _handleWorkerResult({ features, inferenceMs }) {
    this._inFlight = false;
    this._emitFreshResult(features, inferenceMs);
    this._scheduleNext();
  }

  _emitFreshResult(features, inferenceMs) {
    const now = this.clock.now();
    this._fpsWindow.push(now);
    while (this._fpsWindow.length > 0 && now - this._fpsWindow[0] > 2000) {
      this._fpsWindow.shift();
    }
    const fps = this._computeFps();

    // Adaptive FPS controller: back off if inference exceeds frame budget
    if (inferenceMs > 120 && this.targetFps > this.minFps) {
      this.targetFps = Math.max(this.minFps, this.targetFps - 1);
    } else if (inferenceMs < 55 && this.targetFps < this.maxFps) {
      this.targetFps = Math.min(this.maxFps, this.targetFps + 0.5);
    }

    const payload = {
      ...features,
      isFreshDetection: true,
      interpolated: false,
      inferenceMs: Number(inferenceMs.toFixed(1)),
    };
    this._lastFreshResult = payload;

    // Store T0 sensory summary
    if (this.memory) {
      this.memory.pushSensory({
        modality: 'vision',
        timestamp: now,
        faceCount: features.faces.length,
        faces: features.faces.map((f) => ({
          pos: f.position,
          pose: f.headPose,
          mouth: f.mouthOpenness,
          brow: f.eyebrowHeight,
          eye: f.eyeOpenness,
        })),
      });
    }

    this.bus.publish('vision.frame', payload, {
      source: 'camera-01',
      startTime: now,
      epistemic: 'observed',
    });

    this.bus.publish('vision.metrics', {
      fps,
      inferenceMs: Number(inferenceMs.toFixed(1)),
      targetFps: Number(this.targetFps.toFixed(1)),
      faceCount: features.faces.length,
      isFreshDetection: true,
    }, { source: 'camera-01', startTime: now });
  }

  _computeFps() {
    if (this._fpsWindow.length < 2) return 0;
    const span = this._fpsWindow[this._fpsWindow.length - 1] - this._fpsWindow[0];
    return span > 0 ? ((this._fpsWindow.length - 1) / span) * 1000 : 0;
  }

  stop() {
    this.running = false;
    if (this._timerId) clearTimeout(this._timerId);
    this._timerId = null;
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
    if (this._worker) {
      this._worker.terminate();
      this._worker = null;
    }
    this.status = 'stopped';
    this.bus.publish('vision.stopped', {}, { source: 'camera-01', retain: true });
  }
}
