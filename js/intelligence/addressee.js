/**
 * Decides which parts of what a person said were meant for the robot.
 *
 * Pure functions: the caller supplies the evidence (head direction, loudness,
 * diarization) per segment. Missing evidence is neutral.
 */

// Talking to the robot by name
const VOCATIVE = /(^|[.!?]\s*)(hey|ok|okay|hi|hello)?[,\s]*(robot|cortex|computer)\b|\bhey (ai|robot|cortex)\b/i;
// Explaining to an audience
const NARRATION = /\b(so what (we've|we have|i've|i have|we|i) (just )?(done|did)|what (we've|we have) done here|as you (all )?can (see|hear)|what('s| is) (happening|going on) (here )?is|what you('re| are) (seeing|hearing)|for those of you|let me explain (to you all|what))/i;
// Talking about the robot rather than to it
const ABOUT_ROBOT = /\b(now )?(they|it) (knows?|heard|thinks|remembers?|can see|is listening|understands?)\b|\b(asked|told|asking|telling) (the |this )?(ai|robot|thing|it) to\b|\bthe (ai|robot) (is|will|can|just|does)\b|\bthis (ai|robot|thing)\b/i;
// Where to cut a transcript that arrives with no punctuation or word timings
const CUTS = /(?<=[.!?])\s+|\s+(?=(?:so what (?:we|i)|as you|what's happening|for those of you|now (?:they|it) ))/i;

const GAP_MS = 500;
const QUIET_RATIO = 0.55;

/** Split into phrases: by pause or speaker with word timings, otherwise by text. */
export function segmentUtterance({ text = '', words = [], startTime = 0, endTime = startTime }) {
  if (words.length) {
    const out = [];
    for (const w of words) {
      const last = out[out.length - 1];
      const cut = !last || w.startMs - last.endTime > GAP_MS || w.speaker !== last.speaker || /[.!?]$/.test(last.text);
      if (cut) out.push({ text: w.word, startTime: w.startMs, endTime: w.endMs, speaker: w.speaker ?? null });
      else Object.assign(last, { text: `${last.text} ${w.word}`, endTime: w.endMs });
    }
    return out;
  }
  return text.split(CUTS).filter((t) => t?.trim()).map((t) => ({ text: t.trim(), startTime, endTime, speaker: null }));
}

/**
 * @param {Array<{text:string, facing?:number|null, level?:number|null, speaker?:any}>} segments
 *   facing: share of the segment spent looking at the robot (0..1).
 *   level: loudness relative to this person's usual voice when addressing the robot.
 * @param {{answering?:boolean, narrating?:boolean}} [context]
 * @returns {{directed:string, aside:string, narrating:boolean, segments:Array}}
 */
export function classifyAddressee(segments, { answering = false, narrating = false } = {}) {
  let speaker = null;
  let isNarrating = narrating;
  const judged = segments.map((seg) => {
    const reasons = [];
    let score = 0;
    const add = (points, reason) => { score += points; reasons.push(reason); };

    const named = VOCATIVE.test(seg.text);
    if (named) { add(5, 'named_robot'); isNarrating = false; }
    if (NARRATION.test(seg.text)) { add(-4, 'explaining_to_room'); isNarrating = true; }
    else if (isNarrating && !named) add(-4, 'still_explaining');
    if (ABOUT_ROBOT.test(seg.text)) add(-2, 'about_robot');
    if (seg.facing !== null && seg.facing !== undefined) {
      if (seg.facing <= 0.3) add(-2, 'turned_away');
      else if (seg.facing >= 0.6) add(1, 'facing_robot');
    }
    if (seg.level !== null && seg.level !== undefined && seg.level < QUIET_RATIO) add(-2, 'lowered_voice');
    if (speaker !== null && seg.speaker !== null && seg.speaker !== undefined && seg.speaker !== speaker) add(-5, 'another_voice');
    // The first reply to a question gets the benefit of the doubt
    if (answering) add(1, 'answering');

    const directed = score >= 0;
    if (directed && speaker === null) speaker = seg.speaker ?? null;
    return { ...seg, score, reasons, directed };
  });

  const join = (want) => judged.filter((s) => s.directed === want).map((s) => s.text).join(' ').trim();
  return { directed: join(true), aside: join(false), narrating: isNarrating, segments: judged };
}
