/**
 * Semantic Context Compiler for Social Cortex.
 *
 * Transforms high-frequency multimodal sensor events into concise, timestamped,
 * human-readable contextual streams suitable for LLM consumption within a
 * configurable token budget, while retaining links to underlying source event IDs.
 *
 * Example compiled stream:
 *   12.0 SCREEN: Pricing proposal, $50/month.
 *   13.2 CHRIS: "I think that's reasonable."
 *   14.1 DANA: Raises eyebrows while viewing slide.
 *   14.4 STEVE: Shakes head.
 *   15.0 DANA: Raises hand, leans forward.
 *   15.3 AGENT: Acknowledges Dana.
 */

const BEHAVIOR_PHRASES = {
  nod: 'Nods',
  head_shake: 'Shakes head',
  head_tilt: 'Tilts head',
  lean_forward: 'Leans forward',
  looking_toward: 'Looks toward speaker',
  preparing_to_speak: 'Appears ready to speak',
  hand_raise: 'Raises hand',
  eyebrow_raise: 'Raises eyebrows',
  looking_away: 'Looks away',
  visible_speaking: 'Moves lips (visible speech activity)',
};

const PROFILE_FILTERS = {
  robot: new Set([
    'person.entered', 'person.departed', 'person.reappeared', 'person.introduced',
    'transcript.final', 'behavior.detected', 'context.reaction',
    'presentation.slide.changed', 'presentation.text.detected',
    'robot.speech.started', 'robot.gesture',
  ]),
  meeting: new Set([
    'person.entered', 'person.departed', 'person.introduced',
    'transcript.final', 'context.reaction', 'behavior.detected',
    'presentation.slide.changed', 'presentation.text.detected',
    'meeting.decision', 'meeting.action_item', 'robot.speech.started',
  ]),
  presentation: new Set([
    'presentation.slide.changed', 'presentation.text.detected',
    'transcript.final', 'context.reaction', 'behavior.detected',
  ]),
  compact: null, // All major timeline events except low-level speech edges
};

/**
 * Rough token estimator (~4 chars per token for English prose).
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export class ContextCompiler {
  /**
   * @param {import('./timeline.js').MultimodalTimeline} timeline
   * @param {import('./world-state.js').WorldState} worldState
   * @param {import('./session-clock.js').SessionClock} clock
   */
  constructor(timeline, worldState, clock) {
    this.timeline = timeline;
    this.worldState = worldState;
    this.clock = clock;
  }

  /**
   * Compile a contextual stream for downstream consumers or LLMs.
   * @param {Object} [options={}]
   * @param {number} [options.window=30000] - Lookback window in ms
   * @param {'compact'|'structured'|'robot'|'meeting'|'presentation'} [options.format='compact']
   * @param {number} [options.maxTokens=1500]
   * @param {boolean} [options.includeStateHeader=true]
   * @param {boolean} [options.includeEventIds=false]
   * @returns {{ text: string, lines: Object[], stateSummary: Object, stats: Object }}
   */
  compile({
    window = 30000,
    format = 'compact',
    maxTokens = 1500,
    includeStateHeader = true,
    includeEventIds = false,
  } = {}) {
    const now = this.clock.now();
    const rawEvents = this.timeline.getWindow(now, window);
    const allowedTypes = PROFILE_FILTERS[format] || PROFILE_FILTERS.robot;

    // Filter to significant events for the chosen profile
    const filtered = rawEvents.filter((evt) => {
      if (evt.type === 'conversation.reaction') return false; // Avoid duplicating context.reaction
      if (evt.type === 'behavior.detected' && evt.data?.behavior === 'visible_speaking') return false;
      if (allowedTypes && !allowedTypes.has(evt.type)) return false;
      if (evt.annotation?.status === 'rejected') return false;
      return true;
    });

    // Consolidate closely spaced behaviors from the same participant within 900ms
    const consolidated = [];
    for (const evt of filtered) {
      const prev = consolidated[consolidated.length - 1];
      if (
        prev &&
        prev.kind === 'behavior' &&
        evt.type === 'behavior.detected' &&
        prev.participantId === evt.participantId &&
        Math.abs(evt.startTime - prev.startTime) <= 900
      ) {
        const phrase = BEHAVIOR_PHRASES[evt.data.behavior] || evt.data.behavior;
        if (!prev.phrases.includes(phrase)) {
          prev.phrases.push(phrase);
          prev.sourceIds.push(evt.id);
        }
        continue;
      }

      const lineObj = this._formatEvent(evt, includeEventIds);
      if (lineObj) consolidated.push(lineObj);
    }

    // Build header summarizing current room state
    const snapshot = this.worldState.getSnapshot();
    const headerLines = [];
    if (includeStateHeader) {
      const presentNames = snapshot.participants
        .filter((p) => p.present)
        .map((p) => `${p.name || p.id}${p.isSpeaking ? ' (speaking)' : ''}`);
      headerLines.push(`ROOM: ${presentNames.length ? presentNames.join(', ') : 'No participants detected'}`);
      if (snapshot.robotFocus.lookingAt) {
        headerLines.push(`FOCUS: Looking at ${this.worldState.getDisplayName(snapshot.robotFocus.lookingAt)} (${snapshot.robotFocus.mode})`);
      }
      if (snapshot.screenContext.currentSlideSummary) {
        headerLines.push(`ACTIVE SCREEN: ${snapshot.screenContext.currentSlideSummary}`);
      }
      if (snapshot.activeTopic) {
        headerLines.push(`TOPIC: ${snapshot.activeTopic}`);
      }
    }

    // Apply token budget from most recent backwards so newest context is always kept
    const headerText = headerLines.length ? `${headerLines.join('\n')}\n---\n` : '';
    let usedTokens = estimateTokens(headerText);
    const keptLines = [];
    for (let i = consolidated.length - 1; i >= 0; i -= 1) {
      const item = consolidated[i];
      const rendered = this._renderLine(item, includeEventIds);
      const t = estimateTokens(rendered + '\n');
      if (usedTokens + t > maxTokens && keptLines.length > 0) break;
      usedTokens += t;
      keptLines.unshift({ ...item, text: rendered });
    }

    const bodyText = keptLines.map((l) => l.text).join('\n');
    const fullText = headerText + bodyText;

    const rawJsonTokens = estimateTokens(JSON.stringify(rawEvents));
    const compiledTokens = estimateTokens(fullText);
    const compressionRatio = rawJsonTokens > 0
      ? Number((rawJsonTokens / Math.max(1, compiledTokens)).toFixed(2))
      : 1;

    return {
      text: fullText,
      lines: keptLines,
      stateSummary: snapshot,
      stats: {
        rawEventCount: rawEvents.length,
        compiledLineCount: keptLines.length,
        rawJsonTokens,
        compiledTokens,
        compressionRatio,
        budgetTokens: maxTokens,
      },
    };
  }

  _formatEvent(evt) {
    const tSec = this.clock.formatSeconds(evt.startTime);
    const actor = evt.participantId
      ? this.worldState.getDisplayName(evt.participantId).toUpperCase()
      : 'SYSTEM';

    switch (evt.type) {
      case 'presentation.slide.changed':
      case 'presentation.text.detected':
      case 'screen.content.changed': {
        const summary = evt.data.summary || evt.data.text || 'Screen content updated.';
        return { kind: 'screen', tSec, actor: 'SCREEN', startTime: evt.startTime, phrases: [summary], sourceIds: [evt.id], epistemic: 'observed' };
      }
      case 'transcript.final': {
        const text = (evt.data.text || '').trim();
        if (!text) return null;
        return { kind: 'speech', tSec, actor, participantId: evt.participantId, startTime: evt.startTime, phrases: [`"${text}"`], sourceIds: [evt.id], epistemic: 'observed' };
      }
      case 'robot.speech.started': {
        const text = (evt.data.text || '').trim();
        return { kind: 'agent_speech', tSec, actor: 'AGENT', startTime: evt.startTime, phrases: [`"${text}"`], sourceIds: [evt.id], epistemic: 'action' };
      }
      case 'robot.gesture': {
        const desc = evt.data.description || `Performs ${evt.data.gesture}`;
        return { kind: 'agent_action', tSec, actor: 'AGENT', startTime: evt.startTime, phrases: [desc], sourceIds: [evt.id], epistemic: 'action' };
      }
      case 'behavior.detected': {
        const phrase = BEHAVIOR_PHRASES[evt.data.behavior] || evt.data.behavior;
        const slideNote = this.worldState.screenContext.capturing && evt.data.behavior === 'eyebrow_raise'
          ? ' while viewing slide'
          : '';
        return {
          kind: 'behavior',
          tSec,
          actor,
          participantId: evt.participantId,
          startTime: evt.startTime,
          phrases: [`${phrase}${slideNote}`],
          sourceIds: [evt.id],
          confidence: evt.confidence,
          epistemic: 'observed',
        };
      }
      case 'context.reaction': {
        const rawInterp = (evt.data.possibleInterpretation || '').replace(/^possible_/, '').replace(/_/g, ' ');
        const conf = Math.round((evt.confidence || 0) * 100);
        const ref = evt.data.context?.phrase ? ` to "${evt.data.context.phrase}"` : '';
        return {
          kind: 'reaction',
          tSec,
          actor,
          participantId: evt.participantId,
          startTime: evt.startTime,
          phrases: [`[possible ${rawInterp}, ${conf}% conf${ref}]`],
          sourceIds: [evt.id, ...(evt.relatedEvents || [])],
          confidence: evt.confidence,
          epistemic: 'inferred',
        };
      }
      case 'person.entered':
        return { kind: 'presence', tSec, actor, participantId: evt.participantId, startTime: evt.startTime, phrases: ['Entered room.'], sourceIds: [evt.id], epistemic: 'observed' };
      case 'person.reappeared':
        return { kind: 'presence', tSec, actor, participantId: evt.participantId, startTime: evt.startTime, phrases: ['Reappeared in view.'], sourceIds: [evt.id], epistemic: 'observed' };
      case 'person.departed':
        return { kind: 'presence', tSec, actor, participantId: evt.participantId, startTime: evt.startTime, phrases: ['Left room.'], sourceIds: [evt.id], epistemic: 'observed' };
      case 'person.introduced':
        return { kind: 'presence', tSec, actor: (evt.data.name || actor).toUpperCase(), participantId: evt.participantId, startTime: evt.startTime, phrases: [`Introduced as ${evt.data.name}.`], sourceIds: [evt.id], epistemic: 'confirmed' };
      case 'meeting.decision':
        return { kind: 'meeting', tSec, actor: 'DECISION', startTime: evt.startTime, phrases: [evt.data.text], sourceIds: [evt.id], epistemic: 'confirmed' };
      case 'meeting.action_item':
        return { kind: 'meeting', tSec, actor: 'ACTION', startTime: evt.startTime, phrases: [evt.data.text], sourceIds: [evt.id], epistemic: 'confirmed' };
      default:
        return null;
    }
  }

  _renderLine(item, includeEventIds) {
    const body = item.phrases.join(', ');
    const suffix = includeEventIds ? ` (${item.sourceIds.join(',')})` : '';
    const punctuated = body.endsWith('.') || body.endsWith('"') || body.endsWith(']') ? body : `${body}.`;
    return `${item.tSec} ${item.actor}: ${punctuated}${suffix}`;
  }
}
