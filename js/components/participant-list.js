/**
 * <participant-list> Web Component.
 * Displays tracked room participants, speaking & attention status, recent
 * observed behaviors, and reliable manual fallbacks for speaker assignment,
 * attention focus, and participant naming.
 */

export class ParticipantListElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._snapshot = null;
    this._manualSpeakerId = null;
  }

  connectedCallback() {
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; font-family: system-ui, -apple-system, sans-serif; }
        .empty { color: #64748b; font-size: 13px; padding: 12px 4px; }
        .list { display: flex; flex-direction: column; gap: 8px; }
        .card {
          background: rgba(15, 23, 42, 0.72);
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 10px;
          padding: 10px;
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .card.focus { border-color: rgba(245, 158, 11, 0.6); }
        .card.speaking { border-color: rgba(34, 197, 94, 0.75); box-shadow: 0 0 0 1px rgba(34, 197, 94, 0.25); }
        .card.departed { opacity: 0.5; }
        .row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
        .name { font-weight: 600; color: #f8fafc; font-size: 13px; }
        .id-sub { font-size: 11px; color: #64748b; font-family: ui-monospace, monospace; }
        .badges { display: flex; gap: 4px; flex-wrap: wrap; }
        .tag {
          font-size: 10px;
          padding: 2px 6px;
          border-radius: 999px;
          font-weight: 600;
          letter-spacing: 0.03em;
        }
        .tag.present { background: rgba(56, 189, 248, 0.15); color: #38bdf8; }
        .tag.departed { background: rgba(100, 116, 139, 0.2); color: #94a3b8; }
        .tag.speaking { background: rgba(34, 197, 94, 0.2); color: #4ade80; }
        .tag.focus { background: rgba(245, 158, 11, 0.2); color: #fbbf24; }
        .bar-bg { height: 5px; background: #0f172a; border-radius: 999px; overflow: hidden; }
        .bar-fill { height: 100%; background: #f59e0b; transition: width 120ms ease; }
        .controls { display: flex; gap: 5px; margin-top: 2px; }
        input {
          flex: 1;
          min-width: 0;
          background: #020617;
          border: 1px solid rgba(148, 163, 184, 0.25);
          color: #e2e8f0;
          border-radius: 6px;
          padding: 4px 7px;
          font-size: 12px;
        }
        button {
          background: #1e293b;
          border: 1px solid rgba(148, 163, 184, 0.25);
          color: #e2e8f0;
          border-radius: 6px;
          padding: 4px 8px;
          font-size: 11px;
          cursor: pointer;
        }
        button:hover { background: #334155; }
        button.active { background: rgba(34, 197, 94, 0.25); border-color: #22c55e; color: #86efac; }
        .obs { font-size: 11px; color: #94a3b8; }
      </style>
      <div class="list" id="list"><div class="empty">No participants detected yet. Start camera or run MVP Replay.</div></div>
    `;
  }

  update(snapshot, manualSpeakerId = null, { canRemember = false, getConsent = () => null } = {}) {
    this._snapshot = snapshot;
    this._manualSpeakerId = manualSpeakerId;
    const list = this.shadowRoot?.querySelector('#list');
    if (!list) return;

    const participants = snapshot?.participants || [];
    if (participants.length === 0) {
      list.innerHTML = `<div class="empty">No participants detected yet. Start camera or run MVP Replay.</div>`;
      return;
    }

    const focusId = snapshot.robotFocus?.lookingAt;
    const speakerId = snapshot.activeSpeakerId;

    list.innerHTML = participants.map((p) => {
      const isFocus = p.id === focusId;
      const isSpeaking = p.id === speakerId || p.isSpeaking;
      const isManual = p.id === manualSpeakerId;
      const prioPct = Math.min(100, Math.round((p.attentionPriority || 0) * 65));
      const latestObs = (p.recentObservations || []).slice(-2).map((o) => o.behavior.replace(/_/g, ' ')).join(', ');

      return `
        <div class="card ${isFocus ? 'focus' : ''} ${isSpeaking ? 'speaking' : ''} ${p.present ? '' : 'departed'}">
          <div class="row">
            <div>
              <span class="name">${escapeHtml(p.name || 'Unnamed')}</span>
              <span class="id-sub">${escapeHtml(p.id)}</span>
            </div>
            <div class="badges">
              <span class="tag ${p.present ? 'present' : 'departed'}">${p.present ? 'PRESENT' : 'AWAY'}</span>
              ${isSpeaking ? '<span class="tag speaking">SPEAKING</span>' : ''}
              ${isFocus ? '<span class="tag focus">FOCUS</span>' : ''}
            </div>
          </div>
          <div class="bar-bg" title="Attention priority: ${p.attentionPriority}">
            <div class="bar-fill" style="width:${prioPct}%"></div>
          </div>
          ${latestObs ? `<div class="obs">Observed: ${escapeHtml(latestObs)}</div>` : ''}
          <div class="controls">
            <input type="text" placeholder="Assign name..." value="${escapeHtml(p.name || '')}" data-name-input="${escapeHtml(p.id)}" />
            <button data-action="rename" data-id="${escapeHtml(p.id)}">Name</button>
            <button data-action="focus" data-id="${escapeHtml(p.id)}" title="Focus robot gaze">Look</button>
            <button data-action="speaker" data-id="${escapeHtml(p.id)}" class="${isManual ? 'active' : ''}" title="Manual active speaker override">Mic</button>
            ${canRemember && p.name && !getConsent(p.id) ? `<button data-action="remember" data-id="${escapeHtml(p.id)}" title="Only if this person has agreed to be remembered">Remember</button>` : ''}
            <button data-action="forget" data-id="${escapeHtml(p.id)}" title="Delete anything saved about this person">Forget</button>
          </div>
        </div>
      `;
    }).join('');

    list.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        const action = btn.dataset.action;
        if (action === 'rename') {
          const inp = list.querySelector(`input[data-name-input="${id}"]`);
          const val = inp?.value?.trim();
          if (val) this.dispatchEvent(new CustomEvent('participant-rename', { detail: { id, name: val }, bubbles: true, composed: true }));
        } else if (action === 'remember' || action === 'forget') {
          this.dispatchEvent(new CustomEvent(`participant-${action}`, { detail: { id }, bubbles: true, composed: true }));
        } else if (action === 'focus') {
          this.dispatchEvent(new CustomEvent('participant-focus', { detail: { id }, bubbles: true, composed: true }));
        } else if (action === 'speaker') {
          const next = this._manualSpeakerId === id ? null : id;
          this.dispatchEvent(new CustomEvent('participant-manual-speaker', { detail: { id: next }, bubbles: true, composed: true }));
        }
      });
    });
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

if (typeof customElements !== 'undefined' && !customElements.get('participant-list')) {
  customElements.define('participant-list', ParticipantListElement);
}
