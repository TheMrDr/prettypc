// One VRM phase up close: a synchronous buck converter, simulated one nanosecond at a time.
//
// power.js treats each phase as firing once per clock tick, which is plenty for the board view.
// This is the analog story behind one of those pulses, and it runs on its own, much slower clock:
// a real phase switches about 500,000 times a second, so one cycle takes 2,000 ns, which is
// thousands of ticks of a 3 GHz CPU.
//
// The cycle:
//   1. The high-side MOSFET turns on. The switch node jumps to 12 V, and the choke's current ramps
//      up. It is on for only about 1/12 of the cycle, because 1 V is about 1/12 of 12 V.
//   2. The high side turns off. For about 20 ns neither MOSFET is on (dead time): if both ever
//      were, 12 V would be shorted straight to ground. The choke's current cannot stop, so it
//      flows through the low-side MOSFET's built-in body diode, dropping 0.7 V.
//   3. The low-side MOSFET turns on and carries the current with almost no loss while it ramps
//      down. Then dead time again, and the next cycle.
// At light load the ramp would reach zero and reverse, pulling charge back out of the capacitors,
// so the controller switches the low side off right there (diode emulation) and waits.
//
// A MOSFET's gate is a tiny capacitor. The driver takes time to charge it: up to the threshold,
// where the channel forms; across a flat stretch (the Miller plateau) while the voltage across
// the MOSFET swings; then on to full drive. During the swing it carries current with voltage
// still across it, and that is where switching heat comes from.

export const V_IN = 12;
export const CYCLE_NS = 2000; // 500 kHz
export const L_HENRY = 0.22e-6; // the choke
export const C_FARAD = 500e-6; // output capacitance per phase
const R_HIGH = 0.006; // ohms, high-side MOSFET fully on
const R_LOW = 0.0018; // the low side is on most of the time, so it is the bigger, lower-loss one
export const V_DIODE = 0.7; // body diode drop
export const DEAD_NS = 20;
const RISE_NS = 24; // to charge a gate fully
const FALL_NS = 16;
export const V_DRIVE = 5; // the gate driver's voltage
export const V_THRESHOLD = 1.6; // the channel starts to form
const V_PLATEAU = 2.4;
const Q_ON = 0.3; // share of the gate's charge at which the channel conducts
const Q_FULL = 0.7; // ... and at which the MOSFET is fully on
export const RING = 4096; // ns of history kept for the close-up

// Gate voltage for how much of its charge it holds (0..1).
export function gateVolts(q) {
  if (q < Q_ON) return (q / Q_ON) * V_PLATEAU;
  if (q < Q_FULL) return V_PLATEAU;
  return V_PLATEAU + ((q - Q_FULL) / (1 - Q_FULL)) * (V_DRIVE - V_PLATEAU);
}

// How far on the MOSFET is for that charge: 0 = blocking, 1 = fully on.
export const conduction = (q) => Math.min(1, Math.max(0, (q - Q_ON) / (Q_FULL - Q_ON)));

export class BuckPhase {
  constructor() {
    const a = () => new Float32Array(CYCLE_NS);
    this.cur = { vsw: a(), i: a(), v: a(), gh: a(), gl: a() }; // this cycle so far
    this.prev = { vsw: a(), i: a(), v: a(), gh: a(), gl: a() }; // the last full cycle
    const r = () => new Float32Array(RING);
    this.ring = { gh: r(), gl: r(), vsw: r(), i: r(), dead: new Uint8Array(RING) };
    this.reset();
  }

  reset() {
    this.ns = 0; // since power-on
    this.t = 0; // inside the cycle
    this.qh = 0; // gate charge, high side and low side
    this.ql = 0;
    this.i = 0; // choke current, amps
    this.v = 0; // output voltage
    this.vsw = 0; // the switch node, between the MOSFETs and the choke
    this.wantHigh = false;
    this.wantLow = false;
    this.lowDone = false; // current reached zero this cycle: low side stays off
    this.iPeak = 0; // the choke current at which the high side turns off this cycle
    this.highDone = false;
    this.onFor = 0;
    this.bothOffFor = 99;
    this.vref = 1;
    this.load = 0; // amps this phase has to supply
    this.stats = null; // about the last full cycle
    this.sums = this.zero();
    this.cycles = 0;
    this.deadNow = false;
    for (const set of [this.cur, this.prev, this.ring]) for (const k in set) set[k].fill(0);
  }

  zero() {
    return { i: 0, v: 0, high: 0, low: 0, diode: 0, in: 0, out: 0, onNs: 0, dead: 0, min: Infinity, max: -Infinity };
  }

  // What the CPU wants from this phase right now.
  set(vref, load) {
    // Changing the target slides the output with it: that takes hundreds of cycles for real, and
    // power.js already plays it out on the board's own time scale.
    if (Math.abs(vref - this.vref) > 0.002 || !this.v) this.v += vref - (this.v ? this.vref : 0);
    this.vref = vref;
    this.load = Math.max(0, load);
  }

  // The controller's decision at the start of a cycle: how high to let the choke's current climb
  // before the high side turns off (peak-current control). It asks for what the CPU draws, plus a
  // little more if the output has sagged, and moves the peak by however far the last cycle missed.
  // The on-time that falls out of this is VOUT / VIN of the cycle, plus a bit for the losses.
  plan() {
    const want = this.load + (this.vref - this.v) * 60;
    if (!this.stats) this.iPeak = this.load + (this.vref * CYCLE_NS * 1e-9) / L_HENRY / 2;
    else this.iPeak = Math.max(0.5, this.iPeak + 0.5 * (want - this.stats.iAvg));
  }

  // Advance one nanosecond.
  step() {
    if (this.t === 0) {
      this.plan();
      this.lowDone = false;
      this.wantLow = false;
      this.wantHigh = false;
    }
    // Break before make: each MOSFET's driver waits until the other's gate is empty, then waits
    // out the dead time.
    const offH = this.qh <= 0;
    const offL = this.ql <= 0;
    this.bothOffFor = offH && offL ? this.bothOffFor + 1 : 0;
    const clear = this.bothOffFor >= DEAD_NS;
    if (!this.wantHigh && !this.highDone && clear && !this.wantLow) {
      this.wantHigh = true;
      this.onFor = 0;
    } else if (this.wantHigh) {
      this.onFor++;
      if ((this.qh >= 1 && this.i >= this.iPeak) || this.onFor > CYCLE_NS * 0.4) {
        this.wantHigh = false;
        this.highDone = true;
      }
    } else if (this.highDone && !this.wantLow && !this.lowDone && clear) this.wantLow = true;
    if (this.wantLow && this.i <= 0) {
      this.wantLow = false;
      this.lowDone = true;
    }
    this.qh = Math.min(1, Math.max(0, this.qh + (this.wantHigh ? 1 / RISE_NS : -1 / FALL_NS)));
    this.ql = Math.min(1, Math.max(0, this.ql + (this.wantLow ? 1 / RISE_NS : -1 / FALL_NS)));

    // The switch node: whoever conducts decides its voltage.
    const h = conduction(this.qh);
    const l = conduction(this.ql);
    const idle = this.i > 0 ? -V_DIODE : this.v; // body diode, or floating at the output voltage
    const highConducts = this.qh > Q_ON;
    if (highConducts) this.vsw = idle + (V_IN - this.i * R_HIGH - idle) * h;
    else if (l > 0) this.vsw = -V_DIODE + (V_DIODE - this.i * R_LOW) * l;
    else this.vsw = idle;
    const diode = !highConducts && l < 1 && this.i > 0;

    // The choke: voltage across it changes its current. The capacitors take the difference
    // between what the choke brings and what the CPU draws.
    const i0 = this.i;
    this.i = Math.max(0, i0 + ((this.vsw - this.v) / L_HENRY) * 1e-9);
    const i = (i0 + this.i) / 2;
    this.v += ((i - this.load) / C_FARAD) * 1e-9;

    // Where the energy goes this nanosecond, in watts.
    this.pHigh = highConducts ? (V_IN - this.vsw) * i : 0;
    this.pLow = highConducts ? 0 : Math.max(0, -this.vsw) * i;
    this.deadNow = !highConducts && l <= 0 && this.i > 0;
    this.diodeNow = diode;
    const s = this.sums;
    s.i += i;
    s.v += this.v;
    s.high += this.pHigh;
    if (diode) s.diode += this.pLow;
    else s.low += this.pLow;
    s.in += highConducts ? V_IN * i : 0;
    s.out += this.v * i;
    if (h > 0.5) s.onNs++;
    if (this.deadNow) s.dead++;
    s.min = Math.min(s.min, this.i);
    s.max = Math.max(s.max, this.i);

    const c = this.cur;
    c.vsw[this.t] = this.vsw;
    c.i[this.t] = this.i;
    c.v[this.t] = this.v;
    c.gh[this.t] = gateVolts(this.qh);
    c.gl[this.t] = gateVolts(this.ql);
    const at = this.ns % RING;
    this.ring.gh[at] = c.gh[this.t];
    this.ring.gl[at] = c.gl[this.t];
    this.ring.vsw[at] = this.vsw;
    this.ring.i[at] = this.i;
    this.ring.dead[at] = this.deadNow ? 1 : 0;

    this.ns++;
    this.t++;
    if (this.t === CYCLE_NS) this.endCycle();
  }

  endCycle() {
    const s = this.sums;
    const n = CYCLE_NS;
    const lost = (s.high + s.low + s.diode) / n;
    this.stats = {
      iAvg: s.i / n,
      vAvg: s.v / n,
      iMin: s.min,
      iMax: s.max,
      onNs: s.onNs,
      duty: s.onNs / n,
      deadNs: s.dead,
      lossHigh: s.high / n,
      lossLow: s.low / n,
      lossDiode: s.diode / n,
      lost,
      watts: s.out / n,
      wattsIn: s.in / n,
      efficiency: s.in ? s.out / s.in : 0,
    };
    this.sums = this.zero();
    [this.cur, this.prev] = [this.prev, this.cur];
    this.t = 0;
    this.highDone = false;
    this.cycles++;
  }

  // What the MOSFETs are doing, in one word.
  get state() {
    if (this.qh > Q_ON) return conduction(this.qh) < 1 ? 'edge' : 'high';
    if (this.i <= 0) return 'idle';
    return conduction(this.ql) >= 1 ? 'low' : 'dead';
  }

  // All the phases together: the same current shape, each shifted by an equal part of the cycle.
  // Returns amps at time t of the last full cycle, for `n` phases.
  together(t, n) {
    let sum = 0;
    for (let p = 0; p < n; p++) sum += this.prev.i[Math.floor(t + (p * CYCLE_NS) / n) % CYCLE_NS];
    return sum;
  }
}
