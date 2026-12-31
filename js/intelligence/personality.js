/**
 * Independent Personality Engine for Social Cortex.
 *
 * Personality is an architectural layer that shapes:
 * - LLM system prompting (tone, vocabulary, humor, sarcasm)
 * - Speaking cadence (speechRate, speechPitch)
 * - Conversational initiative & response timing
 * - Gesture intensity, eye contact bias, and idle animation style
 * - Hardware telemetry quips (while keeping safety-critical alerts plain & unambiguous)
 */

import { PERSONALITY_PRESETS } from '../../personalities/presets.js';

export class PersonalityEngine {
  /**
   * @param {import('../core/event-bus.js').CortexEventBus} bus
   * @param {string} [initialName='grouchy']
   */
  constructor(bus, initialName = 'grouchy') {
    this.bus = bus;
    this.presets = { ...PERSONALITY_PRESETS };
    this.current = { ...(this.presets[initialName] || this.presets.grouchy) };
    this.telemetry = {
      cpuTempC: 48,
      batteryPct: 92,
      criticalAlert: null,
    };
    this._lastQuipAt = 0;
  }

  /**
   * Switch active personality profile.
   */
  setPersonality(name) {
    const profile = this.presets[name];
    if (!profile) throw new Error(`Unknown personality: ${name}`);
    this.current = { ...profile };
    if (this.bus) {
      this.bus.publish('personality.changed', {
        name: this.current.name,
        profile: this.getProfile(),
      }, { source: 'personality-engine', retain: true });
    }
    return this.getProfile();
  }

  /**
   * Register a custom personality profile.
   */
  registerPersonality(profile) {
    if (!profile?.name) throw new Error('Personality profile requires a name');
    this.presets[profile.name] = { ...this.presets.grouchy, ...profile };
  }

  getProfile() {
    return { ...this.current };
  }

  listPersonalities() {
    return Object.values(this.presets).map((p) => ({
      name: p.name,
      displayName: p.displayName,
      tagline: p.tagline,
      accentColor: p.accentColor,
    }));
  }

  /**
   * Update hardware telemetry. Safety-critical alerts bypass humor completely.
   */
  updateTelemetry({ cpuTempC, batteryPct, safetyAlert = null } = {}) {
    if (typeof cpuTempC === 'number') this.telemetry.cpuTempC = cpuTempC;
    if (typeof batteryPct === 'number') this.telemetry.batteryPct = batteryPct;
    this.telemetry.criticalAlert = safetyAlert;

    // Safety-critical alerts must remain plain and unambiguous
    if (safetyAlert || this.telemetry.cpuTempC >= 92 || this.telemetry.batteryPct <= 5) {
      const msg = safetyAlert || (
        this.telemetry.cpuTempC >= 92
          ? `SAFETY ALERT: Critical hardware temperature (${this.telemetry.cpuTempC}°C). Pausing actuation.`
          : `SAFETY ALERT: Critical battery level (${this.telemetry.batteryPct}%). Safe shutdown recommended.`
      );
      if (this.bus) {
        this.bus.publish('hardware.safety.alert', {
          message: msg,
          cpuTempC: this.telemetry.cpuTempC,
          batteryPct: this.telemetry.batteryPct,
          unambiguous: true,
        }, { source: 'personality-engine', epistemic: 'observed' });
      }
      return { safetyAlert: msg, quip: null };
    }

    // Non-critical telemetry can inspire an occasional in-character quip
    const now = Date.now();
    let quip = null;
    if (now - this._lastQuipAt > 45000) {
      if (this.telemetry.cpuTempC >= 75) {
        quip = this.current.telemetryQuips?.highTemp || null;
      } else if (this.telemetry.batteryPct <= 22) {
        quip = this.current.telemetryQuips?.lowBattery || null;
      }
      if (quip) {
        this._lastQuipAt = now;
        if (this.bus) {
          this.bus.publish('personality.telemetry.quip', {
            quip,
            cpuTempC: this.telemetry.cpuTempC,
            batteryPct: this.telemetry.batteryPct,
          }, { source: 'personality-engine' });
        }
      }
    }
    return { safetyAlert: null, quip };
  }

  /**
   * Build the full LLM system prompt shaped by active personality & epistemic rules.
   */
  buildSystemPrompt() {
    const p = this.current;
    return [
      p.systemStyle,
      '',
      'Operational rules:',
      '- You are an active conversational participant in a shared physical room using the Social Cortex Context Engine.',
      '- Treat nonverbal cues (head shakes, raised eyebrows, leaning forward) as candidate observations, NEVER as confirmed mind-reading. Say "it looks like you might be skeptical" rather than "you are angry".',
      '- Keep spoken responses natural, concise (1–2 sentences unless asked for detail), and suited for speech synthesis.',
      `- Personality parameters: sarcasm=${p.sarcasm}, enthusiasm=${p.enthusiasm}, curiosity=${p.curiosity}, patience=${p.patience}, talkativeness=${p.talkativeness}.`,
      `- Hardware telemetry (for light flavor only if relevant): CPU ${this.telemetry.cpuTempC}°C, Battery ${this.telemetry.batteryPct}%.`,
    ].join('\n');
  }

  /**
   * Pick a personality-styled prompt to ask a newcomer for their name.
   */
  getNewcomerPrompt() {
    const list = this.current.newcomerPrompts || ['Hello! Who just joined us?'];
    return list[Math.floor(Math.random() * list.length)];
  }

  /**
   * Pick a personality-styled greeting once a newcomer introduces themselves.
   */
  getLateGreeting(name) {
    const list = this.current.lateGreetings || ['Welcome, {name}!'];
    const template = list[0]; // Deterministic first choice matches MVP quote for grouchy
    return template.replace('{name}', name);
  }
}
