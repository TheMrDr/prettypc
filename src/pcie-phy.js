// The PCIe physical layer: how bytes actually become bits on a lane, and how a link comes up.
//
// Every link starts slow. After reset, the two ends of each link train ("LTSSM", the link
// training and status state machine): each checks that something is attached (Detect), then
// both send training sets (TS1, then TS2) at 2.5 GT/s, the speed every PCIe device ever made
// understands, until each side has locked on to the other's bits. They agree on a link number
// and number the lanes (Configuration), and the link is up (L0). Then, since both sides said
// they can go faster, they drop back into Recovery, switch to the top speed they share, tune
// each other's transmitters for the faster bits (Equalization), and come back up.
//
// At 2.5 and 5 GT/s every byte is sent as a 10-bit symbol (8b/10b encoding): the extra bits
// guarantee plenty of 0-to-1 transitions, which the receiver needs because there is no clock
// wire; it recovers the clock from the transitions. Special 10-bit symbols that no byte can
// produce (K codes, like COM) mark where things start. That costs 20% of the bandwidth.
//
// From 8 GT/s on, the lanes send 130-bit blocks instead (128b/130b): a 2-bit sync header (10 for
// data, 01 for an ordered set like a TS1) and 16 bytes. Data bytes are scrambled: XORed with a
// pseudo-random bit stream from a shift register (LFSR) that the receiver runs in step, so the
// line never sits at one level for long and its energy is spread across many frequencies. Only
// 1.5% overhead.

// --- 8b/10b -------------------------------------------------------------------------------------
// The 5b/6b and 3b/4b tables, as sent with running disparity negative (bits a b c d e i and
// f g h j, first sent first). With running disparity positive, an unbalanced code is sent
// inverted (and so are D.x.7, D.7, and D.x.3, which are balanced but have two forms).
const T6 = ['100111', '011101', '101101', '110001', '110101', '101001', '011001', '111000', '111001', '100101', '010101', '110100', '001101', '101100', '011100', '010111',
  '011011', '100011', '010011', '110010', '001011', '101010', '011010', '111010', '110011', '100110', '010110', '110110', '001110', '101110', '011110', '101011'];
const T4 = ['1011', '1001', '0101', '1100', '1101', '1010', '0110', '1110'];
const A7 = '0111'; // alternate D.x.7, used where the primary would make five equal bits in a row
const ones = (s) => [...s].filter((c) => c === '1').length;
const flip = (s) => [...s].map((c) => (c === '1' ? '0' : '1')).join('');

// Encode one symbol. Returns { bits: '10 chars', rd } with the new running disparity (-1 or +1).
export function enc8b10b(byte, k, rd) {
  const x = byte & 31;
  const y = byte >> 5;
  const rd0 = rd;
  let six = k && x === 28 ? '001111' : T6[x];
  const unb6 = ones(six) !== 3;
  if (rd > 0 && (unb6 || x === 7)) six = flip(six);
  if (unb6) rd = -rd;
  let four;
  if (y === 7 && (k || (rd < 0 && (x === 17 || x === 18 || x === 20)) || (rd > 0 && (x === 11 || x === 13 || x === 14)))) four = A7;
  else four = T4[y];
  const unb4 = ones(four) !== 2;
  if (k && x === 28 && !unb4 && y !== 3) {
    // K28.y with a balanced 3b/4b: its form follows the disparity before the symbol.
    if (rd0 > 0) four = flip(four);
  } else if (rd > 0 && (unb4 || y === 3 || y === 7)) four = flip(four);
  if (unb4) rd = -rd;
  return { bits: six + four, rd };
}

export const K = { COM: 0xbc, PAD: 0xf7, SKP: 0x1c }; // K28.5, K23.7, K28.0

// --- the Gen3+ scrambler ------------------------------------------------------------------------
// G(x) = x^23 + x^21 + x^16 + x^8 + x^5 + x^2 + 1, one LFSR per lane, each lane starting from its
// own seed (lane number mod 8) so neighboring lanes never carry the same pattern. The polynomial
// and all 8 seeds match the PCIe Base Specification as quoted in the Gen-Z PHY specification
// v1.1 (section 4.2.2). Neither source available here shows the register's exact wiring, so the
// taps are a plain Fibonacci LFSR with that polynomial: the same sequence, possibly started at a
// different point than real hardware's.
const SEEDS = [0x1dbfbc, 0x0607bb, 0x1ec760, 0x18c0db, 0x010f12, 0x19cfc9, 0x0277ce, 0x1bb807];
export class Scrambler {
  constructor(lane) {
    this.lane = lane;
    this.reset();
  }

  reset() {
    this.s = SEEDS[this.lane % SEEDS.length];
  }

  nextBit() {
    const s = this.s;
    const out = (s >> 22) & 1;
    const fb = ((s >> 22) ^ (s >> 20) ^ (s >> 15) ^ (s >> 7) ^ (s >> 4) ^ (s >> 1)) & 1;
    this.s = ((s << 1) | fb) & 0x7fffff;
    return out;
  }

  // XOR a byte's bits (bit 0 first, the order they go on the wire) with the next 8 LFSR bits.
  // The same call undoes it on the receiving end.
  byte(v) {
    let r = 0;
    for (let i = 0; i < 8; i++) r |= (((v >> i) & 1) ^ this.nextBit()) << i;
    return r;
  }
}

export const SYNC_DATA = [1, 0];
export const SYNC_OS = [0, 1];
export const IDL = 0x00; // the "nothing to send" token in a data block

// One 130-bit block on one lane: sync header, then 16 bytes bit 0 first. Data blocks are
// scrambled (pass a Scrambler); ordered sets go out as they are.
export function block130(sync, bytes16, scrambler = null) {
  const bits = [...sync];
  for (const b of bytes16) {
    const v = scrambler ? scrambler.byte(b) : b;
    for (let k = 0; k < 8; k++) bits.push((v >> k) & 1);
  }
  return bits;
}

// --- ordered sets -------------------------------------------------------------------------------
// TS1 and TS2 at 2.5 GT/s: 16 symbols. COM, link number, lane number (PAD until Configuration
// assigns them), how many fast-training sets it needs (N_FTS), the speeds it supports (bit 1 =
// 2.5 GT/s ... bit 4 = 16 GT/s; bit 7 = "let's change speed"), training control, then ten copies
// of the TS identifier (D10.2 for TS1, D5.2 for TS2).
export function ts8b10b(kind, { link = null, lane = null, rates = 0x1e, speedChange = false }) {
  const id = kind === 'TS1' ? 0x4a : 0x45;
  return [
    { v: K.COM, k: true },
    link === null ? { v: K.PAD, k: true } : { v: link, k: false },
    lane === null ? { v: K.PAD, k: true } : { v: lane, k: false },
    { v: 0x20, k: false }, // N_FTS
    { v: rates | (speedChange ? 0x80 : 0), k: false },
    { v: 0x00, k: false }, // training control
    ...Array.from({ length: 10 }, () => ({ v: id, k: false })),
  ];
}

// A string of symbols as 8b/10b bits, with running disparity carried across. Returns { bits, rd }.
export function encodeSymbols(symbols, rd = -1) {
  const bits = [];
  for (const s of symbols) {
    const e = enc8b10b(s.v, s.k, rd);
    rd = e.rd;
    for (const c of e.bits) bits.push(c === '1' ? 1 : 0);
  }
  return { bits, rd };
}

// TS1/TS2 at 8 GT/s and up: an ordered-set block. Symbol 0 says which (TS1 $1E, TS2 $2D), then the
// same link, lane, N_FTS, and rate fields, the equalization fields (the preset being tried),
// and TS identifiers.
export function ts130(kind, { link, lane, preset = 0, rates = 0x1e }) {
  const id = kind === 'TS1' ? 0x4a : 0x45;
  return block130(SYNC_OS, [kind === 'TS1' ? 0x1e : 0x2d, link, lane, 0x20, rates, 0x00, preset & 0x0f, 0, 0, 0, id, id, id, id, id, id]);
}

// Start of Data Stream: the last ordered set before data blocks begin.
export function sds130() {
  return block130(SYNC_OS, [0xe1, ...Array(15).fill(0x55)]);
}

// --- link training, one power-up stage at a time ------------------------------------------------
// What each link sends on each lane in each training stage. `link` is { lanes, gen } (gen 3 or 4).
// Returns, per lane, { tx, rx } as bit arrays (empty means electrical idle), plus `slow`: how many
// times longer each bit is than at the link's full speed.
export const TRAIN_STAGES = ['detect', 'polling', 'pollconfig', 'config', 'recovery', 'equalize', 'l0'];
export const GEN_RATE = { 1: 2.5e9, 3: 8e9, 4: 16e9 };

export function trainingBits(stage, { lanes, gen }) {
  const out = [];
  const gen1 = GEN_RATE[gen] / GEN_RATE[1];
  for (let l = 0; l < lanes; l++) {
    let tx = [];
    let rx = [];
    let slow = gen1;
    const sym = (kind, opts) => encodeSymbols(ts8b10b(kind, opts)).bits;
    if (stage === 'detect') {
      // A small voltage step on each transmitter; how fast it settles tells if a receiver is there.
      tx = [1, 1, 1, 1];
      rx = [1, 1, 1, 1];
    } else if (stage === 'polling') {
      tx = sym('TS1', {});
      rx = sym('TS1', {});
    } else if (stage === 'pollconfig') {
      tx = sym('TS2', {});
      rx = sym('TS2', {});
    } else if (stage === 'config') {
      // The downstream port (the CPU or chipset end) proposes link 0 and numbers the lanes; the
      // device echoes them back.
      tx = sym('TS1', { link: 0, lane: l });
      rx = sym('TS1', { link: 0, lane: l });
    } else if (stage === 'recovery') {
      tx = sym('TS1', { link: 0, lane: l, speedChange: true });
      rx = sym('TS1', { link: 0, lane: l, speedChange: true });
    } else if (stage === 'equalize') {
      slow = 1;
      tx = ts130('TS1', { link: 0, lane: l, preset: 7 });
      rx = ts130('TS1', { link: 0, lane: l, preset: 7 });
    } else if (stage === 'l0') {
      slow = 1;
      tx = sds130();
      rx = sds130();
    }
    out.push({ tx, rx, slow });
  }
  return out;
}

// 128b/130b data: deal the bytes across the lanes, pad each lane's share with IDL to whole
// 16-byte blocks, scramble, and prefix each block's sync header.
export function dataBlocks(bytes, lanes, scramblers) {
  const out = [];
  for (let l = 0; l < lanes; l++) {
    const mine = [];
    for (let i = l; i < bytes.length; i += lanes) mine.push(bytes[i]);
    while (mine.length % 16) mine.push(IDL);
    const bits = [];
    for (let i = 0; i < mine.length; i += 16) bits.push(...block130(SYNC_DATA, mine.slice(i, i + 16), scramblers[l]));
    out.push(bits);
  }
  return out;
}
