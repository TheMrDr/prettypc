// One wire, simulated as the transmission line it really is.
//
// A change in voltage does not appear along a whole wire at once. It travels, at about half the
// speed of light on a circuit board (15 cm every nanosecond), however fast the clock ticks. So the
// wire is two rows of cells here: one wave moving right, one moving left. Every step each wave
// moves one cell, and the voltage at any spot is the two added together.
//
// The left-moving wave is the echo. If the far end of the wire has a resistor that matches the
// wire, it soaks up whatever arrives and there is no echo. With nothing there, all of it bounces
// back, and most of that bounces again off the sender.

export const CM_PER_NS = 15;
export const DX = 0.05; // cm per cell
export const DT = DX / CM_PER_NS; // ns per step

const WIRE_OHMS = 50;
const SENDER_OHMS = 10; // a strong driver
const SENDER_BOUNCE = (SENDER_OHMS - WIRE_OHMS) / (SENDER_OHMS + WIRE_OHMS); // -0.67: flips the echo

// Bits on the wire at once: how long the wire is, over how long one bit is.
export const bitCm = (ghz) => CM_PER_NS / ghz;
export const bitsOnWire = (cm, ghz) => cm / bitCm(ghz);

export class Wire {
  constructor({ cm = 20, ghz = 4, resistor = true } = {}) {
    this.ghz = ghz;
    this.resistor = resistor;
    this.setLength(cm);
  }

  // Changing the length means a different wire, so start it empty.
  setLength(cm) {
    this.cm = cm;
    this.cells = Math.round(cm / DX);
    this.right = new Float32Array(this.cells);
    this.left = new Float32Array(this.cells);
    this.t = 0; // ns
    this.nextBit = 0;
    this.tick = 0; // the clock tick the sender is on
    this.drive = 0;
    this.out = 0;
    this.vEnd = 0;
    this.sent = []; // bits still on the wire, oldest first: { tick, value, t0, dur }
    this.reads = []; // the receiver's last bits: { tick, value, got }
    this.random = 0x5a3c;
  }

  get delay() {
    return this.cells * DT; // ns to cross
  }

  // The bit arriving at the receiver now, if any.
  get arriving() {
    const t = this.t - this.delay;
    return this.sent.find((b) => b.t0 <= t && t < b.t0 + b.dur);
  }

  step() {
    if (this.t >= this.nextBit) {
      // A pseudo-random bit, from a 16-bit shift register.
      const r = this.random;
      const b = (r ^ (r >> 2) ^ (r >> 3) ^ (r >> 5)) & 1;
      this.random = (r >> 1) | (b << 15);
      const dur = 1 / this.ghz;
      this.tick++;
      this.sent.push({ tick: this.tick, value: b, t0: this.nextBit, dur, read: false });
      this.nextBit += dur;
      this.drive = b ? 1 : -1;
    }
    this.out += (this.drive - this.out) * 0.5; // edges take a moment to rise

    const end = this.right[this.cells - 1];
    const back = this.left[0];
    this.right.copyWithin(1, 0);
    this.left.copyWithin(0, 1);
    this.right[0] = this.out + back * SENDER_BOUNCE;
    this.left[this.cells - 1] = this.resistor ? 0 : end;
    this.vEnd = end + (this.resistor ? 0 : end);
    this.t += DT;

    // The receiver looks once per bit, a little past its middle.
    for (const b of this.sent) {
      if (!b.read && this.t >= b.t0 + this.delay + b.dur * 0.6 + DT) {
        b.read = true;
        this.reads.push({ tick: b.tick, value: b.value, got: this.vEnd > 0 ? 1 : 0 });
        if (this.reads.length > 40) this.reads.shift();
      }
    }
    // Forget a bit once it, and its first echo, are gone.
    while (this.sent.length && this.t > this.sent[0].t0 + this.sent[0].dur + this.delay * 2) this.sent.shift();
  }

  // Run until the wire is full and any echoes have built up.
  fill() {
    const steps = Math.ceil((this.delay * 6 + 3 / this.ghz) / DT);
    for (let i = 0; i < steps; i++) this.step();
  }
}

// Requests and answers sharing a pair of wires, one each way. Each request carries a ticket
// number; the device takes longer over some than others, so the answers come back out of order.
// All times are in units of one trip along the wire.
const WORK = [2.6, 0.4, 1.3, 0.3, 1.9, 0.5];
export const TICKET_LENGTH = 0.16; // how much of the wire one packet covers
export function ticketPlan(first = 38) {
  const list = WORK.map((work, i) => ({ id: first + i, sent: i * 0.45, ready: i * 0.45 + 1 + TICKET_LENGTH + work, reply: 0 }));
  let free = 0;
  for (const p of [...list].sort((a, b) => a.ready - b.ready)) {
    p.reply = Math.max(p.ready, free);
    free = p.reply + TICKET_LENGTH + 0.06;
  }
  return { list, length: free + 1.6 };
}
