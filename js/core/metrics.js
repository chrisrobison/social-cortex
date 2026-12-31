/**
 * Evaluation & Performance Instrumentation for Social Cortex.
 * Measures actual runtime latency, FPS, cross-modal alignment deltas,
 * tracking continuity, context compression efficiency, and attribution stats.
 */

export class CortexMetrics {
  constructor(bus) {
    this.bus = bus;
    this.visionFps = 0;
    this.visionInferenceMs = 0;
    this.visionFreshFrames = 0;
    this.visionCachedFrames = 0;
    this.audioLevelRms = 0;
    this.alignmentDeltasMs = [];
    this.llmLatenciesMs = [];
    this.compressionRatios = [];
    this.attributionCounts = { audiovisual: 0, audioOnly: 0, manual: 0 };
    this.trackingStats = { entered: 0, reappeared: 0, departed: 0 };
    this._unsubs = [];

    if (bus) this._bind();
  }

  _bind() {
    this._unsubs.push(
      this.bus.subscribe('vision.metrics', (evt) => {
        this.visionFps = evt.data.fps ?? this.visionFps;
        this.visionInferenceMs = evt.data.inferenceMs ?? this.visionInferenceMs;
        if (evt.data.isFreshDetection) this.visionFreshFrames += 1;
        else this.visionCachedFrames += 1;
      }),
      this.bus.subscribe('audio.level', (evt) => {
        this.audioLevelRms = evt.data.rms ?? 0;
      }),
      this.bus.subscribe('person.entered', () => { this.trackingStats.entered += 1; }),
      this.bus.subscribe('person.reappeared', () => { this.trackingStats.reappeared += 1; }),
      this.bus.subscribe('person.departed', () => { this.trackingStats.departed += 1; }),
      this.bus.subscribe('person.speaking.started', (evt) => {
        const mode = evt.data.attributionMode || 'audioOnly';
        if (mode === 'audiovisual') this.attributionCounts.audiovisual += 1;
        else if (mode === 'manual') this.attributionCounts.manual += 1;
        else this.attributionCounts.audioOnly += 1;
      }),
      this.bus.subscribe('context.reaction', (evt) => {
        if (typeof evt.data.temporalOffsetMs === 'number') {
          this.alignmentDeltasMs.push(evt.data.temporalOffsetMs);
          if (this.alignmentDeltasMs.length > 100) this.alignmentDeltasMs.shift();
        }
      }),
      this.bus.subscribe('llm.metrics', (evt) => {
        if (typeof evt.data.latencyMs === 'number') {
          this.llmLatenciesMs.push(evt.data.latencyMs);
          if (this.llmLatenciesMs.length > 50) this.llmLatenciesMs.shift();
        }
        if (typeof evt.data.compressionRatio === 'number') {
          this.compressionRatios.push(evt.data.compressionRatio);
          if (this.compressionRatios.length > 50) this.compressionRatios.shift();
        }
      }),
    );
  }

  getReport() {
    const busMetrics = this.bus ? this.bus.getMetrics() : {};
    const avg = (arr) => (arr.length ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)) : 0);
    const totalFrames = this.visionFreshFrames + this.visionCachedFrames;
    const jsHeapMB = (typeof performance !== 'undefined' && performance.memory)
      ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(1))
      : null;

    return {
      bus: busMetrics,
      vision: {
        fps: Number(this.visionFps.toFixed(1)),
        inferenceMs: Number(this.visionInferenceMs.toFixed(1)),
        freshFrameRatio: totalFrames ? Number((this.visionFreshFrames / totalFrames).toFixed(2)) : 0,
      },
      audio: {
        rms: Number(this.audioLevelRms.toFixed(4)),
      },
      alignment: {
        meanReactionOffsetMs: avg(this.alignmentDeltasMs),
        samples: this.alignmentDeltasMs.length,
      },
      llm: {
        meanLatencyMs: avg(this.llmLatenciesMs),
        meanCompressionRatio: avg(this.compressionRatios),
      },
      attribution: { ...this.attributionCounts },
      tracking: { ...this.trackingStats },
      memory: { jsHeapMB },
    };
  }

  destroy() {
    for (const u of this._unsubs) u();
  }
}
