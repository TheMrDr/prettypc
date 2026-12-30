// The keyboard's own little computer: a microcontroller that turns the key matrix into USB
// reports. It never knows which key you pressed directly. Over and over it:
//   1. drives one row wire of the matrix (see keylayout.js),
//   2. reads all the column wires: a column that answers means a closed switch, so the key
//      where that row and column cross is down,
//   3. moves on to the next row. A full scan of all 6 rows takes 6 ticks.
// Metal contacts bounce: for a moment after a press they open and close many times. So a change
// only counts once two scans in a row agree ("debouncing"). Each accepted change becomes an
// updated report for the USB host: modifier bits (Shift, Ctrl...) plus the key code.
//
// The fingers are modeled too: a keystroke presses Shift (if needed) a couple of scans before
// the key, holds the key for three full scans, and lets go. Keystrokes are typed one after
// another. Real keyboards scan about a thousand times a second; this one scans every 6 ticks.
// The matrix has a diode at every switch, as good keyboards do, so it never sees ghost keys.

import { KEYS, MATRIX_ROWS } from './keylayout.js';
import { CODE_TO_USAGE, MODIFIER_BITS } from './usb.js';

export const DEBOUNCE_SCANS = 2;
const SCAN = MATRIX_ROWS; // ticks per full scan
const LEAD = 2 * SCAN; // Shift goes down this long before the key, and comes up this long after
const HOLD = 3 * SCAN; // how long a key is held down
const GAP = SCAN; // pause between keystrokes

const ROW_KEYS = Array.from({ length: MATRIX_ROWS }, (_, r) => KEYS.filter((k) => k.row === r));
const USAGE_TO_CODE = new Map();
for (const k of KEYS) {
  const u = CODE_TO_USAGE[k.code];
  if (u !== undefined && !USAGE_TO_CODE.has(u)) USAGE_TO_CODE.set(u, k.code);
}
// Modifier bit -> the key that makes it (the left-hand one where there are two).
const MOD_CODE = new Map();
for (const [code, bit] of Object.entries(MODIFIER_BITS)) if (!MOD_CODE.has(bit) || code.endsWith('Left')) MOD_CODE.set(bit, code);

export class KeyboardMCU {
  // send(report): hand a report ({ usage, mod }) to the USB side.
  constructor(send) {
    this.send = send;
    this.reset();
  }

  reset() {
    this.queue = []; // keystrokes waiting to be typed: { usage, mod }
    this.plan = []; // the fingers' next moves: { at, code, down } (code null = just a pause)
    this.down = new Set(); // switches physically closed right now
    this.state = new Map(KEYS.map((k) => [k.code, { on: false, n: 0 }])); // debounced state
    this.order = []; // debounced non-modifier keys, oldest first
    this.t = 0;
    this.row = -1;
    this.report = { usage: 0, mod: 0 };
  }

  type(usage, mod = 0) {
    if (this.queue.length < 16) this.queue.push({ usage, mod });
  }

  busy() {
    if (this.queue.length || this.plan.length || this.down.size) return true;
    for (const s of this.state.values()) if (s.on || s.n) return true;
    return false;
  }

  // Plan the fingers for the next keystroke.
  startKeystroke() {
    const { usage, mod } = this.queue.shift();
    const code = USAGE_TO_CODE.get(usage);
    if (!code) return;
    const mods = [...MOD_CODE].filter(([bit]) => mod & bit).map(([, c]) => c);
    const t0 = this.t;
    const keyAt = mods.length ? t0 + LEAD : t0;
    const upAt = keyAt + HOLD;
    const end = mods.length ? upAt + LEAD : upAt;
    for (const c of mods) this.plan.push({ at: t0, code: c, down: true });
    this.plan.push({ at: keyAt, code, down: true }, { at: upAt, code, down: false });
    for (const c of mods) this.plan.push({ at: end, code: c, down: false });
    this.plan.push({ at: end + GAP, code: null });
  }

  // One tick: fingers move, then one row of the matrix is scanned. Returns what happened, for
  // the wires and the close-up: { row, closed: [columns], change: { code, down } | null, report }.
  tick() {
    if (!this.plan.length && this.queue.length) this.startKeystroke();
    while (this.plan.length && this.plan[0].at <= this.t) {
      const m = this.plan.shift();
      if (m.code === null) continue;
      if (m.down) this.down.add(m.code);
      else this.down.delete(m.code);
    }
    this.plan.sort((a, b) => a.at - b.at);

    this.row = (this.row + 1) % MATRIX_ROWS;
    const closed = [];
    let change = null;
    for (const k of ROW_KEYS[this.row]) {
      const phys = this.down.has(k.code);
      if (phys) closed.push(k.col);
      const st = this.state.get(k.code);
      if (phys === st.on) {
        st.n = 0;
        continue;
      }
      if (++st.n < DEBOUNCE_SCANS) continue;
      st.on = phys;
      st.n = 0;
      change = { code: k.code, down: phys, row: k.row, col: k.col };
      if (MODIFIER_BITS[k.code] === undefined) {
        this.order = this.order.filter((c) => c !== k.code);
        if (phys) this.order.push(k.code);
      }
      let mod = 0;
      for (const [code, s] of this.state) if (s.on && MODIFIER_BITS[code] !== undefined) mod |= MODIFIER_BITS[code];
      const key = this.order[this.order.length - 1];
      this.report = { usage: key ? CODE_TO_USAGE[key] : 0, mod };
      this.send({ ...this.report });
    }
    this.t++;
    return { row: this.row, closed, change, report: this.report };
  }
}
