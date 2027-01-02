/**
 * Social Cortex Studio Application Bootstrap.
 *
 * Demonstrates clean architectural separation:
 *   1. Context Engine (`SocialCortex`) operates independently of embodiment.
 *   2. Robot Client (`AttentionController` + `TurnManager` + `PersonalityEngine`
 *      + `ConversationManager` + `RobotBehaviorController` + `<robot-head>` + `PhysicalRobotBridge`)
 *      consumes the Context Engine stream.
 *   3. Meeting Assistant (`CortexMeet`) consumes the exact same Context Engine stream.
 *   4. Studio Web Components visualize and inspect everything via events.
 */

import { SocialCortex } from './sdk/social-cortex.js';
import { PersonalityEngine } from './intelligence/personality.js';
import { AttentionController } from './intelligence/attention.js';
import { TurnManager } from './intelligence/turn-manager.js';
import { ConversationManager } from './intelligence/conversation.js';
import { LLMProvider } from './providers/llm.js';
import { TTSProvider } from './providers/tts.js';
import { RobotBehaviorController } from './robot/behavior-controller.js';
import { PhysicalRobotBridge } from './robot/hardware-bridge.js';
import { CortexMeet } from './apps/cortex-meet.js';
import { SessionRecorder } from './recording/recorder.js';
import { DeterministicReplay } from './recording/replay.js';
import { Settings } from './settings.js';

// Register native Web Components
import './components/robot-head.js';
import './components/perception-view.js';
import './components/participant-list.js';
import './components/conversation-timeline.js';
import './components/meeting-panel.js';
import './components/event-inspector.js';

// Optional user config loaded if config.js exists; otherwise safe defaults
const userConfig = window.SOCIAL_CORTEX_CONFIG || {};

// 1. Instantiate the core Context Engine SDK
const cortex = new SocialCortex({
  enableLarcBridge: true,
  deepgram: userConfig.deepgram || { enabled: false, tokenEndpoint: './api/deepgram-token.php' },
  vision: userConfig.vision || { targetFps: 12, enableBody: true, enableHand: true },
  memory: userConfig.memory,
});

// 2. Instantiate Intelligence & Embodiment Clients consuming SocialCortex
const personality = new PersonalityEngine(cortex.bus, userConfig.defaultPersonality || 'grouchy');
const attention = new AttentionController(cortex.bus, cortex.clock, cortex.worldState, userConfig.attention || {});
const turnManager = new TurnManager(cortex.bus, cortex.clock, cortex.worldState, { autonomousEnabled: true });
const llm = new LLMProvider(userConfig.llm || { mode: 'mock', endpoint: './api/llm-proxy.php' });
const tts = new TTSProvider(cortex.bus, cortex.clock, userConfig.tts || { mode: 'browser' });

const conversation = new ConversationManager({
  bus: cortex.bus,
  clock: cortex.clock,
  worldState: cortex.worldState,
  compiler: cortex.compiler,
  attention,
  turnManager,
  personality,
  llm,
  tts,
  tracker: cortex.tracker,
});

const behaviorController = new RobotBehaviorController({
  bus: cortex.bus,
  clock: cortex.clock,
  personality,
});

const hardwareBridge = new PhysicalRobotBridge(cortex.bus, cortex.clock, {
  url: userConfig.robotBridgeUrl || 'ws://localhost:8765',
});

// 3. Instantiate Reference Meeting Assistant & Recorder/Replay
const meet = new CortexMeet(cortex, { mode: 'observer' });
const recorder = new SessionRecorder(cortex.bus, cortex.clock, cortex.memory);
const replay = new DeterministicReplay({ cortex, attention, conversation });

// Expose clean SDK handle on window for developer console experimentation
window.socialCortex = cortex;
window.socialCortexStudio = {
  cortex, personality, attention, turnManager, conversation,
  behaviorController, hardwareBridge, meet, recorder, replay,
};

// Start fast loops immediately (never block on LLM)
attention.start(60);
behaviorController.start(50);

// Wire Studio DOM & Web Components
const robotHead = document.getElementById('robot-head');
const perceptionView = document.getElementById('perception-view');
const participantList = document.getElementById('participant-list');
const timelineEl = document.getElementById('conversation-timeline');
const meetingPanel = document.getElementById('meeting-panel');
const eventInspector = document.getElementById('event-inspector');
const captionEl = document.getElementById('robot-caption');

timelineEl.setNameResolver((id) => cortex.worldState.getDisplayName(id));

// Populate personality selector
const personalitySelect = document.getElementById('personality-select');
for (const p of personality.listPersonalities()) {
  const opt = document.createElement('option');
  opt.value = p.name;
  opt.textContent = `${p.displayName} (${p.name})`;
  if (p.name === personality.getProfile().name) opt.selected = true;
  personalitySelect.appendChild(opt);
}

let manualSpeakerId = null;
let currentMeetSearch = '';

function refreshViews() {
  const snapshot = cortex.getWorldState();
  perceptionView.updateWorldState(snapshot);
  participantList.update(snapshot, manualSpeakerId, {
    canRemember: cortex.memory.t3OptIn,
    getConsent: (id) => cortex.tracker.getConsent(id),
  });
  const compiled = cortex.getContext({ window: 60000, format: 'compact', maxTokens: 1500 });
  timelineEl.update(cortex.timeline.getAll(), compiled);
  const searchResults = currentMeetSearch.trim() ? meet.searchHistory(currentMeetSearch.trim()) : null;
  meetingPanel.update(meet.getSummary(), searchResults);
  eventInspector.updateMetrics(cortex.metrics.getReport());
}

// Subscribe UI components strictly through Event Bus
cortex.on('robot.pose', (evt) => {
  robotHead.applyPose(evt.data);
});

cortex.on('conversation.state.changed', (evt) => {
  robotHead.setStateLabel(evt.data.state);
});

cortex.on('vision.frame', (evt) => {
  perceptionView.updateFrame(evt.data);
});

cortex.on('person.position.updated', (evt) => {
  if (evt.data.isFreshDetection !== false) perceptionView.addTrailPoint(evt.data.id, evt.data.position);
});

cortex.on('behavior.detected', (evt) => {
  perceptionView.addBehavior(evt.data.participantId, evt.data.behavior);
});

// Object identification only runs while the dev view can show it
function syncObjectDetection() {
  cortex.vision.setObjectDetection(document.body.dataset.studioMode === 'developer' && perceptionView.objectsEnabled);
}
perceptionView.addEventListener('objects-toggle', syncObjectDetection);

cortex.on('audio.level', (evt) => {
  perceptionView.updateAudioLevel(evt.data);
});

cortex.on('robot.speech.started', (evt) => {
  captionEl.innerHTML = `<strong>${personality.getProfile().displayName}:</strong> "${escapeHtml(evt.data.text)}"`;
});

cortex.on('transcript.final', (evt) => {
  const who = cortex.worldState.getDisplayName(evt.participantId);
  if (!tts.isSpeaking()) {
    captionEl.innerHTML = `<span style="color:#94a3b8">${escapeHtml(who)}:</span> "${escapeHtml(evt.data.text)}"`;
  }
});

cortex.on('hardware.safety.alert', (evt) => {
  captionEl.innerHTML = `<strong style="color:#f87171">${escapeHtml(evt.data.message)}</strong>`;
});

cortex.on('personality.telemetry.quip', (evt) => {
  conversation.speak(evt.data.quip, { expression: 'skeptical' });
});

cortex.on('*', (evt) => {
  eventInspector.pushEvent(evt);
});

// Throttled studio UI refresh (~5 Hz) to keep DOM super responsive
setInterval(refreshViews, 220);

// Mode switching (Demonstration vs Developer)
const btnDemo = document.getElementById('btn-mode-demo');
const btnDev = document.getElementById('btn-mode-dev');
btnDemo.addEventListener('click', () => {
  document.body.dataset.studioMode = 'demo';
  btnDemo.classList.add('active');
  btnDev.classList.remove('active');
  syncObjectDetection();
});
btnDev.addEventListener('click', () => {
  document.body.dataset.studioMode = 'developer';
  btnDev.classList.add('active');
  btnDemo.classList.remove('active');
  syncObjectDetection();
});

// Personality switch
personalitySelect.addEventListener('change', (e) => {
  const name = e.target.value;
  personality.setPersonality(name);
  robotHead.setPersonality(name);
});

// Voice engine selector (Kokoro downloads its model only when chosen)
const voiceSelect = document.getElementById('voice-select');
const kokoroLabel = tts.kokoro.device === 'webgpu' ? 'Kokoro (local GPU, 326 MB)' : 'Kokoro (local CPU, 92 MB)';
voiceSelect.querySelector('option[value="kokoro"]').textContent = kokoroLabel;
voiceSelect.value = tts.mode === 'kokoro' ? 'kokoro' : 'browser';
async function selectVoice(mode) {
  tts.setMode(mode);
  const option = voiceSelect.querySelector('option[value="kokoro"]');
  if (mode !== 'kokoro' || tts.kokoro.ready) return;
  option.textContent = 'Kokoro (loading…)';
  try {
    await tts.kokoro.load();
    option.textContent = 'Kokoro (local, ready)';
  } catch (err) {
    option.textContent = kokoroLabel;
    tts.setMode('browser');
    voiceSelect.value = 'browser';
    captionEl.textContent = `Kokoro failed to load: ${err.message}`;
  }
}
voiceSelect.addEventListener('change', (e) => selectVoice(e.target.value));
if (voiceSelect.value === 'kokoro') selectVoice('kokoro');

// LLM & Attention Mode selectors
// Extra choices from config.js, each a model served through the PHP proxy
const llmSelect = document.getElementById('llm-mode-select');
const defaultModel = llm.model;
for (const { model, label } of userConfig.llm?.providers || []) {
  llmSelect.add(new Option(label, `proxy:${model}`));
}

llmSelect.addEventListener('change', (e) => {
  const [mode, ...model] = e.target.value.split(':');
  llm.configure({ mode, model: model.join(':') || defaultModel });
});
document.getElementById('attention-mode-select').addEventListener('change', (e) => {
  const m = e.target.value;
  if (m === 'scan') attention.scanRoom();
  else if (m === 'follow-speaker') attention.followActiveSpeaker();
  else attention.setMode(m);
});

// Camera, Mic, Screen capture buttons (explicit user authorization)
const indCam = document.getElementById('ind-cam');
const indMic = document.getElementById('ind-mic');
const indScreen = document.getElementById('ind-screen');
const indRec = document.getElementById('ind-rec');

const btnCam = document.getElementById('btn-toggle-cam');
btnCam.addEventListener('click', async () => {
  if (cortex.vision.running) {
    cortex.vision.stop();
    perceptionView.setCameraActive(false);
    btnCam.textContent = 'Enable Camera';
    btnCam.classList.remove('active-toggle');
    indCam.textContent = 'CAM OFF';
    indCam.classList.remove('on');
  } else {
    btnCam.disabled = true;
    btnCam.textContent = 'Loading Human.js...';
    const res = await cortex.start({ camera: true, videoEl: perceptionView.getVideoElement() });
    btnCam.disabled = false;
    if (res.camera) {
      perceptionView.setCameraActive(true);
      btnCam.textContent = 'Stop Camera';
      btnCam.classList.add('active-toggle');
      indCam.textContent = 'CAM LIVE';
      indCam.classList.add('on');
    } else {
      btnCam.textContent = 'Enable Camera';
      captionEl.textContent = res.errors.join(' · ') || 'Camera permission denied or unavailable.';
    }
  }
});

const btnMic = document.getElementById('btn-toggle-mic');
btnMic.addEventListener('click', async () => {
  if (cortex.audio.running) {
    cortex.audio.stop();
    btnMic.textContent = 'Enable Mic';
    btnMic.classList.remove('active-toggle');
    indMic.textContent = 'MIC OFF';
    indMic.classList.remove('on');
  } else {
    const res = await cortex.start({ microphone: true });
    if (res.microphone) {
      btnMic.textContent = 'Stop Mic';
      btnMic.classList.add('active-toggle');
      indMic.textContent = 'MIC LIVE';
      indMic.classList.add('on');
    } else {
      captionEl.textContent = res.errors.join(' · ') || 'Microphone permission denied or unavailable.';
    }
  }
});

const btnScreen = document.getElementById('btn-toggle-screen');
btnScreen.addEventListener('click', async () => {
  if (cortex.screen.running) {
    cortex.screen.stop();
    btnScreen.textContent = 'Share Screen';
    btnScreen.classList.remove('active-toggle');
    indScreen.textContent = 'SCREEN OFF';
    indScreen.classList.remove('on');
  } else {
    const res = await cortex.start({ screen: true });
    if (res.screen) {
      btnScreen.textContent = 'Stop Screen';
      btnScreen.classList.add('active-toggle');
      indScreen.textContent = 'SCREEN LIVE';
      indScreen.classList.add('on');
    } else {
      captionEl.textContent = res.errors.join(' · ') || 'Screen capture cancelled.';
    }
  }
});

const btnMute = document.getElementById('btn-toggle-mute');
btnMute.addEventListener('click', () => {
  tts.setMuted(!tts.muted);
  btnMute.textContent = tts.muted ? '🔇 Voice Muted' : '🔊 Voice On';
});

// Deterministic Replay Fixtures
async function runFixture(path) {
  try {
    const res = await fetch(path);
    const fixture = await res.json();
    eventInspector.clear();
    meet.reset();
    captionEl.innerHTML = `<strong>Replay Started:</strong> ${escapeHtml(fixture.name)}`;
    await replay.play(fixture, { speed: 1.0 });
  } catch (err) {
    captionEl.textContent = `Replay error: ${err.message}`;
  }
}

document.getElementById('btn-replay-mvp').addEventListener('click', () => {
  runFixture('./assets/fixtures/mvp-steve-scenario.json');
});
document.getElementById('btn-replay-occlusion').addEventListener('click', () => {
  runFixture('./assets/fixtures/occlusion-noise-scenario.json');
});

// Manual Speech Form
document.getElementById('manual-speech-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const inp = document.getElementById('manual-speech-input');
  const text = inp.value.trim();
  if (!text) return;
  inp.value = '';
  // Ensure at least one participant exists if chatting without camera/replay
  if (cortex.worldState.getParticipants({ presentOnly: true }).length === 0) {
    cortex.bus.publish('vision.frame', {
      timestamp: cortex.clock.now(),
      frameWidth: 640,
      frameHeight: 480,
      isFreshDetection: true,
      faces: [{
        position: { x: 0.5, y: 0.48, width: 0.18, height: 0.24, depth: 1.3 },
        headPose: { yaw: 0, pitch: 0, roll: 0 },
        gaze: { bearing: 0, strength: 0.1, lookingAtCamera: true },
        mouthOpenness: 0.3,
        eyeOpenness: 0.92,
        eyebrowHeight: 0.25,
        posture: { torsoScale: 0.18, handRaisedScore: 0 },
        confidence: 0.95,
      }],
    }, { source: 'manual-sim' });
  }
  cortex.audio.injectTranscript(text, { participantId: manualSpeakerId });
});

// Simulate Slide button
let simSlideNum = 0;
document.getElementById('btn-sim-slide').addEventListener('click', () => {
  simSlideNum += 1;
  const slides = [
    'Pricing proposal, $50/month.',
    'Q3 Product Roadmap & Hardware Servo Architecture.',
    'Privacy First: Local Vision Processing & Opt-In Memory.',
  ];
  const summary = slides[(simSlideNum - 1) % slides.length];
  cortex.screen.announceSlide(summary, summary);
});

// Robot Quick Gestures
document.getElementById('btn-nod').addEventListener('click', () => behaviorController.triggerGesture('nod'));
document.getElementById('btn-shake').addEventListener('click', () => behaviorController.triggerGesture('shake'));
document.getElementById('btn-blink').addEventListener('click', () => behaviorController.triggerGesture('blink'));
document.getElementById('btn-express-curious').addEventListener('click', () => behaviorController.setExpression('curious'));
document.getElementById('btn-express-skeptical').addEventListener('click', () => behaviorController.setExpression('skeptical'));

// Manual Articulation Sliders
const sliderIds = ['sl-head-yaw', 'sl-head-pitch', 'sl-eye-yaw', 'sl-brow-left', 'sl-brow-right', 'sl-mouth-open'];
function applySliders() {
  behaviorController.setManualOverride({
    head: {
      yaw: Number(document.getElementById('sl-head-yaw').value),
      pitch: Number(document.getElementById('sl-head-pitch').value),
    },
    eyes: {
      yaw: Number(document.getElementById('sl-eye-yaw').value),
    },
    eyebrows: {
      left: Number(document.getElementById('sl-brow-left').value),
      right: Number(document.getElementById('sl-brow-right').value),
    },
    mouth: {
      open: Number(document.getElementById('sl-mouth-open').value),
    },
  });
}
sliderIds.forEach((id) => document.getElementById(id).addEventListener('input', applySliders));
document.getElementById('btn-auto-pose').addEventListener('click', () => {
  behaviorController.setManualOverride(null);
  sliderIds.forEach((id) => { document.getElementById(id).value = '0'; });
});

// Physical Robot Bridge Controls
const bridgeStatusEl = document.getElementById('bridge-status');
const btnBridge = document.getElementById('btn-bridge-connect');
btnBridge.addEventListener('click', async () => {
  if (hardwareBridge.connected) {
    hardwareBridge.disconnect();
    btnBridge.textContent = 'Connect Robot';
    bridgeStatusEl.textContent = 'Physical Bridge: Disconnected (safe neutral sent)';
  } else {
    const url = document.getElementById('bridge-url').value.trim();
    bridgeStatusEl.textContent = `Connecting to ${url}...`;
    try {
      await hardwareBridge.connect(url);
      btnBridge.textContent = 'Disconnect';
      bridgeStatusEl.textContent = `Connected to ${url}`;
    } catch {
      bridgeStatusEl.textContent = `Failed to connect to ${url}. Start tools/mock-robot-server.mjs to test.`;
    }
  }
});
cortex.on('hardware.capabilities.negotiated', (evt) => {
  const caps = Object.entries(evt.data.capabilities || {}).filter(([, v]) => v).map(([k]) => k).join(', ');
  bridgeStatusEl.textContent = `Connected · Capabilities: ${caps}`;
});

// Simulated Hardware Telemetry Buttons
document.getElementById('btn-hot-cpu').addEventListener('click', () => {
  personality._lastQuipAt = 0;
  personality.updateTelemetry({ cpuTempC: 78, batteryPct: 85 });
});
document.getElementById('btn-low-bat').addEventListener('click', () => {
  personality._lastQuipAt = 0;
  personality.updateTelemetry({ cpuTempC: 52, batteryPct: 18 });
});
document.getElementById('btn-crit-alert').addEventListener('click', () => {
  personality.updateTelemetry({ cpuTempC: 95, batteryPct: 80 });
});

// Participant Registry Manual Fallbacks
participantList.addEventListener('participant-rename', (e) => {
  cortex.tracker.introduce(e.detail.id, e.detail.name, 'manual');
  refreshViews();
});
participantList.addEventListener('participant-remember', (e) => {
  cortex.tracker.setConsent(e.detail.id, true, 'operator');
  refreshViews();
});
participantList.addEventListener('participant-forget', async (e) => {
  await cortex.tracker.forget(e.detail.id);
  captionEl.textContent = 'Deleted anything saved about that person.';
  refreshViews();
});
participantList.addEventListener('participant-focus', (e) => {
  attention.focus(e.detail.id, { lock: true });
  refreshViews();
});
participantList.addEventListener('participant-manual-speaker', (e) => {
  manualSpeakerId = e.detail.id;
  cortex.activeSpeaker.setManualSpeaker(manualSpeakerId);
  refreshViews();
});

// Timeline Human Annotation Feedback
timelineEl.addEventListener('timeline-annotate', (e) => {
  cortex.timeline.annotate(e.detail.eventId, { status: e.detail.status });
  refreshViews();
});

// Cortex Meet Events
meetingPanel.addEventListener('meet-mode-change', (e) => {
  meet.setMode(e.detail.mode);
  refreshViews();
});
meetingPanel.addEventListener('meet-search', (e) => {
  currentMeetSearch = e.detail.query || '';
  refreshViews();
});
meetingPanel.addEventListener('meet-speak-prompt', (e) => {
  conversation.speak(e.detail.text, { expression: 'curious' });
});

// Consent-Gated Recording & Privacy Wipe Controls
const chkConsent = document.getElementById('chk-consent');
const btnRec = document.getElementById('btn-rec-toggle');
chkConsent.addEventListener('change', (e) => {
  recorder.setConsent(e.target.checked);
  btnRec.disabled = !e.target.checked;
  if (!e.target.checked) {
    btnRec.textContent = 'Start Recording';
    indRec.textContent = 'REC OFF';
    indRec.classList.remove('rec');
  }
});
btnRec.addEventListener('click', () => {
  if (recorder.recording) {
    recorder.stop();
    btnRec.textContent = 'Start Recording';
    indRec.textContent = 'REC OFF';
    indRec.classList.remove('rec');
  } else {
    recorder.start();
    btnRec.textContent = 'Stop Recording';
    indRec.textContent = 'REC FEATURES';
    indRec.classList.add('rec');
  }
});
document.getElementById('btn-export-jsonl').addEventListener('click', () => {
  if (recorder.records.length === 0) {
    captionEl.textContent = 'No recorded events yet. Grant consent, start recording, and run a session or replay first.';
    return;
  }
  recorder.downloadJSONL();
});
document.getElementById('btn-wipe-data').addEventListener('click', async () => {
  replay.stop();
  recorder.clear();
  meet.reset();
  cortex.resetSession();
  await cortex.memory.wipeAll();
  eventInspector.clear();
  captionEl.textContent = 'All session data and local IndexedDB memory cleared.';
  refreshViews();
});

// Opt-in: recognize named people on later visits
const chkRemember = document.getElementById('chk-remember');
chkRemember.addEventListener('change', () => {
  cortex.memory.setLongTermOptIn(chkRemember.checked);
  if (chkRemember.checked) cortex.tracker.rememberNamed();
  refreshViews();
});

// Restore saved preferences last, once every handler above is listening
const settings = new Settings();
const byId = (id) => document.getElementById(id);
const inShadow = (el, selector) => el.shadowRoot.querySelector(selector);

settings.bindControl('personality', personalitySelect);
settings.bindControl('rememberPeople', chkRemember);
settings.bindControl('voice', voiceSelect);
const configured = `${llm.mode}:${llm.model}`; // show the configured default
llmSelect.value = [...llmSelect.options].some((o) => o.value === configured) ? configured : llm.mode;
settings.bindControl('llm', byId('llm-mode-select'));
settings.bindControl('attention', byId('attention-mode-select'));
settings.bindControl('bridgeUrl', byId('bridge-url'));
settings.bindControl('overlays', inShadow(perceptionView, '#toggle-overlays'));
settings.bindControl('objects', inShadow(perceptionView, '#toggle-objects'));
settings.bindButtons('studioMode', { demo: btnDemo, developer: btnDev });
settings.bindButtons('meetMode', {
  observer: inShadow(meetingPanel, '[data-mode="observer"]'),
  facilitator: inShadow(meetingPanel, '[data-mode="facilitator"]'),
});
settings.bindButtons('timelineTab', {
  timeline: inShadow(timelineEl, '[data-tab="timeline"]'),
  compiled: inShadow(timelineEl, '[data-tab="compiled"]'),
});

// Mute is a single toggle button rather than a choice of values
if (settings.get('muted')) btnMute.click();
btnMute.addEventListener('click', () => settings.set('muted', tts.muted));

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

refreshViews();
