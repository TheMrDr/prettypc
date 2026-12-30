// The keyboard side of the story: USB HID key codes and real USB packets, bit for bit.
//
// A keyboard never sends letters. It sends a HID "usage" code: which key, by position (the A key
// is 0x04 whatever it is labeled), plus a byte of modifier bits (Shift, Ctrl, ...). Turning that
// into a character is the computer's job; here the BIOS does it with a lookup table.
//
// On the wire, one key report is a three-packet conversation:
//   host:     IN token   "device 1, endpoint 1: anything new?"
//   keyboard: DATA       an 8-byte report [modifiers, 0, key, 0, 0, 0, 0, 0] + CRC16
//   host:     ACK        "got it"
// (or the keyboard says NAK: "nothing new".) Bits go out least significant first, NRZI encoded:
// a 0 flips the wire, a 1 leaves it alone, and after six 1s in a row a 0 is stuffed in so the
// receiver's clock never drifts. A packet ends with SE0: both wires low.

export const SHIFT = 0x02;

// Browser KeyboardEvent.code -> HID usage code.
export const CODE_TO_USAGE = (() => {
  const m = {};
  for (let i = 0; i < 26; i++) m['Key' + String.fromCharCode(65 + i)] = 0x04 + i;
  for (let i = 1; i <= 9; i++) m['Digit' + i] = 0x1d + i;
  m.Digit0 = 0x27;
  for (let i = 1; i <= 12; i++) m['F' + i] = 0x39 + i;
  Object.assign(m, {
    Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c, Minus: 0x2d, Equal: 0x2e,
    Backquote: 0x35, CapsLock: 0x39, NumLock: 0x53, ContextMenu: 0x65,
    BracketLeft: 0x2f, BracketRight: 0x30, Backslash: 0x31, Semicolon: 0x33, Quote: 0x34,
    Comma: 0x36, Period: 0x37, Slash: 0x38,
    ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52,
    NumpadDivide: 0x54, NumpadMultiply: 0x55, NumpadSubtract: 0x56, NumpadAdd: 0x57,
    NumpadEnter: 0x58, NumpadDecimal: 0x63, NumpadEqual: 0x67,
  });
  for (let i = 1; i <= 9; i++) m['Numpad' + i] = 0x58 + i;
  m.Numpad0 = 0x62;
  return m;
})();

// What the BIOS key tables say each usage code means: [plain, with Shift]. Codes with no
// character map to 0 and are ignored.
function charsFor(usage) {
  if (usage >= 0x04 && usage <= 0x1d) {
    const c = String.fromCharCode(65 + usage - 0x04); // the screen only has capitals
    return [c, c];
  }
  if (usage >= 0x1e && usage <= 0x27) {
    const plain = '1234567890'[usage - 0x1e];
    const shifted = '!@#$%^&*()'[usage - 0x1e];
    return [plain, shifted];
  }
  if (usage >= 0x59 && usage <= 0x62) {
    const c = '1234567890'[usage - 0x59];
    return [c, c];
  }
  const table = {
    0x28: ['\r', '\r'], 0x29: ['\x1b', '\x1b'], 0x2a: ['\b', '\b'], 0x2c: [' ', ' '],
    0x2d: ['-', '_'], 0x2e: ['=', '+'], 0x2f: ['[', '{'], 0x30: [']', '}'], 0x31: ['\\', '|'],
    0x33: [';', ':'], 0x34: ["'", '"'], 0x35: ['`', '~'], 0x36: [',', '<'], 0x37: ['.', '>'], 0x38: ['/', '?'],
    // F2 and F3 are the Typewriter's save and load keys: codes past the printable characters.
    0x3b: ['\x82', '\x82'], 0x3c: ['\x83', '\x83'],
    // Arrow keys steer the snake, so they mean the same as the number pad arrows.
    0x4f: ['6', '6'], 0x50: ['4', '4'], 0x51: ['2', '2'], 0x52: ['8', '8'],
    0x54: ['/', '/'], 0x55: ['*', '*'], 0x56: ['-', '-'], 0x57: ['+', '+'], 0x58: ['\r', '\r'],
    0x63: ['.', '.'], 0x67: ['=', '='],
  };
  return table[usage] || [null, null];
}

// The two 256-byte BIOS lookup tables: usage code -> character code.
export function keyTables() {
  const plain = new Array(256).fill(0);
  const shifted = new Array(256).fill(0);
  for (let u = 0; u < 256; u++) {
    const [p, s] = charsFor(u);
    if (p) plain[u] = p.charCodeAt(0);
    if (s) shifted[u] = s.charCodeAt(0);
  }
  return { plain, shifted };
}

// The keys on the 3D keypad: the number-pad usage codes, plus C (the letter key) and MENU (Esc).
export const PAD_KEYS = {
  7: 0x5f, 8: 0x60, 9: 0x61, '*': 0x55,
  4: 0x5c, 5: 0x5d, 6: 0x5e, '-': 0x56,
  1: 0x59, 2: 0x5a, 3: 0x5b, '+': 0x57,
  C: 0x06, 0: 0x62, '=': 0x58, MENU: 0x29,
};

// Shift, Ctrl, Alt, and the Windows key never travel as key codes: each is one bit in the
// report's modifier byte.
export const MODIFIER_BITS = {
  ControlLeft: 0x01, ShiftLeft: 0x02, AltLeft: 0x04, MetaLeft: 0x08,
  ControlRight: 0x10, ShiftRight: 0x20, AltRight: 0x40, MetaRight: 0x80,
};

// The 3D keypad characters from PAD_KEYS, as keyboard key names (for lighting the right key).
export const PAD_CODES = {
  7: 'Numpad7', 8: 'Numpad8', 9: 'Numpad9', '*': 'NumpadMultiply',
  4: 'Numpad4', 5: 'Numpad5', 6: 'Numpad6', '-': 'NumpadSubtract',
  1: 'Numpad1', 2: 'Numpad2', 3: 'Numpad3', '+': 'NumpadAdd',
  C: 'KeyC', 0: 'Numpad0', '=': 'NumpadEnter', MENU: 'Escape',
};

// Character -> the key (and Shift) that types it. Used by tests, tours, and the autopilot.
export function keyForChar(ch) {
  const { plain, shifted } = keyTables();
  const code = ch.charCodeAt(0);
  // Prefer the main keyboard, then the number pad.
  for (const pass of [[0x04, 0x52], [0x53, 0xff]]) {
    for (let u = pass[0]; u <= pass[1]; u++) if (plain[u] === code) return { usage: u, mod: 0 };
    for (let u = pass[0]; u <= pass[1]; u++) if (shifted[u] === code) return { usage: u, mod: SHIFT };
  }
  return null;
}

// --- packets ----------------------------------------------------------------------------------

export const PID = { IN: 0x69, OUT: 0xe1, SETUP: 0x2d, DATA0: 0xc3, DATA1: 0x4b, ACK: 0xd2, NAK: 0x5a };
const SYNC = 0x80; // 0000 0001, least significant bit first

const byteBits = (b) => Array.from({ length: 8 }, (_, i) => (b >> i) & 1);

function crc5(bits) {
  let crc = 0x1f;
  for (const b of bits) {
    const top = (crc >> 4) & 1;
    crc = (crc << 1) & 0x1f;
    if (top ^ b) crc ^= 0x05;
  }
  crc = ~crc & 0x1f;
  return Array.from({ length: 5 }, (_, i) => (crc >> (4 - i)) & 1);
}

function crc16(bits) {
  let crc = 0xffff;
  for (const b of bits) {
    const top = (crc >> 15) & 1;
    crc = (crc << 1) & 0xffff;
    if (top ^ b) crc ^= 0x8005;
  }
  crc = ~crc & 0xffff;
  return Array.from({ length: 16 }, (_, i) => (crc >> (15 - i)) & 1);
}

// Turn packet bits into what the two wires actually do: bit stuffing, NRZI, then SE0 + idle.
function lineCode(bits) {
  const stuffed = [];
  let ones = 0;
  for (const b of bits) {
    stuffed.push(b);
    ones = b ? ones + 1 : 0;
    if (ones === 6) {
      stuffed.push(0);
      ones = 0;
    }
  }
  const dp = [];
  const dn = [];
  let level = 1; // idle "J" state: D+ high, D- low
  for (const b of stuffed) {
    if (!b) level ^= 1;
    dp.push(level);
    dn.push(level ^ 1);
  }
  dp.push(0, 0, 1); // end of packet: SE0 (both low) for two bits, then idle
  dn.push(0, 0, 0);
  return { dp, dn, n: dp.length, stuffedBits: stuffed.length - bits.length };
}

export function toWords(bits) {
  const w = [0, 0, 0, 0];
  bits.slice(0, 128).forEach((b, i) => {
    if (b) w[i >> 5] |= 1 << (i & 31);
  });
  return w.map((x) => x | 0);
}

// Enumeration: what the PC says to a keyboard it has just found, before it can use it. Every new
// device starts at address 0. The PC asks it to describe itself, gives it an address, and switches
// it on. (A real PC also reads its configuration and HID report descriptors; left out here.)
// Each entry is one packet, one tick. `say` is the plain-English version.
const ACK_HOST = { from: 'host', kind: 'ACK', say: '"Got it."' };
const ACK_DEV = { from: 'device', kind: 'ACK', say: '"Got it."' };
export const ENUMERATION = [
  { from: 'host', kind: 'SETUP', addr: 0, endp: 0, say: '"Newcomer at address 0, a setup request is coming for your endpoint 0 (the control mailbox)."' },
  { from: 'host', kind: 'DATA', data: [0x80, 0x06, 0x00, 0x01, 0x00, 0x00, 0x12, 0x00], toggle: 0, say: '"GET_DESCRIPTOR: please describe yourself. 18 bytes, please."' },
  ACK_DEV,
  { from: 'host', kind: 'IN', addr: 0, endp: 0, say: '"Go ahead, first piece."' },
  { from: 'device', kind: 'DATA', data: [0x12, 0x01, 0x00, 0x02, 0x00, 0x00, 0x00, 0x08], toggle: 1, say: '"I am a USB 2.0 device. My control mailbox takes 8 bytes at a time..."' },
  ACK_HOST,
  { from: 'host', kind: 'IN', addr: 0, endp: 0, say: '"Next piece."' },
  { from: 'device', kind: 'DATA', data: [0x09, 0x12, 0x17, 0x7c, 0x00, 0x01, 0x01, 0x02], toggle: 0, say: '"...my vendor ID is $1209 and product ID $7C17, version 1.00..."' },
  ACK_HOST,
  { from: 'host', kind: 'IN', addr: 0, endp: 0, say: '"Last piece."' },
  { from: 'device', kind: 'DATA', data: [0x00, 0x01], toggle: 1, say: '"...and I have 1 configuration. That is everything."' },
  ACK_HOST,
  { from: 'host', kind: 'OUT', addr: 0, endp: 0, say: '"Status report coming..."' },
  { from: 'host', kind: 'DATA', data: [], toggle: 1, say: '"...received all 18 bytes." (an empty packet means "done")' },
  ACK_DEV,
  { from: 'host', kind: 'SETUP', addr: 0, endp: 0, say: '"Another setup request for address 0..."' },
  { from: 'host', kind: 'DATA', data: [0x00, 0x05, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00], toggle: 0, say: '"SET_ADDRESS: from now on, you are device 1."' },
  ACK_DEV,
  { from: 'host', kind: 'IN', addr: 0, endp: 0, say: '"Confirm?"' },
  { from: 'device', kind: 'DATA', data: [], toggle: 1, say: '"Done." (an empty packet: the new address takes effect now)' },
  ACK_HOST,
  { from: 'host', kind: 'SETUP', addr: 1, endp: 0, say: '"Device 1 (that is you now), one more setup request..."' },
  { from: 'host', kind: 'DATA', data: [0x00, 0x09, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00], toggle: 0, say: '"SET_CONFIGURATION 1: switch on and start working as a keyboard."' },
  ACK_DEV,
  { from: 'host', kind: 'IN', addr: 1, endp: 0, say: '"Confirm?"' },
  { from: 'device', kind: 'DATA', data: [], toggle: 1, say: '"Ready." From here on the PC asks endpoint 1 for key reports every few ticks.' },
  ACK_HOST,
];

// One USB packet, ready for the wires: { dp, dn (as 4 words each), n, fields, bits }.
export function usbPacket(kind, { addr = 1, endp = 1, report = null, toggle = 0 } = {}) {
  let bits = [...byteBits(SYNC)];
  let fields;
  if (kind === 'IN' || kind === 'OUT' || kind === 'SETUP') {
    // Token packets: which device and endpoint the next packets are for.
    const body = [...Array.from({ length: 7 }, (_, i) => (addr >> i) & 1), ...Array.from({ length: 4 }, (_, i) => (endp >> i) & 1)];
    bits.push(...byteBits(PID[kind]), ...body, ...crc5(body));
    fields = `SYNC · ${kind} · address ${addr} · endpoint ${endp} · CRC5`;
  } else if (kind === 'DATA') {
    const body = report.flatMap(byteBits);
    bits.push(...byteBits(toggle ? PID.DATA1 : PID.DATA0), ...body, ...crc16(body));
    const hex = report.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
    fields = `SYNC · DATA${toggle} · report [${hex}] · CRC16`;
  } else {
    bits.push(...byteBits(PID[kind]));
    fields = `SYNC · ${kind}`;
  }
  const line = lineCode(bits);
  const info = { proto: 'usb', kind, addr, endp, report, toggle, bits: bits.length, stuffed: line.stuffedBits };
  return { dp: toWords(line.dp), dn: toWords(line.dn), n: line.n, fields, bits: bits.length, stuffed: line.stuffedBits, info };
}
