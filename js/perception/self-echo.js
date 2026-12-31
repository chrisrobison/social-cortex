/**
 * Recognizes the robot's own voice coming back through the microphone.
 * Speech recognition often delivers results after playback has ended, so this
 * compares the words with what the robot said recently, not just whether it is
 * still talking.
 */

const words = (text) => String(text || '').toLowerCase().replace(/['’]/g, '').match(/[a-z0-9]+/g) || [];

export class SelfEchoFilter {
  constructor(bus, clock, { windowMs = 8000, shortWindowMs = 2500, minOverlap = 0.6 } = {}) {
    this.clock = clock;
    this.windowMs = windowMs;
    this.shortWindowMs = shortWindowMs; // 1–2 word replies can legitimately repeat the robot
    this.minOverlap = minOverlap;
    this._spoken = []; // { words, endedAt: null while speaking }

    this._unsubs = [
      bus.subscribe('robot.speech.started', (evt) => {
        this._spoken.push({ words: words(evt.data.text), endedAt: null });
      }),
      bus.subscribe('robot.speech.ended', () => {
        const now = this.clock.now();
        for (const s of this._spoken) s.endedAt ??= now;
      }),
    ];
  }

  isEcho(text) {
    const heard = words(text);
    if (heard.length === 0) return false;
    const now = this.clock.now();
    this._spoken = this._spoken.filter((s) => s.endedAt === null || now - s.endedAt <= this.windowMs);

    return this._spoken.some((s) => {
      if (heard.length < 3) {
        const recent = s.endedAt === null || now - s.endedAt <= this.shortWindowMs;
        return recent && ` ${s.words.join(' ')} `.includes(` ${heard.join(' ')} `);
      }
      const said = new Set(s.words);
      return heard.filter((w) => said.has(w)).length / heard.length >= this.minOverlap;
    });
  }

  destroy() {
    for (const u of this._unsubs) u();
  }
}
