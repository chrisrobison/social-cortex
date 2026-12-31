/**
 * Lightweight spatial tracker for detected objects. Gives each detection a
 * stable session ID and a short motion trail. Boxes are normalized
 * [x, y, width, height] with a top-left origin.
 */

export class ObjectTracker {
  constructor({ maxMatchDistance = 0.18, holdMs = 1200, trailLength = 24 } = {}) {
    this.maxMatchDistance = maxMatchDistance;
    this.holdMs = holdMs; // Keep a track through brief missed detections
    this.trailLength = trailLength;
    this.reset();
  }

  /**
   * @param {Array<{label: string, score: number, box: number[]}>} detections
   * @param {number} now
   * @returns {Array<{id: number, label: string, score: number, box: number[], trail: number[][], lastSeen: number}>}
   */
  update(detections, now) {
    const pairs = [];
    detections.forEach((det, di) => {
      const [cx, cy] = center(det.box);
      for (const track of this._tracks) {
        if (track.label !== det.label || now - track.lastSeen > this.holdMs) continue;
        const [tx, ty] = center(track.box);
        const dist = Math.hypot(cx - tx, cy - ty);
        if (dist <= this.maxMatchDistance) pairs.push({ di, track, dist });
      }
    });
    pairs.sort((a, b) => a.dist - b.dist);

    const usedDetections = new Set();
    const usedTracks = new Set();
    for (const { di, track } of pairs) {
      if (usedDetections.has(di) || usedTracks.has(track)) continue;
      usedDetections.add(di);
      usedTracks.add(track);
      const det = detections[di];
      track.box = det.box;
      track.score = det.score;
      track.lastSeen = now;
      track.trail.push(center(det.box));
      if (track.trail.length > this.trailLength) track.trail.shift();
    }

    detections.forEach((det, di) => {
      if (usedDetections.has(di)) return;
      this._counter += 1;
      this._tracks.push({
        id: this._counter,
        label: det.label,
        score: det.score,
        box: det.box,
        trail: [center(det.box)],
        lastSeen: now,
      });
    });

    this._tracks = this._tracks.filter((t) => now - t.lastSeen <= this.holdMs);
    return this._tracks;
  }

  reset() {
    this._counter = 0;
    this._tracks = [];
  }
}

function center([x, y, w, h]) {
  return [x + w / 2, y + h / 2];
}
