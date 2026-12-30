// The ALU at the level of logic gates: an 8-bit ripple-carry adder that can also subtract.
//
// Per bit i (the same circuit, copied 8 times):
//   x  = B XOR SUB          flip B's bits when subtracting
//   s  = A XOR x            half the sum, ignoring the carry
//   g  = A AND x            "generate": this bit makes a carry by itself
//   r  = s XOR carry_in     the result bit
//   p  = s AND carry_in     "propagate": a carry coming in passes through
//   carry_out = g OR p      handed to the next bit up
// Subtracting is adding the flipped B plus 1, and that 1 is SUB fed in as bit 0's carry.
// Z = NOR of all result bits (1 only when every bit is 0). C = carry out XOR SUB, which is a
// carry for an add and a borrow for a subtract.
//
// Every wire also gets a `level`: how many gate delays after the inputs it settles. The carry has
// to ripple through two gates per bit, which is why bit 7 settles last. That delay is the whole
// reason real CPUs use fancier carry circuits.

export const GATE_LEVELS = 19; // deepest wire (the C flag)

export function aluGates(a, b, sub) {
  const wires = {};
  const set = (id, v, level) => (wires[id] = { v, level });
  set('g.sub', sub, 0);
  let carry = sub;
  let carryLevel = 0;
  let result = 0;
  let resultLevel = 0;
  for (let i = 0; i < 8; i++) {
    const ai = (a >> i) & 1;
    const bi = (b >> i) & 1;
    set(`g.a${i}`, ai, 0);
    set(`g.b${i}`, bi, 0);
    const x = bi ^ sub;
    set(`g.x${i}`, x, 1);
    const s = ai ^ x;
    set(`g.s${i}`, s, 2);
    const g = ai & x;
    set(`g.g${i}`, g, 2);
    const level = Math.max(2, carryLevel) + 1;
    const p = s & carry;
    set(`g.p${i}`, p, level);
    const r = s ^ carry;
    set(`g.r${i}`, r, level);
    result |= r << i;
    resultLevel = Math.max(resultLevel, level);
    carry = g | p;
    carryLevel = level + 1;
    set(`g.c${i + 1}`, carry, carryLevel);
  }
  const z = result === 0 ? 1 : 0;
  set('g.z', z, resultLevel + 1);
  const cf = carry ^ sub;
  set('g.cf', cf, carryLevel + 1);
  return { wires, result, z, c: cf };
}

// When (as a fraction of the clock tick) a wire at `level` settles, during an ALU tick.
export const GATE_T0 = 0.2;
export const GATE_DELAY = 0.03;
export const gateTime = (level) => GATE_T0 + level * GATE_DELAY;
