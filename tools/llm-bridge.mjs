#!/usr/bin/env node
/**
 * OpenAI-compatible endpoint on localhost that answers through subscription CLIs
 * already logged in on this machine, plus a local Ollama.
 *
 * The prompt contains whatever was said in the room, so treat it as hostile:
 * every CLI runs with its tools turned off. Run it under
 * deploy/cortex-llm-bridge.service, which also sandboxes the process.
 *
 * Model names: claude[:model], codex[:model], ollama[:model].
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.BRIDGE_PORT || 8787);
const TOKEN = process.env.BRIDGE_TOKEN || '';
const TIMEOUT_MS = 20000;
const MAX_RUNNING = 2;
const MAX_BODY = 64 * 1024;
const OLLAMA = 'http://127.0.0.1:11434/v1/chat/completions';

const CODEX_DISABLED = [
  'shell_tool', 'unified_exec', 'apps', 'plugins', 'remote_plugin', 'browser_use',
  'browser_use_external', 'in_app_browser', 'computer_use', 'image_generation',
  'view_image', 'multi_agent', 'hooks', 'tool_suggest', 'sleep_tool',
];

/** Run a CLI with the prompt on stdin, in an empty directory, with a minimal environment. */
function run(command, args, input, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { HOME: homedir(), PATH: process.env.PATH }, // no API keys: use the subscription login
      detached: true,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }, TIMEOUT_MS);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${command} ${signal || `exit ${code}`}: ${(err || out).slice(-500)}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const providers = {
  async claude({ system, prompt, model, cwd }) {
    return run('claude', [
      '-p', '--model', model || 'haiku', '--safe-mode', '--tools', '', '--strict-mcp-config',
      '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence',
      '--system-prompt', system,
    ], prompt, cwd);
  },

  async codex({ system, prompt, model, cwd }) {
    const outFile = join(cwd, 'reply.txt');
    await run('codex', [
      'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
      '-s', 'read-only', '-c', 'web_search="disabled"', '-c', 'model_reasoning_effort="low"',
      ...CODEX_DISABLED.flatMap((f) => ['--disable', f]),
      ...(model ? ['-m', model] : []),
      '-o', outFile, '-',
    ], `${system}\n\nReply with the spoken words only.\n\n${prompt}`, cwd);
    return readFile(outFile, 'utf8');
  },

  async ollama({ system, prompt, model }) {
    const res = await fetch(OLLAMA, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: model || 'llama3.2:latest',
        max_tokens: 80,
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`ollama HTTP ${res.status}`);
    return (await res.json()).choices[0].message.content;
  },
};

function authorized(header = '') {
  const given = Buffer.from(header);
  const want = Buffer.from(`Bearer ${TOKEN}`);
  return given.length === want.length && timingSafeEqual(given, want);
}

let running = 0;

const server = http.createServer(async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (!authorized(req.headers.authorization)) return send(401, { error: 'unauthorized' });
  if (req.method !== 'POST') return send(405, { error: 'use POST' });

  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) return send(413, { error: 'request too large' });
  }

  let messages;
  let name;
  let model;
  try {
    const body = JSON.parse(raw);
    [name, ...model] = String(body.model || 'claude').split(':');
    model = model.join(':');
    messages = body.messages.map((m) => ({ role: m.role, content: String(m.content) }));
  } catch {
    return send(400, { error: 'invalid request' });
  }
  // The model name becomes a CLI argument, so keep it plain.
  if (!Object.hasOwn(providers, name) || (model && !/^[a-z0-9][\w.:-]*$/i.test(model))) {
    return send(400, { error: 'unknown model' });
  }
  if (running >= MAX_RUNNING) return send(429, { error: 'busy' });

  running += 1;
  const started = Date.now();
  let cwd;
  try {
    cwd = await mkdtemp(join(tmpdir(), 'cortex-llm-'));
    const pick = (system) => messages.filter((m) => (m.role === 'system') === system).map((m) => m.content).join('\n\n');
    const text = (await providers[name]({
      system: pick(true) || 'You are a concise conversational robot.',
      prompt: pick(false),
      model,
      cwd,
    })).trim();
    console.log(`${name} ok ${Date.now() - started}ms`);
    send(200, { model: name, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
  } catch (e) {
    console.error(`${name} failed: ${e.message}`);
    send(502, { error: `${name} request failed` });
  } finally {
    running -= 1;
    if (cwd) await rm(cwd, { recursive: true, force: true });
  }
});

if (!TOKEN) {
  console.error('BRIDGE_TOKEN is required');
  process.exit(1);
}
server.listen(PORT, '127.0.0.1', () => console.log(`llm bridge on 127.0.0.1:${PORT}`));
