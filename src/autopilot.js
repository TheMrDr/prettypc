// A simple Snake player for demos and the tour. It reads the game's state straight out of RAM and
// video memory (the way a cheat tool would) and picks the safe direction that gets closest to
// the food. It "presses" keys through the real USB path like a person would.

const DIRS = [
  { key: '6', d: 1 },
  { key: '4', d: 255 },
  { key: '2', d: 16 },
  { key: '8', d: 240 },
];

function snakeState(machine) {
  const sym = (n) => machine.asm.symbols.get(n);
  const ram = (addr) => machine.peekRam(addr - 0x8000); // including writes still queued
  const headIdx = ram(sym('s_head'));
  return {
    head: ram(sym('SBODY') + headIdx),
    delta: ram(sym('s_delta')),
    moved: ram(sym('s_mdelta')),
    food: machine.vram.indexOf('*'.charCodeAt(0)),
  };
}

// Would stepping `d` from `head` hit a wall? Same rules as the game itself.
function wallAhead(head, d) {
  const next = (head + d) & 0xff;
  if (d === 1) return (next & 15) === 0;
  if (d === 255) return (next & 15) === 15;
  return next >= 128;
}

function freeCell(machine, cell) {
  const c = machine.vram[cell];
  return c === 32 || c === 42; // space or food
}

// Count the open cells reachable from `start` (up to a limit), to avoid boxing ourselves in.
function room(machine, start, limit = 40) {
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length && seen.size < limit) {
    const cell = queue.shift();
    for (const { d } of DIRS) {
      if (wallAhead(cell, d)) continue;
      const next = (cell + d) & 0xff;
      if (!seen.has(next) && freeCell(machine, next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen.size;
}

const dist = (a, b) => Math.abs((a & 15) - (b & 15)) + Math.abs((a >> 4) - (b >> 4));

// The key the autopilot wants to press now, or null to keep going straight.
// With `mustTurn`, it picks the best direction other than straight ahead.
export function autopilotKey(machine, { mustTurn = false } = {}) {
  const s = snakeState(machine);
  let best = null;
  for (const dir of DIRS) {
    if (((dir.d + s.moved) & 0xff) === 0) continue; // straight back
    if (mustTurn && dir.d === s.moved) continue;
    let score;
    if (wallAhead(s.head, dir.d)) score = 1e6;
    else {
      const next = (s.head + dir.d) & 0xff;
      if (!freeCell(machine, next)) score = 1e6;
      else score = (s.food >= 0 ? dist(next, s.food) : 0) + (room(machine, next) < 12 ? 500 : 0);
    }
    if (!best || score < best.score) best = { ...dir, score };
  }
  if (!best || (!mustTurn && best.d === s.delta)) return null;
  return best.key;
}

// The head cell, for knowing when the snake has moved.
export const snakeHead = (machine) => snakeState(machine).head;
