/**
 * <conversation-timeline> Web Component.
 * Displays the synchronized multimodal timeline (transcripts, robot speech,
 * physical behaviors, candidate correlated reactions, slide changes) with
 * explicit OBSERVED vs INFERRED labeling, human annotation confirm/reject buttons,
 * AND a live tab showing the Context Compiler's compressed LLM prompt stream.
 */

export class ConversationTimelineElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._tab = 'timeline'; // 'timeline' | 'compiled'
    this._events = [];
    this._compiled = null;
    this._resolveName = (id) => id || 'SYSTEM';
  }

  connectedCallback() {
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: flex; flex-direction: column; height: 100%; min-height: 220px; font-family: system-ui, -apple-system, sans-serif; }
        .tabs { display: flex; gap: 6px; margin-bottom: 8px; align-items: center; justify-content: space-between; }
        .tab-group { display: flex; gap: 6px; }
        button.tab {
          background: #0f172a;
          border: 1px solid rgba(148, 163, 184, 0.2);
          color: #94a3b8;
          padding: 4px 10px;
          border-radius: 7px;
          font-size: 12px;
          cursor: pointer;
        }
        button.tab.active { background: #1e293b; color: #f8fafc; border-color: #38bdf8; }
        .stat { font-size: 11px; color: #94a3b8; font-family: ui-monospace, monospace; }
        .scroll {
          flex: 1;
          overflow-y: auto;
          display: flex;
          flex-direction: column;
          gap: 6px;
          padding-right: 4px;
          max-height: 360px;
        }
        .item {
          background: rgba(15, 23, 42, 0.65);
          border-left: 3px solid #38bdf8;
          border-radius: 6px;
          padding: 7px 9px;
          font-size: 12.5px;
          color: #e2e8f0;
        }
        .item.robot { border-left-color: #f59e0b; background: rgba(245, 158, 11, 0.08); }
        .item.behavior { border-left-color: #a855f7; }
        .item.reaction { border-left-color: #ec4899; background: rgba(236, 72, 153, 0.07); }
        .item.screen { border-left-color: #10b981; }
        .meta { display: flex; gap: 6px; align-items: center; font-size: 11px; color: #94a3b8; margin-bottom: 3px; flex-wrap: wrap; }
        .time { font-family: ui-monospace, monospace; color: #64748b; }
        .ep {
          font-size: 9.5px;
          padding: 1px 5px;
          border-radius: 4px;
          font-weight: 700;
          text-transform: uppercase;
        }
        .ep.observed { background: rgba(56, 189, 248, 0.16); color: #7dd3fc; }
        .ep.derived { background: rgba(168, 85, 247, 0.18); color: #d8b4fe; }
        .ep.inferred { background: rgba(236, 72, 153, 0.18); color: #f9a8d4; }
        .ep.action { background: rgba(245, 158, 11, 0.18); color: #fcd34d; }
        .ep.confirmed { background: rgba(34, 197, 94, 0.18); color: #86efac; }
        .ann-btns { margin-left: auto; display: flex; gap: 4px; }
        .ann-btn {
          background: transparent;
          border: 1px solid rgba(148, 163, 184, 0.28);
          color: #cbd5e1;
          border-radius: 4px;
          padding: 1px 5px;
          font-size: 10px;
          cursor: pointer;
        }
        .ann-btn:hover { background: #334155; }
        .ann-btn.done { border-color: #22c55e; color: #4ade80; }
        .ann-btn.rej { border-color: #ef4444; color: #f87171; }
        pre {
          margin: 0;
          padding: 10px;
          background: #020617;
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 8px;
          color: #cbd5e1;
          font-size: 12px;
          line-height: 1.5;
          white-space: pre-wrap;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        }
      </style>
      <div class="tabs">
        <div class="tab-group">
          <button class="tab active" data-tab="timeline">Multimodal Timeline</button>
          <button class="tab" data-tab="compiled">Compiled LLM Context</button>
        </div>
        <span class="stat" id="comp-stat"></span>
      </div>
      <div class="scroll" id="body"></div>
    `;

    this.shadowRoot.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._tab = btn.dataset.tab;
        this.shadowRoot.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === this._tab));
        this._render();
      });
    });
    this._render();
  }

  setNameResolver(fn) {
    this._resolveName = fn;
  }

  update(events, compiledContext) {
    this._events = events || [];
    this._compiled = compiledContext || null;
    this._render();
  }

  _render() {
    const body = this.shadowRoot?.querySelector('#body');
    const stat = this.shadowRoot?.querySelector('#comp-stat');
    if (!body) return;

    if (stat && this._compiled?.stats) {
      const s = this._compiled.stats;
      stat.textContent = `${s.compiledTokens} tok (${s.compressionRatio}x compression)`;
    }

    if (this._tab === 'compiled') {
      const text = this._compiled?.text || 'No compiled context yet.';
      body.innerHTML = `<pre>${escapeHtml(text)}</pre>`;
      return;
    }

    const visible = this._events.filter((e) => e.type !== 'conversation.reaction' && e.type !== 'person.speaking.started' && e.type !== 'person.speaking.ended').slice(-60);
    if (visible.length === 0) {
      body.innerHTML = `<div style="color:#64748b;font-size:13px;padding:12px 4px;">Waiting for conversation, behaviors, or slide events...</div>`;
      return;
    }

    body.innerHTML = visible.map((evt) => {
      const t = (evt.startTime / 1000).toFixed(1) + 's';
      const actor = evt.type.startsWith('robot.') ? 'ROBOT' : this._resolveName(evt.participantId);
      const cls = evt.type.startsWith('robot.')
        ? 'robot'
        : evt.type === 'behavior.detected'
          ? 'behavior'
          : evt.type === 'context.reaction'
            ? 'reaction'
            : evt.type.includes('slide') || evt.type.includes('screen')
              ? 'screen'
              : '';

      const canAnnotate = evt.type === 'behavior.detected' || evt.type === 'context.reaction';
      const ann = evt.annotation?.status;
      const ep = evt.epistemic || 'observed';
      const confPct = Math.round((evt.confidence ?? 1) * 100);

      let text = '';
      if (evt.type === 'transcript.final') text = `"${evt.data.text}"`;
      else if (evt.type === 'robot.speech.started') text = `"${evt.data.text}"`;
      else if (evt.type === 'behavior.detected') text = `Observed ${evt.data.behavior.replace(/_/g, ' ')} (${confPct}% conf)`;
      else if (evt.type === 'context.reaction') {
        const ref = evt.data.context?.phrase ? ` near "${evt.data.context.phrase}"` : '';
        text = `Candidate: ${evt.data.possibleInterpretation.replace(/_/g, ' ')} (${confPct}% conf, +${evt.data.temporalOffsetMs}ms${ref})`;
      } else if (evt.type.includes('slide') || evt.type.includes('screen')) {
        text = evt.data.summary || evt.data.text || evt.type;
      } else if (evt.type === 'person.entered') text = 'Entered room';
      else if (evt.type === 'person.reappeared') text = 'Reappeared after occlusion';
      else if (evt.type === 'person.departed') text = 'Departed room';
      else if (evt.type === 'person.introduced') text = `Introduced as ${evt.data.name}`;
      else if (evt.type === 'robot.gesture') text = evt.data.description || `Gesture: ${evt.data.gesture}`;
      else text = evt.type;

      return `
        <div class="item ${cls}">
          <div class="meta">
            <span class="time">${t}</span>
            <strong>${escapeHtml(actor)}</strong>
            <span class="ep ${ep}">${ep}</span>
            ${canAnnotate ? `
              <span class="ann-btns">
                <button class="ann-btn ${ann === 'confirmed' ? 'done' : ''}" data-ann="confirmed" data-id="${evt.id}" title="Confirm training label">✓</button>
                <button class="ann-btn ${ann === 'rejected' ? 'rej' : ''}" data-ann="rejected" data-id="${evt.id}" title="Reject false positive">✕</button>
              </span>
            ` : ''}
          </div>
          <div>${escapeHtml(text)}</div>
        </div>
      `;
    }).join('');

    body.querySelectorAll('[data-ann]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('timeline-annotate', {
          detail: { eventId: btn.dataset.id, status: btn.dataset.ann },
          bubbles: true,
          composed: true,
        }));
      });
    });

    body.scrollTop = body.scrollHeight;
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

if (typeof customElements !== 'undefined' && !customElements.get('conversation-timeline')) {
  customElements.define('conversation-timeline', ConversationTimelineElement);
}
