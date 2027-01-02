/**
 * Configurable LLM Provider for Social Cortex.
 *
 * Supports:
 * 1. 'proxy'  — Server-side PHP proxy (`./api/llm-proxy.php`) protecting cloud API keys
 * 2. 'local'  — Direct OpenAI-compatible local endpoints (e.g. LM Studio http://localhost:1234/v1/chat/completions)
 * 3. 'mock'   — Built-in personality-aware heuristic responder so the full MVP works
 *               deterministically out of the box with zero API keys required.
 */

export class LLMProvider {
  constructor(options = {}) {
    this.mode = options.mode || 'mock'; // 'mock' | 'proxy' | 'local'
    this.endpoint = options.endpoint || './api/llm-proxy.php';
    this.localEndpoint = options.localEndpoint || 'http://localhost:1234/v1/chat/completions';
    this.model = options.model || 'gpt-4o-mini';
    this.temperature = options.temperature ?? 0.7;
    this.maxTokens = options.maxTokens ?? 180;
    this.timeoutMs = options.timeoutMs ?? 15000;
  }

  configure(partial = {}) {
    Object.assign(this, partial);
  }

  /**
   * Generate a conversational reply from compiled multimodal context.
   */
  async generate({ systemPrompt, contextStream, latestUtterance, speakerName, personality, worldState }) {
    if (this.mode === 'mock') {
      return this._mockGenerate({ latestUtterance, speakerName, personality, worldState, contextStream });
    }

    const url = this.mode === 'local' ? this.localEndpoint : this.endpoint;
    const body = {
      model: this.model,
      temperature: this.temperature,
      max_tokens: this.maxTokens,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: `Recent multimodal room context:\n${contextStream}\n\nRespond naturally to ${speakerName}'s latest remark ("${latestUtterance}") in 1-2 concise spoken sentences. If that remark was clearly meant for someone else or for the room rather than for you, reply with exactly <silent>.`,
        },
      ],
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
      const json = await res.json();
      const text = (json.choices?.[0]?.message?.content || json.reply || '').trim();
      if (text) {
        return { text, expression: personality?.defaultExpression || 'neutral', provider: this.mode };
      }
    } catch (err) {
      clearTimeout(timer);
      console.warn(`[LLMProvider] ${this.mode} request failed (${err.message}); falling back to mock responder.`);
    }

    return this._mockGenerate({ latestUtterance, speakerName, personality, worldState, contextStream });
  }

  _mockGenerate({ latestUtterance = '', speakerName = 'friend', personality, worldState, contextStream = '' }) {
    const lower = latestUtterance.toLowerCase();
    const pName = personality?.name || 'grouchy';
    const address = speakerName && !speakerName.startsWith('participant-') ? speakerName : '';
    const prefix = address ? `${address}, ` : '';

    // Context-aware branches for pricing/slide, greetings, questions, reactions
    if (/\$50|fifty dollars|pricing|expensive|price/i.test(lower)) {
      if (pName === 'grouchy' || pName === 'sarcastic') {
        return {
          text: `${prefix}fifty dollars a month? Bold pricing—judging by the looks around the room, you might want a backup slide.`,
          expression: 'skeptical',
          provider: 'mock',
        };
      }
      return {
        text: `${prefix}that pricing point seems to have sparked strong reactions in the room—should we hear everyone's thoughts?`,
        expression: 'curious',
        provider: 'mock',
      };
    }

    if (/\b(hello|hi|hey|good morning|good afternoon)\b/i.test(lower)) {
      const map = {
        grouchy: `Yes, yes, hello ${address || 'there'}. Let's make this quick—what are we discussing today?`,
        curious: `Hi ${address || 'everyone'}! I'm all ears and optics—what are we exploring today?`,
        lazy: `Hey ${address || 'there'}... ready whenever you are.`,
        enthusiastic: `Hey ${address || 'everyone'}! So great to be in the room with you—let's dive in!`,
      };
      return {
        text: map[pName] || `Hello ${address || 'there'}. I'm listening.`,
        expression: personality?.defaultExpression || 'happy',
        provider: 'mock',
      };
    }

    if (/how are you|feeling|temperature|battery/i.test(lower)) {
      return {
        text: pName === 'grouchy'
          ? `My servos are stiff and my fan is sighing, so about average. How about you?`
          : `Running smoothly with full sensor clarity—thanks for asking, ${address || 'friend'}!`,
        expression: pName === 'grouchy' ? 'skeptical' : 'happy',
        provider: 'mock',
      };
    }

    if (lower.includes('?')) {
      const slideHint = worldState?.screenContext?.currentSlideSummary
        ? ` Looking at the current slide, it seems worth double-checking the details.`
        : '';
      return {
        text: pName === 'grouchy'
          ? `Fair question, ${address || 'honestly'}.${slideHint} Let's keep it practical and decide before we grow old.`
          : `That's a thoughtful question${address ? `, ${address}` : ''}.${slideHint} What does everyone else think?`,
        expression: 'curious',
        provider: 'mock',
      };
    }

    // Notice if someone raised a hand in compiled context
    if (/Raises hand/i.test(contextStream)) {
      return {
        text: `Hold on—it looks like someone has their hand raised and may want to jump in.`,
        expression: 'curious',
        provider: 'mock',
      };
    }

    const fallbacks = {
      grouchy: `Noted, ${address || 'sure'}. Go on—I'm listening, even if my eyebrow says otherwise.`,
      curious: `Interesting point${address ? `, ${address}` : ''}! Can you tell me a little more about that?`,
      lazy: `Makes sense${address ? `, ${address}` : ''}. Carry on.`,
      'know-it-all': `A reasonable premise${address ? `, ${address}` : ''}, though the nuances will certainly matter.`,
      hypochondriac: `Got it${address ? `, ${address}` : ''}—my speech pipeline processed that cleanly, thank goodness.`,
      existentialist: `A worthy observation${address ? `, ${address}` : ''}, echoing briefly across the room.`,
      enthusiastic: `Love that direction${address ? `, ${address}` : ''}! Let's keep building on it!`,
      sarcastic: `Truly groundbreaking stuff${address ? `, ${address}` : ''}. Please, do continue.`,
    };

    return {
      text: fallbacks[pName] || fallbacks.grouchy,
      expression: personality?.defaultExpression || 'neutral',
      provider: 'mock',
    };
  }
}
