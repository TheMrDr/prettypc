// PCIe packets, shaped like the real thing. Used for the CPU <-> GPU link, the CPU <-> chipset
// link (DMI is PCIe underneath), and the chipset <-> SSD link.
//
// A Transaction Layer Packet (TLP) on the wire, as framed at 8 GT/s and up:
//   STP token (length, a check on the length, sequence number) | 3-dword header | data | LCRC
// The header says what kind of packet it is (Memory Write, Memory Read, Completion with Data),
// who asked (requester ID), a tag to match answers to questions, and the address. LCRC is a
// 32-bit checksum. The receiver answers every TLP with a small ACK DLLP (Data Link Layer Packet)
// carrying the sequence number it got, or a NAK to ask for a resend. Until its ACK arrives, the
// sender keeps a copy of every TLP in its replay buffer.
//
// Bytes are dealt out across the lanes like cards: byte 0 on lane 0, byte 1 on lane 1, and so
// on. Each lane then packs its bytes into scrambled 130-bit blocks (see pcie-phy.js).

import { toWords } from './usb.js';

// The framing tokens of 128b/130b: a TLP starts with a 4-byte STP token, a DLLP with SDP.
const SDP = [0xf0, 0xac];

// The STP token, 32 bits: bits 0-3 are 1111; bits 4-14 the TLP's length in dwords (token and
// LCRC included); bit 15 the frame parity; bits 16-19 the sequence number's top 4 bits; bits
// 20-23 the frame CRC; bits 24-31 the rest of the sequence number. The frame CRC protects the
// length: a CRC with x^4 + x + 1 over its 11 bits, top bit first, starting from all ones, and the
// parity bit is the XOR of those 15 bits. (Layout and polynomial from Intel's PCIe 3.0 overview,
// Hot Chips 2009; the bit order and starting value are the ones that reproduce its worked example:
// length 006h gives CRC Fh and parity 0.)
export function stpToken(lengthDw, seq) {
  let c = 0xf;
  for (let i = 10; i >= 0; i--) {
    const fb = ((lengthDw >> i) & 1) ^ ((c >> 3) & 1);
    c = ((c << 1) & 0xf) ^ (fb ? 0x3 : 0);
  }
  let p = 0;
  for (let v = (lengthDw << 4) | c; v; v >>= 1) p ^= v & 1;
  return [0x0f | ((lengthDw & 0xf) << 4), ((lengthDw >> 4) & 0x7f) | (p << 7), ((seq >> 8) & 0xf) | ((c & 0xf) << 4), seq & 0xff];
}

// Where each device shows up on the PCIe bus. Like a real PC: the BIOS flash sits just below the
// 4 GB mark (a real x86 CPU's very first fetch is at $FFFFFFF0), the graphics card gets a window
// ("BAR", base address register) assigned at boot, and the chipset's own registers live in the
// $FEDxxxxx area.
export function busAddress(dev, addr) {
  switch (dev) {
    case 'ram':
      return addr >>> 0; // system memory: the low end of the address map
    case 'rom':
      return (0xffff0000 + addr) >>> 0;
    case 'vram':
      return (0xe0000000 + (addr - 0xa000)) >>> 0;
    case 'kbd':
    case 'ssd':
      return (0xfed40000 + (addr - 0xf000)) >>> 0;
    case 'nvme':
      return (0xd0000000 + (addr - 0xf000)) >>> 0;
    default:
      return (0xfec00000 + addr) >>> 0;
  }
}

const hex8 = (v) => '$' + (v >>> 0).toString(16).toUpperCase().padStart(8, '0');

let crcTable = null;
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of bytes) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function crc16(bytes) {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let k = 0; k < 8; k++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x100b) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

const dw = (v) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];

// Build a TLP. kind: 'MWr' (memory write), 'MRd' (memory read), 'CplD' (completion with data),
// 'Cpl' (completion, no data: the answer to a configuration write), or a configuration access:
// 'CfgRd0'/'CfgWr0' (to a device on this link) or 'CfgRd1'/'CfgWr1' (for a device further down,
// behind a bridge: the bridge turns it into type 0). For those, `bus` is the register number and
// `dev` the device number.
// `bus` is the full bus address; TLPs address whole dwords (4 bytes) and a "byte enable" field
// picks which byte of the dword is meant.
export function tlp(kind, { seq, tag, bus: fullBus, data = 0, requester = 0x0000, completer = 0x0100, dev = 0 }) {
  const bus = (fullBus & ~3) >>> 0;
  const lane = fullBus & 3; // which byte of the dword our byte sits in
  const addr = fullBus;
  const firstBE = 1 << lane;
  let header;
  let payload = [];
  const cfg = kind.startsWith('Cfg');
  if (kind === 'MWr' || kind === 'MRd') {
    const fmtType = kind === 'MWr' ? 0x40 : 0x00;
    header = [fmtType, 0x00, 0x00, 0x01, ...dw((requester << 16) | (tag << 8) | firstBE), ...dw(bus)];
    if (kind === 'MWr') payload = dw((data & 0xff) << ((3 - lane) * 8));
  } else if (cfg) {
    const write = kind.startsWith('CfgWr');
    const fmtType = (write ? 0x40 : 0x00) | (kind.endsWith('1') ? 0x05 : 0x04);
    // Bus 1, the device number, function 0, and the register (a dword; the byte enable picks the byte).
    header = [fmtType, 0x00, 0x00, 0x01, ...dw((requester << 16) | (tag << 8) | firstBE), ...dw((1 << 24) | ((dev & 31) << 19) | (bus & 0xfc))];
    if (write) payload = dw((data & 0xff) << ((3 - lane) * 8));
  } else if (kind === 'Cpl') {
    header = [0x0a, 0x00, 0x00, 0x00, ...dw((completer << 16) | 0), ...dw((requester << 16) | (tag << 8))];
  } else {
    header = [0x4a, 0x00, 0x00, 0x01, ...dw((completer << 16) | 4), ...dw((requester << 16) | (tag << 8) | (addr & 0x7f))];
    payload = dw((data & 0xff) << ((3 - lane) * 8));
  }
  const seqBytes = [(seq >> 8) & 0x0f, seq & 0xff];
  const lcrc = crc32([...seqBytes, ...header, ...payload]);
  const lengthDw = 1 + (header.length + payload.length) / 4 + 1;
  const bytes = [...stpToken(lengthDw, seq), ...header, ...payload, ...dw(lcrc)];
  return {
    bytes,
    info: { proto: 'pcie', kind, seq, tag, addr: hex8(bus), byte: lane, data: kind === 'MRd' || kind === 'Cpl' || kind.startsWith('CfgRd') ? null : data & 0xff, crc: hex8(lcrc), size: bytes.length, ...(cfg ? { cfgDev: dev, reg: fullBus } : {}) },
  };
}

// The receiver's acknowledgement of TLP number `seq` (and every one before it).
export function ackDllp(seq) {
  return dllp(0x00, 'ACK', seq);
}

// "Something after `seq` arrived damaged: send everything after it again."
export function nakDllp(seq) {
  return dllp(0x10, 'NAK', seq);
}

function dllp(type, kind, seq) {
  const body = [type, 0x00, (seq >> 8) & 0x0f, seq & 0xff];
  const c = crc16(body);
  const bytes = [...SDP, ...body, (c >> 8) & 0xff, c & 0xff];
  return { bytes, info: { proto: 'pcie', kind, seq, crc: '$' + c.toString(16).toUpperCase().padStart(4, '0'), size: bytes.length } };
}

// Deal the bytes across lanes and return each lane's bits as { words, n }.
export function stripeBytes(bytes, lanes) {
  const out = [];
  for (let l = 0; l < lanes; l++) {
    const bits = [];
    for (let i = l; i < bytes.length; i += lanes) for (let k = 0; k < 8; k++) bits.push((bytes[i] >> k) & 1);
    out.push({ words: toWords(bits), n: Math.min(128, bits.length) });
  }
  return out;
}
