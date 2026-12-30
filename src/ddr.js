// DDR: how the CPU's memory controller talks to the RAM stick.
//
// There is no "read this address" wire. Instead the controller sends commands, each one a
// combination of four active-low wires (low = asserted) sampled on the memory clock:
//
//   command     CS#  RAS#  CAS#  WE#   what it does
//   ACTIVATE     0    0     1     1    open a row in one bank: its cells dump into the sense amps
//   READ         0    1     0     1    pick a column of the bank's open row; data follows on DQ
//   WRITE        0    1     0     0    pick a column of the bank's open row; data follows on DQ
//   PRECHARGE    0    0     1     0    close a bank's open row (with A10/AP high: every bank)
//   REFRESH      0    0     0     1    every bank refreshes its next row (their own counter)
//   (no command) 1    1     1     1    CS# high: the chips ignore the other wires
//
// The address wires are shared: they carry the row with ACTIVATE, then the column with READ or
// WRITE. BA0-BA1 pick which of the 4 banks a command is for. A read of a bank's open row needs
// only READ (a "row hit"); a closed bank needs ACTIVATE first; another open row needs PRECHARGE,
// then ACTIVATE. The memory controller (memctl.js) sends at most one command per tick.
//
// Data moves in bursts of 4 bytes, two per tick: one as the data strobe (DQS) rises, one as it
// falls. That is the "double data rate". On a write, the controller masks the beats it is not
// writing, so only the one byte changes.
//
// Simplified from real DDR4/DDR5: those have 16 or 32 banks in bank groups, 64 data wires
// (a burst of 8 is 64 bytes, exactly one CPU cache line), many more address wires, and tens of
// nanoseconds between commands. Here the chips are 4 banks of 8 x 32 and one step is one tick.

export const DDR_CMD_LINES = ['cs', 'ras', 'cas', 'we'];
export const DDR_ADDR_BITS = 5;

// Wire levels for each command (1 = high = not asserted).
export const DDR_CMDS = {
  DES: { cs: 1, ras: 1, cas: 1, we: 1 }, // deselect: no command this tick
  ACT: { cs: 0, ras: 0, cas: 1, we: 1 },
  RD: { cs: 0, ras: 1, cas: 0, we: 1 },
  WR: { cs: 0, ras: 1, cas: 0, we: 0 },
  PRE: { cs: 0, ras: 0, cas: 1, we: 0 },
  PREA: { cs: 0, ras: 0, cas: 1, we: 0 }, // PRECHARGE with A10/AP high
  REF: { cs: 0, ras: 0, cas: 0, we: 1 },
};
export const DDR_NAMES = { ACT: 'ACTIVATE', RD: 'READ', WR: 'WRITE', PRE: 'PRECHARGE', PREA: 'PRECHARGE ALL', REF: 'REFRESH' };

const hex2 = (v) => '$' + v.toString(16).toUpperCase().padStart(2, '0');

// The command sent this tick, in words: "ACTIVATE bank 2, row 17".
export function ddrCommandSay(t) {
  switch (t.cmd) {
    case 'ACT':
      return `ACTIVATE bank ${t.bank}, row ${t.row & 7} (row ${t.row} of the chip)`;
    case 'RD':
      return `READ bank ${t.bank}, column ${t.col}${t.hit ? ' (the row was already open: a row hit)' : ''}`;
    case 'WR':
      return `WRITE bank ${t.bank}, column ${t.col}${t.hit ? ' (the row was already open: a row hit)' : ''}`;
    case 'PRE':
      return `PRECHARGE bank ${t.bank} (close row ${t.prev})`;
    case 'PREA':
      return 'PRECHARGE ALL (close every bank, to refresh)';
    case 'REF':
      return `REFRESH (rows ${t.rows.join(', ')}, one in every bank, from the chips' own counter)`;
    default:
      return '';
  }
}

// The data beats this tick, in words: "data $41 $42 on DQ (beats 1-2 of the burst)".
export function ddrBeatsSay(b) {
  if (!b) return '';
  const beats = b.index === 0 ? 'beats 1-2' : 'beats 3-4';
  if (b.dir === 'write') {
    return b.bytes[0] === null ? `write ${beats} of the burst masked (only one byte is written)` : `${hex2(b.bytes[0])} goes out on DQ and into the chips (${beats} of the burst; beat 2 masked)`;
  }
  return `${hex2(b.bytes[0])} ${hex2(b.bytes[1])} come back on DQ (${beats} of the burst${b.index === 0 ? ', the byte asked for first' : ''})`;
}

// Everything on the DDR bus this tick, in words.
export function ddrSay(t) {
  if (!t) return '';
  return [ddrCommandSay(t), ddrBeatsSay(t.beats)].filter(Boolean).join('; ');
}
