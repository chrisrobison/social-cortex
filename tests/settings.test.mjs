import test from 'node:test';
import assert from 'node:assert/strict';
import { Settings } from '../js/settings.js';

function memoryStorage() {
  const data = new Map();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
}

function select(value) {
  const el = new EventTarget();
  return Object.assign(el, { value, options: [{ value: 'browser' }, { value: 'kokoro' }] });
}

test('a changed control is restored and applied on the next load', () => {
  const storage = memoryStorage();
  const first = select('browser');
  new Settings(storage).bindControl('voice', first);
  first.value = 'kokoro';
  first.dispatchEvent(new Event('change'));

  const next = select('browser');
  let applied = null;
  next.addEventListener('change', () => { applied = next.value; });
  new Settings(storage).bindControl('voice', next);
  assert.equal(applied, 'kokoro');
});

test('corrupt storage and unknown options fall back to defaults', () => {
  const storage = memoryStorage();
  storage.setItem('social-cortex.settings', '{not json');
  const settings = new Settings(storage);
  assert.equal(settings.get('voice'), undefined);

  settings.set('voice', 'removed-engine');
  const el = select('browser');
  settings.bindControl('voice', el);
  assert.equal(el.value, 'browser');
});
