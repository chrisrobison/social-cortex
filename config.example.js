/**
 * Copy this file to `config.js` to customize runtime providers.
 * `index.html` loads it before `js/app.js` when it exists.
 *
 * SECURITY: Never put production cloud API keys (Deepgram, OpenAI) in this file.
 * Put cloud secrets in `api/config.php` or server environment variables instead.
 */

window.SOCIAL_CORTEX_CONFIG = {
  defaultPersonality: 'grouchy',

  deepgram: {
    enabled: false, // Set to true once DEEPGRAM_API_KEY is configured on PHP backend
    tokenEndpoint: './api/deepgram-token.php',
    model: 'nova-3',
    language: 'en-US',
    diarize: true,
  },

  llm: {
    // 'mock' (offline zero-key), 'local' (LM Studio / Ollama OpenAI-compatible), or 'proxy' (PHP backend)
    mode: 'mock',
    endpoint: './api/llm-proxy.php',
    localEndpoint: 'http://localhost:1234/v1/chat/completions',
    model: 'gpt-4o-mini',
    // Extra toolbar choices sent through the PHP proxy. With tools/llm-bridge.mjs:
    // providers: [{ model: 'claude', label: 'Claude' }, { model: 'codex', label: 'ChatGPT (Codex)' }],
    temperature: 0.7,
    maxTokens: 180,
  },

  tts: {
    // 'browser' (Web Speech API), 'kokoro' (local neural voice), 'deepgram-proxy' (Deepgram Aura via PHP), or 'silent'
    mode: 'browser',
    proxyEndpoint: './api/tts-proxy.php',
  },

  vision: {
    targetFps: 12,
    enableBody: true,
    enableHand: true,
    enableDescription: true, // Face descriptors, so returning people keep their ID (kept in memory for this session)
    useWorker: false,
  },

  // People who agree to be remembered (only with the studio switch on)
  memory: {
    retentionDays: 365, // deleted after this long unseen
    maxAgeDays: 1095, // must agree again after this long
    groupId: 'default', // only recalled within this group or event series
  },

  attention: {
    fovHorizontalDeg: 62,
    fovVerticalDeg: 46,
    mirrorX: true,
  },

  robotBridgeUrl: 'ws://localhost:8765',
};
