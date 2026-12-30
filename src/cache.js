// The CPU's cache: a tiny, fast memory inside the chip that keeps copies of bytes it has read
// recently, so the next read of the same place needs no trip across the board.
//
// Direct-mapped, 8 lines of 4 bytes (32 bytes in all). An address splits three ways:
//   bits 0-1  which byte inside the line
//   bits 2-4  which line (the index); every address has exactly one line it can live in
//   bits 5-15 the tag, kept with the line to remember which part of memory it holds
// A read whose line has the right tag and whose byte is valid is a hit: answered inside the CPU
// in the same tick, no bus. A miss in RAM costs several ticks (the memory controller's DDR
// commands, see memctl.js), and the burst that comes back is 4 bytes, exactly one line, so the
// whole line fills at once and the next three bytes are hits. (Each byte still has its own valid
// bit, because a miss in the BIOS chip, which answers one byte at a time, fills only that byte.)
// On a real PC, RAM takes around a hundred CPU cycles to answer, which is the whole reason caches
// exist, and real ones fetch 64-byte lines the same way.
//
// Writes go straight through to memory (write-through) and update the cached copy if there is
// one. Only the BIOS chip and RAM are cached: device registers (the keyboard, the SSD, video
// memory) change on their own, so the CPU must always really ask them.
//
// When the SSD writes RAM by DMA, the CPU never sees it, so the cache watches (snoops) the
// memory controller and drops any byte the SSD overwrites. Without that, the CPU could run an
// old app's code from the cache after a new app was loaded into the same addresses.

export const CACHE_LINES = 8;
export const LINE_BYTES = 4;
const OFFSET_BITS = Math.log2(LINE_BYTES);
const INDEX_BITS = Math.log2(CACHE_LINES);

export class Cache {
  constructor(cacheable) {
    this.cacheable = cacheable; // addr => 'ro' (cache reads), 'rw' (reads and write-through), or false
    this.enabled = false; // a setting; it survives a reset
    this.reset();
  }

  // Power-on: every line starts empty.
  reset() {
    this.lines = Array.from({ length: CACHE_LINES }, () => ({ tag: -1, valid: new Array(LINE_BYTES).fill(false), data: new Uint8Array(LINE_BYTES) }));
    this.hits = 0;
    this.misses = 0;
    this.snoops = 0;
  }

  index(addr) {
    return (addr >> OFFSET_BITS) & (CACHE_LINES - 1);
  }

  tag(addr) {
    return addr >> (OFFSET_BITS + INDEX_BITS);
  }

  offset(addr) {
    return addr & (LINE_BYTES - 1);
  }

  // The line's starting address, from its tag and index.
  base(index) {
    return (this.lines[index].tag << (OFFSET_BITS + INDEX_BITS)) | (index << OFFSET_BITS);
  }

  has(addr) {
    const l = this.lines[this.index(addr)];
    return l.tag === this.tag(addr) && l.valid[this.offset(addr)];
  }

  // A cached byte, or null, without counting it as a hit or a miss.
  probe(addr) {
    return this.has(addr) ? this.lines[this.index(addr)].data[this.offset(addr)] : null;
  }

  // A cached byte (a hit), or null (a miss).
  lookup(addr) {
    if (this.has(addr)) {
      this.hits++;
      return this.lines[this.index(addr)].data[this.offset(addr)];
    }
    this.misses++;
    return null;
  }

  // Keep a byte just read from memory. If the line held a different part of memory, that is
  // thrown out first. Returns the evicted line's address, or null.
  fill(addr, value) {
    const l = this.lines[this.index(addr)];
    let evicted = null;
    if (l.tag !== this.tag(addr)) {
      if (l.valid.some(Boolean)) evicted = this.base(this.index(addr));
      l.tag = this.tag(addr);
      l.valid.fill(false);
    }
    l.valid[this.offset(addr)] = true;
    l.data[this.offset(addr)] = value;
    return evicted;
  }

  // A write from the CPU: update the copy if this address is cached. Returns whether it was.
  writeThrough(addr, value) {
    if (!this.has(addr)) return false;
    this.lines[this.index(addr)].data[this.offset(addr)] = value;
    return true;
  }

  // Someone else wrote memory: drop our copy of that byte. Returns the line index, or -1.
  snoop(addr) {
    if (!this.has(addr)) return -1;
    const i = this.index(addr);
    this.lines[i].valid[this.offset(addr)] = false;
    this.snoops++;
    return i;
  }
}
