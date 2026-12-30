// Power: the power-on sequence and the power delivery network, as a small simulation stepped
// once per clock tick.
//
// The PSU turns wall power into 12 V. The CPU runs on about 1 V, at tens of amps, so the
// motherboard's VRM (voltage regulator module) steps 12 V down to "Vcore". It does that with
// several "phases", each a pair of MOSFET switches and a choke (inductor):
//   - the high-side MOSFET connects the choke to 12 V for a short pulse (about 1/12 of the time)
//   - then the low-side MOSFET connects it to ground and the choke's current coasts on
//   - capacitors on the output smooth the ripple and cover sudden jumps in demand
// When the CPU's load jumps (waking from sleep), current is needed faster than the VRM can react,
// so the capacitors drain a little (Vcore "droops") and then refill as the controller catches up.
// At light load the controller turns phases off to save power ("phase shedding").
//
// Numbers are in amps and volts but scaled for a toy: a real desktop CPU draws 5-200 A.

export const PHASES = 9; // phases fire one after another, one per tick
export const VCORE_TARGET = 1.0;
export const VCORE_C6 = 0.7; // in deep sleep the core is cut off and the VRM idles lower
export const PLL_MULT = 30; // the CPU's PLL: 100 MHz reference x 30 = a 3 GHz core clock

// The power-on sequence, one stage per tick, before the CPU runs. Stages with `train` are PCIe
// link training (see pcie-phy.js): DMI, the graphics card's link, and the SSD's link all train
// at once, and the CPU only starts once DMI, its road to the BIOS, is up.
export const POWER_UP = [
  { id: 'button', note: 'Power button pressed. The PSU switches on its main outputs.', detail: 'Until now only a tiny 5 V standby supply was alive, just enough to notice the button.' },
  { id: 'rails', note: '12 V flows down the PSU cables: the 8-pin cable to the CPU\'s VRM and the 24-pin cable to the board.', detail: 'The capacitor tanks start filling.' },
  { id: 'vrm', note: 'The VRM starts switching. Vcore, the CPU\'s supply, ramps from 0 up to 1 V.', detail: 'Its MOSFETs pulse the chokes with 12 V; the chokes and capacitors smooth that into a steady 1 V.' },
  { id: 'pwrok', note: 'The PSU raises POWER GOOD: every rail is up and stable.', detail: 'Starting a CPU on a sagging supply could corrupt it, so the board waits for this signal.' },
  { id: 'clock', note: 'The clock crystal starts oscillating, and the clock generator sends out a 100 MHz reference clock.', detail: 'Every chip that runs on the clock now has a heartbeat. It is far too slow for the CPU: that is the next step.' },
  { id: 'pll', note: 'The CPU\'s PLL locks: it multiplies the 100 MHz reference by 30 to make a 3 GHz core clock.', detail: 'A PLL (phase-locked loop) runs a fast oscillator, divides its output by 30, and keeps nudging the oscillator until that divided signal lines up exactly with the reference. Once they match ("lock"), the fast clock is exactly 30 times the reference. The fast clock never leaves the chip.' },
  { id: 'detect', train: 'detect', note: 'PCIe link training, Detect: every link checks that something is plugged in at the other end.', detail: 'Each transmitter nudges its lane\'s voltage and times how fast it settles. A receiver\'s termination resistors slow it down, so a slow settle means someone is there. The PCIe devices have just come out of reset (PERST#).' },
  { id: 'polling', train: 'polling', note: 'Link training, Polling: both ends send TS1 training sets at 2.5 GT/s, the speed every PCIe device understands.', detail: 'Each TS1 is 16 symbols, sent with 8b/10b encoding: every byte becomes 10 bits so there are plenty of transitions for the receiver to recover the clock from (there is no clock wire). It starts with COM, a symbol no byte can produce, to mark where each set begins. The bits are 6.4 times longer on the wire than at full speed.' },
  { id: 'pollconfig', train: 'pollconfig', note: 'Polling, continued: TS2 sets. "I can hear you, and I know you can hear me."', detail: 'Once a receiver has locked onto the incoming bits and seen enough TS1s, it switches to sending TS2s. Both ends seeing TS2 means both directions work.' },
  { id: 'config', train: 'config', note: 'Configuration: the CPU or chipset end numbers the link and its lanes, and the device echoes them back.', detail: 'The TS1s now carry link number 0 and each lane\'s number (0, 1, 2, 3), so both ends agree which lane is which and how wide the link is. The link is up at 2.5 GT/s (L0).' },
  { id: 'recovery', train: 'recovery', note: 'Recovery: both ends said they can go faster, so they switch to the top speed they share.', detail: 'The TS1s carry the speed-change bit and the list of speeds each end supports. Both go quiet for a moment and come back at the new rate: 16 GT/s for the graphics card and the SSD, 8 GT/s for DMI.' },
  { id: 'equalize', train: 'equalize', note: 'Equalization: at full speed, each end tunes the other\'s transmitter until the bits arrive clean.', detail: 'At 16 GT/s a bit is under a centimeter long on the board, and the trace smears it into its neighbors. The two ends try transmitter presets (boosting the edges of each bit) and keep the one with the fewest errors. From here on bytes travel as 130-bit blocks: a 2-bit sync header and 16 bytes (128b/130b).' },
  { id: 'l0', train: 'l0', note: 'L0: every link is up at full speed. Start of Data Stream.', detail: 'An SDS ordered set says "data blocks follow". From now on every byte is scrambled: XORed with a pseudo-random stream that the receiver runs in step, so the wire never sits at one level for long.' },
  { id: 'reset', note: 'Reset is released. The CPU wakes and reads its reset vector to find the BIOS.', detail: 'From here on it is the same fetch, decode, execute loop forever.' },
];
export const STAGE = Object.fromEntries(POWER_UP.map((s, i) => [s.id, i]));

export class PowerModel {
  constructor() {
    this.reset();
  }

  reset() {
    this.v12 = 0; // the PSU's 12 V rail
    this.vcore = 0; // CPU core voltage, held up by the capacitors
    this.iLoad = 0; // what the CPU draws
    this.iVrm = 0; // what the VRM supplies
    this.phases = 0; // phases switching (phase shedding)
    this.powerGood = false;
    this.ticks = 0;
    this.gpu = 0;
    this.ssd = 0;
    this.ram = 0;
    this.droop = 0; // how far Vcore dipped recently, for narration
  }

  // How hard the CPU is working this tick, in amps.
  static cpuAmps(ev) {
    const f = ev.flow;
    if (f && f.waking) return 20; // powering the core back up
    if (f && f.wait) return 22; // stalled, waiting for RAM: the clock runs but little switches
    if (f && f.sleep) return f.cstate === 6 ? 0.3 : 4; // C6: power gated; C1: clock gated
    if (f && f.alu) return 62;
    if (f && f.irq) return 55;
    if (ev.kind === 'internal') return 40;
    return 48; // reading or writing over a bus
  }

  step(ev) {
    this.ticks++;
    if (ev.kind === 'power') {
      // The power-on sequence: ramp the rails stage by stage.
      const s = ev.stage;
      if (s >= STAGE.rails) this.v12 = 12;
      if (s === STAGE.vrm) this.vcore = 0.55;
      if (s >= STAGE.pwrok) {
        this.vcore = VCORE_TARGET;
        this.powerGood = true;
      }
      this.iLoad = 1;
      this.iVrm = s >= STAGE.vrm ? 1 : 0;
      this.phases = s >= STAGE.vrm ? 1 : 0;
      return;
    }
    this.v12 = 12;
    this.powerGood = true;
    this.iLoad = PowerModel.cpuAmps(ev);

    // The VRM controller: supply the load, plus a correction for any droop, but it can only
    // change its output current so fast. The capacitors make up the difference. In deep sleep
    // (C6) the CPU asks for a lower voltage, and back to full when it wakes.
    const f = ev.flow;
    this.vset = f && f.sleep && f.cstate === 6 ? VCORE_C6 : VCORE_TARGET;
    const target = this.iLoad + (this.vset - this.vcore) * 500;
    this.iVrm += (target - this.iVrm) * 0.3;
    this.vcore += (this.iVrm - this.iLoad) * 0.0009;
    this.vcore = Math.min(1.08, Math.max(0.6, this.vcore));
    this.droop = Math.max(this.vset - this.vcore, this.droop * 0.9);
    this.cstate = f && f.sleep ? f.cstate || 1 : 0;

    // Phase shedding: about 9 A per phase, at least one phase always on.
    this.phases = Math.max(1, Math.min(PHASES, Math.ceil(this.iVrm / 9)));

    // The rest of the board, on the 24-pin cable.
    const r = ev.route;
    this.gpu = 12 + (r && r.link === 'pcie' ? 6 : 0);
    this.ssd = ev.dma || (r && r.dev === 'ssd') ? 6 : 0.6;
    this.ram = (r && r.link === 'ram') || ev.dma ? 4 : 1.5;
  }

  // Watts drawn from each PSU cable.
  get cpuWatts() {
    return (this.vcore * Math.max(0, this.iVrm)) / 0.9; // the VRM is about 90% efficient
  }

  get boardWatts() {
    return this.gpu + this.ssd + this.ram + 5;
  }

  // Which phase fires on a given tick: the switched-in phases take turns.
  phaseFiring(tick, phase) {
    return this.phases > 0 && phase < this.phases && tick % this.phases === phase;
  }
}
