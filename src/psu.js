// The power supply, simulated 20 microseconds at a time: wall power in, 12 V out, and what happens
// when the plug is pulled.
//
//   wall AC -> rectifier -> PFC boost -> big capacitor (390 V) -> chopper -> transformer -> 12 V
//
// - The wall's voltage swings through zero 120 times a second, so there are moments with no power
//   coming in at all. The big "bulk" capacitor carries the load across those gaps.
// - The PFC (power factor correction) stage shapes the current it takes to follow the wall's
//   voltage, and tops the capacitor up to about 390 V.
// - Two MOSFETs chop that 390 V into a 100 kHz square wave. A transformer passes it across to
//   the low-voltage side by magnetism alone: no wire joins the two sides, which is what makes the
//   12 V safe to touch. At 60 Hz the transformer would weigh as much as a brick.
// - Pull the plug, and the capacitor alone runs the PC for about a sixtieth of a second. The PSU
//   drops its POWER GOOD signal before the 12 V sags, so the board resets the CPU while its
//   supply is still clean.

export const DT_MS = 0.02;
export const HISTORY = 600; // samples kept for the scope...
export const HISTORY_MS = 60; // ...covering this long
const SAMPLE_STEPS = Math.round(HISTORY_MS / HISTORY / DT_MS);
export const WALL_HZ = 60;
export const WALL_PEAK = 120 * Math.SQRT2; // 120 V is the average-power figure; the peaks are 170 V
export const V_BULK = 390;
export const C_BULK = 68e-6; // farads
export const V_OUT = 12;
export const TURNS = 8; // the transformer steps down 8 to 1
export const CHOP_US = 10; // one chopping cycle: 100 kHz
export const MAX_DUTY = 0.65; // the longest the chopper can stay on
export const V_WARN = 320; // POWER GOOD drops when the capacitor falls this low
const V_START = 340; // the chopper starts once the capacitor is this full...
const V_STOP = 200; // ...and gives up below this
const EFFICIENCY = 0.92;
const STANDBY_WATTS = 2;
const V_STANDBY = 60; // the little standby supply runs until the capacitor is nearly empty
const PFC_MAX_WATTS = 400;

export const bulkJoules = (v) => 0.5 * C_BULK * v * v;

// How long the capacitor can hold up a load before POWER GOOD drops, in ms.
export const holdUp = (watts, from = V_BULK) => (Math.max(0, bulkJoules(from) - bulkJoules(V_WARN)) / (watts / EFFICIENCY + STANDBY_WATTS)) * 1000;

export class Psu {
  constructor() {
    this.plugged = true;
    this.on = false; // PS_ON#: the board wants the main outputs
    this.load = 0; // watts
    this.t = 0; // ms
    this.vWall = 0;
    this.iWall = 0;
    this.vBulk = WALL_PEAK - 2; // plugged in and idle: just the wall's peaks, rectified
    this.v12 = 0;
    this.duty = 0;
    this.chopping = false;
    this.good = false; // POWER GOOD
    this.standby = true;
    this.dying = false; // the plug was pulled while running, and POWER GOOD has dropped
    this.unpluggedFor = 0; // ms
    this.blink = 0; // how long the last interruption lasted, once the power is back
    this.wattsIn = 0; // from the wall and to the PC, both averaged over a few waves
    this.wattsOut = 0;
    this.steps = 0;
    this.recorded = 0; // samples taken so far
    this.hist = {
      wall: new Float32Array(HISTORY),
      amps: new Float32Array(HISTORY),
      bulk: new Float32Array(HISTORY),
      out: new Float32Array(HISTORY),
      good: new Uint8Array(HISTORY),
    };
  }

  setPlug(plugged) {
    if (plugged === this.plugged) return;
    this.plugged = plugged;
    if (plugged) {
      this.blink = this.unpluggedFor;
      this.dying = false;
    }
    this.unpluggedFor = 0;
  }

  step() {
    this.t += DT_MS;
    if (!this.plugged) this.unpluggedFor += DT_MS;
    const seconds = DT_MS / 1000;
    const wave = Math.sin(2 * Math.PI * WALL_HZ * (this.t / 1000));
    this.vWall = this.plugged ? WALL_PEAK * wave : 0;

    // The main converter: asked for by the board, or still coasting down after a plug pull.
    const wanted = this.on || this.dying;
    if (!this.chopping && wanted && this.vBulk >= V_START) this.chopping = true;
    if (this.chopping && (!wanted || this.vBulk < V_STOP)) this.chopping = false;
    const half = this.vBulk / 2 / TURNS; // what the transformer delivers, before smoothing
    this.duty = this.chopping ? Math.min(MAX_DUTY, V_OUT / half) : 0;
    const target = half * this.duty;
    this.v12 += (target - this.v12) * (this.chopping ? 0.06 : 0.008);

    // Power taken from the capacitor. A CPU in reset draws little, but fans and drives still pull.
    const drawn = (this.load * (this.dying ? 0.6 : 1) * Math.min(1, this.v12 / V_OUT)) / EFFICIENCY;
    const out = this.chopping ? drawn : 0;
    const rest = this.standby ? STANDBY_WATTS : 0;

    // Power taken from the wall. The PFC's current follows the voltage, so its power is a
    // sine squared: nothing at the zero crossings, double the average at the peaks.
    let into = 0;
    if (this.plugged && wanted) {
      const average = Math.max(0, Math.min(PFC_MAX_WATTS, out + rest + (V_BULK - this.vBulk) * 6));
      into = average * 2 * wave * wave;
    }
    const joules = Math.max(0, bulkJoules(this.vBulk) + (into - out - rest) * seconds);
    this.vBulk = Math.sqrt((2 * joules) / C_BULK);
    // The rectifier alone tops it up to the wall's peaks, in short gulps.
    if (this.plugged && Math.abs(this.vWall) - 2 > this.vBulk) {
      into += Math.min(PFC_MAX_WATTS, (bulkJoules(Math.abs(this.vWall) - 2) - bulkJoules(this.vBulk)) / seconds);
      this.vBulk = Math.abs(this.vWall) - 2;
    }
    this.iWall = Math.abs(this.vWall) > 5 ? into / this.vWall : 0;

    this.standby = this.vBulk > V_STANDBY;
    const wasGood = this.good;
    this.good = this.on && this.v12 > V_OUT * 0.95 && this.vBulk > V_WARN;
    if (wasGood && !this.good && !this.plugged) this.dying = true;
    if (this.dying && this.v12 < 1) this.dying = false;

    this.wattsIn += (this.vWall * this.iWall - this.wattsIn) * (DT_MS / 40);
    this.wattsOut += (out * EFFICIENCY - this.wattsOut) * (DT_MS / 40);
    if (this.steps++ % SAMPLE_STEPS === 0) {
      const i = this.recorded++ % HISTORY;
      this.hist.wall[i] = this.vWall;
      this.hist.amps[i] = this.iWall;
      this.hist.bulk[i] = this.vBulk;
      this.hist.out[i] = this.v12;
      this.hist.good[i] = this.good ? 1 : 0;
    }
  }

  // Where things stand, in one word.
  get state() {
    if (this.plugged) return !this.on ? 'standby' : this.good ? 'running' : 'starting';
    if (this.good) return 'holding';
    if (this.v12 > V_OUT * 0.95) return 'warned';
    if (this.v12 > 1) return 'sagging';
    return this.standby ? 'embers' : 'dead';
  }
}

// One chopping cycle, close up: the transformer's input and output at time `us` (microseconds).
export function chopAt(us, vBulk, duty) {
  const p = (((us % CHOP_US) + CHOP_US) % CHOP_US) / CHOP_US;
  const side = p < 0.5 ? 1 : -1;
  const on = (p % 0.5) * 2 < duty;
  const primary = on ? (side * vBulk) / 2 : 0;
  return { primary, secondary: Math.abs(primary) / TURNS, side: on ? side : 0 };
}
