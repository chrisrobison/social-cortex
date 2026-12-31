/**
 * <meeting-panel> Web Component — Cortex Meet Reference Application UI.
 * Displays Observer Mode analytics (speaking time, outstanding questions,
 * decisions, action items, unacknowledged speak requests, reactions, searchable
 * history) and opt-in Facilitator Mode suggestions.
 */

export class MeetingPanelElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._summary = null;
    this._searchResults = null;
  }

  connectedCallback() {
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: flex; flex-direction: column; gap: 10px; font-family: system-ui, -apple-system, sans-serif; color: #e2e8f0; }
        .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
        .mode-switch { display: inline-flex; background: #020617; border: 1px solid rgba(148,163,184,0.22); border-radius: 8px; padding: 2px; }
        .mode-btn {
          background: transparent; border: none; color: #94a3b8; font-size: 11px;
          padding: 4px 10px; border-radius: 6px; cursor: pointer; font-weight: 600;
        }
        .mode-btn.active { background: #1e293b; color: #38bdf8; }
        .search {
          width: 100%; box-sizing: border-box; background: #020617;
          border: 1px solid rgba(148,163,184,0.22); border-radius: 8px;
          color: #e2e8f0; padding: 6px 9px; font-size: 12px;
        }
        .section { background: rgba(15, 23, 42, 0.65); border: 1px solid rgba(148,163,184,0.14); border-radius: 9px; padding: 8px 10px; }
        h4 { margin: 0 0 6px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: #94a3b8; }
        .bar-row { display: flex; align-items: center; gap: 8px; font-size: 12px; margin-bottom: 4px; }
        .bar-track { flex: 1; height: 6px; background: #020617; border-radius: 999px; overflow: hidden; }
        .bar-fill { height: 100%; background: #38bdf8; }
        ul { margin: 0; padding-left: 16px; font-size: 12px; display: flex; flex-direction: column; gap: 4px; }
        .empty { font-size: 12px; color: #64748b; }
        .sug {
          background: rgba(245, 158, 11, 0.1);
          border: 1px solid rgba(245, 158, 11, 0.35);
          border-radius: 7px;
          padding: 7px;
          font-size: 12px;
          margin-bottom: 6px;
        }
        .sug-actions { margin-top: 5px; display: flex; gap: 6px; }
        .speak-btn {
          background: #f59e0b; color: #020617; border: none; border-radius: 5px;
          padding: 3px 8px; font-size: 11px; font-weight: 600; cursor: pointer;
        }
      </style>
      <div class="top">
        <div class="mode-switch">
          <button class="mode-btn active" data-mode="observer">Observer Mode</button>
          <button class="mode-btn" data-mode="facilitator">Facilitator Mode</button>
        </div>
      </div>
      <input class="search" id="meet-search" type="search" placeholder="Search synchronized meeting history..." />
      <div id="content"></div>
    `;

    this.shadowRoot.querySelectorAll('.mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.mode;
        this.shadowRoot.querySelectorAll('.mode-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
        this.dispatchEvent(new CustomEvent('meet-mode-change', { detail: { mode }, bubbles: true, composed: true }));
      });
    });

    this.shadowRoot.querySelector('#meet-search').addEventListener('input', (e) => {
      this.dispatchEvent(new CustomEvent('meet-search', { detail: { query: e.target.value }, bubbles: true, composed: true }));
    });
  }

  update(summary, searchResults = null) {
    this._summary = summary;
    this._searchResults = searchResults;
    const content = this.shadowRoot?.querySelector('#content');
    if (!content || !summary) return;

    this.shadowRoot.querySelectorAll('.mode-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === summary.mode);
    });

    if (Array.isArray(searchResults)) {
      content.innerHTML = `
        <div class="section">
          <h4>Search Results (${searchResults.length})</h4>
          ${searchResults.length === 0
            ? '<div class="empty">No matching meeting events.</div>'
            : `<ul>${searchResults.slice(-15).map((e) => `<li><strong>${(e.startTime / 1000).toFixed(1)}s</strong> [${escapeHtml(e.type)}] ${escapeHtml(e.data.text || e.data.summary || e.data.behavior || e.data.possibleInterpretation || '')}</li>`).join('')}</ul>`}
        </div>`;
      return;
    }

    const speakHtml = summary.speakingBreakdown.length
      ? summary.speakingBreakdown.map((s) => `
          <div class="bar-row">
            <span style="min-width:74px">${escapeHtml(s.name)}</span>
            <div class="bar-track"><div class="bar-fill" style="width:${s.sharePct}%"></div></div>
            <span style="min-width:34px;text-align:right">${s.sharePct}%</span>
          </div>
        `).join('')
      : '<div class="empty">No speaking activity yet.</div>';

    const requestsHtml = summary.speakRequests.length
      ? `<ul>${summary.speakRequests.map((r) => `<li><strong>${escapeHtml(r.name)}</strong>: ${escapeHtml(r.behavior.replace(/_/g, ' '))} (${Math.round(r.confidence * 100)}%)</li>`).join('')}</ul>`
      : '<div class="empty">None pending.</div>';

    const questionsHtml = summary.outstandingQuestions.length
      ? `<ul>${summary.outstandingQuestions.map((q) => `<li><strong>${escapeHtml(q.speakerName)}:</strong> "${escapeHtml(q.text)}"</li>`).join('')}</ul>`
      : '<div class="empty">No open questions detected.</div>';

    const decisionsHtml = summary.decisions.length || summary.actionItems.length
      ? `<ul>
          ${summary.decisions.map((d) => `<li><strong>Decision:</strong> ${escapeHtml(d.text)}</li>`).join('')}
          ${summary.actionItems.map((a) => `<li><strong>Action (${escapeHtml(a.owner || 'Unassigned')}):</strong> ${escapeHtml(a.text)}</li>`).join('')}
         </ul>`
      : '<div class="empty">No decisions or action items captured yet.</div>';

    const sugHtml = summary.mode === 'facilitator'
      ? `<div class="section">
          <h4>Facilitator Suggestions (Non-Intrusive)</h4>
          ${summary.suggestions.length === 0
            ? '<div class="empty">Monitoring cues—no intervention needed yet.</div>'
            : summary.suggestions.slice(-4).map((s) => `
                <div class="sug">
                  <div>${escapeHtml(s.message)}</div>
                  <div class="sug-actions">
                    <button class="speak-btn" data-prompt="${escapeHtml(s.suggestedPrompt)}">Speak Prompt</button>
                  </div>
                </div>
              `).join('')}
        </div>`
      : '';

    content.innerHTML = `
      ${sugHtml}
      <div class="section"><h4>Speaking Share</h4>${speakHtml}</div>
      <div class="section"><h4>Observable Speak Requests</h4>${requestsHtml}</div>
      <div class="section"><h4>Outstanding Questions</h4>${questionsHtml}</div>
      <div class="section"><h4>Decisions & Action Items</h4>${decisionsHtml}</div>
    `;

    content.querySelectorAll('.speak-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('meet-speak-prompt', { detail: { text: btn.dataset.prompt }, bubbles: true, composed: true }));
      });
    });
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

if (typeof customElements !== 'undefined' && !customElements.get('meeting-panel')) {
  customElements.define('meeting-panel', MeetingPanelElement);
}
