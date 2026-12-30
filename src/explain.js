// Plain-English decoding of the packets on the wire, for the narrator's "On the wire" section.
// Each packet becomes one sentence ("CPU → chipset: 'please send me the byte at ...'") plus its
// raw fields, and every jargon term carries a hover explanation.

const GLOSSARY = {
  TX: 'Transmit: going away from the CPU (or from the chipset, on the SSD link).',
  RX: 'Receive: coming back toward the CPU (or the chipset).',
  TLP: 'Transaction Layer Packet: the envelope PCIe wraps every request and every answer in. It holds a header (what kind, who asked, where), maybe some data, and a checksum.',
  'Memory Read': 'A request: "please send me what is stored at this address." The answer comes back later as a Completion.',
  'Memory Write': 'A request: "store this at this address." No answer is needed, just an ACK that it arrived intact.',
  'Completion with Data': 'The answer to a Memory Read, carrying the requested data and the same tag as the question.',
  seq: 'Sequence number. The link numbers every packet so the receiver can reply "got #12" (ACK) or "#12 arrived damaged, send it again" (NAK). It counts up to 4095 and wraps around.',
  tag: 'A ticket number for this request. A CPU can have many questions in flight at once; the answer carries the same tag so it knows which question it answers.',
  addr: 'Where, on the PCIe bus. Every device gets its own window of addresses at boot: here the BIOS chip sits just below 4 GB ($FFFF....), the graphics card at $E000...., and the chipset\'s registers at $FED4.....',
  byte: 'PCIe addresses whole dwords (4 bytes). The "byte enable" field picks which of the four bytes is meant.',
  data: 'The byte itself.',
  LCRC: 'Link CRC: a 32-bit checksum of the whole packet. The receiver recomputes it; if even one bit flipped on the wire, it will not match and the packet is sent again.',
  lanes: 'The packet\'s bytes are dealt across the lanes like cards: byte 0 on lane 0, byte 1 on lane 1, and so on, so wider links move a packet faster.',
  ACK: 'Acknowledge: "your packet arrived and its checksum checked out."',
  'PCIe NAK': 'Not acknowledged: "a packet after this sequence number arrived damaged (its LCRC did not match). Send everything after it again." The sender keeps every packet in its replay buffer until it is ACKed, so it can.',
  replay: 'Sent again from the replay buffer after a NAK. Same sequence number, same bytes; the scrambler has moved on, so the bits on the wire differ.',
  damaged: 'Noise flipped a bit on one lane. The receiver cannot tell which bit, only that the LCRC no longer matches, so it throws the whole packet away and sends a NAK.',
  '128b/130b': 'At 8 GT/s and up, each lane sends 130-bit blocks: a 2-bit sync header (10 = data, 01 = ordered set) and 16 bytes, scrambled so the wire keeps changing level. Each lane\'s share of this packet is padded with idle (IDL) bytes to fill its block.',
  DLLP: 'Data Link Layer Packet: a tiny housekeeping packet that never carries your data. ACKs, NAKs, and flow control travel this way.',
  CRC16: 'A 16-bit checksum.',
  SYNC: '8 bits (00000001) at the start of every USB packet so the receiver can lock onto the sender\'s timing before the real bits arrive.',
  IN: 'Packet ID meaning "the host wants data IN from you". USB devices never speak first; the host asks.',
  OUT: 'Packet ID meaning "the host is sending data OUT to you next".',
  SETUP: 'Packet ID for control requests: "a setup request follows". Used while getting to know a new device: what are you, here is your address, switch on.',
  NAK: 'Not acknowledged: from a keyboard it means "nothing new to report".',
  DATA: 'A data packet. DATA0 and DATA1 alternate, so if an ACK gets lost and the keyboard resends, the host can spot the duplicate.',
  'USB address': 'The device\'s address on this USB controller. A new device starts at address 0; the host hands out a real one (here 1) with SET_ADDRESS while setting it up. Up to 127 devices per controller.',
  endpoint: 'A mailbox inside the device. Endpoint 0 is for setup chatter; a keyboard\'s key reports come out of endpoint 1.',
  CRC5: 'A 5-bit checksum covering just the 11 bits of address and endpoint. A small field gets a small checksum.',
  report: 'A keyboard report is 8 bytes: modifier bits (Shift, Ctrl, Alt, GUI), a reserved byte, then up to six key codes of keys held down.',
  NRZI: 'How USB puts bits on the wire: a 0 flips the line, a 1 leaves it alone. After six 1s in a row a 0 is stuffed in so the receiver\'s clock never drifts.',
  SPI: 'Serial Peripheral Interface: four wires. CS wakes the chip, SCK ticks once per bit, MOSI carries bits to the chip, MISO carries bits back. No packets, no checksums: simple and slow.',
  'READ $03': 'The SPI flash command "READ DATA". Every flash chip of this kind understands it: send $03, then an address, and the chip streams back the bytes stored there.',
  '24-bit address': 'Which byte, sent most significant bit first. 24 bits can reach 16 MB; this BIOS chip only holds 4 KB, so the top bits are 0.',
  '40 clocks': '8 bits of command, 24 of address, 8 of data: 40 ticks of the SPI clock for a single byte.',
  DDR: 'Double Data Rate memory. The memory controller (inside the CPU) sends commands on four wires, CS#, RAS#, CAS#, and WE#, and the address in two halves: row, then column.',
  ACTIVATE: 'Open a row: every cell in it dumps its charge into the sense amps at the bottom of the chip. Sent with the row number on the address wires. RAS# low.',
  READ: 'Pick one column of the open row and send its bits out on the DQ wires. Sent with the column number. CAS# low, WE# high.',
  WRITE: 'Pick one column of the open row and store the bits on the DQ wires into it. CAS# and WE# low.',
  PRECHARGE: 'Close the open row: the sense amps write it back and the bit lines are reset, ready to open another row. RAS# and WE# low.',
  REFRESH: 'Each chip reads its next row (from its own counter) and writes it straight back before the capacitors leak too far. RAS# and CAS# low together.',
  'row hit': 'The row was already open in the sense amps, so only a READ or WRITE was needed. On real DDR that saves tens of nanoseconds.',
  DQ: 'The data wires. A real DIMM has 64 of them (8 bytes at a time); this one has 8.',
  Configuration: 'Every PCIe device has a small configuration space: who made it (vendor ID), what it is (class code), and BAR0, the window of addresses it will answer to. At power-on the BIOS reads and writes it with Configuration packets to find each device, ask how big a window it needs, and give it one. Until then the device answers no address at all.',
  'type 1': 'A configuration packet for a device further down, behind a bridge (here the chipset). The bridge turns it into an ordinary (type 0) one on the link to the device.',
  bank: 'Each RAM chip is split into banks, each with its own sense amps, so each bank can keep a different row open. BA0-BA1 pick the bank.',
  burst: 'Every READ or WRITE moves a burst of 4 bytes, two per tick: one as the data strobe rises and one as it falls (double data rate). A real DDR4 burst is 8 transfers of 8 bytes: one 64-byte cache line.',
};

const hex2 = (v) => '$' + v.toString(16).toUpperCase().padStart(2, '0');
const charOf = (v) => (v >= 32 && v < 127 ? ` "${String.fromCharCode(v)}"` : '');

function deviceName(p, full) {
  if (p.dev === 'ram') return `system RAM (the SSD is copying the app in by itself: DMA)`;
  if (p.link === 'NVMe') return 'a register on the SSD controller';
  if (full >= 0xffff0000) return 'inside the BIOS chip';
  if (full >= 0xe0000000 && full < 0xe0001000) {
    const cell = full - 0xe0000000;
    return `the graphics card's video memory: screen row ${(cell >> 4) + 1}, column ${(cell & 15) + 1}`;
  }
  if (full >= 0xfed40000 && full < 0xfed40010) return 'the keyboard controller, inside the chipset';
  if (full >= 0xfed40010 && full < 0xfed40020) return 'the SSD controller\'s registers, reached through the chipset';
  return 'nothing in particular';
}

// Returns { say: string, parts: [{ text, tip }] }.
export function explainPacket(p) {
  const who = `${p.from} → ${p.to}`;
  const t = (text, key) => ({ text, tip: GLOSSARY[key] || '' });
  if (p.proto === 'ddr') {
    const parts = [t('DDR', 'DDR')];
    const names = { ACT: 'ACTIVATE', RD: 'READ', WR: 'WRITE', PRE: 'PRECHARGE', PREA: 'PRECHARGE', REF: 'REFRESH' };
    if (p.cmd) parts.push(t(p.cmd === 'PREA' ? 'PRECHARGE ALL' : names[p.cmd], names[p.cmd]));
    if (p.cmd && p.cmd !== 'PREA' && p.cmd !== 'REF') parts.push(t(`bank ${p.bank}`, 'bank'));
    if (p.hit && (p.cmd === 'RD' || p.cmd === 'WR')) parts.push(t('row hit', 'row hit'));
    if (p.beats) {
      const shown = p.beats.bytes.filter((v) => v !== null).map(hex2).join(' ');
      parts.push(t(shown ? `DQ ${shown}` : 'DQ masked', 'DQ'), t('2 beats', 'burst'));
    }
    const who = p.who === 'dma' ? ' (for the SSD)' : '';
    return { say: `memory controller ⇄ RAM${who}: ${p.say}.`, parts };
  }
  if (p.proto === 'spi') {
    const a = '$' + p.addr.toString(16).toUpperCase().padStart(6, '0');
    return {
      say: `chipset ⇄ BIOS chip: "READ the byte at ${a}." The chip answers bit by bit: ${hex2(p.data)}${charOf(p.data)}.`,
      parts: [t('SPI', 'SPI'), t('READ $03', 'READ $03'), t(`addr ${a}`, '24-bit address'), t(`data ${hex2(p.data)}`, 'data'), t('40 clocks', '40 clocks')],
    };
  }
  if (p.proto === 'usb') {
    const parts = [t('USB', null), t('SYNC', 'SYNC')];
    let say;
    if (p.kind === 'IN' || p.kind === 'OUT' || p.kind === 'SETUP') {
      say = p.kind === 'IN' ? `${who}: "Device ${p.addr}, endpoint ${p.endp}: anything new?"` : `${who}: a ${p.kind} token for device ${p.addr}, endpoint ${p.endp}.`;
      parts.push(t(p.kind, p.kind), t(`address ${p.addr}`, 'USB address'), t(`endpoint ${p.endp}`, 'endpoint'), t('CRC5', 'CRC5'));
    } else if (p.kind === 'DATA') {
      const r = p.report;
      const shift = r[0] & 0x22 ? ', with Shift held' : '';
      say = r[2] ? `${who}: "Here is my report: key code ${hex2(r[2])} is down${shift}."` : `${who}: "Here is my report: all keys are up now."`;
      parts.push(
        t(`DATA${p.toggle}`, 'DATA'),
        t(`${p.say ? 'data' : 'report'} [${r.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')}]`, p.say ? 'data' : 'report'),
        t('CRC16', 'CRC16'),
      );
    } else if (p.kind === 'NAK') {
      say = `${who}: "Nothing new."`;
      parts.push(t('NAK', 'NAK'));
    } else {
      say = `${who}: "Got it, the checksum matches."`;
      parts.push(t('ACK', 'ACK'));
    }
    parts.push(t(`${p.bits} bits${p.stuffed ? ` + ${p.stuffed} stuffed` : ''}, NRZI`, 'NRZI'));
    // During enumeration each packet carries its own plain-English meaning.
    if (p.say) say = `${who} (setting up the keyboard): ${p.say}`;
    return { say, parts };
  }

  const dir = t(p.dir, p.dir);
  const link = t(`${p.link}, ${p.lanes} lanes`, 'lanes');
  const enc = t('128b/130b, scrambled', '128b/130b');
  if (p.kind === 'ACK') {
    return {
      say: `${who}: "Got packet #${p.seq}, the checksum matches."`,
      parts: [dir, link, t('ACK', 'ACK'), t('DLLP', 'DLLP'), t(`seq #${p.seq}`, 'seq'), t(`CRC16 ${p.crc}`, 'CRC16'), enc],
    };
  }
  if (p.kind === 'NAK') {
    return {
      say: `${who}: "NAK: something after #${p.seq} arrived damaged. Send it again."`,
      parts: [dir, link, t('NAK', 'PCIe NAK'), t('DLLP', 'DLLP'), t(`seq #${p.seq}`, 'seq'), t(`CRC16 ${p.crc}`, 'CRC16'), enc],
    };
  }
  if (p.kind && (p.kind.startsWith('Cfg') || p.kind === 'Cpl')) {
    const reg = '$' + (p.reg ?? 0).toString(16).toUpperCase().padStart(2, '0');
    const name = { 0: 'vendor ID', 1: 'vendor ID', 2: 'device ID', 4: 'command register', 0x0b: 'class code', 0x10: 'BAR0', 0x11: 'BAR0' }[p.reg] || 'a register';
    let say;
    if (p.kind === 'Cpl') say = `${who}: "Done."`;
    else if (p.kind.startsWith('CfgRd')) say = `${who}: "Configuration Read: what is in your ${name} (register ${reg})?"`;
    else say = `${who}: "Configuration Write: put ${hex2(p.data)} in your ${name} (register ${reg})."`;
    const kindName = p.kind.startsWith('CfgRd') ? 'Configuration Read' : p.kind.startsWith('CfgWr') ? 'Configuration Write' : 'Completion';
    const parts = [dir, link, t(kindName, 'Configuration'), t('TLP', 'TLP'), t(`seq #${p.seq}`, 'seq')];
    if (p.kind !== 'Cpl') parts.push(t(`slot ${p.cfgDev} reg ${reg}`, 'Configuration'));
    if (p.kind.endsWith('1')) parts.push(t('type 1', 'type 1'));
    if (p.data !== null && p.data !== undefined) parts.push(t(`data ${hex2(p.data)}`, 'data'));
    parts.push(t(`LCRC ${p.crc}`, 'LCRC'), enc);
    return { say, parts };
  }
  const full = (parseInt(p.addr.slice(1), 16) + p.byte) >>> 0;
  const fullHex = '$' + full.toString(16).toUpperCase().padStart(8, '0');
  const kindName = { MRd: 'Memory Read', MWr: 'Memory Write', CplD: 'Completion with Data' }[p.kind];
  let say;
  if (p.kind === 'MRd') say = `${who}: "Please send me the byte at ${fullHex}." That address is ${deviceName(p, full)}.`;
  else if (p.kind === 'MWr') say = `${who}: "Store ${hex2(p.data)}${charOf(p.data)} at ${fullHex}." That is ${deviceName(p, full)}.`;
  else say = `${who}: "Here is the byte for ticket ${p.tag}: ${hex2(p.data)}${charOf(p.data)}."`;
  if (p.bad) say = `Damaged on the way (a bit flipped on lane ${p.badLane}), so its LCRC will not match. ${say}`;
  if (p.replay) say = `Sent again from the replay buffer. ${say}`;
  const parts = [dir, link, t(kindName, kindName), t('TLP', 'TLP'), t(`seq #${p.seq}`, 'seq'), t(`tag ${p.tag}`, 'tag'), t(`addr ${p.addr}`, 'addr'), t(`byte ${p.byte}`, 'byte')];
  if (p.data !== null && p.data !== undefined) parts.push(t(`data ${hex2(p.data)}`, 'data'));
  parts.push(t(`LCRC ${p.crc}`, 'LCRC'), enc);
  if (p.bad) parts.push(t('damaged', 'damaged'));
  if (p.replay) parts.push(t('replay', 'replay'));
  return { say, parts };
}
