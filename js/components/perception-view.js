import { ObjectTracker } from '../perception/object-tracker.js';

const BEHAVIOR_TTL_MS = 2500;
const TRAIL_LENGTH = 24;

/**
 * <perception-view> Web Component.
 * Renders the live camera stream (or a clean spatial room radar when in replay/no-cam mode)
 * with toggleable face bounding boxes, facial mesh dots, head gaze arrows, participant labels,
 * attention target reticle, body/hand overlays, tracked objects, motion trails,
 * a plain-text "robot sees" readout, and optional screen capture preview.
 */

export class PerceptionViewElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._showLandmarks = true;
    this._lastFrame = null;
    this._worldState = null;
    this._audioLevel = { rms: 0, vadActive: false, robotSelfAudio: false };
    this._cameraActive = false;
    this._showObjects = true;
    this._objectTracker = new ObjectTracker();
    this._objects = [];
    this._trails = new Map(); // participantId -> [[x, y]]
    this._behaviors = new Map(); // participantId -> Map(behavior -> expiry ms)
  }

  connectedCallback() {
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: flex; flex-direction: column; gap: 8px; height: 100%; }
        .viewport {
          position: relative;
          background: radial-gradient(circle at 50% 40%, #111c33 0%, #070b14 100%);
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 12px;
          overflow: hidden;
          aspect-ratio: 4 / 3;
          width: 100%;
        }
        video, canvas {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          object-fit: cover;
        }
        video { transform: scaleX(-1); opacity: 0; transition: opacity 0.2s; }
        video.active { opacity: 1; }
        .hud {
          position: absolute;
          top: 8px;
          left: 8px;
          right: 8px;
          display: flex;
          justify-content: space-between;
          align-items: center;
          pointer-events: none;
          font-size: 11px;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        }
        .pill {
          background: rgba(2, 6, 23, 0.78);
          border: 1px solid rgba(148, 163, 184, 0.25);
          color: #cbd5e1;
          padding: 3px 8px;
          border-radius: 999px;
          pointer-events: auto;
        }
        .pill label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
        .audio-bar-wrap {
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 11px;
          color: #94a3b8;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        }
        .meter-track {
          flex: 1;
          height: 8px;
          background: #0f172a;
          border-radius: 999px;
          overflow: hidden;
          border: 1px solid rgba(148, 163, 184, 0.2);
        }
        .meter-fill {
          height: 100%;
          width: 0%;
          background: linear-gradient(90deg, #22c55e, #eab308, #ef4444);
          transition: width 60ms linear;
        }
        .vad-dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #475569;
        }
        .vad-dot.active { background: #22c55e; box-shadow: 0 0 8px #22c55e; }
        .vad-dot.robot { background: #f59e0b; box-shadow: 0 0 8px #f59e0b; }
        .screen-strip {
          display: none;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 6px 10px;
          background: rgba(15, 23, 42, 0.8);
          border: 1px solid rgba(56, 189, 248, 0.3);
          border-radius: 8px;
          font-size: 12px;
          color: #e2e8f0;
        }
        .screen-strip.visible { display: flex; }
        .seen {
          font-size: 11px;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          color: #cbd5e1;
          background: rgba(2, 6, 23, 0.7);
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 8px;
          padding: 8px 10px;
          max-height: 140px;
          overflow-y: auto;
          line-height: 1.6;
        }
        .seen h3 { margin: 0; font-size: 10px; letter-spacing: 0.08em; color: #64748b; }
        .seen .focus { color: #fbbf24; }
      </style>
      <div class="viewport">
        <video id="cam-video" autoplay muted playsinline></video>
        <canvas id="overlay-canvas" width="640" height="480"></canvas>
        <div class="hud">
          <span class="pill" id="cam-status">CAMERA OFF (SPATIAL VIEW)</span>
          <span class="pill">
            <label><input type="checkbox" id="toggle-overlays" checked /> Overlays</label>
            <label><input type="checkbox" id="toggle-objects" checked /> Objects</label>
          </span>
        </div>
      </div>
      <div class="audio-bar-wrap">
        <span class="vad-dot" id="vad-dot" title="Voice Activity"></span>
        <span id="vad-label">MIC IDLE</span>
        <div class="meter-track"><div class="meter-fill" id="meter-fill"></div></div>
        <span id="rms-val">0.000</span>
      </div>
      <div class="seen" id="seen"></div>
      <div class="screen-strip" id="screen-strip">
        <span id="screen-summary">No slide active</span>
      </div>
    `;

    this.shadowRoot.querySelector('#toggle-overlays').addEventListener('change', (e) => {
      this._showLandmarks = e.target.checked;
      this._draw();
    });
    this.shadowRoot.querySelector('#toggle-objects').addEventListener('change', (e) => {
      this._showObjects = e.target.checked;
      this._clearObjects();
      this.dispatchEvent(new CustomEvent('objects-toggle', { detail: { enabled: this._showObjects } }));
      this._draw();
    });
    this._draw();
    this._renderSeen();
  }

  get objectsEnabled() {
    return this._showObjects;
  }

  addTrailPoint(id, position) {
    const trail = this._trails.get(id) || [];
    trail.push([position.x, position.y]);
    if (trail.length > TRAIL_LENGTH) trail.shift();
    this._trails.set(id, trail);
  }

  addBehavior(id, behavior) {
    const active = this._behaviors.get(id) || new Map();
    active.set(behavior, performance.now() + BEHAVIOR_TTL_MS);
    this._behaviors.set(id, active);
  }

  _activeBehaviors(id) {
    const active = this._behaviors.get(id);
    if (!active) return [];
    const now = performance.now();
    for (const [name, expiry] of active) if (expiry < now) active.delete(name);
    return [...active.keys()].map((n) => n.replace(/_/g, ' '));
  }

  _clearObjects() {
    this._objectTracker.reset();
    this._objects = [];
  }

  getVideoElement() {
    return this.shadowRoot.querySelector('#cam-video');
  }

  setCameraActive(active) {
    this._cameraActive = Boolean(active);
    // Drop detections from the previous source so nothing stale stays on screen
    this._lastFrame = null;
    this._trails.clear();
    this._behaviors.clear();
    this._clearObjects();
    const vid = this.shadowRoot?.querySelector('#cam-video');
    const st = this.shadowRoot?.querySelector('#cam-status');
    if (vid) vid.classList.toggle('active', this._cameraActive);
    if (st) st.textContent = this._cameraActive ? 'LIVE CAMERA · HUMAN.JS' : 'CAMERA OFF (SPATIAL VIEW)';
    this._draw();
  }

  updateFrame(frame) {
    this._lastFrame = frame;
    this._matchFrameSize(frame);
    if (this._showObjects && frame?.isFreshDetection !== false) {
      // People are already tracked by face, so skip the duplicate "person" class
      const things = (frame?.objects || []).filter((o) => o.label !== 'person');
      this._objects = this._objectTracker.update(things, performance.now());
    }
    this._draw();
  }

  updateWorldState(snapshot) {
    this._worldState = snapshot;
    const present = new Set((snapshot?.participants || []).filter((q) => q.present).map((q) => q.id));
    for (const id of this._trails.keys()) if (!present.has(id)) this._trails.delete(id);
    const strip = this.shadowRoot?.querySelector('#screen-strip');
    const summary = this.shadowRoot?.querySelector('#screen-summary');
    if (strip && summary) {
      if (snapshot?.screenContext?.currentSlideSummary) {
        strip.classList.add('visible');
        summary.textContent = `SCREEN: ${snapshot.screenContext.currentSlideSummary}`;
      } else {
        strip.classList.remove('visible');
      }
    }
    this._draw();
    this._renderSeen();
  }

  /** Keep canvas and viewport at the camera's aspect ratio so overlays line up. */
  _matchFrameSize(frame) {
    const canvas = this.shadowRoot?.querySelector('#overlay-canvas');
    const { frameWidth: fw, frameHeight: fh } = frame || {};
    if (!canvas || !fw || !fh || (canvas.width === fw && canvas.height === fh)) return;
    canvas.width = fw;
    canvas.height = fh;
    this.shadowRoot.querySelector('.viewport').style.aspectRatio = `${fw} / ${fh}`;
  }

  _renderSeen() {
    const el = this.shadowRoot?.querySelector('#seen');
    if (!el) return;
    const focusId = this._worldState?.robotFocus?.lookingAt;
    const speakerId = this._worldState?.activeSpeakerId;
    const people = (this._worldState?.participants || []).filter((p) => p.present).map((p) => {
      const notes = [
        p.gaze?.lookingAtCamera ? 'facing robot' : `head ${Math.round(p.headPose?.yaw || 0)}°`,
        ...(p.id === speakerId || p.isSpeaking ? ['speaking'] : []),
        ...this._activeBehaviors(p.id),
      ];
      const focus = p.id === focusId;
      return `<div class="${focus ? 'focus' : ''}">${focus ? '👁 ' : ''}${esc(p.name || p.id)} · ${esc(notes.join(' · '))}</div>`;
    });
    const objects = this._objects.map((o) => `<div>${esc(o.label)} #${o.id} · ${Math.round(o.score * 100)}%</div>`);
    const none = '<div>none</div>';
    el.innerHTML = `
      <h3>ROBOT SEES · OBJECTS (${objects.length})</h3>${this._showObjects ? objects.join('') || none : '<div>identification off</div>'}
      <h3>PEOPLE (${people.length})</h3>${people.join('') || none}
    `;
  }

  updateAudioLevel(level) {
    this._audioLevel = level || { rms: 0, vadActive: false, robotSelfAudio: false };
    const fill = this.shadowRoot?.querySelector('#meter-fill');
    const dot = this.shadowRoot?.querySelector('#vad-dot');
    const label = this.shadowRoot?.querySelector('#vad-label');
    const rmsEl = this.shadowRoot?.querySelector('#rms-val');
    if (!fill) return;
    const pct = Math.min(100, Math.round((this._audioLevel.rms || 0) * 650));
    fill.style.width = `${pct}%`;
    dot.classList.toggle('active', Boolean(this._audioLevel.vadActive));
    dot.classList.toggle('robot', Boolean(this._audioLevel.robotSelfAudio));
    label.textContent = this._audioLevel.robotSelfAudio
      ? 'ROBOT SPEECH (GATED)'
      : this._audioLevel.vadActive
        ? 'VOICE ACTIVE'
        : 'MIC READY';
    rmsEl.textContent = (this._audioLevel.rms || 0).toFixed(3);
  }

  /** Normalized point -> canvas pixels, mirrored to match the selfie view. */
  _toCanvas(x, y, canvas) {
    return [(this._cameraActive ? 1 - x : x) * canvas.width, y * canvas.height];
  }

  _drawTrail(ctx, trail, color) {
    if (trail.length < 2) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    trail.forEach(([x, y], i) => {
      const [px, py] = this._toCanvas(x, y, ctx.canvas);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.stroke();
  }

  _drawObjects(ctx) {
    ctx.font = 'bold 11px system-ui, sans-serif';
    for (const o of this._objects) {
      const [x, y, bw, bh] = o.box;
      const [left, top] = this._toCanvas(this._cameraActive ? x + bw : x, y, ctx.canvas);
      ctx.strokeStyle = '#c084fc';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(left, top, bw * ctx.canvas.width, bh * ctx.canvas.height);
      const label = `${o.label} #${o.id} ${Math.round(o.score * 100)}%`;
      const tagY = Math.min(ctx.canvas.height - 16, top + bh * ctx.canvas.height - 16);
      ctx.fillStyle = 'rgba(2, 6, 23, 0.85)';
      ctx.fillRect(left, tagY, ctx.measureText(label).width + 8, 16);
      ctx.fillStyle = '#e9d5ff';
      ctx.fillText(label, left + 4, tagY + 12);
      this._drawTrail(ctx, o.trail, 'rgba(192, 132, 252, 0.6)');
    }
  }

  _drawBodies(ctx) {
    ctx.fillStyle = '#34d399';
    for (const body of this._lastFrame?.bodies || []) {
      const kp = body.keypoints || {};
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.7)';
      ctx.lineWidth = 2;
      for (const side of ['left', 'right']) {
        const chain = ['Shoulder', 'Elbow', 'Wrist'].map((j) => kp[side + j]).filter((q) => q && q.score > 0.35);
        this._drawTrail(ctx, chain.map((q) => [q.x, q.y]), 'rgba(52, 211, 153, 0.7)');
      }
      const shoulders = [kp.leftShoulder, kp.rightShoulder].filter((q) => q && q.score > 0.35);
      this._drawTrail(ctx, shoulders.map((q) => [q.x, q.y]), 'rgba(52, 211, 153, 0.7)');
      for (const q of Object.values(kp)) {
        if (q.score <= 0.35) continue;
        const [px, py] = this._toCanvas(q.x, q.y, ctx.canvas);
        ctx.fillRect(px - 2, py - 2, 4, 4);
      }
    }
    ctx.strokeStyle = '#f472b6';
    ctx.lineWidth = 1.5;
    for (const hand of this._lastFrame?.hands || []) {
      if (!hand.box) continue;
      const [x, y, bw, bh] = hand.box;
      const [left, top] = this._toCanvas(this._cameraActive ? x + bw : x, y, ctx.canvas);
      ctx.strokeRect(left, top, bw * ctx.canvas.width, bh * ctx.canvas.height);
    }
  }

  _draw() {
    const canvas = this.shadowRoot?.querySelector('#overlay-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Subtle spatial grid when camera is off (replay / room radar mode)
    if (!this._cameraActive) {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.1)';
      ctx.lineWidth = 1;
      for (let x = 80; x < w; x += 80) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      }
      for (let y = 80; y < h; y += 80) {
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      }
      ctx.fillStyle = 'rgba(148, 163, 184, 0.35)';
      ctx.font = '12px ui-monospace, monospace';
      ctx.fillText('CAMERA FOV SPATIAL PROJECTION', 16, h - 16);
    }

    if (this._showObjects) this._drawObjects(ctx);
    if (!this._showLandmarks) return;

    this._drawBodies(ctx);
    for (const trail of this._trails.values()) this._drawTrail(ctx, trail, 'rgba(56, 189, 248, 0.6)');

    // Draw mesh dots from live Human.js frame if available
    if (this._lastFrame?.faces) {
      ctx.fillStyle = 'rgba(56, 189, 248, 0.55)';
      for (const face of this._lastFrame.faces) {
        if (!Array.isArray(face.meshSample)) continue;
        for (const pt of face.meshSample) {
          const x = (this._cameraActive ? 1 - pt[0] : pt[0]) * w;
          const y = pt[1] * h;
          ctx.fillRect(x - 1, y - 1, 2, 2);
        }
      }
    }

    // Draw tracked participants from WorldState
    const participants = this._worldState?.participants || [];
    const focusId = this._worldState?.robotFocus?.lookingAt;
    const speakerId = this._worldState?.activeSpeakerId;

    for (const p of participants) {
      if (!p.present) continue;
      const nx = this._cameraActive ? 1 - p.position.x : p.position.x;
      const ny = p.position.y;
      const nw = (p.position.width || 0.15) * w;
      const nh = (p.position.height || 0.22) * h;
      const cx = nx * w;
      const cy = ny * h;
      const bx = cx - nw / 2;
      const by = cy - nh / 2;

      const isFocus = p.id === focusId;
      const isSpeaker = p.id === speakerId || p.isSpeaking;

      ctx.strokeStyle = isSpeaker ? '#22c55e' : isFocus ? '#f59e0b' : '#38bdf8';
      ctx.lineWidth = isFocus || isSpeaker ? 2.5 : 1.5;
      ctx.strokeRect(bx, by, nw, nh);

      // Attention reticle corners
      if (isFocus) {
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.arc(cx, by - 10, 4, 0, Math.PI * 2);
        ctx.fill();
      }

      // Label tag
      const behaviors = this._activeBehaviors(p.id).map((b) => ` · ${b}`).join('');
      const label = `${p.name || p.id}${behaviors}${isSpeaker ? ' 🔊' : ''}${isFocus ? ' 👁' : ''}`;
      ctx.font = 'bold 12px system-ui, sans-serif';
      const tw = ctx.measureText(label).width + 12;
      ctx.fillStyle = 'rgba(2, 6, 23, 0.85)';
      ctx.fillRect(bx, Math.max(4, by - 24), tw, 20);
      ctx.fillStyle = isSpeaker ? '#4ade80' : isFocus ? '#fbbf24' : '#e2e8f0';
      ctx.fillText(label, bx + 6, Math.max(18, by - 10));

      // Head gaze direction vector
      const yawRad = ((p.headPose?.yaw || 0) * Math.PI) / 180;
      const pitchRad = ((p.headPose?.pitch || 0) * Math.PI) / 180;
      ctx.strokeStyle = 'rgba(248, 250, 252, 0.65)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.sin(yawRad) * 42, cy - Math.sin(pitchRad) * 32);
      ctx.stroke();
    }
  }
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

if (typeof customElements !== 'undefined' && !customElements.get('perception-view')) {
  customElements.define('perception-view', PerceptionViewElement);
}
