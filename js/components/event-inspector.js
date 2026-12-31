/**
 * <event-inspector> Web Component.
 * Provides live LARC Event Bus inspection with topic filtering and
 * real-time module performance metrics.
 */

export class EventInspectorElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._filter = '';
    this._events = [];
    this._metrics = null;
  }

  connectedCallback() {
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: flex; flex-direction: column; gap: 8px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
        .metrics {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
          gap: 6px;
        }
        .metric {
          background: rgba(15, 23, 42, 0.75);
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 8px;
          padding: 6px 8px;
        }
        .m-label { font-size: 10px; color: #64748b; display: block; }
        .m-val { font-size: 13px; font-weight: 700; color: #e2e8f0; }
        input {
          background: #020617; border: 1px solid rgba(148, 163, 184, 0.25);
          color: #e2e8f0; border-radius: 7px; padding: 5px 8px; font-size: 12px;
          font-family: inherit;
        }
        .log {
          background: #020617;
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 8px;
          padding: 6px;
          max-height: 220px;
          overflow-y: auto;
          font-size: 11px;
          display: flex;
          flex-direction: column;
          gap: 4px;
        }
        .line { display: flex; gap: 6px; border-bottom: 1px solid rgba(30, 41, 59, 0.6); padding-bottom: 3px; }
        .ts { color: #64748b; min-width: 44px; }
        .topic { color: #38bdf8; min-width: 150px; font-weight: 600; }
        .payload { color: #94a3b8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
      </style>
      <div class="metrics" id="metrics"></div>
      <input type="text" id="filter" placeholder="Filter events by topic (e.g. person, behavior, robot.pose, context)..." />
      <div class="log" id="log"></div>
    `;

    this.shadowRoot.querySelector('#filter').addEventListener('input', (e) => {
      this._filter = e.target.value.trim().toLowerCase();
      this._renderLog();
    });
  }

  pushEvent(evt) {
    // Keep ring buffer compact; skip noisy 60ms audio levels unless filtered specifically
    if (evt.type === 'audio.level' && !this._filter.includes('audio')) return;
    this._events.push(evt);
    if (this._events.length > 140) this._events.shift();
    this._renderLog();
  }

  updateMetrics(report) {
    this._metrics = report;
    const box = this.shadowRoot?.querySelector('#metrics');
    if (!box || !report) return;
    box.innerHTML = `
      <div class="metric"><span class="m-label">BUS EVENTS</span><span class="m-val">${report.bus?.published ?? 0}</span></div>
      <div class="metric"><span class="m-label">BUS DISPATCH</span><span class="m-val">${report.bus?.avgDispatchMs ?? 0} ms</span></div>
      <div class="metric"><span class="m-label">VISION FPS</span><span class="m-val">${report.vision?.fps ?? 0}</span></div>
      <div class="metric"><span class="m-label">INFERENCE</span><span class="m-val">${report.vision?.inferenceMs ?? 0} ms</span></div>
      <div class="metric"><span class="m-label">LARC PAN</span><span class="m-val">${report.bus?.larcConnected ? 'LIVE' : 'LOCAL'}</span></div>
      <div class="metric"><span class="m-label">AV / AUDIO</span><span class="m-val">${report.attribution?.audiovisual ?? 0} / ${report.attribution?.audioOnly ?? 0}</span></div>
    `;
  }

  clear() {
    this._events = [];
    this._renderLog();
  }

  _renderLog() {
    const log = this.shadowRoot?.querySelector('#log');
    if (!log) return;
    const list = this._filter
      ? this._events.filter((e) => e.type.toLowerCase().includes(this._filter))
      : this._events;

    log.innerHTML = list.slice(-50).reverse().map((e) => {
      const t = (e.startTime / 1000).toFixed(2) + 's';
      const summary = JSON.stringify(e.data).slice(0, 110);
      return `<div class="line"><span class="ts">${t}</span><span class="topic">${escapeHtml(e.type)}</span><span class="payload">${escapeHtml(summary)}</span></div>`;
    }).join('');
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

if (typeof customElements !== 'undefined' && !customElements.get('event-inspector')) {
  customElements.define('event-inspector', EventInspectorElement);
}
