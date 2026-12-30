// Turns each clock cycle into "what is every wire doing right now".
//
// Every trace on the board is a `line`. Each cycle, a line gets an `act` (activity) describing
// how it changes during that cycle, with time t running 0..1 across the cycle and position s
// running 0..1 along the trace from its upstream end (CPU side or chipset side):
//
//   type 0 "level"  : a parallel wire flips from `old` to `new`. The change starts at t0 and the
//                     wavefront takes tt of a cycle to cross the wire, starting from end `from`.
//   type 1 "serial" : a serial lane sends `n` bits (`bits`, first bit first). The train enters at
//                     t0 and has fully left the wire by t1. `inv` marks the minus wire of a pair.
//   type 2 "window" : high while (t - s*tt) is inside [t0, t1). With `wrap`, it repeats every
//                     cycle, which is exactly a clock signal.
//
// The renderer feeds these to a shader per trace. At high clock speeds each line also keeps a
// running average brightness, because individual pulses blur together (like they do for real).

import { aluGates, gateTime } from './alu-gates.js';
import { tlp, ackDllp, nakDllp, busAddress } from './pcie.js';
import { Scrambler, dataBlocks, trainingBits } from './pcie-phy.js';
import { POWER_UP } from './power.js';
import { sliceInfo, SLICES_PER_TICK } from './gpu.js';
import { PLL_MULT } from './power.js';
import { toWords } from './usb.js';
import { spiBits, packBits, SPI_WINDOW } from './spi.js';
import { MATRIX_ROWS, MATRIX_COLS } from './keylayout.js';
import { routineLine, routinePacket } from './story.js';
import { ddrSay, DDR_CMDS, DDR_CMD_LINES, DDR_ADDR_BITS } from './ddr.js';

export const COLORS = {
  addr: 0x00e5ff,
  data: 0xff8a1f,
  ctrl: 0xffe14d,
  clock: 0x7dff4d,
  serial: 0xd65cff,
  video: 0x6fa8ff,
  power: 0xff3d6e, // standby power
};

const lines = [];
const byId = new Map();

// How much of a wire's light is the story rather than housekeeping (see story.js): `focus` runs
// from 0 to 1, and the simple view fades wires by it.
function resetFocus(line) {
  line.routine = false;
  line.routineAcc = 0;
  line.storyHit = 0;
  line.storyPeak = 0;
  line.storyShare = 1;
  line.focus = 1;
}

function def(id, group, name, kind, color, desc) {
  const line = { id, group, name, kind, color, desc, level: 0, act: null, avg: 0, acc: 0, tail: 0, peak: 0, hit: 0, bl: 0.05 };
  resetFocus(line);
  lines.push(line);
  byId.set(id, line);
}

// Clock crystal to CPU.
def('clk', 'clk', 'BCLK (100 MHz reference clock)', 'level', COLORS.clock, 'The heartbeat, from the clock generator: 100 million cycles a second. The CPU never runs at this speed: its PLL multiplies it by 30 inside the chip to make the 3 GHz core clock, so one cycle on this wire is 30 CPU ticks (15 high, 15 low). Fast clocks stay inside chips; a 3 GHz clock on a board trace would be hard to keep clean.');

// Interrupt request: the chipset's way of tapping the CPU on the shoulder.
// Power control, the ATX way. The PSU's 5 V standby rail (5VSB) is alive whenever the PC is
// plugged in, even switched off, and powers a small corner of the chipset that watches the
// power button. Pressing it pulls PWRBTN# low for a moment; the chipset answers by pulling
// PS_ON# low, which tells the PSU to switch on its main outputs. When they are steady the PSU
// raises PWR_OK, and only then does the chipset release the CPU from reset (RESET# goes high).
// The # means "active low": the signal does its job when the wire is pulled to 0.
def('pwr.sb5', 'pwr', '5VSB (standby power)', 'level', COLORS.power, 'The PSU\'s 5 V standby rail. It stays on whenever the PC is plugged in, even when it is "off", so the chipset can watch the power button (and the keyboard, for wake-on-key).');
def('pwr.btn', 'pwr', 'PWRBTN# (power button)', 'level', COLORS.ctrl, 'Active low. The button is a momentary switch: pressing it pulls this wire to 0 for a moment. It does not switch any power itself; it only asks the chipset.');
def('pwr.pson', 'pwr', 'PS_ON# (power supply on)', 'level', COLORS.ctrl, 'Active low. The chipset pulls this wire to 0 to tell the PSU "switch on your main outputs". Left high (1), the PSU stays in standby.');
def('pwr.ok', 'pwr', 'PWR_OK (power good)', 'level', COLORS.ctrl, 'The PSU raises this once 12 V, 5 V, and 3.3 V are up and steady. Until then nothing may start.');
def('pwr.rst', 'pwr', 'RESET# (CPU reset)', 'level', COLORS.ctrl, 'Active low. The chipset holds the CPU in reset (0) until power is good and the clock is running, then releases it (1). The CPU then reads its reset vector.');
for (const id of ['pwr.sb5', 'pwr.btn', 'pwr.pson', 'pwr.ok', 'pwr.rst']) byId.get(id).hold = true;
// Their levels while plugged in but switched off.
const STANDBY = { 'pwr.sb5': 1, 'pwr.btn': 1, 'pwr.pson': 1, 'pwr.ok': 0, 'pwr.rst': 0 };

def('irq', 'irq', 'IRQ (interrupt request)', 'level', COLORS.ctrl, 'The chipset raises this wire when a key arrives or the SSD finishes a copy. The CPU finishes its current instruction, saves its place, and runs the BIOS interrupt handler. Without it, the CPU would have to keep asking "anything new?" (polling), burning time and power.');

// The RAM bus: DDR, the one wide, truly parallel bus on a modern board (see ddr.js). Commands
// are combinations of four active-low wires; the address is sent in two halves, row then column.
def('ram.ck', 'ram', 'DDR clock (CK)', 'window', COLORS.clock, 'The memory clock. Every command and every byte on the RAM bus is timed by it. (Real DDR moves data on both its rising and falling edges: Double Data Rate.)');
const DDR_WIRES = {
  cs: ['CS# (chip select)', 'Active low: pulled low, it tells this RAM stick "the command on the other wires is for you".'],
  ras: ['RAS# (row address strobe)', 'Active low. Low together with CS# means ACTIVATE (open a row) or, with WE# also low, PRECHARGE (close it), or with CAS# also low, REFRESH.'],
  cas: ['CAS# (column address strobe)', 'Active low. Low with CS# means READ or WRITE a column of the open row (WE# decides which).'],
  we: ['WE# (write enable)', 'Active low. Low with CAS# means WRITE; high means READ. Low with RAS# means PRECHARGE.'],
};
for (const [k, [name, desc]] of Object.entries(DDR_WIRES)) {
  def(`ram.${k}`, 'ram', name, 'level', COLORS.ctrl, `${desc} Idle, it rests high (1).`);
  byId.get(`ram.${k}`).hold = true;
}
for (let i = 0; i < 5; i++) {
  def(`ram.a${i}`, 'ram', `DDR address bit ${i}`, 'level', COLORS.addr, 'Shared address wires: they carry the row number (inside its bank) with ACTIVATE, then the column number with READ or WRITE. Sending the address in two halves halves the number of wires.');
}
for (let i = 0; i < 2; i++) {
  def(`ram.ba${i}`, 'ram', `BA${i} (bank address bit ${i})`, 'level', COLORS.addr, 'Which of the 4 banks a command is for. Each bank has its own sense amps, so each can keep a different row open.');
}
def('ram.ap', 'ram', 'A10/AP (auto-precharge, all banks)', 'level', COLORS.addr, 'High with PRECHARGE: close every bank at once (done before a refresh). With READ or WRITE it would close the row right after; this memory controller leaves rows open instead, hoping the next access hits the same row.');
for (let i = 0; i < 8; i++) {
  def(`ram.dq${i}`, 'ram', `DQ${i} (data bit ${i})`, 'level', COLORS.data, 'The byte itself, in either direction: from the RAM after a READ, to the RAM with a WRITE.');
}
for (let i = 0; i < 5; i++) {
  def(`ram.cb${i}`, 'ram', `CB${i} (ECC check bit ${i})`, 'level', COLORS.ctrl, 'ECC check bits, to and from the ninth chip on the stick. They travel with every byte while ECC is on: the memory controller computes them on a write and checks the byte against them on a read. Quiet while ECC is off.');
}
def('ram.dqs', 'ram', 'DQS (data strobe)', 'window', COLORS.clock, 'Toggles alongside the data, sent by whoever is sending it: a byte is taken as it rises and another as it falls (double data rate), so the receiver knows exactly when to sample the DQ wires.');

// Serial links send packets of bits one after another over differential pairs (a + and a - wire
// carrying opposite signals). TX goes away from the CPU or chipset, RX comes back.
function serialLink(group, label, lanes, desc) {
  for (let l = 0; l < lanes; l++) {
    for (const dir of ['tx', 'rx']) {
      for (const pol of ['p', 'n']) {
        def(
          `${group}.${dir}${l}${pol}`,
          group,
          `${label} lane ${l} ${dir.toUpperCase()}${pol === 'p' ? '+' : '-'}`,
          'serial',
          COLORS.serial,
          desc,
        );
      }
    }
  }
}
const PCIE_DESC = 'Every request is a packet (a TLP): a framing token with the length and sequence number, a 3-dword header (what kind, who asked, a tag, the address), the data, and a 32-bit checksum. Bytes are dealt across the lanes like cards, and each lane sends them as scrambled 130-bit blocks (a 2-bit header and 16 bytes), so the bits look random on purpose. The other side answers each packet with a small ACK, or a NAK if it arrived damaged. TX goes out, RX comes back; each lane is a + and - pair carrying opposite signals. At power-on the link trains first, at 2.5 GT/s, before switching to full speed.';
serialLink('pcie', 'PCIe', 4, `CPU to graphics card, 4 lanes. ${PCIE_DESC}`);
serialLink('dmi', 'DMI', 2, `CPU to chipset, 2 lanes. DMI is PCIe underneath. ${PCIE_DESC}`);
serialLink('nvme', 'NVMe', 2, `Chipset to SSD, 2 PCIe lanes. ${PCIE_DESC}`);

// SPI: the slow four-wire link real BIOS chips use.
def('spi.sck', 'spi', 'SPI clock', 'serial', COLORS.clock, 'Ticks once per bit sent to or from the BIOS chip.');
def('spi.cs', 'spi', 'SPI chip select', 'window', COLORS.ctrl, 'Wakes the BIOS chip up for a transfer.');
def('spi.mosi', 'spi', 'SPI MOSI (to BIOS)', 'serial', COLORS.serial, 'Command and address going to the BIOS chip.');
def('spi.miso', 'spi', 'SPI MISO (from BIOS)', 'serial', COLORS.data, 'The byte coming back from the BIOS chip.');

// USB to the keyboard.
const USB_DESC = 'Bits go least significant first, NRZI encoded: a 0 flips the wire, a 1 leaves it alone. After six 1s in a row a 0 is stuffed in so the receiver stays in step. Each packet ends with both wires low (SE0).';
def('usb.dp', 'usb', 'USB D+', 'serial', COLORS.serial, `Half of the USB data pair, on the board. ${USB_DESC}`);
def('usb.dn', 'usb', 'USB D-', 'serial', COLORS.serial, `The other half: the mirror image of D+, except at the end of a packet when both go low. ${USB_DESC}`);
def('usb.cable', 'usb', 'USB cable (D+ shown)', 'serial', COLORS.serial, `A USB 2 cable has four wires: 5 V power, ground, D+, and D-. The chipset asks the keyboard "anything new?" every few ticks; it answers NAK (no) or sends an 8-byte report holding the key code. ${USB_DESC}`);

// Inside the keyboard: its key matrix (see keylayout.js and kbdmcu.js). The keyboard's controller
// drives one row wire at a time and reads the column wires; a key that is down joins its row to
// its column, so that column answers. (Electrically both are active low; lit here means "driven"
// for a row and "answering" for a column.)
for (let r = 0; r < MATRIX_ROWS; r++) {
  def(`kbd.r${r}`, 'kbdm', `Key matrix row ${r}`, 'level', COLORS.addr, 'A row wire of the keyboard\'s key matrix. The keyboard\'s controller drives one row at a time, round and round, a full scan every few ticks.');
}
for (let c = 0; c < MATRIX_COLS; c++) {
  def(`kbd.c${c}`, 'kbdm', `Key matrix column ${c}`, 'level', COLORS.data, 'A column wire of the key matrix. The controller reads every column while it drives a row: a column answers when the key where it crosses that row is down.');
}

// On the GPU card: GPU chip to its video memory.
for (let i = 0; i < 8; i++) {
  def(`vbus.d${i}`, 'vbus', `VRAM data bit ${i}`, 'level', COLORS.data, 'Between the GPU and its video memory. The GPU stores characters the CPU sends, and its scanout reads them back over and over to redraw the screen.');
}

// GPU to monitor. Monitors are redrawn constantly, so this never stops.
for (let i = 0; i < 4; i++) {
  def(`video.l${i}`, 'video', `DisplayPort lane ${i}`, 'serial', COLORS.video, 'The actual pixels, lit = 1, as the GPU scans the screen. Each tick 32 slices of 8 pixels are dealt across the four lanes. The monitor is redrawn nonstop, whether anything changed or not.');
}
def('video.cable', 'video', 'Display cable (lane 0 shown)', 'serial', COLORS.video, 'The pixels on their way to the monitor, lit = 1. The monitor is redrawn nonstop, whether anything changed or not.');

// --- Inside the CPU ---------------------------------------------------------------------------
// The registers that can put an address out, and every register on the internal data bus.
export const ADDR_REGS = ['pc', 'sp', 'x', 'y', 'tmp'];
export const REGS = ['pc', 'sp', 'x', 'y', 'tmp', 'ir', 'b', 'a'];

for (let i = 0; i < 16; i++) {
  def(`cpu.a${i}`, 'cpu', `Internal address bus bit ${i}`, 'level', COLORS.addr, 'Carries an address from a register to the bus interface, which sends it out of the chip.');
}
for (let i = 0; i < 8; i++) {
  def(`cpu.d${i}`, 'cpu', `Internal data bus bit ${i}`, 'level', COLORS.data, 'Carries bytes between the registers, the ALU, and the bus interface.');
}
for (let i = 0; i < 8; i++) {
  def(`cpu.ina${i}`, 'cpu', `ALU input A, bit ${i}`, 'level', COLORS.data, 'The first number going into the ALU, wired straight from the A register (or the register being counted up or down).');
}
for (let i = 0; i < 8; i++) {
  def(`cpu.inb${i}`, 'cpu', `ALU input B, bit ${i}`, 'level', COLORS.data, 'The second number going into the ALU, taken off the data bus.');
}
for (let i = 0; i < 8; i++) {
  def(`cpu.out${i}`, 'cpu', `ALU result, bit ${i}`, 'level', COLORS.data, 'The answer coming out of the ALU and onto the data bus.');
}
for (const r of ADDR_REGS) {
  def(`cpu.port.${r}.a`, 'cpu', `${r.toUpperCase()} to address bus`, 'window', COLORS.ctrl, 'Lights when this register puts its value onto the address bus.');
}
for (const r of REGS) {
  def(`cpu.port.${r}.d`, 'cpu', `${r.toUpperCase()} to data bus`, 'window', COLORS.ctrl, 'Lights when this register sends a byte onto the data bus or grabs one off it.');
}
def('cpu.ctl.dec', 'cpu', 'Instruction register to decoder', 'window', COLORS.ctrl, 'A freshly fetched opcode going to the decoder, which works out what the instruction means.');
def('cpu.ctl.alu', 'cpu', 'Decoder to ALU', 'window', COLORS.ctrl, 'The decoder telling the ALU which operation to do.');
def('cpu.ctl.rd', 'cpu', 'Decoder to bus interface: READ', 'window', COLORS.ctrl, 'Tells the bus interface to fetch a byte from outside the chip.');
def('cpu.ctl.wr', 'cpu', 'Decoder to bus interface: WRITE', 'window', COLORS.ctrl, 'Tells the bus interface to send a byte out of the chip.');

// --- Inside the ALU: logic gate wiring (see alu-gates.js) --------------------------------------
// Gate wires keep their last value between ALU ticks, like real logic would.
function gateWire(id, name, color, desc) {
  def(id, 'gate', name, 'level', color, desc);
  byId.get(id).hold = true;
}
gateWire('g.sub', 'SUBTRACT control', COLORS.ctrl, 'From the decoder: 1 means subtract. It flips every bit of B and adds 1 through bit 0\'s carry input.');
for (let i = 0; i < 8; i++) {
  gateWire(`g.a${i}`, `A bit ${i}`, COLORS.addr, 'One bit of the first number.');
  gateWire(`g.b${i}`, `B bit ${i}`, COLORS.addr, 'One bit of the second number.');
  gateWire(`g.x${i}`, `B bit ${i}, flipped if subtracting`, COLORS.data, 'XOR with SUBTRACT: B passes through for an add and comes out flipped for a subtract.');
  gateWire(`g.s${i}`, `A XOR B, bit ${i}`, COLORS.data, 'Adding two bits without the carry: 1 + 0 = 1, but 1 + 1 = 0 (and a carry).');
  gateWire(`g.g${i}`, `Carry made here, bit ${i}`, COLORS.serial, 'AND: both bits are 1, so this column makes a carry all by itself.');
  gateWire(`g.p${i}`, `Carry passed along, bit ${i}`, COLORS.serial, 'AND: a carry came in and the sum so far is 1, so the carry passes through.');
  gateWire(`g.c${i + 1}`, i === 7 ? 'Carry out of bit 7' : `Carry into bit ${i + 1}`, COLORS.serial, 'OR of the two carry sources. This is the "carry the 1" that ripples from column to column.');
  gateWire(`g.r${i}`, `Result bit ${i}`, COLORS.data, 'The answer bit: the sum so far XOR the carry coming in.');
}
gateWire('g.z', 'Zero detector', COLORS.ctrl, 'NOR of all eight result bits: 1 only when every bit of the answer is 0. Sets the Z flag.');
gateWire('g.cf', 'Carry flag', COLORS.ctrl, 'Carry out XOR SUBTRACT: a carry when adding, a borrow when subtracting. Sets the C flag.');

export { lines, byId };

// --- activities ------------------------------------------------------------------------------
// How long one bit really is on each serial wire. A signal travels about 15 cm per nanosecond
// on a circuit board (about 20 in a cable), so a bit is (signal speed / bit rate) long. The board
// is drawn the size of a real ATX board, about 1 scene unit = 1 cm, so these are true to scale
// for the real interfaces these links stand in for. On a fast link several bits are on the wire
// at once, each patch of copper at its own voltage; on a slow one a single bit is longer than the
// whole wire, so the entire wire flips between 0 and 1 together.
export const LINKS = {
  pcie: { rate: 16e9, what: 'PCIe 4.0 (16 billion bits a second per lane)' },
  nvme: { rate: 16e9, what: 'PCIe 4.0 (16 billion bits a second per lane)' },
  dmi: { rate: 8e9, what: 'DMI 3.0, which is PCIe 3.0 (8 billion bits a second per lane)' },
  video: { rate: 8.1e9, what: 'DisplayPort HBR3 (8.1 billion bits a second per lane)' },
  spi: { rate: 50e6, what: 'SPI at 50 MHz (50 million bits a second)' },
  usb: { rate: 12e6, what: 'USB full speed (12 million bits a second)' },
};
for (const l of lines) {
  const link = LINKS[l.group];
  if (l.kind !== 'serial' || !link) continue;
  const cmPerNs = l.id.endsWith('.cable') ? 20 : 15;
  l.rate = link.rate;
  l.link = link.what;
  l.bitLen = cmPerNs / (link.rate / 1e9); // scene units (cm)
}

const level = (old, nw, t0, tt, from) => ({ type: 0, old, new: nw, t0, tt, from });
// `bits` is one 32-bit number or up to twelve of them (384 bits, first bit sent = bit 0).
// `slow`: how many times longer each bit is than at the line's full speed.
const serial = (bits, n, t0, t1, from, inv = 0, slow = 0) => {
  const words = new Int32Array(12);
  if (Array.isArray(bits) || ArrayBuffer.isView(bits)) words.set(Array.from(bits).slice(0, 12));
  else words[0] = bits | 0;
  return { type: 1, words, n: Math.min(n, 384), t0, t1, from, inv, slow };
};
// Bits (first sent first) packed into serial() words.
function wordsOf(bits) {
  const w = new Int32Array(12);
  for (let i = 0; i < Math.min(bits.length, 384); i++) if (bits[i]) w[i >> 5] |= 1 << (i & 31);
  return w;
}
const bitAt = (a, i) => (a.words[i >> 5] >>> (i & 31)) & 1;
const windowAct = (t0, t1, tt, wrap) => ({ type: 2, t0, t1, tt, wrap: wrap ? 1 : 0, from: 0 });
// Two changes in one cycle: old -> mid (front from `from` at t0), then mid -> new (from `from2` at t2).
const twoStep = (old, mid, t0, tt, from, nw, t2, tt2, from2) => ({ type: 3, old, mid, new: nw, t0, tt, from, t2, tt2, from2 });
const regPort = (r) => (r ? r.replace(/(Lo|Hi)$/, '') : null);

// Send a PCIe packet's bytes over a link's lanes (both wires of each pair).
// Each lane of each direction runs its own scrambler, which keeps running from packet to packet
// (restarted when the link finishes training).
const scramblers = new Map();
function laneScramblers(group, dir, lanes) {
  const key = `${group}.${dir}`;
  if (!scramblers.has(key)) scramblers.set(key, Array.from({ length: lanes }, (_, l) => new Scrambler(l)));
  return scramblers.get(key);
}

// One lane pair: the + wire carries the bits, the - wire their opposite.
function sendLane(acts, group, dir, l, bits, t0, t1, from, slow = 0) {
  const w = wordsOf(bits);
  acts.set(`${group}.${dir}${l}p`, serial(w, bits.length, t0, t1, from, 0, slow));
  acts.set(`${group}.${dir}${l}n`, serial(w, bits.length, t0, t1, from, 1, slow));
}

// The bits a packet becomes on each lane: dealt across the lanes, then scrambled 130-bit blocks.
function laneBits(group, dir, lanes, bytes) {
  return dataBlocks(bytes, lanes, laneScramblers(group, dir, lanes));
}

function sendBytes(acts, group, dir, lanes, bytes, t0, t1, from) {
  laneBits(group, dir, lanes, bytes).forEach((bits, l) => sendLane(acts, group, dir, l, bits, t0, t1, from));
}

// Link training during power-up (see pcie-phy.js): every lane of every PCIe-style link sends the
// same stage's training sets in both directions.
const TRAIN = { dmi: { lanes: 2, gen: 3 }, pcie: { lanes: 4, gen: 4 }, nvme: { lanes: 2, gen: 4 } };
function trainLinks(acts, stage) {
  for (const [group, link] of Object.entries(TRAIN)) {
    trainingBits(stage, link).forEach(({ tx, rx, slow }, l) => {
      if (stage === 'detect') {
        // The transmitter nudges its lane's voltage; a receiver's termination slows the settling.
        for (const [dir, from] of [['tx', 0], ['rx', 1]]) {
          acts.set(`${group}.${dir}${l}p`, windowAct(0.1, 0.45, 0.2, false));
          acts.set(`${group}.${dir}${l}n`, windowAct(0.1, 0.45, 0.2, false));
          acts.get(`${group}.${dir}${l}p`).from = from;
          acts.get(`${group}.${dir}${l}n`).from = from;
        }
        return;
      }
      sendLane(acts, group, 'tx', l, tx, 0.02, 0.98, 0, slow > 1 ? slow : 0);
      sendLane(acts, group, 'rx', l, rx, 0.02, 0.98, 1, slow > 1 ? slow : 0);
    });
    // Training ends with the scramblers starting fresh, in step on both ends.
    if (stage === 'l0') {
      scramblers.delete(`${group}.tx`);
      scramblers.delete(`${group}.rx`);
    }
  }
}

// The two ends of each link, for describing who is talking to whom.
const ENDS = {
  dmi: ['CPU', 'chipset', 'DMI'],
  pcie: ['CPU', 'graphics card', 'PCIe'],
  nvme: ['chipset', 'SSD', 'NVMe'],
};

// One PCIe-style transaction on a link. Reads: a Memory Read request goes out (TX), and a
// Completion with Data comes back (RX). Writes: a Memory Write goes out and an ACK comes back.
// [t0, t1] is the slice of the tick the transaction gets. Returns the packets, described.
// The chipset only passes things on, so on its link the request is over before the trip beyond it
// starts (0.3 of a tick in), and the reply waits until that trip is done (0.68 at the latest).
const TIMES = {
  dmi: { read: [0.28, 0.7], write: [0.28, 0.34], cfg: [0.28, 0.7] },
  other: { read: [0.42, 0.5], write: [0.6, 0.65], cfg: [0.45, 0.52] },
};

function pcieTransaction(acts, group, lanes, ev, bus, dev, t0, t1, cfgType = 0) {
  const { seq, tag, rseq } = ev.pcie;
  if (ev.cfg) return cfgTransaction(acts, group, lanes, ev, t0, t1, cfgType);
  const data = ev.data;
  const span = t1 - t0;
  const [near, far, link] = ENDS[group];
  const read = ev.kind === 'read';
  const [over, back] = (TIMES[group] || TIMES.other)[read ? 'read' : 'write'];
  // `t`: when each packet is on the wire, as part of the tick.
  const tx = { link, lanes, dir: 'TX', from: near, to: far, dev, t: [t0, t0 + span * over] };
  const rx = { link, lanes, dir: 'RX', from: far, to: near, dev, t: [t0 + span * back, t1] };
  if (ev.pcie.replay && ev.pcie.replay.link === group) return replayTransaction(acts, group, lanes, ev, bus, dev, t0, t1, tx, rx);
  if (read) {
    const req = tlp('MRd', { seq, tag, bus });
    const cpl = tlp('CplD', { seq: rseq, tag, bus, data });
    sendBytes(acts, group, 'tx', lanes, req.bytes, ...tx.t, 0);
    sendBytes(acts, group, 'rx', lanes, cpl.bytes, ...rx.t, 1);
    return [{ ...tx, ...req.info }, { ...rx, ...cpl.info }];
  }
  const req = tlp('MWr', { seq, tag, bus, data });
  const ack = ackDllp(seq);
  sendBytes(acts, group, 'tx', lanes, req.bytes, ...tx.t, 0);
  sendBytes(acts, group, 'rx', lanes, ack.bytes, ...rx.t, 1);
  return [{ ...tx, ...req.info }, { ...rx, ...ack.info }];
}

// A configuration access: Configuration Read or Write to the device's slot, answered by a
// Completion (with the byte, for a read). Type 1 on a link that leads to a bridge (the chipset
// passes it on as type 0 to the device below it).
function cfgTransaction(acts, group, lanes, ev, t0, t1, type) {
  const { seq, tag, rseq } = ev.pcie;
  const span = t1 - t0;
  const [near, far, link] = ENDS[group];
  const c = ev.cfg;
  const read = c.kind === 'read';
  const req = tlp(`Cfg${read ? 'Rd' : 'Wr'}${type}`, { seq, tag, bus: c.reg, dev: c.slot, data: ev.data });
  const cpl = read ? tlp('CplD', { seq: rseq, tag, bus: c.reg, data: ev.data }) : tlp('Cpl', { seq: rseq, tag, bus: c.reg });
  const [over, back] = (TIMES[group] || TIMES.other).cfg;
  const out = [t0, t0 + span * over];
  const home = [t0 + span * back, t1];
  sendBytes(acts, group, 'tx', lanes, req.bytes, ...out, 0);
  sendBytes(acts, group, 'rx', lanes, cpl.bytes, ...home, 1);
  return [
    { link, lanes, dir: 'TX', from: near, to: far, dev: 'cfg', t: out, ...req.info, device: c.device },
    { link, lanes, dir: 'RX', from: far, to: near, dev: 'cfg', t: home, ...cpl.info, device: c.device },
  ];
}

// The same transaction, but noise flipped one bit of the request on the way. The receiver's
// LCRC check fails, so it answers NAK ("everything after #seq-1, again"); the sender still has
// the packet in its replay buffer and sends it again; this time it checks out.
function replayTransaction(acts, group, lanes, ev, bus, dev, t0, t1, tx, rx) {
  const { seq, tag, rseq } = ev.pcie;
  const { lane, at } = ev.pcie.replay;
  const span = t1 - t0;
  const read = ev.kind === 'read';
  const req = read ? tlp('MRd', { seq, tag, bus }) : tlp('MWr', { seq, tag, bus, data: ev.data });
  const reply = read ? tlp('CplD', { seq: rseq, tag, bus, data: ev.data }) : ackDllp(seq);
  const nak = nakDllp((seq - 1) & 0xfff);
  const first = laneBits(group, 'tx', lanes, req.bytes);
  const again = laneBits(group, 'tx', lanes, req.bytes);
  const l = lane % lanes;
  // The flipped bit lands somewhere in this lane's share of the packet (after the sync header).
  const share = Math.ceil(req.bytes.length / lanes) * 8;
  first[l][2 + (at % share)] ^= 1;
  const back1 = laneBits(group, 'rx', lanes, nak.bytes);
  const back2 = laneBits(group, 'rx', lanes, reply.bytes);
  for (let i = 0; i < lanes; i++) {
    sendLane(acts, group, 'tx', i, [...first[i], ...again[i]], t0, t0 + span * 0.78, 0);
    sendLane(acts, group, 'rx', i, [...back1[i], ...back2[i]], t0 + span * 0.22, t1, 1);
  }
  return [
    { ...tx, ...req.info, bad: true, badLane: l, t: [t0, t0 + span * 0.3] },
    { ...rx, ...nak.info, t: [t0 + span * 0.3, t0 + span * 0.45] },
    { ...tx, ...req.info, replay: true, t: [t0 + span * 0.45, t0 + span * 0.75] },
    { ...rx, ...reply.info, t: [t0 + span * 0.75, t1] },
  ];
}

// One tick of the DDR bus (see ddr.js and memctl.js): at most one command, pulsed on the
// command wires with its bank and address, and maybe two data beats on DQ (one as DQS rises, one
// as it falls).
function ddrBus(acts, t) {
  const lv = (id) => byId.get(id).level;
  if (t.cmd) {
    const c = DDR_CMDS[t.cmd];
    // Asserted for the first part of the tick, then back to rest (high).
    for (const k of DDR_CMD_LINES) acts.set(`ram.${k}`, twoStep(lv(`ram.${k}`), c[k], 0.02, 0.06, 0, 1, 0.7, 0.06, 0));
    if (t.cmd === 'ACT' || t.cmd === 'RD' || t.cmd === 'WR') {
      const a = t.cmd === 'ACT' ? t.row & 7 : t.col;
      for (let i = 0; i < DDR_ADDR_BITS; i++) acts.set(`ram.a${i}`, level(lv(`ram.a${i}`), (a >> i) & 1, 0, 0.08, 0));
    }
    if (t.bank !== undefined && t.cmd !== 'PREA' && t.cmd !== 'REF') {
      for (let i = 0; i < 2; i++) acts.set(`ram.ba${i}`, level(lv(`ram.ba${i}`), (t.bank >> i) & 1, 0, 0.08, 0));
    }
    acts.set('ram.ap', level(lv('ram.ap'), t.cmd === 'PREA' ? 1 : 0, 0, 0.08, 0));
  }
  const b = t.beats;
  if (b) {
    // After a READ the RAM drives the data; with a WRITE the memory controller does.
    const from = b.dir === 'read' ? 1 : 0;
    const bit = (v, i) => (v === null || v === undefined ? 0 : (v >> i) & 1);
    for (let i = 0; i < 8; i++) {
      const id = `ram.dq${i}`;
      acts.set(id, twoStep(lv(id), bit(b.bytes[0], i), 0.06, 0.08, from, bit(b.bytes[1], i), 0.52, 0.08, from));
    }
    // With ECC on, each byte's 5 check bits ride alongside it on the CB wires.
    if (b.checks && (b.checks[0] !== undefined && b.checks[0] !== null)) {
      for (let i = 0; i < 5; i++) {
        const id = `ram.cb${i}`;
        acts.set(id, twoStep(lv(id), bit(b.checks[0], i), 0.06, 0.08, from, bit(b.checks[1], i), 0.52, 0.08, from));
      }
    }
    acts.set('ram.dqs', serial([0b0101, 0, 0, 0], 4, 0.04, 0.96, from));
  }
  return { proto: 'ddr', link: 'DDR', cmd: t.cmd, say: ddrSay(t), bank: t.bank, row: t.row, col: t.col, hit: t.hit, beats: b, who: t.who };
}

// A device reading system memory by itself (DMA): a Memory Read going *up* the link (RX) early in
// the tick, and the Completion with the data coming back down (TX) late in the tick.
function upstreamRead(acts, group, lanes, seq, bus, data, upAt, downAt) {
  if (acts.has(`${group}.rx0p`) || acts.has(`${group}.tx0p`)) return [];
  const [near, far, link] = ENDS[group];
  const req = tlp('MRd', { seq, tag: seq & 0xff, bus, requester: group === 'nvme' ? 0x0300 : 0x00f8 });
  const cpl = tlp('CplD', { seq, tag: seq & 0xff, bus, data, requester: group === 'nvme' ? 0x0300 : 0x00f8 });
  sendBytes(acts, group, 'rx', lanes, req.bytes, upAt[0], upAt[1], 1);
  sendBytes(acts, group, 'tx', lanes, cpl.bytes, downAt[0], downAt[1], 0);
  return [
    { link, lanes, dir: 'RX', from: far, to: near, dev: 'ram', t: upAt, ...req.info },
    { link, lanes, dir: 'TX', from: near, to: far, dev: 'ram', t: downAt, ...cpl.info },
  ];
}

// A device writing into system memory by itself (DMA): a Memory Write coming *up* the link (RX),
// and the ACK going back down (TX). Skipped if the CPU's own traffic is using the link this tick.
function upstreamWrite(acts, group, lanes, seq, bus, data, t0, t1) {
  if (acts.has(`${group}.rx0p`) || acts.has(`${group}.tx0p`)) return [];
  const [near, far, link] = ENDS[group];
  const span = t1 - t0;
  const req = tlp('MWr', { seq, tag: 0, bus, data, requester: group === 'nvme' ? 0x0300 : 0x00f8 });
  const ack = ackDllp(seq);
  sendBytes(acts, group, 'rx', lanes, req.bytes, t0, t0 + span * 0.7, 1);
  sendBytes(acts, group, 'tx', lanes, ack.bytes, t0 + span * 0.72, t1, 0);
  return [
    { link, lanes, dir: 'RX', from: far, to: near, dev: 'ram', t: [t0, t0 + span * 0.7], ...req.info },
    { link, lanes, dir: 'TX', from: near, to: far, dev: 'ram', t: [t0 + span * 0.72, t1], ...ack.info },
  ];
}

// Expected brightness of one line over a whole cycle, used for the high-speed average.
function cycleBrightness(line, a) {
  if (!a) return line.kind === 'level' ? line.level : 0;
  if (a.type === 0) {
    const mid = Math.min(1, a.t0 + a.tt * 0.5);
    return a.old * mid + a.new * (1 - mid);
  }
  if (a.type === 3) {
    const m1 = Math.min(1, a.t0 + a.tt * 0.5);
    const m2 = Math.min(1, a.t2 + a.tt2 * 0.5);
    return a.old * m1 + a.mid * (m2 - m1) + a.new * (1 - m2);
  }
  if (a.type === 1) {
    let ones = 0;
    for (let i = 0; i < a.n; i++) ones += a.inv ? 1 - bitAt(a, i) : bitAt(a, i);
    const train = a.n * line.bl;
    const coverage = (a.t1 - a.t0) * (train / (1 + train));
    return (ones / Math.max(1, a.n)) * coverage * 0.85;
  }
  return a.t1 - a.t0;
}

export class SignalModel {
  constructor() {
    this.lines = lines;
    this.story = null; // line groups a tour is talking about, which the simple view never fades
    this.reset();
  }

  reset() {
    for (const l of lines) {
      l.level = 0;
      l.act = null;
      l.avg = 0;
      l.acc = 0;
      l.tail = 0;
      l.peak = 0;
      l.hit = 0;
      resetFocus(l);
    }
    this.samples = 0;
    this.lastPackets = [];
    this.chipAcc = {};
    this.chipHits = {};
    this.lastEvent = null;
    this.standby();
  }

  // Apply one cycle's bus event. `vram` is the graphics card's memory, for the video stream.
  apply(ev, vram) {
    const acts = new Map();
    const packets = [];
    const hits = { cpu: ev.kind !== 'power' && (ev.kind !== 'internal' || !ev.note || !ev.note.startsWith('Halted')) };

    // The clock runs from the moment the crystal starts (late in the power-up sequence).
    const powerGood = ev.kind !== 'power' || ev.stage >= POWER_UP.findIndex((s) => s.id === 'clock');
    if (powerGood) {
      // The 100 MHz reference: one cycle per PLL_MULT CPU ticks. During power-up each stage is
      // shown as one step, so it just pulses.
      if (ev.kind === 'power') acts.set('clk', windowAct(0, 0.5, 0.35, true));
      else {
        const lv = byId.get('clk').level;
        acts.set('clk', level(lv, ev.cycle % PLL_MULT < PLL_MULT / 2 ? 1 : 0, 0, 0.3, 0));
      }
      acts.set('ram.ck', windowAct(0, 0.5, 0.35, true));
      // The DDR command wires rest high (no command) once the memory controller is powered.
      for (const k of DDR_CMD_LINES) acts.set(`ram.${k}`, level(byId.get(`ram.${k}`).level, 1, 0, 0.3, 0));
    }

    const r = ev.route;
    if (r && r.link === 'ram') {
      hits.ram = true; // the DDR commands and the byte are drawn from ev.dram, below
    } else if (r && r.link === 'dmi') {
      hits.chipset = true;
      packets.push(...pcieTransaction(acts, 'dmi', 2, ev, busAddress(r.dev, ev.addr), r.dev, 0, 1, 1));
      if (r.dev === 'rom' && ev.kind === 'read') {
        hits.bios = true;
        // SPI READ: command $03 and a 24-bit address out, the byte back, 40 clocks (see spi.js).
        const { mosi, miso } = spiBits(ev.addr, ev.data);
        const w = SPI_WINDOW;
        acts.set('spi.cs', windowAct(w.t0, w.t1, 0.05, false));
        acts.set('spi.sck', serial([0x55555555, 0x55555555, 0x5555, 0], 80, w.t0, w.t1, 0));
        acts.set('spi.mosi', serial(packBits(mosi), 32, w.t0, w.split, 0));
        acts.set('spi.miso', serial(packBits(miso), 8, w.split, w.t1, 1));
        packets.push({ proto: 'spi', link: 'SPI', t: [w.t0, w.split, w.t1], addr: ev.addr, data: ev.data });
      } else if (r.dev === 'ssd' || r.dev === 'cfgdata') {
        hits.ssd = true;
        // The chipset passes the request on to the SSD over its own PCIe lanes.
        packets.push(...pcieTransaction(acts, 'nvme', 2, ev, busAddress('nvme', ev.addr), 'ssd', 0.3, 0.62));
      } else if (r.dev === 'kbd') {
        hits.kbdctl = true;
      }
    } else if (r && r.link === 'pcie') {
      hits.gpu = true;
      packets.push(...pcieTransaction(acts, 'pcie', 4, ev, busAddress('vram', ev.addr), 'vram', 0, 0.9));
      if (ev.kind === 'write' && r.dev === 'vram') {
        for (let i = 0; i < 8; i++) {
          const l = byId.get(`vbus.d${i}`);
          acts.set(l.id, level(l.level, (ev.data >> i) & 1, 0.6, 0.2, 0));
        }
        hits.vram = true;
      }
    }

    // The keyboard scans one row of its key matrix; any key down in that row makes its column answer.
    if (ev.kbd) {
      acts.set(`kbd.r${ev.kbd.row}`, windowAct(0.05, 0.95, 0.04, false));
      for (const c of ev.kbd.closed) acts.set(`kbd.c${c}`, windowAct(0.2, 0.95, 0.04, false));
      if (ev.kbd.closed.length) hits.keyboard = true;
    }

    // USB: the host's packets (IN, ACK) go out to the keyboard, the keyboard's (DATA, NAK) come
    // back. The board traces run chipset -> USB header, the cable header -> keyboard.
    if (ev.usb) {
      const { packet, from } = ev.usb;
      const toDevice = from === 'host';
      const board = toDevice ? [0, 0.45] : [0.5, 0.98];
      const cable = toDevice ? [0.4, 0.98] : [0, 0.55];
      const dir = toDevice ? 0 : 1;
      acts.set('usb.dp', serial(packet.dp, packet.n, board[0], board[1], dir));
      acts.set('usb.dn', serial(packet.dn, packet.n, board[0], board[1], dir));
      acts.set('usb.cable', serial(packet.dp, packet.n, cable[0], cable[1], dir));
      if (!toDevice) hits.keyboard = true;
      packets.push({ ...packet.info, link: 'USB', t: [0, 0.98], dir: toDevice ? 'out' : 'in', from: toDevice ? 'chipset' : 'keyboard', to: toDevice ? 'keyboard' : 'chipset', say: ev.usb.say });
    }

    // DMA: the SSD writes a byte of the app into RAM by itself. SSD -> chipset (NVMe), chipset ->
    // CPU (DMI), then the CPU's memory controller writes it into RAM, all while the core sleeps.
    if (ev.dma) {
      const { addr, data, seq, dir } = ev.dma;
      const bus = busAddress('ram', addr);
      const writing = dir === 'write'; // RAM -> SSD (saving), else SSD -> RAM (loading)
      if (writing) {
        // The SSD asks for the byte, the request climbs to the memory controller, RAM is read,
        // and the data comes back down.
        packets.push(...upstreamRead(acts, 'nvme', 2, seq, bus, data, [0, 0.22], [0.78, 1]));
        packets.push(...upstreamRead(acts, 'dmi', 2, seq, bus, data, [0.18, 0.42], [0.58, 0.8]));
      } else {
        packets.push(...upstreamWrite(acts, 'nvme', 2, seq, bus, data, 0, 0.32));
        packets.push(...upstreamWrite(acts, 'dmi', 2, seq, bus, data, 0.28, 0.62));
      }
      hits.ssd = hits.chipset = hits.ram = true;
    }
    if (ev.flash && ev.flash.op === 'erase') hits.ssd = true;

    // DDR: whatever the memory controller did on the bus this tick (for the CPU, for DMA, or a
    // refresh): a command, data beats, or both.
    if (ev.dram) {
      packets.push(ddrBus(acts, ev.dram));
      hits.ram = true;
    }

    // The power-up handshake, one step per power stage (see power.js).
    if (ev.kind === 'power') {
      const lv = (id) => byId.get(id).level;
      const id = POWER_UP[ev.stage].id;
      if (POWER_UP[ev.stage].train) {
        trainLinks(acts, POWER_UP[ev.stage].train);
        hits.chipset = true;
        hits.gpu = true;
        hits.ssd = true;
      }
      if (id === 'button') {
        // The button pulls PWRBTN# low for a moment; the chipset answers by pulling PS_ON# low.
        acts.set('pwr.btn', twoStep(lv('pwr.btn'), 0, 0.02, 0.08, 0, 1, 0.4, 0.08, 0));
        acts.set('pwr.pson', level(lv('pwr.pson'), 0, 0.5, 0.15, 1));
        hits.chipset = true;
      }
      if (id === 'pwrok') acts.set('pwr.ok', level(lv('pwr.ok'), 1, 0.2, 0.2, 0));
      if (id === 'reset') acts.set('pwr.rst', level(lv('pwr.rst'), 1, 0.3, 0.2, 0));
    }

    // The IRQ wire, driven by the chipset end.
    const irqLine = byId.get('irq');
    acts.set('irq', level(irqLine.level, ev.irq ? 1 : 0, 0, 0.3, 1));
    if (ev.flow && ev.flow.sleep) hits.cpu = false;

    this.applyInternal(ev, acts);

    // The GPU redraws the monitor forever, whatever the CPU is doing. This tick's slices of
    // pixels (see gpu.js) are dealt across the four display lanes, 8 pixels at a time, and the
    // scanout reads character codes out of VRAM (unless the CPU is writing VRAM this tick).
    if (ev.kind !== 'power') {
      const first = ev.cycle * SLICES_PER_TICK;
      const laneBits = [[], [], [], []];
      // (During blanking the lanes carry no pixels: DisplayPort sends control symbols and
      // audio there instead, which are not drawn.)
      for (let k = 0; k < SLICES_PER_TICK; k++) {
        const { bits } = sliceInfo(vram, first + k);
        const lane = laneBits[k & 3];
        for (let x = 0; x < 8; x++) lane.push((bits >> (7 - x)) & 1);
      }
      for (let i = 0; i < 4; i++) acts.set(`video.l${i}`, serial(toWords(laneBits[i]), laneBits[i].length, 0, 1, 0));
      acts.set('video.cable', serial(toWords(laneBits[0]), laneBits[0].length, 0, 1, 0));
      if (!acts.has('vbus.d0') && !sliceInfo(vram, first).blank) {
        const { code } = sliceInfo(vram, first);
        for (let i = 0; i < 8; i++) {
          const l = byId.get(`vbus.d${i}`);
          acts.set(l.id, level(l.level, (code >> i) & 1, 0.05, 0.3, 1));
        }
      }
    }

    for (const p of packets) p.routine = routinePacket(p, packets, ev, this.story);

    // Parallel wires not used this cycle are released and fall back to 0.
    for (const l of lines) {
      let a = acts.get(l.id) || null;
      if (!a && l.kind === 'level' && l.level === 1 && !l.hold) a = level(1, 0, 0, 0.3, 0);
      l.act = a;
      if (a && (a.type === 0 || a.type === 3)) l.level = a.new;
      const bright = cycleBrightness(l, a);
      l.acc += bright;
      l.routine = routineLine(l, ev, packets, this.story);
      if (l.routine) l.routineAcc += bright;
      // Peak-hold: a serial link that carried any packet this frame flashes, even if packets
      // are so rare that its average brightness rounds to nothing.
      if (a && a.type === 1) {
        l.hit = 1;
        if (!l.routine) l.storyHit = 1;
      }
    }
    this.samples++;
    for (const k in hits) if (hits[k]) this.chipAcc[k] = (this.chipAcc[k] || 0) + 1;
    this.lastEvent = ev;
    this.lastPackets = packets;
  }

  // The wires inside the CPU. Timing inside a cycle (t = 0..1):
  //   read : a register drives the address bus, the bus interface sends it out, and the byte
  //          comes back late in the cycle and is latched into a register.
  //   write: a register drives the address and the data, and the bus interface sends both out.
  //   ALU  : both inputs settle, the ALU computes, and the result rides the data bus home.
  applyInternal(ev, acts) {
    const f = ev.flow;
    const bus = (prefix, n, value, t0, tt, from) => {
      for (let i = 0; i < n; i++) {
        const l = byId.get(`${prefix}${i}`);
        acts.set(l.id, level(l.level, (value >> i) & 1, t0, tt, from));
      }
    };
    const pulse = (id, t0, t1) => acts.set(id, windowAct(t0, t1, 0.08, false));

    // Pipelining: two things in one tick. The instruction's last step uses the ALU and the
    // internal data bus, while the bus interface fetches the next opcode straight into IR.
    if (ev.overlap) {
      this.applyInternal({ kind: 'internal', phase: 'execute', note: ev.overlap.note, flow: ev.overlap.flow }, acts);
      pulse('cpu.port.pc.a', 0, 0.4);
      bus('cpu.a', 16, ev.addr, 0.02, 0.25, 0);
      pulse('cpu.ctl.rd', 0, 0.7);
      pulse('cpu.port.ir.d', 0.8, 1.0);
      pulse('cpu.ctl.dec', 0.85, 1.0);
      return;
    }

    if (ev.kind === 'read' || ev.kind === 'write') {
      const ar = regPort(f && f.addrFrom);
      if (ar) pulse(`cpu.port.${ar}.a`, 0, 0.4);
      bus('cpu.a', 16, ev.addr, 0.02, 0.25, 0);
      if (ev.kind === 'read') {
        // A cache hit answers early in the tick; anything else waits for the trip off the chip.
        const back = ev.cache && ev.cache.hit ? 0.35 : 0.72;
        pulse('cpu.ctl.rd', 0, ev.cache && ev.cache.hit ? 0.3 : 0.7);
        bus('cpu.d', 8, ev.data, back, 0.15, 1);
        const dr = regPort(f && f.dataTo);
        if (dr) pulse(`cpu.port.${dr}.d`, back + 0.1, 1.0);
        if (ev.phase === 'fetch') pulse('cpu.ctl.dec', 0.85, 1.0);
      } else {
        pulse('cpu.ctl.wr', 0, 0.7);
        const dr = regPort(f && f.dataFrom);
        if (dr) pulse(`cpu.port.${dr}.d`, 0, 0.45);
        bus('cpu.d', 8, ev.data, 0.05, 0.2, 0);
      }
      return;
    }
    if (!f) return;
    if (f.alu) {
      // The ALU's gates need time for the carry to ripple (see alu-gates.js), so the answer
      // only leaves the ALU late in the tick.
      const al = f.alu;
      pulse('cpu.ctl.alu', 0, 0.9);
      bus('cpu.ina', 8, al.inA, 0.03, 0.12, 0);
      bus('cpu.inb', 8, al.inB, 0.08, 0.12, 0);
      bus('cpu.out', 8, al.result, 0.76, 0.06, 0);
      if (al.bFrom) pulse(`cpu.port.${al.bFrom}.d`, 0, 0.3);
      for (let i = 0; i < 8; i++) {
        const l = byId.get(`cpu.d${i}`);
        const opBit = (al.inB >> i) & 1;
        const resBit = (al.result >> i) & 1;
        let a = null;
        if (al.bFrom && al.out) a = twoStep(l.level, opBit, 0.01, 0.1, 0, resBit, 0.82, 0.08, 1);
        else if (al.bFrom) a = level(l.level, opBit, 0.01, 0.1, 0);
        else if (al.out) a = level(l.level, resBit, 0.82, 0.08, 1);
        if (a) acts.set(l.id, a);
      }
      if (al.out) pulse(`cpu.port.${regPort(al.out)}.d`, 0.88, 1.0);
      // The gate schematic is the adder/subtractor; AND uses separate gates not drawn here.
      if (al.op !== '&') {
        const gates = aluGates(al.inA & 0xff, al.inB & 0xff, al.op === '+' ? 0 : 1);
        for (const id in gates.wires) {
          const w = gates.wires[id];
          const l = byId.get(id);
          acts.set(id, level(l.level, w.v, gateTime(w.level), 0.025, 0));
        }
      }
    } else if (f.move) {
      pulse(`cpu.port.${f.move.from}.d`, 0, 0.45);
      bus('cpu.d', 8, f.move.value, 0.05, 0.25, 0);
      pulse(`cpu.port.${f.move.to}.d`, 0.55, 1.0);
    }
  }

  // Called once per rendered frame. Folds the cycles sampled this frame into running averages.
  endFrame(dt) {
    const peakDecay = Math.exp(-dt / 0.35);
    for (const l of lines) {
      l.peak = Math.max(l.hit, l.peak * peakDecay);
      l.hit = 0;
      l.storyPeak = Math.max(l.storyHit, l.storyPeak * peakDecay);
      l.storyHit = 0;
    }
    if (this.samples > 0) {
      const k = 1 - Math.exp(-dt / 0.12);
      for (const l of lines) {
        l.avg += (l.acc / this.samples - l.avg) * k;
        l.storyShare = l.acc > 0 ? 1 - l.routineAcc / l.acc : l.routine ? 0 : 1;
        l.acc = 0;
        l.routineAcc = 0;
      }
      this.chipHits = {};
      for (const key in this.chipAcc) this.chipHits[key] = this.chipAcc[key] / this.samples;
      this.chipAcc = {};
      this.samples = 0;
    } else {
      this.chipHits = {};
      // No ticks (switched off): the standby wires just show their level.
      const k = 1 - Math.exp(-dt / 0.12);
      for (const l of lines) if (l.group === 'pwr') l.avg += (l.level - l.avg) * k;
    }
  }

  // Called once per rendered frame, after endFrame: ease each wire toward how much of its light
  // is the story. A rare packet that matters counts in full, however much routine traffic
  // surrounds it at high speed.
  easeFocus(dt) {
    // Quick to light up, slower to step back, so a flash is seen and nothing flickers.
    const up = 1 - Math.exp(-dt / 0.03);
    const down = 1 - Math.exp(-dt / 0.12);
    for (const l of lines) {
      const target = Math.max(l.storyShare, l.storyPeak);
      l.focus += (target - l.focus) * (target > l.focus ? up : down);
    }
  }

  // Switched off: only standby power is alive. The power wires sit at their resting levels until
  // the next power-up sequence drives them. With the plug pulled, even those go dark.
  standby(alive = this.standbyAlive ?? true) {
    this.standbyAlive = alive;
    for (const [id, level] of Object.entries(STANDBY)) {
      const v = alive ? level : 0;
      const l = byId.get(id);
      l.level = v;
      l.act = null;
      l.avg = v;
    }
  }
}

// Value of a line at position s (0..1 from upstream end) and cycle phase t. Mirrors the shader;
// used for tooltips and for the afterglow.
export function sampleLine(line, s, t) {
  const a = line.act;
  if (!a) return line.kind === 'level' ? line.level : 0;
  const p = a.from ? 1 - s : s;
  if (a.type === 0) {
    const front = (t - a.t0) / Math.max(a.tt, 1e-4);
    return p <= front ? a.new : a.old;
  }
  if (a.type === 3) {
    const p2 = a.from2 ? 1 - s : s;
    if (p2 <= (t - a.t2) / Math.max(a.tt2, 1e-4)) return a.new;
    return p <= (t - a.t0) / Math.max(a.tt, 1e-4) ? a.mid : a.old;
  }
  if (a.type === 1) {
    const bl = line.bl * (a.slow || 1);
    const f = ((t - a.t0) / Math.max(a.t1 - a.t0, 1e-4)) * (1 + a.n * bl);
    const idx = Math.floor((f - p) / bl);
    if (idx < 0 || idx >= a.n) return 0;
    const b = bitAt(a, idx);
    return a.inv ? 1 - b : b;
  }
  let tt = t - p * a.tt;
  if (a.wrap) tt -= Math.floor(tt);
  return tt >= a.t0 && tt < a.t1 ? 1 : 0;
}
