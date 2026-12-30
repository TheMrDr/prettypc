// The memory controller: the part of the CPU that runs the DDR bus. The CPU and the SSD's DMA
// engine hand it requests ("read the byte at $8123", "write $41 at $8200"); it turns each into
// DDR commands, sends at most one command per tick, and keeps a row open in each bank for as long
// as it can (an "open page" policy), because the next access is often nearby.
//
// One access, in ticks (scaled down from real DDR; see the timing constants):
//   row hit       READ, data                                  (the CPU has its byte 1 tick later)
//   bank closed   ACTIVATE, READ, data                        (2 ticks later)
//   other row     PRECHARGE, ACTIVATE, READ, data             (3 ticks later)
// The data comes back as a burst of 4 bytes, the requested one first ("critical word first"),
// two per tick: one on the rising edge of the memory clock and one on the falling edge. That is
// the "double data rate". The CPU uses the byte it asked for; with the cache on, the whole burst
// fills a cache line. A write sends its byte in the first beat and masks the other three.
//
// Writes are posted: the CPU hands the write over and carries on (a write queue holds up to 4),
// while a read has to wait for its data. Requests are served in order, so a read always sees the
// writes queued before it.
//
// Refresh: every REFRESH_EVERY ticks one refresh comes due. Between requests the controller
// closes every bank (PRECHARGE ALL) and sends REFRESH; it may put refreshes off while busy, but
// DDR allows at most 8 to be owed, so once they pile up it refreshes before the next request.
//
// Real DDR4 at 3 GHz: about 14 ns per step, 40-odd CPU cycles each, so a read that misses the
// cache takes around 100 cycles. Here each step is one tick, so the toy stays usable; the order
// of events, and which accesses are fast or slow, are the real ones.

import { DRAM_COLS, BANKS, bankOf, MAX_POSTPONE } from './dram.js';

export const T_RP = 1; // PRECHARGE to ACTIVATE
export const T_RCD = 1; // ACTIVATE to READ or WRITE
export const CL = 1; // READ to its first data (CAS latency)
export const CWL = 1; // WRITE to its data
export const T_RFC = 2; // a REFRESH keeps the chips busy this long
export const BURST = 4; // bytes per burst, two per tick
export const WRITE_QUEUE = 4;

// Where a RAM offset (0-1023) lives in the chips.
export function locate(offset) {
  const row = offset >> 5;
  return { row, bank: bankOf(row), col: offset & (DRAM_COLS - 1) };
}

export class MemoryController {
  constructor(dram) {
    this.dram = dram;
    this.reset();
  }

  reset() {
    this.queue = []; // requests waiting, oldest first
    this.steps = new Map(); // cycle -> [things to do on the bus that tick]
    this.busyUntil = -1; // the next access may start on this tick
    this.touch = null; // what happened on the DDR bus this tick (for the views and the receipt)
    this.commands = 0;
    this.hits = 0;
    this.misses = 0;
    this.conflicts = 0;
    this.cycle = 0;
  }

  // Nothing queued or in flight.
  idle() {
    return !this.queue.length && this.cycle >= this.busyUntil && !this.steps.size;
  }

  writesQueued() {
    return this.queue.filter((r) => r.kind === 'write').length;
  }

  // The newest value waiting to be written at a RAM offset, or undefined. Writes are posted, so
  // for a few ticks RAM itself still holds the old value; anything that peeks at RAM from
  // outside the CPU has to look here first to see what the CPU sees.
  pendingWrite(offset) {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const r = this.queue[i];
      if (r.kind === 'write' && r.offset === offset) return r.value;
    }
    return undefined;
  }

  // Start of a tick: run whatever was scheduled for it, then start the next access if the bus
  // is free.
  tick(cycle) {
    this.cycle = cycle;
    this.touch = null;
    const now = this.steps.get(cycle);
    if (now) {
      this.steps.delete(cycle);
      for (const fn of now) fn();
    }
    this.next();
  }

  // A new request: { kind: 'read' | 'write', offset, value, who: 'cpu' | 'dma' }. A read gets
  // .ready, .data, and .burst (the 4 bytes) on the tick its data arrives; a write gets .ready
  // when its data is in the chips. If the bus is free, its first command goes out this tick.
  submit(req) {
    req.ready = false;
    this.queue.push(req);
    this.next();
    return req;
  }

  // What happened on the bus this tick, created on first use. Several things can share a tick:
  // the last data beats of one access and the first command of the next.
  note() {
    if (!this.touch) this.touch = { cmd: null, beats: null };
    return this.touch;
  }

  at(cycle, fn) {
    if (cycle === this.cycle) {
      fn();
      return;
    }
    if (!this.steps.has(cycle)) this.steps.set(cycle, []);
    this.steps.get(cycle).push(fn);
  }

  command(cmd, fields) {
    this.commands++;
    Object.assign(this.note(), { cmd, ...fields });
  }

  // Pick what to do next. Refresh goes first when it is overdue, or when there is nothing else.
  next() {
    if (this.cycle < this.busyUntil) return;
    const d = this.dram;
    const owed = d.refreshOn && d.pending > 0 && (d.pending >= MAX_POSTPONE - 1 || !this.queue.length);
    if (owed) this.startRefresh();
    else if (this.queue.length) this.startAccess(this.queue.shift());
  }

  startRefresh() {
    const d = this.dram;
    let t = this.cycle;
    if (d.anyOpen()) {
      this.at(t, () => {
        const prevRows = [...d.openRows];
        for (let b = 0; b < BANKS; b++) d.precharge(b);
        this.command('PREA', { who: 'refresh', op: 'refresh', prevRows });
      });
      t += T_RP;
    }
    this.at(t, () => {
      const r = d.refresh(this.cycle);
      this.command('REF', { who: 'refresh', op: 'refresh', rows: r.rows, lost: r.lost });
    });
    this.busyUntil = t + T_RFC;
  }

  startAccess(req) {
    const d = this.dram;
    const { row, bank, col } = locate(req.offset);
    const open = d.openRows[bank];
    const hit = open === row;
    if (hit) this.hits++;
    else if (open < 0) this.misses++;
    else this.conflicts++;
    const base = { who: req.who, op: req.kind, bank, row, col, offset: req.offset, hit };
    let t = this.cycle;
    if (open >= 0 && !hit) {
      this.at(t, () => this.command('PRE', { ...base, prev: d.precharge(bank) }));
      t += T_RP;
    }
    if (!hit) {
      this.at(t, () => this.command('ACT', { ...base, lost: d.activate(row, this.cycle) }));
      t += T_RCD;
    }
    const dataAt = t + (req.kind === 'read' ? CL : CWL);
    // The burst: 4 bytes, the requested one first, wrapping inside its aligned group of 4.
    const order = [0, 1, 2, 3].map((i) => (req.offset & ~3) | ((req.offset + i) & 3));
    if (req.kind === 'read') {
      this.at(t, () => this.command('RD', base));
      this.at(dataAt, () => {
        // The chips drive the burst onto DQ; the controller checks each byte (ECC) as it lands.
        const notes = order.map((o) => {
          const n = {};
          d.touch = n;
          n.value = d.load(o);
          d.touch = null;
          return n;
        });
        req.burst = order.map((o, i) => ({ offset: o, value: notes[i].value }));
        req.data = notes[0].value;
        req.ready = true;
        const n = this.note();
        n.beats = { dir: 'read', who: req.who, index: 0, bytes: [notes[0].value, notes[1].value], checks: [notes[0].check, notes[1].check], ...base };
        // Every byte of the burst is checked, not just the one the CPU asked for.
        const bad = notes.findIndex((x) => x.ecc);
        if (bad >= 0) n.ecc = { ...notes[bad].ecc, offset: order[bad] };
        if (notes[0].silent) n.silent = true;
      });
      this.at(dataAt + 1, () => {
        const b = req.burst;
        this.note().beats = { dir: 'read', who: req.who, index: 1, bytes: [b[2].value, b[3].value], checks: [null, null], ...base };
      });
    } else {
      this.at(t, () => this.command('WR', base));
      this.at(dataAt, () => {
        const n = this.note();
        const old = d.ram[req.offset];
        const note = {};
        d.touch = note;
        d.store(req.offset, req.value);
        d.touch = null;
        n.beats = { dir: 'write', who: req.who, index: 0, bytes: [req.value, null], masked: [false, true], checks: [note.check, null], old, ...base };
        req.ready = true;
      });
      this.at(dataAt + 1, () => {
        this.note().beats = { dir: 'write', who: req.who, index: 1, bytes: [null, null], masked: [true, true], checks: [null, null], ...base };
      });
    }
    // The command wires are free again on the burst's last tick, and anything sent then has its
    // data after this burst.
    this.busyUntil = dataAt + 1;
  }
}
