// The whole computer minus the graphics: CPU, memory map, and devices.
//
// Memory map (16-bit addresses):
//   $0000-$0FFF  BIOS flash chip   (reached through the chipset, over SPI)
//   $8000-$83FF  RAM               (1 KB of DRAM on the DIMM, direct parallel bus; see dram.js)
//   $A000-$A07F  Video memory      (on the GPU card, over PCIe): 8 rows x 16 characters, once
//                                  the BIOS has given the card that window (see below)
//   $F000        Keyboard status   (chipset; 1 when a key is waiting)
//   $F001        Keyboard data     (chipset; the raw USB key code; reading takes the key)
//   $F002        Keyboard modifiers (chipset; Shift/Ctrl bits for the waiting key)
//   $F003        Keyboard control  (write 1 to let the keyboard raise the IRQ wire, 0 to mask it)
//   $F011        SSD block (LBA)   (chipset, then NVMe; the first logical block to copy)
//   $F014        SSD command       (write 1: READ, the SSD copies the blocks into RAM by itself;
//                                   write 2: WRITE, it copies RAM into the blocks)
//   $F015        SSD done          (read: 1 if a command finished; reading clears its interrupt)
//   $F016/$F017  SSD DMA address   (where in RAM the copy goes to or comes from, low then high)
//   $F018        SSD block count   (how many 32-byte blocks)
//   $F020        Timer control     (chipset; write 1 to start: it interrupts every TIMER_TICKS)
//   $F021        Timer status      (chipset; 1 if it fired; reading clears its interrupt)
//   $F040        Interrupt controller: requests waiting (bit 0 timer, 1 keyboard, 2 SSD)
//   $F041        Interrupt controller: mask (a 1 bit holds that request back)
//   $F042        Interrupt controller: acknowledge (read by the CPU when it takes an interrupt:
//                                  the vector number of the highest-priority request, 16-18)
//   $F043        Interrupt controller: end of interrupt (write: the handler is done)
//   $F030        PCI config device (in the CPU's root complex: which slot, 0-3)
//   $F031        PCI config register (which byte of that device's configuration space)
//   $F032        PCI config data   (read or write that byte: a Configuration Read or Write
//                                  packet goes to the device over its link)
//
// PCIe devices do not answer at any address until the BIOS enumerates them. Each has a small
// configuration space: vendor and device ID, a command register (bit 1: answer memory
// accesses), a class code (3 = display, 1 = storage), and BAR0, the base address of its window.
// The BIOS sizes BAR0 (writes all 1s and reads back which bits stuck), assigns a base, and turns
// on decoding; only then do $A000 (the graphics card) and $F010 (the SSD) reach anything.
//
// The SSD is a block device: 52 numbered logical blocks (LBAs) of 32 bytes. It knows nothing
// about files. The operating system's file system keeps a directory in blocks 0-2 that says
// which blocks each file uses (see programs.js); here the factory puts the three apps and room
// for a note after it. Flash cannot overwrite a byte, so the SSD controller writes each new
// version of a block to a fresh, already erased page and keeps a map of where every block lives
// (see ftl.js); old copies go stale, and stale erase blocks are erased later (garbage
// collection). Flash keeps its contents with the power off.
//
// Interrupts go through the chipset's interrupt controller, like a PC's 8259 or APIC. Three
// devices can ask for the CPU: the timer (request 0, the most urgent), the keyboard (1), and the
// SSD (2). A request stays up until its device is answered (the timer's status read, the key
// taken, the SSD's done read). The controller raises the CPU's IRQ wire for the most urgent
// request that is not masked and not already being handled. When the CPU takes the interrupt it
// asks the controller which one it is (acknowledge) and gets a vector number to jump through;
// the handler ends with an end-of-interrupt write.

import { assemble, extract } from './asm.js';
import { CPU } from './cpu.js';
import { SOURCE, DISK_FILES, FILE_NAMES } from './programs.js';
import { usbPacket, keyForChar, ENUMERATION } from './usb.js';
import { POWER_UP } from './power.js';
import { Dram } from './dram.js';
import { MemoryController, WRITE_QUEUE } from './memctl.js';
import { Cache } from './cache.js';
import { KeyboardMCU } from './kbdmcu.js';
import { Ftl, PAGE_BYTES, PAGES_PER_BLOCK, LBAS } from './ftl.js';

export const RAM_START = 0x8000;
export const RAM_SIZE = 0x400;
export const VRAM_START = 0xa000;
export const VRAM_SIZE = 128;
export const ROM_SIZE = 0x1000;
export const USB_POLL_TICKS = 8; // the chipset asks the keyboard "anything new?" this often
export const ERASE_TICKS = 12; // erasing a flash block is slow compared with reading it
export const NOTE_BLOCKS = 4; // the note's room on the disk: 128 bytes
export const TIMER_TICKS = 4000; // the chipset timer's period (a real PC: 100 to 1000 times a second)

// The directory, in blocks 0-2: 16 bytes per file. Type ('A' app, 'D' data), the name padded to
// 11 letters, the first block, how many blocks it uses now, and its length in bytes (low, high).
export const DIR_BLOCKS = 3; // room for 6 entries
export function directoryBytes(files) {
  const out = [];
  for (const f of files) {
    const name = (FILE_NAMES[f.name] || f.name.toUpperCase()).padEnd(11).slice(0, 11);
    const len = f.bytes.length;
    out.push(f.exec ? 65 : 68, ...[...name].map((c) => c.charCodeAt(0)), f.lba, Math.ceil(len / PAGE_BYTES), len & 0xff, len >> 8);
  }
  return Uint8Array.from(out);
}

// Parse a directory back: [{ type, name, lba, blocks, len }].
export function parseDirectory(bytes) {
  const out = [];
  for (let i = 0; i + 16 <= bytes.length; i += 16) {
    const e = bytes.subarray(i, i + 16);
    out.push({ type: String.fromCharCode(e[0]), name: String.fromCharCode(...e.subarray(1, 12)).trim(), lba: e[12], blocks: e[13], len: e[14] | (e[15] << 8) });
  }
  return out;
}

// Where an address lives: which link the CPU uses (`link`) and which device answers (`dev`).
// The fixed part of the address map: the BIOS chip, RAM, and the chipset's own registers. The
// PCIe devices' windows depend on what the BIOS assigned (see Machine.route).
export function route(addr) {
  if (addr < ROM_SIZE) return { link: 'dmi', dev: 'rom' };
  if (addr >= RAM_START && addr < RAM_START + RAM_SIZE) return { link: 'ram', dev: 'ram' };
  if (addr >= 0xf000 && addr <= 0xf003) return { link: 'dmi', dev: 'kbd' };
  if (addr === 0xf020 || addr === 0xf021) return { link: 'dmi', dev: 'timer' };
  if (addr === 0xf030 || addr === 0xf031) return { link: 'cpu', dev: 'cfg' };
  if (addr >= 0xf040 && addr <= 0xf043) return { link: 'dmi', dev: 'pic' };
  return { link: 'dmi', dev: 'none' };
}

// The PCIe devices, by slot. (A made-up vendor ID; real ones are assigned by the PCI-SIG.)
export const PCI_VENDOR = 0xc0de;
export const PCI_SLOTS = 4;
function pciDevice(name, dev, link, deviceId, cls, size) {
  const cfg = new Uint8Array(32);
  cfg[0] = PCI_VENDOR & 0xff;
  cfg[1] = PCI_VENDOR >> 8;
  cfg[2] = deviceId;
  cfg[0x0b] = cls;
  return { name, dev, link, size, cfg };
}

export const DEVICE_NAMES = {
  rom: 'BIOS flash (via the chipset)',
  ram: 'RAM',
  vram: 'GPU video memory',
  kbd: 'keyboard controller (in the chipset)',
  ssd: 'SSD (via the chipset)',
  cfg: 'PCI configuration registers (in the CPU)',
  pic: 'interrupt controller (in the chipset)',
  cfgdata: 'a PCIe device\'s configuration space',
  timer: 'timer (in the chipset)',
  none: 'nothing (unmapped address)',
};

export class Machine {
  constructor() {
    this.asm = assemble(SOURCE);
    this.kmem = this.asm.symbols.get('KMEM'); // where the kernel's memory starts (see userOk)
    this.ustack = this.asm.symbols.get('USTACK'); // task 0's stack, which user mode may use
    this.rom = extract(this.asm.bytes, 0, ROM_SIZE);
    // Each app is a file on the SSD, stored exactly as it will sit in RAM.
    // The factory disk: the directory in blocks 0-2, then each app in the blocks after it, then
    // room for the Typewriter's note (empty until something is saved). `files` is the factory's
    // layout, for the views and tests; the computer only learns it from the directory.
    let lba = DIR_BLOCKS;
    this.files = DISK_FILES.map((name) => {
      const img = this.asm.images.get(name);
      const end = Math.max(...img.keys()) + 1;
      const f = { name, bytes: extract(img, RAM_START, end, 0), exec: true, lba };
      lba += Math.ceil(f.bytes.length / PAGE_BYTES);
      return f;
    });
    this.files.push({ name: 'note', bytes: new Uint8Array(0), lba, capacity: NOTE_BLOCKS });
    this.ftl = new Ftl();
    this.ftl.format(this.factoryImage());
    // Slot 1: the graphics card on the CPU's PCIe link (a 128-byte window: video memory). Slot 2:
    // the SSD, behind the chipset (a 16-byte window of registers). Slots 0 and 3 are empty.
    this.pci = [null, pciDevice('graphics card', 'vram', 'pcie', 1, 3, VRAM_SIZE), pciDevice('SSD', 'ssd', 'dmi', 2, 1, 16), null];
    this.onFlashWritten = null; // called after a write finishes, e.g. to keep the disk
    this.flash = { op: null, at: -1, progress: 0, old: null }; // what the flash is doing, for the view
    this.ram = new Uint8Array(RAM_SIZE);
    // The keyboard's own controller scans its key matrix and hands reports to the USB side.
    this.kbd = new KeyboardMCU((r) => {
      if (this.reports.length < 32) this.reports.push(r);
    });
    this.dram = new Dram(this.ram); // the capacitors behind this.ram: leaking, sensing, refresh
    this.mc = new MemoryController(this.dram); // the CPU's memory controller: runs the DDR bus
    this.vram = new Uint8Array(VRAM_SIZE);
    // The CPU's cache may keep copies of the BIOS chip and RAM, never of device registers.
    this.cache = new Cache((addr) => {
      const dev = route(addr).dev; // (only the BIOS chip and RAM, which never move)
      return dev === 'ram' ? 'rw' : dev === 'rom' ? 'ro' : false;
    });
    this.cpu = new CPU(this, { resetSP: RAM_START + RAM_SIZE - 1, cache: this.cache });
    this.reset();
    // Constructed already running (tests start here). The page powers it off first.
    this.powered = true;
    this.powerStage = POWER_UP.length;
  }

  // The power button. Turning on resets everything (RAM forgets when the power goes) and runs
  // the power-up sequence from power.js before the CPU's first tick.
  powerOn() {
    this.reset();
    this.powered = true;
    this.powerStage = 0;
  }

  // Switch the CPU cache on or off. Its lines are flushed either way, so nothing stale survives.
  setCache(on) {
    this.cache.enabled = on;
    this.cache.reset();
  }

  // Switch ECC on the RAM on or off (the SSD's ECC is always on: flash needs it).
  setEcc(on) {
    this.dram.setEcc(on);
  }

  // After a RAM read: ECC found two bad bits in one byte. It cannot know which, so the memory
  // controller raises a machine check and the CPU stops, the way a PC shows a blue screen
  // instead of running on with data it knows is wrong.
  checkMemory(addr, t) {
    if (!t || !t.ecc || t.ecc.status !== 'uncorrectable') return;
    if (t.ecc.offset !== undefined) addr = RAM_START + t.ecc.offset; // another byte of the same burst
    this.mce = { addr, cycle: this.cycle };
    const at = '$' + addr.toString(16).toUpperCase();
    this.cpu.stop(`Machine check: RAM byte ${at} has two bad bits. ECC caught it but cannot fix it, so the CPU stops rather than run on bad data. Reboot to recover.`);
  }

  // A cosmic ray flips one stored bit, in RAM or in the SSD's flash. In RAM it hits the running
  // program's bytes (or anywhere, if none is loaded); with ECC on, the ECC chip's cells can be hit
  // too. In flash it hits a page holding one of the disk's blocks. Returns where it landed.
  cosmicRay(where, rnd = Math.random) {
    if (where === 'flash') {
      const pages = [];
      this.ftl.state.forEach((st, p) => st === 'valid' && pages.push(p));
      const ppage = pages[(rnd() * pages.length) | 0];
      const at = ppage * PAGE_BYTES + ((rnd() * PAGE_BYTES) | 0);
      const bit = (rnd() * 13) | 0;
      this.ftl.zap(at, bit);
      const lba = this.ftl.owner[ppage];
      const file = this.files.find((f) => lba >= f.lba && lba < f.lba + Math.max(f.capacity || 0, Math.ceil(f.bytes.length / PAGE_BYTES)));
      return { where, ppage, at, bit, lba, offset: at % PAGE_BYTES, file: lba < DIR_BLOCKS ? 'the directory' : file ? file.name : 'free space' };
    }
    const app = this.appName ? this.files.find((f) => f.name === this.appName) : null;
    const span = app && app.bytes.length ? app.bytes.length : RAM_SIZE;
    const offset = (rnd() * span) | 0;
    const bit = (rnd() * (this.dram.ecc ? 13 : 8)) | 0;
    this.dram.zap(offset, bit);
    // A cached copy is still the old, good byte: the hit only shows once it is read from RAM.
    return { where, offset, addr: RAM_START + offset, bit };
  }

  // Noise on the wires: the next packet the CPU sends over a PCIe link (DMI or the graphics card's
  // link) gets one bit flipped on one lane, and has to be sent again.
  noiseOnLink(rnd = Math.random) {
    this.linkNoise = { lane: (rnd() * 4) | 0, at: (rnd() * 1024) | 0 };
  }

  // Switch pipelining on or off: overlap each instruction's last (bus-free) tick with the next
  // opcode fetch. See CPU.internal().
  setPipeline(on) {
    this.cpu.pipeline = on;
  }

  powerOff() {
    this.powered = false;
  }

  reset() {
    // Real RAM powers up holding random junk, and so does video memory, which is why the screen
    // shows garbage for a moment until the BIOS clears it.
    for (let i = 0; i < RAM_SIZE; i++) this.ram[i] = (Math.random() * 256) | 0;
    const junk = '#%&*+-=0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (let i = 0; i < VRAM_SIZE; i++) this.vram[i] = junk.charCodeAt((Math.random() * junk.length) | 0);
    this.keyQueue = []; // keys that reached the keyboard controller: { usage, mod }
    this.reports = []; // USB reports the keyboard has not sent yet (each change of keys held)
    this.kbd.reset();
    this.usb = { phase: null, timer: 1, toggle: 0, enumStep: 0, address: 0 }; // the keyboard starts unconfigured
    this.ssdLba = 0; // the SSD's registers, set up by the CPU before a command
    this.ssdCount = 0;
    this.appName = null; // the app most recently loaded into RAM (for labels; see startDma)
    this.cycle = 0;
    this.dram.reset(0);
    this.mc.reset();
    this.vramDirty = true;
    this.lastVramWrite = -1;
    this.pcieSeq = 0;
    this.pcieTag = 0;
    this.pcieRxSeq = 0;
    this.kbdIrqEnabled = false; // the BIOS turns this on when it is ready
    // Every PCIe device comes out of reset with no address and decoding off.
    for (const d of this.pci) {
      if (!d) continue;
      d.cfg[4] = 0;
      d.cfg[0x10] = 0;
      d.cfg[0x11] = 0;
    }
    this.cfgDev = 0;
    this.cfgReg = 0;
    this.pic = { mask: 7, inService: 0 }; // everything masked until the kernel sets it up
    this.timer = { on: false, count: 0, pending: false, fired: 0 }; // the kernel starts it
    this.dma = { active: false, dir: 'read', ptr: 0, len: 0, addr: RAM_START, done: false, steps: [], step: 0, sub: 0 };
    this.dmaAddr = RAM_START; // the DMA registers the CPU sets up

    this.flash = { op: null, at: -1, progress: 0, old: null };
    this.irq = false;
    this.mce = null;
    this.linkNoise = null;
    this.replays = 0;
    this.cpu.reset();
  }

  // Asleep in a BIOS wait with no key anywhere on its way, an empty mailbox, and no SSD copy
  // under way or about to wake the CPU: ready for a key.
  idleForKey() {
    if (this.dma.active || this.dma.done || !this.mc.idle()) return false;
    return this.cpu.sleeping && this.keysIdle() && this.peekRam(this.asm.symbols.get('k_ready') - RAM_START) === 0;
  }

  // A finger presses a key (with Shift and friends held for the modifier bits) and lets go. The
  // keyboard's controller finds it in its matrix scan and reports it (see kbdmcu.js).
  pressKey(usage, mod = 0) {
    this.kbd.type(usage, mod);
  }

  // Type a character by pressing whichever key makes it.
  typeChar(ch) {
    const k = keyForChar(ch);
    if (k) this.pressKey(k.usage, k.mod);
  }

  // True when no key is anywhere on its way to the CPU.
  keysIdle() {
    return !this.keyQueue.length && !this.kbd.busy() && !this.reports.some((r) => r.usage) && this.usb.phase === null;
  }

  // Where an address goes now: the fixed map, plus any PCIe device whose window (BAR0) covers it
  // and whose decoding the BIOS has turned on. Nothing else answers.
  route(addr) {
    if (addr === 0xf032) {
      const d = this.pci[this.cfgDev];
      return { link: d ? d.link : 'cpu', dev: 'cfgdata' };
    }
    for (const d of this.pci) {
      if (!d || !(d.cfg[4] & 2)) continue;
      const bar = d.cfg[0x10] | (d.cfg[0x11] << 8);
      if (addr >= bar && addr < bar + d.size) return { link: d.link, dev: d.dev, base: bar };
    }
    return route(addr);
  }

  // A device's registers are handled at the addresses the BIOS assigns them ($A000, $F010); this
  // maps an address in a device's window back to that layout.
  canonical(addr, r) {
    if (r.dev === 'vram') return VRAM_START + (addr - r.base);
    if (r.dev === 'ssd') return 0xf010 + (addr - r.base);
    return addr;
  }

  // --- the interrupt controller ---
  // Which devices are asking right now: bit 0 timer, bit 1 keyboard, bit 2 SSD.
  picRequests() {
    return (this.timer.pending ? 1 : 0) | (this.kbdIrqEnabled && this.keyQueue.length ? 2 : 0) | (this.dma.done ? 4 : 0);
  }

  // The most urgent request the controller may pass on (not masked, and more urgent than any it
  // is handling), as a request number 0-2, or -1.
  picNext() {
    const live = this.picRequests() & ~this.pic.mask;
    for (let n = 0; n < 3; n++) {
      if (this.pic.inService & (1 << n)) return -1; // handling this one or a more urgent one
      if (live & (1 << n)) return n;
    }
    return -1;
  }

  // The CPU acknowledges: the vector number (16 + request), and that request is in service. With
  // nothing left to give (the request went away), the spurious vector 23.
  picAck() {
    const n = this.picNext();
    if (n < 0) return 23;
    this.pic.inService |= 1 << n;
    return 16 + n;
  }

  // End of interrupt: the most urgent request in service is done.
  picEoi() {
    for (let n = 0; n < 3; n++) {
      if (this.pic.inService & (1 << n)) {
        this.pic.inService &= ~(1 << n);
        return;
      }
    }
  }

  // A configuration access (CONFIG DATA). An empty slot answers all 1s. Only the command
  // register and BAR0 can be written; BAR0 keeps only the bits above its size, which is how the
  // BIOS finds out how big a window the device needs.
  cfgRead() {
    const d = this.pci[this.cfgDev];
    return d ? d.cfg[this.cfgReg & 31] : 0xff;
  }

  cfgWrite(value) {
    const d = this.pci[this.cfgDev];
    if (!d) return;
    const r = this.cfgReg & 31;
    if (r === 4) d.cfg[4] = value & 2;
    if (r === 0x10 || r === 0x11) {
      d.cfg[r] = value;
      const bar = (d.cfg[0x10] | (d.cfg[0x11] << 8)) & ~(d.size - 1) & 0xffff;
      d.cfg[0x10] = bar & 0xff;
      d.cfg[0x11] = bar >> 8;
    }
  }

  // --- bus, as seen by the CPU ---------------------------------------------------------------
  // RAM is slow: the CPU hands RAM accesses to the memory controller (request) and waits for them
  // (see memctl.js). Everything else answers within the tick (read, write).
  // A RAM byte as the CPU would see it: including a write still waiting in the memory
  // controller's queue. For tools, tests, and the autopilot.
  peekRam(offset) {
    const p = this.mc.pendingWrite(offset);
    return p === undefined ? this.ram[offset] : p;
  }

  slow(addr) {
    return addr >= RAM_START && addr < RAM_START + RAM_SIZE;
  }

  // Memory protection: what a program in user mode may touch. The BIOS chip (its library code and
  // text), the screen, the program's own RAM ($8000 up to the kernel's memory), and task 0's
  // stack. Not the kernel's memory, and no device registers.
  userOk(addr) {
    if (addr < ROM_SIZE) return true;
    if (addr >= VRAM_START && addr < VRAM_START + VRAM_SIZE) return true;
    if (addr >= RAM_START && addr < this.kmem) return true;
    return addr >= this.ustack && addr < RAM_START + RAM_SIZE;
  }

  request(kind, addr, value) {
    return this.mc.submit({ kind, offset: addr - RAM_START, value, who: 'cpu' });
  }

  writeRoom() {
    return this.mc.writesQueued() < WRITE_QUEUE;
  }

  read(addr) {
    const r = this.route(addr);
    addr = this.canonical(addr, r);
    switch (r.dev) {
      case 'rom':
        return this.rom[addr];
      case 'ram': {
        // A direct read with no bus timing, for tests and tools (the CPU uses request()): the
        // row is opened, so leaked bits are found, and the byte goes through ECC.
        const off = addr - RAM_START;
        const row = off >> 5;
        if (this.dram.openRows[row >> 3] !== row) this.dram.activate(row, this.cycle);
        const note = {};
        this.dram.touch = note;
        const v = this.dram.load(off);
        this.checkMemory(addr, note);
        return v;
      }
      case 'vram':
        return this.vram[addr - VRAM_START];
      case 'kbd':
        if (addr === 0xf000) return this.keyQueue.length ? 1 : 0;
        if (addr === 0xf002) return this.keyQueue.length ? this.keyQueue[0].mod : 0;
        return this.keyQueue.length ? this.keyQueue.shift().usage : 0;
      case 'cfg':
        return addr === 0xf030 ? this.cfgDev : this.cfgReg;
      case 'cfgdata':
        return this.cfgRead();
      case 'pic':
        if (addr === 0xf042) return this.picAck();
        return addr === 0xf040 ? this.picRequests() : addr === 0xf041 ? this.pic.mask : 0;
      case 'timer':
        if (addr === 0xf021) {
          const fired = this.timer.pending ? 1 : 0;
          this.timer.pending = false; // reading acknowledges the interrupt
          return fired;
        }
        return this.timer.on ? 1 : 0;
      case 'ssd':
        if (addr === 0xf015) {
          const done = this.dma.done ? 1 : 0;
          this.dma.done = false; // reading acknowledges the interrupt
          return done;
        }
        return 0;
      default:
        return 0xff;
    }
  }

  write(addr, value) {
    const r = this.route(addr);
    addr = this.canonical(addr, r);
    switch (r.dev) {
      case 'ram':
        // A direct write, for tests and tools (the CPU uses request()).
        this.dram.store(addr - RAM_START, value);
        break;
      case 'vram':
        this.vram[addr - VRAM_START] = value;
        this.vramDirty = true;
        this.lastVramWrite = addr - VRAM_START;
        break;
      case 'kbd':
        if (addr === 0xf003) this.kbdIrqEnabled = (value & 1) === 1;
        break;
      case 'cfg':
        if (addr === 0xf030) this.cfgDev = value % PCI_SLOTS;
        else this.cfgReg = value;
        break;
      case 'cfgdata':
        this.cfgWrite(value);
        break;
      case 'pic':
        if (addr === 0xf041) this.pic.mask = value & 7;
        if (addr === 0xf043) this.picEoi();
        break;
      case 'timer':
        if (addr === 0xf020) {
          this.timer.on = (value & 1) === 1;
          this.timer.count = 0;
        }
        break;
      case 'ssd':
        if (addr === 0xf011) this.ssdLba = value;
        if (addr === 0xf016) this.dmaAddr = (this.dmaAddr & 0xff00) | value;
        if (addr === 0xf017) this.dmaAddr = (this.dmaAddr & 0x00ff) | (value << 8);
        if (addr === 0xf018) this.ssdCount = value;
        if (addr === 0xf014) this.startDma(value === 2 ? 'write' : 'read');
        break;
      default:
        // Flash and the keyboard ignore writes.
        break;
    }
  }

  // Read without side effects, for the debugger and disassembler.
  peek(addr) {
    const r = this.route(addr);
    addr = this.canonical(addr, r);
    switch (r.dev) {
      case 'rom':
        return this.rom[addr];
      case 'ram':
        return this.peekRam(addr - RAM_START);
      case 'vram':
        return this.vram[addr - VRAM_START];
      case 'kbd':
        if (addr === 0xf000) return this.keyQueue.length ? 1 : 0;
        if (addr === 0xf002) return this.keyQueue.length ? this.keyQueue[0].mod : 0;
        if (addr === 0xf003) return this.kbdIrqEnabled ? 1 : 0;
        return this.keyQueue.length ? this.keyQueue[0].usage : 0;
      case 'cfg':
        return addr === 0xf030 ? this.cfgDev : this.cfgReg;
      case 'cfgdata':
        return this.cfgRead();
      case 'pic':
        return addr === 0xf040 ? this.picRequests() : addr === 0xf041 ? this.pic.mask : 0;
      case 'timer':
        return addr === 0xf021 ? (this.timer.pending ? 1 : 0) : this.timer.on ? 1 : 0;
      case 'ssd':
        if (addr === 0xf015) return this.dma.done ? 1 : 0;
        if (addr === 0xf011) return this.ssdLba;
        if (addr === 0xf018) return this.ssdCount;
        return 0;
      default:
        return 0xff;
    }
  }

  // The disk as the factory wrote it: each logical block's 32 bytes, or null if never written.
  factoryImage() {
    const image = new Array(LBAS).fill(null);
    const put = (bytes, lba) => {
      for (let i = 0; i < bytes.length; i += PAGE_BYTES) {
        const b = new Uint8Array(PAGE_BYTES);
        b.set(bytes.subarray(i, i + PAGE_BYTES));
        image[lba + i / PAGE_BYTES] = b;
      }
    };
    put(directoryBytes(this.files), 0);
    for (const f of this.files) put(f.bytes, f.lba);
    return image;
  }

  // The disk's logical blocks as they are now (null = never written): what a backup would copy.
  diskImage() {
    return Array.from({ length: LBAS }, (_, lba) => this.ftl.logical(lba));
  }

  // Put a whole disk back (for example one kept in the browser), as if freshly formatted.
  loadDisk(image) {
    this.ftl.format(image);
  }

  // Read a file the way the file system would: find it in the directory on the disk, then read
  // its blocks. For views and tests; the computer does this itself, in the kernel.
  readFile(name) {
    const dir = new Uint8Array(DIR_BLOCKS * PAGE_BYTES);
    for (let b = 0; b < DIR_BLOCKS; b++) dir.set(this.ftl.logical(b) || new Uint8Array(PAGE_BYTES), b * PAGE_BYTES);
    const want = (FILE_NAMES[name] || name).toUpperCase();
    const e = parseDirectory(dir).find((x) => x.name === want);
    if (!e) return null;
    const out = new Uint8Array(e.len);
    for (let i = 0; i < e.len; i++) out[i] = this.ftl.read(e.lba + Math.floor(i / PAGE_BYTES), i % PAGE_BYTES).data;
    return out;
  }

  // Start a command: copy `ssdCount` blocks from block `ssdLba`. 'read' copies them into RAM at
  // the DMA address, 'write' copies RAM into them. A write first runs any garbage collection the
  // flash translation layer needs (see ftl.js), then programs fresh pages.
  startDma(dir) {
    const count = Math.max(0, Math.min(this.ssdCount, LBAS - this.ssdLba));
    const len = count * PAGE_BYTES;
    const steps = dir === 'write' ? this.ftl.planGc(count) : [];
    this.dma = { active: true, dir, ptr: 0, len, lba: this.ssdLba, count, addr: this.dmaAddr, done: false, steps, step: 0, sub: 0 };
    if (dir === 'write') this.ftl.beginWrite();
    // Not part of the machine: name what is being loaded, for labels and the Snake autopilot.
    if (dir === 'read' && this.dmaAddr === RAM_START) {
      const f = this.files.find((x) => x.exec && x.lba === this.ssdLba);
      if (f) this.appName = f.name;
    }
    if (len === 0 && !steps.length) this.finishDma();
  }

  // The DMA copy is busy with the SSD's own housekeeping (garbage collection), not with RAM.
  dmaHousekeeping() {
    return this.dma.active && this.dma.dir === 'write' && this.dma.step < this.dma.steps.length;
  }

  finishDma() {
    this.dma.active = false;
    this.dma.done = true;
    if (this.dma.dir === 'write') {
      this.ftl.commitWrite();
      if (this.onFlashWritten) this.onFlashWritten();
    }
  }

  // One tick of DMA. Writes: garbage collection first if needed (copy a valid page out a byte per
  // tick, then erase its block over a few slow ticks), then program a byte per tick into fresh
  // pages. Reads: one byte per tick, from wherever the map says it lives, into RAM.
  dmaTick(ev) {
    const d = this.dma;
    if (this.dmaHousekeeping()) {
      const st = d.steps[d.step];
      if (st.op === 'copy') {
        this.ftl.copyByte(st, d.sub);
        ev.ssd = { op: 'copy', from: st.from, to: st.to, owner: st.owner, byte: d.sub };
        if (++d.sub >= PAGE_BYTES) {
          d.step++;
          d.sub = 0;
        }
      } else {
        const start = st.block * PAGES_PER_BLOCK * PAGE_BYTES;
        if (d.sub === 0) this.flash = { op: 'erase', at: -1, progress: 0, old: this.ftl.flash.slice(start, start + PAGES_PER_BLOCK * PAGE_BYTES), block: st.block };
        d.sub++;
        this.flash = { ...this.flash, progress: d.sub / ERASE_TICKS };
        ev.flash = { op: 'erase', progress: this.flash.progress };
        ev.ssd = { op: 'erase', block: st.block, progress: this.flash.progress };
        if (d.sub >= ERASE_TICKS) {
          this.ftl.erase(st.block);
          d.step++;
          d.sub = 0;
        }
      }
      if (d.len === 0 && !this.dmaHousekeeping()) this.finishDma();
      return;
    }
    const addr = (d.addr + d.ptr) & 0xffff;
    const lba = d.lba + Math.floor(d.ptr / PAGE_BYTES);
    const at = d.ptr % PAGE_BYTES;
    const inRam = addr >= RAM_START && addr < RAM_START + RAM_SIZE;
    let data;
    // Both directions go through the CPU's memory controller, in turn with the CPU's own
    // accesses: a write into RAM is posted (if the write queue has room), a read from RAM has to
    // wait for its data to come back.
    if (d.dir === 'read' && inRam && !this.writeRoom()) return;
    if (d.dir === 'write' && inRam) {
      if (!d.req) d.req = this.mc.submit({ kind: 'read', offset: addr - RAM_START, who: 'dma' });
      if (!d.req.ready) return;
    }
    if (d.dir === 'read') {
      // Read through the map, from the physical page, checked against its ECC bits.
      const r = this.ftl.read(lba, at);
      data = r.data;
      ev.ssd = { op: 'read', ppage: r.ppage, lba, at };
      if (r.status !== 'ok') ev.ecc = { where: 'flash', ...r, was: this.ftl.flash[r.ppage * PAGE_BYTES + at], ppage: r.ppage, lba, offset: at };
      if (inRam) {
        this.mc.submit({ kind: 'write', offset: addr - RAM_START, value: data, who: 'dma' });
        // The cache snoops the memory controller: a copy of this byte is now stale, so drop it.
        const line = this.cache.snoop(addr);
        if (line >= 0) ev.snoop = { line, addr };
      }
    } else {
      data = inRam ? d.req.data : 0xff;
      d.req = null;
      const ppage = this.ftl.writeByte(lba, at, data); // program: push charge into the 0 bits
      ev.ssd = { op: 'program', ppage, lba, at };
      this.flash = { op: 'program', at, lba, ppage, progress: 1, old: null };
      ev.flash = { op: 'program', at };
    }
    if (d.dir === 'read') this.flash = { op: 'read', at, lba, ppage: ev.ssd.ppage, progress: 1, old: null };
    d.ptr++;
    ev.dma = { dir: d.dir, addr, data, left: d.len - d.ptr, seq: this.pcieRxSeq };
    this.pcieRxSeq = (this.pcieRxSeq + 1) & 0xfff;
    if (d.ptr >= d.len) this.finishDma();
  }

  // The chipset's USB host: every few ticks it asks the keyboard for news. Each packet takes
  // one tick. Returns what crossed the USB wires this tick, or null.
  usbTick() {
    const u = this.usb;
    // First, enumeration: introduce the keyboard and give it address 1, one packet per tick.
    if (u.enumStep < ENUMERATION.length) {
      const st = ENUMERATION[u.enumStep++];
      if (st.kind === 'DATA' && st.data[1] === 0x05 && st.from === 'host') u.pendingAddress = st.data[2];
      if (u.enumStep === 20) u.address = u.pendingAddress; // the address takes effect after its status stage
      const packet = usbPacket(st.kind, { addr: st.addr, endp: st.endp, report: st.data, toggle: st.toggle });
      return { stage: 'enum', from: st.from, packet, say: st.say };
    }
    if (u.phase === null) {
      if (--u.timer > 0) return null;
      u.timer = USB_POLL_TICKS;
      u.phase = 'reply';
      return { stage: 'token', from: 'host', packet: usbPacket('IN') };
    }
    if (u.phase === 'reply') {
      if (!this.reports.length) {
        u.phase = null;
        return { stage: 'nak', from: 'device', packet: usbPacket('NAK') };
      }
      const r = this.reports[0];
      u.phase = 'ack';
      const report = [r.mod, 0, r.usage, 0, 0, 0, 0, 0];
      return { stage: 'data', from: 'device', report: r, packet: usbPacket('DATA', { report, toggle: u.toggle }) };
    }
    // ACK: the host checked the CRC and keeps the report.
    const r = this.reports.shift();
    u.toggle ^= 1;
    u.phase = null;
    if (r.usage) this.keyQueue.push(r);
    return { stage: 'ack', from: 'host', report: r, packet: usbPacket('ACK') };
  }

  // One clock cycle for the whole machine. Returns the CPU's bus event plus routing details.
  tick() {
    // Powering up: the rails, POWER GOOD, and the clock come up before the CPU runs.
    if (this.powerStage < POWER_UP.length) {
      const stage = this.powerStage++;
      return { kind: 'power', stage, note: POWER_UP[stage].note, detail: POWER_UP[stage].detail, cycle: this.cycle++, route: null, flow: null, before: this.cpu.snapshot() };
    }
    // The chipset's timer counts every tick once started, and raises its interrupt each period.
    const t = this.timer;
    let timerFired = false;
    if (t.on && ++t.count >= TIMER_TICKS) {
      t.count = 0;
      t.pending = true;
      t.fired++;
      timerFired = true;
    }
    // The interrupt controller's IRQ wire to the CPU, as it stands at the start of this tick.
    this.irq = this.picNext() >= 0;
    this.cpu.irqLine = this.irq;
    const before = this.cpu.snapshot();
    // The memory controller's scheduled steps for this tick go first (data arriving, the next
    // command), so the CPU sees data the tick it lands on DQ.
    this.mc.tick(this.cycle);
    const ev = this.cpu.tick();
    ev.before = before; // registers as they were when this cycle began
    ev.cycle = this.cycle++;
    // A cache hit never leaves the CPU, so it has no route across the board.
    ev.route = ev.kind === 'internal' || (ev.cache && ev.cache.hit) ? null : this.route(ev.addr);
    if (ev.route && ev.route.dev === 'cfgdata') ev.cfg = { slot: this.cfgDev, reg: this.cfgReg, kind: ev.kind, data: ev.data, device: this.pci[this.cfgDev] ? this.pci[this.cfgDev].name : null };
    if (ev.kind === 'wait') ev.route = null; // waiting moves nothing; the DDR bus is drawn from ev.dram
    ev.irq = this.irq;
    if (timerFired) ev.timer = true;
    ev.kbd = this.kbd.tick(); // the keyboard scans one row of its key matrix
    ev.usb = this.usbTick(); // after the CPU, so a key that lands now is seen next tick
    // DMA: the SSD moves the next byte of the file itself, through the chipset and the CPU's
    // memory controller, taking turns with the CPU there.
    this.dram.due(ev.cycle);
    if (this.dma.active) this.dmaTick(ev);
    ev.dram = this.mc.touch;
    // ECC found two bad bits in a byte someone read: a machine check.
    if (ev.dram && ev.dram.beats && ev.dram.ecc) this.checkMemory(RAM_START + ev.dram.beats.offset, ev.dram);
    if (ev.route && (ev.route.link === 'pcie' || ev.route.link === 'dmi')) {
      // Each direction of a link numbers its own packets (seq for ours, rseq for the replies);
      // the tag is what ties a reply to its question.
      ev.pcie = { seq: this.pcieSeq, tag: this.pcieTag, rseq: this.pcieRxSeq };
      if (this.linkNoise) {
        // Noise flips one bit of this request on its way (see noiseOnLink). The receiver's LCRC
        // check fails, it sends a NAK, and the request is replayed.
        ev.pcie.replay = { link: ev.route.link, lane: this.linkNoise.lane, at: this.linkNoise.at };
        this.linkNoise = null;
        this.replays++;
      }
      this.pcieSeq = (this.pcieSeq + 1) & 0xfff;
      this.pcieTag = (this.pcieTag + 1) & 0xff;
      if (ev.kind === 'read') this.pcieRxSeq = (this.pcieRxSeq + 1) & 0xfff;
    }
    return ev;
  }

  screenText() {
    return String.fromCharCode(...this.vram);
  }

  // How much of the SSD's current command has been copied, as a fraction.
  loadProgress() {
    return this.dma.len ? this.dma.ptr / this.dma.len : 1;
  }
}
