import test from 'node:test';
import assert from 'node:assert/strict';
import { SelfEchoFilter } from '../js/perception/self-echo.js';

test('drops late transcripts of the robot voice but keeps human replies', () => {
  const handlers = {};
  let now = 0;
  const bus = { subscribe: (type, fn) => { handlers[type] = fn; return () => {}; } };
  const filter = new SelfEchoFilter(bus, { now: () => now });

  handlers['robot.speech.started']({ data: { text: "Yes, yes, hello there. Let's make this quick—what are we discussing today?" } });
  handlers['robot.speech.ended']({});
  now = 1500;

  assert.equal(filter.isEcho('yes yes hello there lets make this quick'), true);
  assert.equal(filter.isEcho('hello there'), true);
  assert.equal(filter.isEcho("Hi, I'm Steve"), false);
  assert.equal(filter.isEcho('can we talk about the budget'), false);
  now = 20000;
  assert.equal(filter.isEcho('hello there'), false);
});
