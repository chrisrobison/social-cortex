/**
 * Remembers studio preferences in localStorage.
 *
 * Deliberately not remembered: camera, microphone, screen share and recording
 * consent. Those must be granted again with an explicit click.
 */

const KEY = 'social-cortex.settings';

export class Settings {
  constructor(storage) {
    try {
      this._storage = storage ?? globalThis.localStorage;
      this._values = JSON.parse(this._storage.getItem(KEY)) || {};
    } catch {
      this._values = {}; // Storage blocked or corrupt: run with defaults
    }
  }

  get(name) {
    return this._values[name];
  }

  set(name, value) {
    this._values[name] = value;
    try {
      this._storage.setItem(KEY, JSON.stringify(this._values));
    } catch { /* quota or blocked storage: keep for this session only */ }
  }

  /**
   * Restore a form control and save later changes. Restoring fires the control's
   * own event, so existing handlers apply the setting.
   */
  bindControl(name, el) {
    const prop = el.type === 'checkbox' ? 'checked' : 'value';
    const event = el.type === 'text' ? 'input' : 'change';
    const saved = this.get(name);
    el.addEventListener(event, () => this.set(name, el[prop]));
    if (saved === undefined || saved === el[prop]) return;
    if (el.options && ![...el.options].some((o) => o.value === saved)) return;
    el[prop] = saved;
    el.dispatchEvent(new Event(event));
  }

  /** Same, for a group of buttons where one choice is active. */
  bindButtons(name, buttons) {
    for (const [value, button] of Object.entries(buttons)) {
      button.addEventListener('click', () => this.set(name, value));
    }
    buttons[this.get(name)]?.click();
  }
}
