/**
 * <robot-head> Standalone Reusable Web Component.
 *
 * Usage:
 *   <robot-head personality="grouchy"></robot-head>
 *
 * Imperative API:
 *   robot.applyPose(pose)
 *   robot.lookAt({ x: 0.4, y: -0.2 })
 *   robot.express("curious")
 *   robot.nod()
 *   robot.shakeHead()
 *   robot.blink()
 *   robot.setPersonality("grouchy")
 *   robot.setRenderer(customRenderer) // Path toward Three.js OpenSCAD model renderer
 *
 * Strictly an interchangeable presentation/actuation layer — contains NO
 * conversational intelligence.
 */

import { EXPRESSION_PRESETS } from '../robot/gestures.js';
import { PERSONALITY_PRESETS } from '../../personalities/presets.js';

const clamp = (v, min, max) => Math.min(max, Math.max(min, Number.isFinite(v) ? v : 0));

export class RobotHeadElement extends HTMLElement {
  static get observedAttributes() {
    return ['personality', 'state'];
  }

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });

    this._personality = this.getAttribute('personality') || 'grouchy';
    this._stateLabel = 'IDLE';
    this._customRenderer = null;

    // Target pose vs smoothed rendered pose
    this._target = {
      head: { yaw: 0, pitch: 0, roll: 0 },
      eyes: { yaw: 0, pitch: 0, blink: 0 },
      eyebrows: { left: 0, right: 0 },
      mouth: { open: 0, smile: 0 },
    };
    this._current = structuredClone(this._target);

    // Local imperative animation overlays (for standalone usage without BehaviorController)
    this._localGesture = null;
    this._rafId = null;
    this._lastFrameTs = 0;
  }

  connectedCallback() {
    this._renderDOM();
    this._applyPersonalityStyle();
    this._startLoop();
  }

  disconnectedCallback() {
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this._rafId = null;
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'personality' && newVal) {
      this.setPersonality(newVal);
    } else if (name === 'state' && newVal) {
      this._stateLabel = newVal;
      this._updateStatusBadge();
    }
  }

  /**
   * Plug in an alternative renderer (e.g., Three.js OpenSCAD exported robot head).
   * Renderer must implement `{ mount(container), render(pose, personality) }`.
   */
  setRenderer(renderer) {
    this._customRenderer = renderer;
    const stage = this.shadowRoot?.querySelector('.stage');
    if (stage && renderer?.mount) {
      stage.innerHTML = '';
      renderer.mount(stage);
    }
  }

  /**
   * Apply a normalized Robot Control Protocol v1 `robot.pose` packet.
   */
  applyPose(pose) {
    if (!pose) return;
    if (pose.head) {
      if (typeof pose.head.yaw === 'number') this._target.head.yaw = clamp(pose.head.yaw, -1, 1);
      if (typeof pose.head.pitch === 'number') this._target.head.pitch = clamp(pose.head.pitch, -1, 1);
      if (typeof pose.head.roll === 'number') this._target.head.roll = clamp(pose.head.roll, -1, 1);
    }
    if (pose.eyes) {
      if (typeof pose.eyes.yaw === 'number') this._target.eyes.yaw = clamp(pose.eyes.yaw, -1, 1);
      if (typeof pose.eyes.pitch === 'number') this._target.eyes.pitch = clamp(pose.eyes.pitch, -1, 1);
      if (typeof pose.eyes.blink === 'number') this._target.eyes.blink = clamp(pose.eyes.blink, 0, 1);
    }
    if (pose.eyebrows) {
      if (typeof pose.eyebrows.left === 'number') this._target.eyebrows.left = clamp(pose.eyebrows.left, -1, 1);
      if (typeof pose.eyebrows.right === 'number') this._target.eyebrows.right = clamp(pose.eyebrows.right, -1, 1);
    }
    if (pose.mouth) {
      if (typeof pose.mouth.open === 'number') this._target.mouth.open = clamp(pose.mouth.open, 0, 1);
      if (typeof pose.mouth.smile === 'number') this._target.mouth.smile = clamp(pose.mouth.smile, -1, 1);
    }
  }

  /**
   * Direct gaze toward normalized coordinates `{ x: [-1..1], y: [-1..1] }`.
   */
  lookAt({ x = 0, y = 0 } = {}) {
    const yaw = clamp(x, -1, 1);
    const pitch = clamp(y, -1, 1);
    this._target.eyes.yaw = clamp(yaw * 0.9, -1, 1);
    this._target.eyes.pitch = clamp(pitch * 0.9, -1, 1);
    setTimeout(() => {
      this._target.head.yaw = clamp(yaw * 0.75, -1, 1);
      this._target.head.pitch = clamp(pitch * 0.65, -1, 1);
      this._target.eyes.yaw = clamp(yaw * 0.25, -1, 1);
      this._target.eyes.pitch = clamp(pitch * 0.2, -1, 1);
    }, 100);
  }

  express(name) {
    const preset = EXPRESSION_PRESETS[name];
    if (!preset) return;
    if (preset.eyebrows) {
      this._target.eyebrows.left = preset.eyebrows.left;
      this._target.eyebrows.right = preset.eyebrows.right;
    }
    if (preset.mouth) {
      this._target.mouth.smile = preset.mouth.smile ?? 0;
      if (preset.mouth.openBoost !== undefined) this._target.mouth.open = preset.mouth.openBoost;
    }
    if (typeof preset.headRoll === 'number') {
      this._target.head.roll = preset.headRoll;
    }
  }

  nod() {
    this._localGesture = { type: 'nod', start: performance.now(), duration: 750 };
  }

  shakeHead() {
    this._localGesture = { type: 'shake', start: performance.now(), duration: 800 };
  }

  blink() {
    this._localGesture = { type: 'blink', start: performance.now(), duration: 180 };
  }

  setPersonality(name) {
    this._personality = name || 'grouchy';
    const preset = PERSONALITY_PRESETS[this._personality];
    if (preset?.defaultExpression) {
      this.express(preset.defaultExpression);
    }
    this._applyPersonalityStyle();
  }

  setStateLabel(label) {
    this._stateLabel = label || 'IDLE';
    this._updateStatusBadge();
  }

  _applyPersonalityStyle() {
    const profile = PERSONALITY_PRESETS[this._personality] || PERSONALITY_PRESETS.grouchy;
    const accent = profile.accentColor || '#38bdf8';
    this.style.setProperty('--robot-accent', accent);
    const nameEl = this.shadowRoot?.querySelector('.badge-name');
    if (nameEl) nameEl.textContent = `${profile.displayName} · ${profile.name}`;
  }

  _updateStatusBadge() {
    const el = this.shadowRoot?.querySelector('.badge-state');
    if (el) el.textContent = this._stateLabel;
  }

  _startLoop() {
    if (this._rafId) return;
    this._lastFrameTs = performance.now();
    const step = (ts) => {
      const dt = Math.min(0.1, Math.max(0.008, (ts - this._lastFrameTs) / 1000));
      this._lastFrameTs = ts;
      this._updateAnimation(dt, ts);
      this._rafId = requestAnimationFrame(step);
    };
    this._rafId = requestAnimationFrame(step);
  }

  _updateAnimation(dt, now) {
    // Smooth interpolation (eyes snappy, head weighted)
    const headLerp = 1 - Math.exp(-10 * dt);
    const eyeLerp = 1 - Math.exp(-22 * dt);
    const mouthLerp = 1 - Math.exp(-26 * dt);

    let gestureYaw = 0;
    let gesturePitch = 0;
    let gestureBlink = 0;
    if (this._localGesture) {
      const p = (now - this._localGesture.start) / this._localGesture.duration;
      if (p >= 1) {
        this._localGesture = null;
      } else if (this._localGesture.type === 'nod') {
        gesturePitch = -Math.sin(p * Math.PI * 3) * 0.34;
      } else if (this._localGesture.type === 'shake') {
        gestureYaw = Math.sin(p * Math.PI * 4) * 0.38;
      } else if (this._localGesture.type === 'blink') {
        gestureBlink = Math.sin(p * Math.PI);
      }
    }

    this._current.head.yaw += (clamp(this._target.head.yaw + gestureYaw, -1, 1) - this._current.head.yaw) * headLerp;
    this._current.head.pitch += (clamp(this._target.head.pitch + gesturePitch, -1, 1) - this._current.head.pitch) * headLerp;
    this._current.head.roll += (this._target.head.roll - this._current.head.roll) * headLerp;

    this._current.eyes.yaw += (this._target.eyes.yaw - this._current.eyes.yaw) * eyeLerp;
    this._current.eyes.pitch += (this._target.eyes.pitch - this._current.eyes.pitch) * eyeLerp;
    this._current.eyes.blink += (Math.max(this._target.eyes.blink, gestureBlink) - this._current.eyes.blink) * eyeLerp;

    this._current.eyebrows.left += (this._target.eyebrows.left - this._current.eyebrows.left) * headLerp;
    this._current.eyebrows.right += (this._target.eyebrows.right - this._current.eyebrows.right) * headLerp;

    this._current.mouth.open += (this._target.mouth.open - this._current.mouth.open) * mouthLerp;
    this._current.mouth.smile += (this._target.mouth.smile - this._current.mouth.smile) * headLerp;

    if (this._customRenderer?.render) {
      this._customRenderer.render(this._current, this._personality);
      return;
    }

    this._applySvgTransforms();
  }

  _applySvgTransforms() {
    const sr = this.shadowRoot;
    if (!sr) return;
    const { head, eyes, eyebrows, mouth } = this._current;

    const headGroup = sr.querySelector('#head-rig');
    const facePlate = sr.querySelector('#face-plate');
    const leftEar = sr.querySelector('#ear-left');
    const rightEar = sr.querySelector('#ear-right');
    const leftPupil = sr.querySelector('#pupil-left');
    const rightPupil = sr.querySelector('#pupil-right');
    const leftLidTop = sr.querySelector('#lid-left-top');
    const rightLidTop = sr.querySelector('#lid-right-top');
    const leftLidBot = sr.querySelector('#lid-left-bot');
    const rightLidBot = sr.querySelector('#lid-right-bot');
    const leftBrow = sr.querySelector('#brow-left');
    const rightBrow = sr.querySelector('#brow-right');
    const mouthPath = sr.querySelector('#mouth-lip');
    const mouthCavity = sr.querySelector('#mouth-cavity');
    const mouthBars = sr.querySelector('#mouth-bars');
    const antennaTip = sr.querySelector('#antenna-tip');

    // 2.5D parallax head motion
    const tx = head.yaw * 22;
    const ty = -head.pitch * 15;
    const rot = head.roll * 16;
    if (headGroup) {
      headGroup.setAttribute('transform', `translate(${tx.toFixed(1)}, ${ty.toFixed(1)}) rotate(${rot.toFixed(1)}, 200, 190)`);
    }
    if (facePlate) {
      const ftx = head.yaw * 10;
      const fty = -head.pitch * 8;
      facePlate.setAttribute('transform', `translate(${ftx.toFixed(1)}, ${fty.toFixed(1)})`);
    }
    if (leftEar) leftEar.setAttribute('transform', `translate(${(-head.yaw * 6).toFixed(1)}, ${(head.pitch * 4).toFixed(1)})`);
    if (rightEar) rightEar.setAttribute('transform', `translate(${(-head.yaw * 6).toFixed(1)}, ${(head.pitch * 4).toFixed(1)})`);

    // Synchronized eye yaw/pitch
    const ex = eyes.yaw * 14;
    const ey = -eyes.pitch * 10;
    if (leftPupil) leftPupil.setAttribute('transform', `translate(${ex.toFixed(1)}, ${ey.toFixed(1)})`);
    if (rightPupil) rightPupil.setAttribute('transform', `translate(${ex.toFixed(1)}, ${ey.toFixed(1)})`);

    // Blinking eyelids
    const lidHeight = clamp(eyes.blink, 0, 1) * 32;
    if (leftLidTop) leftLidTop.setAttribute('height', lidHeight.toFixed(1));
    if (rightLidTop) rightLidTop.setAttribute('height', lidHeight.toFixed(1));
    if (leftLidBot) {
      const bh = lidHeight * 0.5;
      leftLidBot.setAttribute('y', (198 - bh).toFixed(1));
      leftLidBot.setAttribute('height', bh.toFixed(1));
    }
    if (rightLidBot) {
      const bh = lidHeight * 0.5;
      rightLidBot.setAttribute('y', (198 - bh).toFixed(1));
      rightLidBot.setAttribute('height', bh.toFixed(1));
    }

    // Independent eyebrows (elevation + angle)
    const lbY = -eyebrows.left * 11;
    const lbRot = -eyebrows.left * 14;
    if (leftBrow) leftBrow.setAttribute('transform', `translate(0, ${lbY.toFixed(1)}) rotate(${lbRot.toFixed(1)}, 144, 134)`);

    const rbY = -eyebrows.right * 11;
    const rbRot = eyebrows.right * 14;
    if (rightBrow) rightBrow.setAttribute('transform', `translate(0, ${rbY.toFixed(1)}) rotate(${rbRot.toFixed(1)}, 256, 134)`);

    // Articulated mouth (open + smile curve + audio-reactive inner glow bars)
    const openPx = clamp(mouth.open, 0, 1) * 28;
    const curve = mouth.smile * 14;
    const yMid = 252;
    const topCtrl = yMid - openPx * 0.35 + curve * 0.35;
    const botCtrl = yMid + openPx * 1.15 + curve;

    if (mouthCavity) {
      const d = `M 154 ${yMid} Q 200 ${topCtrl.toFixed(1)} 246 ${yMid} Q 200 ${botCtrl.toFixed(1)} 154 ${yMid} Z`;
      mouthCavity.setAttribute('d', d);
      mouthCavity.style.opacity = openPx > 1.5 ? '1' : '0';
    }
    if (mouthPath) {
      const lipY = yMid + curve;
      const d = openPx > 2
        ? `M 154 ${yMid} Q 200 ${topCtrl.toFixed(1)} 246 ${yMid} M 154 ${yMid} Q 200 ${botCtrl.toFixed(1)} 246 ${yMid}`
        : `M 156 ${yMid} Q 200 ${lipY.toFixed(1)} 244 ${yMid}`;
      mouthPath.setAttribute('d', d);
    }
    if (mouthBars) {
      mouthBars.style.opacity = openPx > 3 ? String(Math.min(1, openPx / 12)) : '0';
      const sy = Math.max(0.2, openPx / 26);
      mouthBars.setAttribute('transform', `translate(0, ${(yMid * (1 - sy)).toFixed(1)}) scale(1, ${sy.toFixed(2)})`);
    }

    if (antennaTip) {
      const glow = 0.65 + mouth.open * 0.35;
      antennaTip.style.opacity = glow.toFixed(2);
    }
  }

  _renderDOM() {
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          --robot-accent: #f59e0b;
          --robot-shell: #1e293b;
          --robot-shell-hi: #334155;
          --robot-visor: #0b1120;
          width: 100%;
          height: 100%;
          min-height: 240px;
          position: relative;
          user-select: none;
        }
        .wrap {
          width: 100%;
          height: 100%;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          position: relative;
        }
        .stage {
          width: 100%;
          height: 100%;
          display: flex;
          align-items: center;
          justify-content: center;
        }
        svg {
          width: 100%;
          height: 100%;
          max-width: 440px;
          max-height: 400px;
          overflow: visible;
          filter: drop-shadow(0 18px 34px rgba(0, 0, 0, 0.45));
        }
        .badges {
          position: absolute;
          bottom: 8px;
          left: 12px;
          right: 12px;
          display: flex;
          justify-content: space-between;
          align-items: center;
          pointer-events: none;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          font-size: 11px;
        }
        .badge {
          background: rgba(15, 23, 42, 0.78);
          border: 1px solid rgba(148, 163, 184, 0.22);
          color: #e2e8f0;
          padding: 3px 9px;
          border-radius: 999px;
          backdrop-filter: blur(6px);
        }
        .badge-state {
          color: var(--robot-accent);
          border-color: color-mix(in srgb, var(--robot-accent) 45%, transparent);
          font-weight: 600;
          letter-spacing: 0.05em;
        }
      </style>
      <div class="wrap">
        <div class="stage">
          <svg viewBox="0 0 400 360" role="img" aria-label="Animatronic Social Cortex Robot Head">
            <defs>
              <linearGradient id="shellGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#334155" />
                <stop offset="55%" stop-color="#1e293b" />
                <stop offset="100%" stop-color="#0f172a" />
              </linearGradient>
              <linearGradient id="visorGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#0f172a" />
                <stop offset="100%" stop-color="#020617" />
              </linearGradient>
              <radialGradient id="eyeGlow" cx="50%" cy="45%" r="55%">
                <stop offset="0%" stop-color="#ffffff" />
                <stop offset="38%" stop-color="var(--robot-accent)" />
                <stop offset="100%" stop-color="#020617" />
              </radialGradient>
              <clipPath id="clip-eye-left">
                <rect x="114" y="146" width="60" height="52" rx="22" />
              </clipPath>
              <clipPath id="clip-eye-right">
                <rect x="226" y="146" width="60" height="52" rx="22" />
              </clipPath>
            </defs>

            <!-- Neck & Gimbal Pedestal -->
            <g id="neck-base">
              <rect x="172" y="290" width="56" height="44" rx="12" fill="#0f172a" stroke="#334155" stroke-width="2" />
              <line x1="176" y1="306" x2="224" y2="306" stroke="#334155" stroke-width="2" />
              <line x1="176" y1="318" x2="224" y2="318" stroke="#334155" stroke-width="2" />
              <ellipse cx="200" cy="338" rx="70" ry="12" fill="#0f172a" stroke="#1e293b" stroke-width="2" />
            </g>

            <!-- Articulated Head Rig -->
            <g id="head-rig">
              <!-- Sensor Antenna -->
              <line x1="200" y1="74" x2="200" y2="42" stroke="#64748b" stroke-width="5" stroke-linecap="round" />
              <circle id="antenna-tip" cx="200" cy="36" r="9" fill="var(--robot-accent)" />
              <circle cx="197" cy="33" r="2.8" fill="#ffffff" opacity="0.8" />

              <!-- Acoustic Ear Pods -->
              <g id="ear-left">
                <rect x="52" y="152" width="24" height="72" rx="12" fill="#1e293b" stroke="#475569" stroke-width="2" />
                <rect x="59" y="168" width="6" height="40" rx="3" fill="var(--robot-accent)" opacity="0.7" />
              </g>
              <g id="ear-right">
                <rect x="324" y="152" width="24" height="72" rx="12" fill="#1e293b" stroke="#475569" stroke-width="2" />
                <rect x="335" y="168" width="6" height="40" rx="3" fill="var(--robot-accent)" opacity="0.7" />
              </g>

              <!-- Main Head Chassis -->
              <rect x="74" y="74" width="252" height="226" rx="64" fill="url(#shellGrad)" stroke="#475569" stroke-width="2.5" />
              <path d="M 118 82 Q 200 72 282 82" fill="none" stroke="rgba(255,255,255,0.16)" stroke-width="3" stroke-linecap="round" />

              <!-- Inner Face Plate (Parallax) -->
              <g id="face-plate">
                <rect x="94" y="108" width="212" height="174" rx="44" fill="url(#visorGrad)" stroke="#1e293b" stroke-width="2" />

                <!-- Left Eye Socket -->
                <g clip-path="url(#clip-eye-left)">
                  <rect x="114" y="146" width="60" height="52" rx="22" fill="#0f172a" stroke="#1e293b" stroke-width="1.5" />
                  <g id="pupil-left">
                    <circle cx="144" cy="172" r="18" fill="url(#eyeGlow)" />
                    <circle cx="144" cy="172" r="8" fill="#020617" />
                    <circle cx="139" cy="166" r="4" fill="#ffffff" opacity="0.9" />
                    <circle cx="150" cy="177" r="1.8" fill="#ffffff" opacity="0.55" />
                  </g>
                  <rect id="lid-left-top" x="110" y="144" width="68" height="0" fill="#1e293b" />
                  <rect id="lid-left-bot" x="110" y="198" width="68" height="0" fill="#1e293b" />
                </g>

                <!-- Right Eye Socket -->
                <g clip-path="url(#clip-eye-right)">
                  <rect x="226" y="146" width="60" height="52" rx="22" fill="#0f172a" stroke="#1e293b" stroke-width="1.5" />
                  <g id="pupil-right">
                    <circle cx="256" cy="172" r="18" fill="url(#eyeGlow)" />
                    <circle cx="256" cy="172" r="8" fill="#020617" />
                    <circle cx="251" cy="166" r="4" fill="#ffffff" opacity="0.9" />
                    <circle cx="262" cy="177" r="1.8" fill="#ffffff" opacity="0.55" />
                  </g>
                  <rect id="lid-right-top" x="222" y="144" width="68" height="0" fill="#1e293b" />
                  <rect id="lid-right-bot" x="222" y="198" width="68" height="0" fill="#1e293b" />
                </g>

                <!-- Independent Articulated Eyebrows -->
                <g id="brow-left">
                  <rect x="116" y="128" width="56" height="10" rx="5" fill="#cbd5e1" />
                </g>
                <g id="brow-right">
                  <rect x="228" y="128" width="56" height="10" rx="5" fill="#cbd5e1" />
                </g>

                <!-- Articulated Mouth + Lip-Sync Bars -->
                <path id="mouth-cavity" d="M 154 252 Q 200 252 246 252 Q 200 252 154 252 Z" fill="#020617" opacity="0" />
                <g id="mouth-bars" opacity="0">
                  <rect x="172" y="244" width="6" height="18" rx="3" fill="var(--robot-accent)" />
                  <rect x="184" y="240" width="6" height="26" rx="3" fill="var(--robot-accent)" />
                  <rect x="197" y="238" width="6" height="30" rx="3" fill="var(--robot-accent)" />
                  <rect x="210" y="240" width="6" height="26" rx="3" fill="var(--robot-accent)" />
                  <rect x="222" y="244" width="6" height="18" rx="3" fill="var(--robot-accent)" />
                </g>
                <path id="mouth-lip" d="M 156 252 Q 200 252 244 252" fill="none" stroke="var(--robot-accent)" stroke-width="5" stroke-linecap="round" />

                <!-- Subtle Cheek Rivets -->
                <circle cx="116" cy="224" r="3" fill="#334155" />
                <circle cx="284" cy="224" r="3" fill="#334155" />
              </g>
            </g>
          </svg>
        </div>
        <div class="badges">
          <span class="badge badge-name">Grumblebot · grouchy</span>
          <span class="badge badge-state">IDLE</span>
        </div>
      </div>
    `;
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('robot-head')) {
  customElements.define('robot-head', RobotHeadElement);
}
