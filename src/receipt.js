// The receipt: everything one action cost. Started by a key press, power-on, or by hand; it counts
// every clock tick (not just the ones drawn on screen) until the machine settles back into waiting
// for a key, or until the next action starts.


const ZERO = () => ({
  ticks: 0, // clock ticks
  instructions: 0,
  interrupts: 0,
  usb: 0, // USB packets (tokens, data, handshakes)
  pcie: 0, // transaction packets (TLPs) to and from the graphics card
  dmi: 0, // ... between the CPU and the chipset
  nvme: 0, // ... between the chipset and the SSD
  spi: 0, // bytes read from the BIOS chip
  ddr: 0, // DDR commands to the RAM (ACTIVATE, READ, WRITE, PRECHARGE)
  refresh: 0, // DRAM refreshes
  flash: 0, // flash page operations (bytes read or programmed, copies, erase ticks)
  scans: 0, // key matrix rows scanned
  pixels: 0, // pixels sent to the monitor
  ecc: 0, // bad bits ECC fixed or caught, in RAM or flash
});

export class Receipt {
  constructor() {
    this.current = null;
  }

  // Start counting. `manual`: counts until the next action instead of stopping on its own.
  start(label, machine, { manual = false } = {}) {
    this.current = { label, manual, done: false, c: ZERO(), instr: machine.cpu.instrCount, irq: machine.cpu.interrupts };
  }

  // One tick's event.
  add(ev, machine) {
    const cur = this.current;
    if (!cur || cur.done) return;
    const c = cur.c;
    c.ticks++;
    // Count increments (power-on resets the CPU's own counters).
    const cpu = machine.cpu;
    c.instructions += cpu.instrCount >= cur.instr ? cpu.instrCount - cur.instr : cpu.instrCount;
    c.interrupts += cpu.interrupts >= cur.irq ? cpu.interrupts - cur.irq : cpu.interrupts;
    cur.instr = cpu.instrCount;
    cur.irq = cpu.interrupts;
    const r = ev.route;
    if (r && r.link === 'pcie') c.pcie += ev.kind === 'read' ? 2 : 1; // a read is a request and a completion
    if (r && r.link === 'dmi') {
      c.dmi += ev.kind === 'read' ? 2 : 1;
      if (r.dev === 'rom' && ev.kind === 'read') c.spi++;
      if (r.dev === 'ssd') c.nvme += ev.kind === 'read' ? 2 : 1;
    }
    if (ev.dma) {
      // The SSD moves a byte by itself: a write into RAM is one packet on each link; reading RAM
      // (saving) is a request and a completion on each.
      const n = ev.dma.dir === 'write' ? 2 : 1;
      c.nvme += n;
      c.dmi += n;
    }
    if (ev.usb) c.usb++;
    if (ev.ecc || (ev.dram && ev.dram.ecc)) c.ecc++;
    // A replay adds a NAK and the resent packet on the link that was hit.
    if (ev.pcie && ev.pcie.replay) c[ev.pcie.replay.link === 'pcie' ? 'pcie' : 'dmi'] += 2;
    if (ev.dram && ev.dram.cmd) {
      if (ev.dram.cmd === 'REF') c.refresh++;
      else c.ddr++;
    }
    if (ev.ssd) c.flash++;
    if (ev.kbd) c.scans++;
    if (ev.kind !== 'power') c.pixels += 256; // the GPU sends 32 slices of 8 pixels per tick once out of reset
    if (!cur.manual && c.ticks > 2 && machine.idleForKey()) cur.done = true;
  }
}
