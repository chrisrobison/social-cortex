import test from 'node:test';
import assert from 'node:assert/strict';
import { TTSProvider } from '../js/providers/tts.js';

function setup(synthesize) {
  const events = [];
  const played = [];
  const bus = { publish: (type, data) => events.push([type, data]) };
  const tts = new TTSProvider(bus, { now: () => 0 }, { mode: 'kokoro', kokoro: { ready: true, synthesize } });
  tts._playBlob = async (blob) => { played.push(blob); };
  return { tts, events, played };
}

test('plays Kokoro audio for the current personality', async () => {
  const { tts, played } = setup(async (text, { personality }) => `${personality}:${text}`);
  await tts.speak('Hello', { personality: 'grouchy' });
  assert.deepEqual(played, ['grouchy:Hello']);
});

test('speech interrupted during synthesis is never played', async () => {
  let finish;
  const { tts, played, events } = setup(() => new Promise((resolve) => { finish = resolve; }));
  const speaking = tts.speak('Hello');
  tts.interrupt();
  await speaking;
  finish('late audio');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(played, []);
  assert.equal(events.filter(([type]) => type === 'robot.speech.ended').length, 1);
});
