// The SSD controller's flash translation layer (FTL): the bookkeeping that hides flash's awkward
// rules behind a simple interface: numbered logical blocks (LBAs) that can be read and written.
// The SSD knows nothing about files; the operating system's file system decides which blocks
// belong to which file (see the directory in programs.js).
//
// Flash rules: a page (here 32 bytes, one logical block) can only be programmed once after an
// erase, and erasing works only on a whole erase block (here 4 pages) and is slow. So the
// controller never overwrites in place. To change a logical block it writes the new version to
// a fresh (erased) page somewhere else, points its map there, and marks the old copy stale. When
// fresh pages run low it collects garbage: it picks the erase block with the most stale pages,
// copies that block's still-valid pages out, and erases it. New erase blocks are opened in order
// of least wear (fewest erases), so none wears out early ("wear leveling").
//
// Over-provisioning: the flash has 64 pages but the SSD only offers 52 logical blocks. The other
// 12 are never visible to the computer: they keep garbage collection from running out of room.
// Real SSDs do the same, with 16 KB pages, erase blocks of hundreds of pages, and 7-28% spare.
//
// ECC: every page has a spare area beside it (real NAND has one too) where the controller keeps
// check bits for the page's data (see ecc.js). Flash cells do fail: charge leaks out over the
// years, and reading or programming a neighbor nudges a cell ("disturb"). So every read is
// checked, and one bad bit per byte is fixed on the way out. Here each byte gets its own 5 check
// bits; real SSDs use far stronger codes (LDPC) that fix dozens of bad bits per kilobyte. Data
// moved by garbage collection is corrected and re-encoded, so moving a page also heals it.
//
// A logical block that was never written is "deallocated": it has no page, and reads as zeros.

import { eccEncode, eccDecode } from './ecc.js';

export const PAGE_BYTES = 32;
export const PAGES_PER_BLOCK = 4;
export const BLOCKS = 16;
export const PAGES = BLOCKS * PAGES_PER_BLOCK;
export const LBAS = 52; // logical blocks the SSD offers (1.6 KB); the rest is spare

const WEAR_GAP = 4; // erases between the most- and least-worn blocks before cold data is moved
const RESERVE = PAGES_PER_BLOCK; // fresh pages always kept back for garbage collection

export class Ftl {
  // Factory state. image[lba] is a block's 32 bytes, or null if it was never written. The written
  // blocks go into pages in order from erase block 0.
  format(image) {
    this.flash = new Uint8Array(PAGES * PAGE_BYTES).fill(0xff);
    this.spare = new Uint8Array(PAGES * PAGE_BYTES).fill(0x1f); // ECC check bits; erased = all 1s
    this.corrected = 0; // bad bits fixed on the way out
    this.uncorrectable = 0;
    // 'free' (erased), 'pending' (allocated, being written), 'valid', or 'stale'
    this.state = new Array(PAGES).fill('free');
    this.owner = new Array(PAGES).fill(-1); // the LBA a valid or stale page holds
    this.erases = new Array(BLOCKS).fill(0);
    this.map = new Int16Array(LBAS).fill(-1); // map[lba] = physical page, or -1
    this.openBlock = -1;
    this.nextPage = 0;
    this.pending = null;
    let p = 0;
    image.forEach((bytes, lba) => {
      if (!bytes) return;
      for (let i = 0; i < PAGE_BYTES; i++) this.program(p * PAGE_BYTES + i, bytes[i] ?? 0);
      this.state[p] = 'valid';
      this.owner[p] = lba;
      this.map[lba] = p;
      p++;
    });
    this.openBlock = Math.floor((Math.max(1, p) - 1) / PAGES_PER_BLOCK);
    this.nextPage = p % PAGES_PER_BLOCK === 0 ? PAGES_PER_BLOCK : p % PAGES_PER_BLOCK;
  }

  // Read byte i of a logical block, checked (and if one bit went bad, corrected) by ECC. The cell
  // itself stays wrong: the fix is only in the copy that leaves the controller.
  read(lba, i) {
    const p = this.map[lba];
    if (p < 0) return { data: 0, status: 'ok', bit: -1, syndrome: 0, ppage: -1 };
    return { ...this.readPhys(p * PAGE_BYTES + i), ppage: p };
  }

  readPhys(addr) {
    const r = eccDecode(this.flash[addr], this.spare[addr]);
    if (r.status === 'corrected') this.corrected++;
    if (r.status === 'uncorrectable') this.uncorrectable++;
    return r;
  }

  // A logical block's current bytes, raw (no ECC counting), for views and tests.
  logical(lba) {
    const p = this.map[lba];
    if (p < 0) return null;
    return this.flash.slice(p * PAGE_BYTES, (p + 1) * PAGE_BYTES);
  }

  // Program one byte and its check bits.
  program(addr, value) {
    this.flash[addr] = value;
    this.spare[addr] = eccEncode(value);
  }

  // A stray particle (or years of leakage) changes one cell. bit 0-7 is data, 8-12 the spare area.
  zap(addr, bit) {
    if (bit < 8) this.flash[addr] ^= 1 << bit;
    else this.spare[addr] ^= 1 << (bit - 8);
  }

  count(state) {
    return this.state.filter((s) => s === state).length;
  }

  // The next fresh page. Pages in an erase block are programmed in order; when the open block is
  // full, the least-worn fully erased block is opened next.
  allocate() {
    if (this.openBlock < 0 || this.nextPage >= PAGES_PER_BLOCK) {
      let best = -1;
      for (let b = 0; b < BLOCKS; b++) {
        const all = this.state.slice(b * PAGES_PER_BLOCK, (b + 1) * PAGES_PER_BLOCK).every((s) => s === 'free');
        if (all && (best < 0 || this.erases[b] < this.erases[best])) best = b;
      }
      if (best < 0) throw new Error('no erased block left');
      this.openBlock = best;
      this.nextPage = 0;
    }
    const p = this.openBlock * PAGES_PER_BLOCK + this.nextPage++;
    this.state[p] = 'pending'; // taken: never handed out twice, even before it holds data
    return p;
  }

  // Fresh pages that can still be allocated without an erase.
  freeAvailable() {
    let n = 0;
    if (this.openBlock >= 0) n += PAGES_PER_BLOCK - this.nextPage;
    for (let b = 0; b < BLOCKS; b++) {
      if (b === this.openBlock) continue;
      if (this.state.slice(b * PAGES_PER_BLOCK, (b + 1) * PAGES_PER_BLOCK).every((s) => s === 'free')) n += PAGES_PER_BLOCK;
    }
    return n;
  }

  // Before writing \`need\` logical blocks: the housekeeping needed first, as a list of steps (copy a
  // valid page somewhere fresh, or erase a block). Planned on a scratch copy of the bookkeeping,
  // so the real state only changes as the steps actually run.
  planGc(need) {
    const steps = [];
    const sim = Object.assign(Object.create(Ftl.prototype), {
      flash: this.flash,
      state: this.state.slice(),
      owner: this.owner.slice(),
      erases: this.erases.slice(),
      map: this.map.slice(),
      openBlock: this.openBlock,
      nextPage: this.nextPage,
    });
    const pagesOf = (b) => sim.state.slice(b * PAGES_PER_BLOCK, (b + 1) * PAGES_PER_BLOCK);
    // Move an erase block's valid pages to fresh pages, then erase it.
    const clear = (block, why) => {
      for (let i = 0; i < PAGES_PER_BLOCK; i++) {
        const from = block * PAGES_PER_BLOCK + i;
        if (sim.state[from] !== 'valid') continue;
        const to = sim.allocate();
        steps.push({ op: 'copy', from, to, owner: sim.owner[from], why });
        sim.state[to] = 'valid';
        sim.owner[to] = sim.owner[from];
        sim.state[from] = 'stale';
      }
      steps.push({ op: 'erase', block, why });
      for (let i = 0; i < PAGES_PER_BLOCK; i++) {
        sim.state[block * PAGES_PER_BLOCK + i] = 'free';
        sim.owner[block * PAGES_PER_BLOCK + i] = -1;
      }
      sim.erases[block]++;
    };
    // Garbage collection: until there are \`target\` fresh pages plus the reserve, clear the block
    // with the most stale pages (never the one being filled).
    const collect = (target) => {
      while (sim.freeAvailable() < target + RESERVE) {
        let victim = -1;
        let most = 0;
        for (let b = 0; b < BLOCKS; b++) {
          if (b === sim.openBlock) continue;
          const stale = pagesOf(b).filter((x) => x === 'stale').length;
          if (stale > most) {
            most = stale;
            victim = b;
          }
        }
        if (victim < 0) throw new Error('flash full: nothing to collect');
        clear(victim, 'gc');
      }
    };
    // Static wear leveling: blocks full of data that never changes (the apps) would never be
    // erased while a few blocks take every write. When the gap grows too wide, move the cold data
    // off the least-worn block, so that block joins the pool for new writes.
    let cold = -1;
    for (let b = 0; b < BLOCKS; b++) {
      if (b === sim.openBlock || !pagesOf(b).includes('valid')) continue;
      if (cold < 0 || sim.erases[b] < sim.erases[cold]) cold = b;
    }
    if (cold >= 0 && Math.max(...sim.erases) - sim.erases[cold] >= WEAR_GAP) {
      collect(pagesOf(cold).filter((x) => x === 'valid').length);
      if (cold !== sim.openBlock) clear(cold, 'wear');
    }
    collect(need);
    return steps;
  }

  // Garbage collection, step by step (the machine runs one byte or one erase tick at a time).
  copyByte(step, i) {
    // Claim the destination from the real allocator (the plan used a scratch copy; the same
    // rules pick the same page), so later writes cannot land on it.
    if (i === 0) step.to = this.allocate();
    this.program(step.to * PAGE_BYTES + i, this.readPhys(step.from * PAGE_BYTES + i).data);
    if (i === PAGE_BYTES - 1) {
      this.state[step.to] = 'valid';
      this.owner[step.to] = step.owner;
      this.map[step.owner] = step.to;
      this.state[step.from] = 'stale';
    }
  }

  erase(block) {
    for (let i = 0; i < PAGES_PER_BLOCK; i++) {
      const p = block * PAGES_PER_BLOCK + i;
      this.state[p] = 'free';
      this.owner[p] = -1;
    }
    this.flash.fill(0xff, block * PAGES_PER_BLOCK * PAGE_BYTES, (block + 1) * PAGES_PER_BLOCK * PAGE_BYTES);
    this.spare.fill(0x1f, block * PAGES_PER_BLOCK * PAGE_BYTES, (block + 1) * PAGES_PER_BLOCK * PAGE_BYTES);
    this.erases[block]++;
  }

  // A write of some logical blocks: each gets a fresh page as its data arrives, and when the
  // write is complete the map points at the new pages and the old ones go stale.
  beginWrite() {
    this.pending = new Map(); // lba -> new physical page
  }

  writeByte(lba, i, value) {
    if (!this.pending.has(lba)) this.pending.set(lba, this.allocate());
    const p = this.pending.get(lba);
    this.program(p * PAGE_BYTES + i, value);
    return p;
  }

  commitWrite() {
    for (const [lba, p] of this.pending) {
      const old = this.map[lba];
      if (old >= 0) this.state[old] = 'stale';
      this.state[p] = 'valid';
      this.owner[p] = lba;
      this.map[lba] = p;
    }
    this.pending = null;
  }
}
