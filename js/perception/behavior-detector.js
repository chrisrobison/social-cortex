/**
 * Extensible Temporal Behavior Analysis Engine for Social Cortex.
 *
 * Analyzes rolling timestamped sequences of normalized participant visual
 * features rather than single video frames.
 *
 * Designed with a pluggable detector interface (`registerDetector(plugin)`)
 * so heuristic sequence detectors can later be replaced by GRU, LSTM, or
 * Temporal Convolutional Network (TCN) models without changing downstream code.
 *
 * Strictly outputs PHYSICAL OBSERVATIONS (never claims internal emotional states).
 */

/**
 * Count directional reversals (peaks/valleys) exceeding minAmplitude in a 1D signal.
 */
function countOscillations(samples, getter, minAmplitude) {
  if (samples.length < 4) return { reversals: 0, maxAmplitude: 0, duration: 0 };
  let dir = 0;
  let extreme = getter(samples[0]);
  let reversals = 0;
  let maxAmplitude = 0;
  let firstChangeTs = null;
  let lastChangeTs = null;

  for (let i = 1; i < samples.length; i += 1) {
    const val = getter(samples[i]);
    const diff = val - extreme;
    if (dir === 0) {
      if (Math.abs(diff) >= minAmplitude) {
        dir = Math.sign(diff);
        extreme = val;
        firstChangeTs = samples[i].timestamp;
        lastChangeTs = samples[i].timestamp;
        maxAmplitude = Math.max(maxAmplitude, Math.abs(diff));
      }
    } else if (Math.sign(diff) === dir) {
      extreme = val;
    } else if (Math.abs(diff) >= minAmplitude) {
      reversals += 1;
      dir = Math.sign(diff);
      maxAmplitude = Math.max(maxAmplitude, Math.abs(diff));
      extreme = val;
      if (firstChangeTs === null) firstChangeTs = samples[i].timestamp;
      lastChangeTs = samples[i].timestamp;
    }
  }

  return {
    reversals,
    maxAmplitude: Number(maxAmplitude.toFixed(2)),
    duration: firstChangeTs !== null && lastChangeTs !== null ? Math.max(150, lastChangeTs - firstChangeTs) : 0,
  };
}

/**
 * Create the default suite of configurable heuristic temporal behavior detectors.
 */
export function createHeuristicDetectors(config = {}) {
  const cfg = {
    nodMinPitchDeg: config.nodMinPitchDeg ?? 6.5,
    nodMinReversals: config.nodMinReversals ?? 2,
    shakeMinYawDeg: config.shakeMinYawDeg ?? 8.0,
    shakeMinReversals: config.shakeMinReversals ?? 2,
    tiltMinRollDeg: config.tiltMinRollDeg ?? 11.0,
    tiltMinDurationMs: config.tiltMinDurationMs ?? 600,
    leanScaleIncrease: config.leanScaleIncrease ?? 0.14,
    leanMinDurationMs: config.leanMinDurationMs ?? 550,
    eyebrowDeltaThreshold: config.eyebrowDeltaThreshold ?? 0.055,
    eyebrowMinDurationMs: config.eyebrowMinDurationMs ?? 250,
    handRaiseThreshold: config.handRaiseThreshold ?? 0.35,
    handRaiseMinDurationMs: config.handRaiseMinDurationMs ?? 400,
    lookAwayYawDeg: config.lookAwayYawDeg ?? 28,
    lookAwayMinDurationMs: config.lookAwayMinDurationMs ?? 900,
    mouthVarianceThreshold: config.mouthVarianceThreshold ?? 0.035,
    ...config,
  };

  return [
    {
      name: 'nod',
      windowMs: 1800,
      cooldownMs: 2200,
      evaluate(samples, baseline) {
        const osc = countOscillations(samples, (s) => (s.headPose.pitch || 0) - baseline.pitch, cfg.nodMinPitchDeg);
        if (osc.reversals >= cfg.nodMinReversals && osc.duration >= 250) {
          const conf = Math.min(0.96, 0.65 + (osc.reversals - 1) * 0.1 + (osc.maxAmplitude / 40));
          return {
            confidence: conf,
            duration: osc.duration,
            evidence: { pitchChanges: osc.reversals + 1, amplitude: osc.maxAmplitude },
          };
        }
        return null;
      },
    },
    {
      name: 'head_shake',
      windowMs: 1800,
      cooldownMs: 2200,
      evaluate(samples, baseline) {
        const osc = countOscillations(samples, (s) => (s.headPose.yaw || 0) - baseline.yaw, cfg.shakeMinYawDeg);
        if (osc.reversals >= cfg.shakeMinReversals && osc.duration >= 250) {
          const conf = Math.min(0.96, 0.66 + (osc.reversals - 1) * 0.1 + (osc.maxAmplitude / 45));
          return {
            confidence: conf,
            duration: osc.duration,
            evidence: { yawChanges: osc.reversals + 1, amplitude: osc.maxAmplitude },
          };
        }
        return null;
      },
    },
    {
      name: 'head_tilt',
      windowMs: 1600,
      cooldownMs: 3200,
      evaluate(samples, baseline) {
        const recent = samples.filter((s) => Math.abs((s.headPose.roll || 0) - baseline.roll) >= cfg.tiltMinRollDeg);
        if (recent.length < 3) return null;
        const duration = recent[recent.length - 1].timestamp - recent[0].timestamp;
        if (duration >= cfg.tiltMinDurationMs && recent.length / samples.length >= 0.55) {
          const avgRoll = recent.reduce((sum, s) => sum + ((s.headPose.roll || 0) - baseline.roll), 0) / recent.length;
          return {
            confidence: Math.min(0.92, 0.6 + Math.abs(avgRoll) / 45),
            duration,
            evidence: { meanRollDeg: Number(avgRoll.toFixed(1)) },
          };
        }
        return null;
      },
    },
    {
      name: 'lean_forward',
      windowMs: 2200,
      cooldownMs: 3800,
      evaluate(samples, baseline) {
        if (baseline.torsoScale <= 0.02) return null;
        const matching = samples.filter((s) => {
          const scale = s.posture?.torsoScale || s.position.width;
          return (scale - baseline.torsoScale) / baseline.torsoScale >= cfg.leanScaleIncrease;
        });
        if (matching.length < 3) return null;
        const duration = matching[matching.length - 1].timestamp - matching[0].timestamp;
        if (duration >= cfg.leanMinDurationMs) {
          const last = matching[matching.length - 1];
          const ratio = ((last.posture?.torsoScale || last.position.width) - baseline.torsoScale) / baseline.torsoScale;
          return {
            confidence: Math.min(0.9, 0.58 + ratio),
            duration,
            evidence: { scaleIncreasePct: Number((ratio * 100).toFixed(1)) },
          };
        }
        return null;
      },
    },
    {
      name: 'hand_raise',
      once: true, // Report once per raise, not every cooldown while held
      windowMs: 1800,
      cooldownMs: 3500,
      evaluate(samples) {
        const raised = samples.filter((s) => (s.posture?.handRaisedScore || 0) >= cfg.handRaiseThreshold);
        if (raised.length < 2) return null;
        const duration = raised[raised.length - 1].timestamp - raised[0].timestamp;
        if (duration >= cfg.handRaiseMinDurationMs) {
          const peak = Math.max(...raised.map((s) => s.posture?.handRaisedScore || 0));
          return {
            confidence: Math.min(0.95, 0.65 + peak * 0.3),
            duration,
            evidence: { peakHandRaisedScore: Number(peak.toFixed(2)), wristRelativeToShoulder: raised[raised.length - 1].posture?.wristRelativeToShoulder },
          };
        }
        return null;
      },
    },
    {
      name: 'eyebrow_raise',
      windowMs: 1200,
      cooldownMs: 2600,
      evaluate(samples, baseline) {
        const raised = samples.filter((s) => (s.eyebrowHeight - baseline.eyebrowHeight) >= cfg.eyebrowDeltaThreshold);
        if (raised.length < 2) return null;
        const duration = raised[raised.length - 1].timestamp - raised[0].timestamp;
        if (duration >= cfg.eyebrowMinDurationMs) {
          const maxDelta = Math.max(...raised.map((s) => s.eyebrowHeight - baseline.eyebrowHeight));
          return {
            confidence: Math.min(0.9, 0.58 + maxDelta * 2.5),
            duration,
            evidence: { normalizedElevationDelta: Number(maxDelta.toFixed(3)) },
          };
        }
        return null;
      },
    },
    {
      name: 'looking_away',
      windowMs: 2200,
      cooldownMs: 4000,
      evaluate(samples, baseline) {
        const away = samples.filter((s) => Math.abs((s.headPose.yaw || 0) - baseline.yaw) >= cfg.lookAwayYawDeg);
        if (away.length < 3) return null;
        const duration = away[away.length - 1].timestamp - away[0].timestamp;
        if (duration >= cfg.lookAwayMinDurationMs && away.length / samples.length >= 0.65) {
          const meanYaw = away.reduce((sum, s) => sum + (s.headPose.yaw || 0), 0) / away.length;
          return {
            confidence: Math.min(0.9, 0.62 + Math.abs(meanYaw) / 100),
            duration,
            evidence: { meanYawDeg: Number(meanYaw.toFixed(1)) },
          };
        }
        return null;
      },
    },
    {
      name: 'looking_toward',
      windowMs: 1500,
      cooldownMs: 4000,
      evaluate(samples) {
        if (samples.length < 4) return null;
        const first = samples[0];
        const last = samples[samples.length - 1];
        const shift = Math.abs((last.headPose.yaw || 0) - (first.headPose.yaw || 0));
        if (shift >= 14 && Math.abs(last.headPose.yaw || 0) < 14) {
          return {
            confidence: 0.76,
            duration: last.timestamp - first.timestamp,
            evidence: { yawShiftDeg: Number(shift.toFixed(1)), target: 'camera_or_robot' },
          };
        }
        return null;
      },
    },
    {
      name: 'visible_speaking',
      windowMs: 900,
      cooldownMs: 650,
      evaluate(samples, baseline) {
        if (samples.length < 3) return null;
        const vals = samples.map((s) => Math.max(0, s.mouthOpenness - baseline.mouthOpenness));
        const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
        const range = Math.max(...vals) - Math.min(...vals);
        const variance = vals.reduce((sum, v) => sum + (v - mean) ** 2, 0) / vals.length;
        if (range >= 0.08 && (Math.sqrt(variance) >= cfg.mouthVarianceThreshold || mean >= 0.12)) {
          return {
            confidence: Math.min(0.93, 0.55 + range * 1.8),
            duration: samples[samples.length - 1].timestamp - samples[0].timestamp,
            evidence: { mouthRange: Number(range.toFixed(3)), meanOpenness: Number(mean.toFixed(3)) },
          };
        }
        return null;
      },
    },
    {
      name: 'preparing_to_speak',
      windowMs: 1500,
      cooldownMs: 3200,
      evaluate(samples, baseline) {
        if (samples.length < 4) return null;
        const recent = samples.slice(-3);
        const mouthParted = recent.every((s) => s.mouthOpenness - baseline.mouthOpenness >= 0.06);
        const facingForward = recent.every((s) => Math.abs(s.headPose.yaw || 0) < 20);
        const scale = recent[recent.length - 1].posture?.torsoScale || recent[recent.length - 1].position.width;
        const leaned = baseline.torsoScale > 0 && (scale - baseline.torsoScale) / baseline.torsoScale >= 0.06;
        if (mouthParted && facingForward && leaned) {
          return {
            confidence: 0.72,
            duration: recent[recent.length - 1].timestamp - recent[0].timestamp,
            evidence: { mouthParted: true, facingForward: true, slightForwardLean: true },
          };
        }
        return null;
      },
    },
  ];
}

export class TemporalBehaviorDetector {
  /**
   * @param {import('../core/event-bus.js').CortexEventBus} bus
   * @param {import('../core/session-clock.js').SessionClock} clock
   * @param {import('./participant-tracker.js').ParticipantTracker} tracker
   * @param {Object} [options={}]
   */
  constructor(bus, clock, tracker, options = {}) {
    this.bus = bus;
    this.clock = clock;
    this.tracker = tracker;
    this.detectors = options.detectors || createHeuristicDetectors(options.config || {});
    this._baselines = new Map(); // participantId -> resting baseline
    this._cooldowns = new Map(); // `${participantId}:${behavior}` -> lastEmitTs
    this._smoothed = new Map(); // participantId -> smoothed state
    this._held = new Set(); // `${participantId}:${behavior}` already reported and still ongoing
    this.alpha = options.smoothingAlpha ?? 0.35;

    this._unsub = this.bus.subscribe('person.position.updated', (evt) => {
      if (evt.data.isFreshDetection === false) return;
      this.analyzeParticipant(evt.participantId, evt.startTime);
    });
  }

  /**
   * Register an additional or replacement detector plugin (e.g. GRU/LSTM/TCN model).
   * @param {{ name: string, windowMs: number, cooldownMs: number, evaluate: Function }} plugin
   */
  registerDetector(plugin) {
    this.detectors = this.detectors.filter((d) => d.name !== plugin.name);
    this.detectors.push(plugin);
  }

  /**
   * Analyze a participant's rolling visual feature sequence.
   */
  analyzeParticipant(participantId, now = this.clock.now()) {
    const rawBuffer = this.tracker.getFeatureBuffer(participantId);
    if (!rawBuffer || rawBuffer.length < 3) return [];

    // Update individual resting baseline with slow EMA so we normalize to facial geometry
    const latest = rawBuffer[rawBuffer.length - 1];
    let baseline = this._baselines.get(participantId);
    if (!baseline) {
      baseline = {
        yaw: latest.headPose?.yaw || 0,
        pitch: latest.headPose?.pitch || 0,
        roll: latest.headPose?.roll || 0,
        eyebrowHeight: latest.eyebrowHeight ?? 0.25,
        mouthOpenness: Math.min(0.08, latest.mouthOpenness ?? 0.02),
        torsoScale: latest.posture?.torsoScale || latest.position.width || 0.15,
        samples: 1,
      };
      this._baselines.set(participantId, baseline);
    } else {
      // Adapt faster during initial 20 frames, very slowly thereafter
      const lr = baseline.samples < 20 ? 0.1 : 0.008;
      baseline.yaw += ((latest.headPose?.yaw || 0) - baseline.yaw) * lr;
      baseline.pitch += ((latest.headPose?.pitch || 0) - baseline.pitch) * lr;
      baseline.roll += ((latest.headPose?.roll || 0) - baseline.roll) * lr;
      baseline.eyebrowHeight += ((latest.eyebrowHeight ?? baseline.eyebrowHeight) - baseline.eyebrowHeight) * lr;
      if ((latest.mouthOpenness ?? 0) < 0.1) {
        baseline.mouthOpenness += ((latest.mouthOpenness ?? 0) - baseline.mouthOpenness) * lr;
      }
      const scale = latest.posture?.torsoScale || latest.position.width || baseline.torsoScale;
      baseline.torsoScale += (scale - baseline.torsoScale) * (lr * 0.5);
      baseline.samples += 1;
    }

    const detected = [];
    for (const detector of this.detectors) {
      const cdKey = `${participantId}:${detector.name}`;
      const lastEmit = this._cooldowns.get(cdKey) ?? -Infinity;
      if (now - lastEmit < (detector.cooldownMs || 2000)) continue;

      const winStart = now - (detector.windowMs || 1500);
      const windowSamples = rawBuffer.filter((s) => s.timestamp >= winStart);
      if (windowSamples.length < 2) continue;

      const result = detector.evaluate(windowSamples, baseline, this.tracker);
      if (detector.once) {
        if (!result) this._held.delete(cdKey);
        else if (this._held.has(cdKey)) continue;
      }
      if (result && result.confidence >= (detector.minConfidence ?? 0.52)) {
        this._cooldowns.set(cdKey, now);
        if (detector.once) this._held.add(cdKey);
        const duration = Math.round(result.duration || 300);
        const evt = this.bus.publish('behavior.detected', {
          participantId,
          behavior: detector.name,
          timestamp: now,
          duration,
          confidence: Number(result.confidence.toFixed(2)),
          evidence: result.evidence || {},
          detector: detector.modelType || 'heuristic-v1',
        }, {
          source: 'behavior-detector',
          participantId,
          startTime: Math.max(0, now - duration),
          endTime: now,
          confidence: result.confidence,
          epistemic: 'derived',
        });
        if (evt) detected.push(evt);
      }
    }

    return detected;
  }

  reset() {
    this._baselines.clear();
    this._cooldowns.clear();
    this._smoothed.clear();
    this._held.clear();
  }

  destroy() {
    if (this._unsub) this._unsub();
  }
}
