# Social Cortex — Multimodal Conversational Intelligence & Context Engine

**Social Cortex** is a zero-build, browser-native multimodal contextual intelligence engine designed to observe shared physical rooms, track conversation participants, analyze temporal nonverbal behaviors, correlate events across vision, audio, and shared screens, and stream structured real-time context to downstream applications.

Built around a **Context Engine–centric architecture**, Social Cortex powers multiple independent reference clients from the same LARC Event Bus stream:
1. **Virtual & Physical Animatronic Robot** (`<robot-head>` Web Component + versioned `robot.pose` v1 protocol + WebSocket Hardware Bridge).
2. **Cortex Meet** (Observer & opt-in Facilitator meeting assistant).
3. **Conversational Perception Studio** (Demonstration Mode & Developer Mode dashboard with deterministic replay and consent-gated JSONL training dataset export).
4. **Developer SDK** (`SocialCortex`) for external apps and AI agents.

---

## Architecture

```
Camera (Human.js) ──┐
Mic (Web Audio/ASR) ├──► LARC Event Bus (Universal Schema v1) ──► Context Engine
Screen Capture ─────┘                                              ├── World State (live room state)
                                                                   ├── Multimodal Timeline (shared session clock)
                                                                   ├── Correlator (candidate reactions, observed ≠ inferred)
                                                                   ├── Context Compiler (budgeted semantic stream)
                                                                   └── Tiered Memory (T0 Sensory → T3 opt-in IndexedDB)
                                                                              │
                               ┌──────────────────────────────────────────────┼────────────────────────────────────┐
                               ▼                                              ▼                                    ▼
                     Robot Client Stack                                  Cortex Meet                       External Apps / SDK
        (Attention Fast Loop · Turn Manager · Personality)       (Observer & Facilitator Modes)           (SocialCortex JS / WS)
                               │
                 robot.pose Protocol v1 (shared)
                   ├──► <robot-head> SVG Web Component (Three.js-ready)
                   ├──► Physical Robot WebSocket Bridge (capability negotiation + servo safety)
                   └──► Session Recorder (JSONL + speech-onset auto-labeling)
```

### Fast Loop vs. Slow Loop
- **Fast Loop (never blocks on LLMs):** Visual perception (adaptive 10–15 FPS), spatial participant tracking across occlusions, temporal behavior analysis, Web Audio VAD, autonomous attention scoring & two-stage eye-then-head gaze kinematics, idle blinking, and 20 Hz `robot.pose` generation.
- **Slow Loop (asynchronous):** Semantic context compilation, LLM response generation, topic/meeting analysis, memory consolidation, and speech synthesis.

---

## Quick Start (Zero Build Step)

No Webpack, Vite, TypeScript, or bundler is required. On macOS, one command serves the app at **http://localhost:8080** and keeps it running (needs PHP, no `sudo`):

```bash
deploy/install-local.sh
```

Open it in a modern Chromium/Safari/Firefox browser. For other options and for **remote hosts** (Apache or nginx with HTTPS), see [deploy/README.md](deploy/README.md).

### Instant Demonstration Walkthrough (No Camera or API Keys Needed)
1. Open `http://localhost:8080`.
2. Switch between **Developer Mode** (full perception, participant registry, multimodal timeline, compiled LLM context, Cortex Meet, articulation sliders, and LARC event inspector) and **Demonstration Mode** (large expressive `<robot-head>` centerpiece).
3. Click **▶ Run MVP Demo** to execute `assets/fixtures/mvp-steve-scenario.json` through the real Event Bus, Tracker, Correlator, Attention Controller, Turn Manager, Personality Engine, and Robot Head:
   - Chris and Dana are tracked; Chris speaks and the robot attends and responds with synchronized mouth articulation.
   - Steve enters the room; the robot's eyes saccade toward Steve first, followed by its head.
   - At a conversational pause, the robot asks Steve for his name; Steve introduces himself (`"Hi sorry, I'm Steve."`), and the robot remembers his name for the session and tracks him as he moves.
   - With the default **Grumblebot (`grouchy`)** personality, the robot delivers:
     > *"Well, Steve, you're late. Now sit down so we may continue."*
   - A pricing slide (`$50/month`) is displayed; Dana raises her eyebrows and hand while Steve shakes his head; the Correlator links these physical observations to Chris's pricing statement as candidate reactions (explicitly tagged `inferred`, never claiming mind-reading).
   - **Cortex Meet** records speaking share, outstanding questions, decisions, action items, unacknowledged speak requests, and non-intrusive Facilitator prompts.
4. Click **Occlusion Replay** to verify `person.reappeared` ID continuity across temporary occlusion and backchannel filtering.

### Live Camera, Microphone & Screen Capture
1. Click **Enable Camera** to grant webcam access and load `@vladmandic/human@3.4.1` locally in WebGL.
2. Click **Enable Mic** for Web Audio VAD + active speaker attribution (uses browser Web Speech API fallback when Deepgram is not configured).
3. Click **Share Screen** to authorize browser Screen Capture API slide/content change detection.
4. Use the **Participant Registry** cards anytime for reliable manual name assignment, gaze focus, or manual active-speaker override.

---

## Configuration & Credential Protection

Never embed production Deepgram or cloud LLM API keys in client-side JS.

1. **Client Configuration:** Copy `config.example.js` to `config.js` to customize defaults; `index.html` loads it when present.
2. **Server-Side PHP Proxy:** Copy `api/config.php.example` to `api/config.php` (gitignored) or export environment variables:
   - `DEEPGRAM_API_KEY`: Used by `api/deepgram-token.php` to mint short-lived ephemeral JWTs via `POST https://api.deepgram.com/v1/auth/grant` (authenticated in browser WebSocket via `['token', access_token]` subprotocol) and by `api/tts-proxy.php` for optional Deepgram Aura TTS.
   - `OPENAI_API_KEY` / `LLM_API_KEY` & `LLM_ENDPOINT`: Used by `api/llm-proxy.php` for OpenAI-compatible chat completions.
3. **Local LLM (LM Studio / Ollama):** Select **Local OpenAI / LM Studio** in the Studio toolbar (defaults to `http://localhost:1234/v1/chat/completions`, configurable in `config.js`).

4. **Subscription CLIs instead of API keys:** `tools/llm-bridge.mjs` answers OpenAI-style requests through the `claude` and `codex` CLIs logged in on the server (or a local Ollama). Run it with `deploy/cortex-llm-bridge.service`, which sandboxes it; the prompts contain room speech, so tools stay disabled. Set `BRIDGE_TOKEN` in `/etc/cortex-llm-bridge.env`, then in `api/config.php` set `LLM_ENDPOINT` to `http://127.0.0.1:8787/v1/chat/completions`, `LLM_API_KEY` to the token and `LLM_DEFAULT_MODEL` to `claude`. Intended for your own personal use; check each provider's subscription terms.

---

## Deploying on Apache + PHP

The project can be served directly from a directory under an Apache document root with PHP enabled. There is nothing to build or install.

- **Use HTTPS.** Browsers only allow camera, microphone and screen capture on HTTPS or `localhost`.
- **Keep repository files private.** The included `.htaccess` blocks `.git*` and `.env*` paths. It needs `mod_rewrite` and an `AllowOverride` setting that permits it. To cover every site on a server instead, add this to the Apache configuration:

  ```apache
  <LocationMatch "/\.(git(/|$)|env)">
      Require all denied
  </LocationMatch>
  ```

  Check it after deploying: a request for `.git/config` under your install URL should return `403`. Other web servers ignore `.htaccess` and need their own rule.
- **Protect `api/` before adding keys.** The PHP endpoints have no authentication or rate limiting, so anyone who can reach them can spend your API credits or local model capacity. Restrict access before configuring `api/config.php` on a public server.

---

## Physical Robot Bridge Verification

Start the included zero-dependency mock physical robot controller (simulating an OpenSCAD animatronic head without eyelids):

```bash
node tools/mock-robot-server.mjs
```

Then click **Connect Robot** in Developer Mode (`ws://localhost:8765`). You will see:
- Automatic capability negotiation (`eyelids: false` → blink commands cleanly ignored).
- Calibrated servo degrees (`headYaw`, `headPitch`, `eyeYaw`, `eyePitch`, `browLeft`, `browRight`, `mouth`) with velocity/acceleration slew-rate limiting and stale-packet rejection.
- Automatic `robot.safe_neutral` parking on disconnect or safety-critical telemetry alerts.

---

## Developer SDK Usage

```javascript
import { SocialCortex } from './js/sdk/social-cortex.js';

const cortex = new SocialCortex();

await cortex.start({
  camera: true,
  microphone: true,
  screen: true,
});

cortex.on('person.entered', (event) => console.log('Entered:', event));
cortex.on('behavior.detected', (event) => console.log('Observed:', event));
cortex.on('context.reaction', (event) => console.log('Candidate reaction:', event));

const context = cortex.getContext({
  window: 30000,
  format: 'compact',
  maxTokens: 2000,
});
console.log(context.text);
```

External applications can also stream events over WebSocket via `cortex.connectExternalEventStream('ws://...')`.

---

## Automated Tests & Measured Benchmarks

Run the full Node.js test suite and real benchmark runner:

```bash
node --test tests/*.test.mjs
node tests/benchmark.mjs
```

### Measured Benchmark Results (Node.js v22.22.1, Apple Silicon)

| Metric | Workload | Measured Result |
| --- | --- | --- |
| Event Bus Dispatch Latency | 5,000 events × 6 subscribers (30,000 deliveries) | **0.0016 ms avg** (0.3593 ms max, ~548,446 evt/s) |
| Context Compiler Compression | 126 multimodal events (17,647 raw JSON tokens) | **1,458 tokens** in **0.69 ms** (**12.1× compression**) |
| Active Speaker Attribution | 40 un-diarized 3-speaker turns | **100.0% audiovisual** vs. **35.0% audio-only baseline** |
| Temporal Behavior Detection | 30 labeled sequences (10 nod, 10 head_shake, 10 neutral) | **Precision 1.000 / Recall 1.000** (20 TP, 0 FP, 0 FN) |
| Tracking Continuity (Occlusion) | 15 temporary occlusions (2 participants) | **100.0% ID continuity** (2 IDs, 15 reappearances) |

*Note: Visual inference FPS and CPU/GPU load depend on local browser WebGL/GPU hardware and are instrumented live in the Studio Event Inspector (`VISION FPS`, `INFERENCE ms`).*

---

## Privacy, Responsible Operation & Known Limitations

- **Local Processing:** Webcam video frames are processed locally via Human.js in the browser. Raw audio and video recording are **disabled by default**.
- **Explicit Consent & Deletion:** Feature/event recording (`SessionRecorder`) enforces explicit consent before starting, auto-generates candidate speech-onset training examples from pre-speech feature windows, exports JSONL, and supports one-click deletion (`Wipe Data` clears memory and IndexedDB).
- **Epistemic Discipline:** Physical observations (`observed` / `derived`) are strictly separated from candidate interpretations (`inferred`). The system never claims certainty about internal emotional states or causation.
- **Documented Experimental / Simulated Capabilities:**
  - **Single Laptop Microphone:** Provides audiovisual active-speaker attribution, *not* true acoustic source separation for simultaneous speakers. Simultaneous mouth activity emits a `simultaneousSpeechWarning`.
  - **Screen OCR / Vision Descriptions:** Frame-diff slide detection runs locally out of the box; text extraction and diagram descriptions require plugging in a vision-capable LLM callback via `cortex.screen.setVisionDescriber(fn)`.
  - **Three.js OpenSCAD Renderer:** `<robot-head>` ships with a production SVG renderer and exposes `robot.setRenderer(customRenderer)` as the drop-in interface for a Three.js OpenSCAD model.
  - **Hardware Telemetry:** CPU temperature and battery quips can be triggered via Studio test buttons or real physical robot telemetry packets (`robot.telemetry`); browsers do not expose laptop CPU temperature directly.
