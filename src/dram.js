// The RAM chips are DRAM: every bit is a tiny capacitor, and a charged capacitor is a 1.
// Capacitors leak, so each one slowly loses its charge. The memory controller (in the CPU) keeps
// the data alive by refreshing: every so often it tells the chips to read a row and write it
// straight back at full strength. If nobody refreshes a row for too long, cells that have leaked
// below the halfway mark are read as 0 the next time the row opens, and the data is gone.
//
// Each of the 8 chips holds one bit of every byte (bit 0 on chip 0, and so on). Inside a chip the
// 1024 bits sit in 4 banks, each a grid of 8 rows by 32 columns with its own sense amps.
// Address bits 8-9 pick the bank, bits 5-7 the row inside it, and bits 0-4 the column, so one
// row holds the same bit of 32 neighboring bytes. Rows are numbered 0-31 across the chip
// (bank * 8 + row in the bank).
//
// Opening a row (ACTIVATE) is destructive: the cells dump their charge onto the bit lines, the
// bank's sense amps decide 1 or 0 for every column at once, and write the whole row back. The
// row then stays open in that bank's sense amps until a PRECHARGE closes it, so each bank can
// hold a different open row. That is why reading a row also refreshes it. The memory
// controller (memctl.js) decides which commands to send, and when.
//
// ECC (off by default, like most home PCs): a ninth chip on the stick stores 5 check bits for
// every byte (see ecc.js). The memory controller writes them along with each byte and checks
// them on every read: one flipped bit (a cosmic ray, a weak cell) is fixed on the fly and the
// good byte written back; two flipped bits are caught but cannot be fixed, so the machine stops
// rather than run on bad data (a "machine check"). Without ECC a flipped bit is simply believed.
//
// Scaled down from real DDR: a real chip has tens of thousands of rows and the controller
// refreshes all of them every 64 ms (8192 refresh commands, about one every 7.8 microseconds).
// Here each REFRESH command refreshes one row in every bank (as real ones do), one command every
// 32 ticks, so every row is refreshed every 256 ticks. The cells hold their charge for about a
// thousand ticks, which leaves room for the controller to put refreshes off while it is busy.

export const DRAM_ROWS = 32;
export const DRAM_COLS = 32;
export const BANKS = 4;
export const ROWS_PER_BANK = DRAM_ROWS / BANKS; // 8
export const bankOf = (row) => row >> 3;
export const REFRESH_EVERY = 32; // ticks between refresh commands (each covers 4 rows)
export const RETENTION = 1600; // ticks for an average cell's charge to fall to 37% (1/e)
export const MAX_POSTPONE = 8; // DDR lets the controller fall at most 8 refreshes behind
import { eccEncode, eccDecode, CHECK_BITS } from './ecc.js';

export const SENSE_LEVEL = 0.5; // below this, the sense amp reads a 0

// Every cell leaks at its own rate (manufacturing is never perfect), from 0.7x to 1.3x average.
function leakFactor(i) {
  const s = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return 0.7 + 0.6 * (s - Math.floor(s));
}

// The age at which the weakest cell drops below the sense level. Rows younger than this are safe.
const SAFE_AGE = RETENTION * 0.7 * Math.log(1 / SENSE_LEVEL);

export class Dram {
  constructor(ram) {
    this.ram = ram;
    this.factor = new Float32Array(DRAM_ROWS * DRAM_COLS * 8);
    for (let i = 0; i < this.factor.length; i++) this.factor[i] = leakFactor(i);
    // The ECC chip's capacitors: 5 check bits per byte, leaking like any others.
    this.check = new Uint8Array(ram.length);
    this.cfactor = new Float32Array(ram.length * CHECK_BITS);
    for (let i = 0; i < this.cfactor.length; i++) this.cfactor[i] = leakFactor(i + 99991);
    this.ecc = false; // a BIOS setting: it survives a reboot
    // Bytes a cosmic ray flipped that nobody has rewritten since: offset -> which of its 13 bits.
    this.hits = new Map();
    this.reset(0);
  }

  // Power-on. The BIOS sets up the memory controller, which turns refresh (back) on.
  reset(now) {
    this.refreshOn = true;
    this.restored = new Float64Array(DRAM_ROWS).fill(now); // when each row was last written back
    this.openRows = new Int8Array(BANKS).fill(-1); // the row sitting in each bank's sense amps
    this.refreshRow = 0; // the chip's own refresh counter: a row number inside every bank
    this.pending = 0; // refreshes due but not done yet
    this.maxPending = 0;
    this.refreshes = 0;
    this.lost = 0; // bits lost to leakage since power-on
    this.corrected = 0; // bad bits ECC fixed since power-on
    this.uncorrectable = 0;
    this.hits.clear();
    this.lastCheck = null; // the last byte ECC checked, for the ECC panel (ecc-view.js)
    this.lastFault = null; // the last one that came out wrong
    this.checks = 0;
    this.touch = null; // what happened to the RAM this tick
    if (this.ecc) this.initEcc();
  }

  // Turn ECC on: like a BIOS does at power-on, write correct check bits for every byte first.
  // (Check bits for whatever is in RAM, junk included, so the first reads do not all fail.)
  initEcc() {
    for (let i = 0; i < this.ram.length; i++) this.check[i] = eccEncode(this.ram[i]);
  }

  setEcc(on) {
    this.ecc = on;
    if (on) this.initEcc();
  }

  // The memory controller writes a byte. With ECC on, its 5 check bits go to the ECC chip on the
  // same command (over the CB wires).
  store(offset, value) {
    this.ram[offset] = value;
    this.hits.delete(offset);
    if (!this.ecc) return;
    this.check[offset] = eccEncode(value);
    if (this.touch) this.touch.check = this.check[offset];
  }

  // The memory controller reads a byte (after access() opened its row). With ECC on it checks the
  // byte against its check bits: a single bad bit is fixed and the good byte written back.
  load(offset) {
    const v = this.ram[offset];
    if (!this.ecc) {
      if (this.hits.get(offset) & 0xff && this.touch) this.touch.silent = true; // a flipped bit, believed
      return v;
    }
    if (this.touch) this.touch.check = this.check[offset];
    const r = eccDecode(v, this.check[offset]);
    this.lastCheck = { offset, was: v, check: this.check[offset], result: r, n: ++this.checks };
    if (r.status === 'ok') return v;
    this.lastFault = this.lastCheck;
    if (this.touch) this.touch.ecc = { ...r, was: v };
    if (r.status === 'uncorrectable') {
      this.uncorrectable++;
      return v;
    }
    this.corrected++;
    this.ram[offset] = r.data;
    this.check[offset] = eccEncode(r.data);
    this.hits.delete(offset);
    return r.data;
  }

  // A cosmic ray (or an alpha particle from the chip's own packaging) knocks the charge out of
  // one cell, or into it. bit 0-7 is a data chip, 8-12 a cell in the ECC chip.
  zap(offset, bit) {
    if (bit < 8) this.ram[offset] ^= 1 << bit;
    else this.check[offset] ^= 1 << (bit - 8);
    const mask = (this.hits.get(offset) || 0) ^ (1 << bit);
    if (mask) this.hits.set(offset, mask);
    else this.hits.delete(offset); // the same bit twice: back where it started
  }

  // How full one cell's capacitor is, 0..1. A 0 bit is an empty capacitor.
  charge(row, col, bit, now) {
    const i = row * DRAM_COLS + col;
    if (!((this.ram[i] >> bit) & 1)) return 0;
    return Math.exp(-(now - this.restored[row]) / (RETENTION * this.factor[i * 8 + bit]));
  }

  // The same for one of the ECC chip's cells (check bit 0-4). With ECC off nothing is stored there.
  checkCharge(row, col, bit, now) {
    const i = row * DRAM_COLS + col;
    if (!this.ecc || !((this.check[i] >> bit) & 1)) return 0;
    return Math.exp(-(now - this.restored[row]) / (RETENTION * this.cfactor[i * CHECK_BITS + bit]));
  }

  // Open a row: the sense amps read every cell and write it back at full charge. Cells that leaked
  // below the sense level come back as 0. Returns how many bits were lost.
  sense(row, now) {
    const age = now - this.restored[row];
    let lost = 0;
    if (age > SAFE_AGE) {
      for (let col = 0; col < DRAM_COLS; col++) {
        const i = row * DRAM_COLS + col;
        for (let bit = 0; bit < 8; bit++) {
          if ((this.ram[i] >> bit) & 1 && Math.exp(-age / (RETENTION * this.factor[i * 8 + bit])) < SENSE_LEVEL) {
            this.ram[i] &= ~(1 << bit);
            lost++;
          }
        }
        if (!this.ecc) continue;
        for (let bit = 0; bit < CHECK_BITS; bit++) {
          if ((this.check[i] >> bit) & 1 && Math.exp(-age / (RETENTION * this.cfactor[i * CHECK_BITS + bit])) < SENSE_LEVEL) {
            this.check[i] &= ~(1 << bit);
            lost++;
          }
        }
      }
    }
    this.restored[row] = now;
    this.lost += lost;
    return lost;
  }

  // ACTIVATE: open `row` in its bank. The cells dump into the sense amps, which latch the row and
  // write it back full (bits that had leaked too far come back as 0). Returns how many were lost.
  activate(row, now) {
    const lost = this.sense(row, now);
    this.openRows[bankOf(row)] = row;
    return lost;
  }

  // PRECHARGE: close a bank's open row (or every bank's). Returns the row that was open.
  precharge(bank) {
    const prev = this.openRows[bank];
    this.openRows[bank] = -1;
    return prev;
  }

  anyOpen() {
    return this.openRows.some((r) => r >= 0);
  }

  // Called once per tick: a refresh command comes due every REFRESH_EVERY ticks.
  due(now) {
    if (this.refreshOn && now % REFRESH_EVERY === 0) this.pending++;
    this.maxPending = Math.max(this.maxPending, this.pending);
  }

  // REFRESH: every bank refreshes the row its counter points at (all banks must be closed).
  // Returns the rows refreshed and how many bits had leaked away.
  refresh(now) {
    const r = this.refreshRow;
    this.refreshRow = (r + 1) % ROWS_PER_BANK;
    this.pending = Math.max(0, this.pending - 1);
    this.refreshes++;
    const rows = [];
    let lost = 0;
    for (let b = 0; b < BANKS; b++) {
      rows.push(b * ROWS_PER_BANK + r);
      lost += this.sense(b * ROWS_PER_BANK + r, now);
    }
    return { rows, lost };
  }
}
