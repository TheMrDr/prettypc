// Camera shots that hold several parts at once, and who is talking to whom in them. Plain math on
// [x, y, z] arrays, so it runs without a browser.

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => {
  const n = Math.hypot(...a);
  return a.map((v) => v / n);
};

// The closest camera that sees every point inside the clear part of the screen.
//   from: the direction to look from.  fov: vertical, in degrees.  aspect: width / height.
//   safe: the clear rectangle { l, r, b, t }, in screen units from -1 to 1 (panels cover the rest).
// Each edge of the clear rectangle is a plane through the camera, and every point has to be on the
// inner side of all four. That gives the distance directly; the camera then slides sideways to
// center the points in whatever room is left.
export function fitShot(points, { from, fov, aspect, safe }) {
  const back = unit(from);
  const right = unit(cross([0, 1, 0], back));
  const up = cross(back, right);
  const p = points.map((q) => [dot(q, right), dot(q, up), dot(q, back)]);
  const ty = Math.tan((fov * Math.PI) / 360);
  const tx = ty * aspect;
  const edges = (axis, lo, hi) => {
    const high = Math.max(...p.map((q) => q[axis] + hi * q[2]));
    const low = Math.min(...p.map((q) => q[axis] + lo * q[2]));
    return { high, low, depth: (high - low) / (hi - lo), at: (d) => (high - hi * d + low - lo * d) / 2 };
  };
  const x = edges(0, safe.l * tx, safe.r * tx);
  const y = edges(1, safe.b * ty, safe.t * ty);
  // Never closer than just in front of the nearest point.
  const depth = Math.max(x.depth, y.depth, Math.max(...p.map((q) => q[2])) + 1);
  const world = (c) => [0, 1, 2].map((i) => right[i] * c[0] + up[i] * c[1] + back[i] * c[2]);
  const cam = [x.at(depth), y.at(depth), depth];
  const middle = p.reduce((s, q) => s + q[2], 0) / p.length;
  return { position: world(cam), target: world([cam[0], cam[1], middle]) };
}

// Where a point lands on the screen from a shot, -1 to 1 each way.
export function project(point, { position, target }, fov, aspect) {
  const back = unit(sub(position, target));
  const right = unit(cross([0, 1, 0], back));
  const d = sub(point, position);
  const ty = Math.tan((fov * Math.PI) / 360);
  const z = -dot(d, back);
  return [dot(d, right) / z / (ty * aspect), dot(d, cross(back, right)) / z / ty];
}

// The eight corners of a box.
export const corners = (min, max) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]]);

export const PART_NAMES = {
  keyboard: 'Keyboard', chipset: 'Chipset', cpu: 'CPU', gpu: 'Graphics card', ram: 'Memory (RAM)', ssd: 'SSD', bios: 'BIOS chip',
  monitor: 'Screen', psu: 'Power supply', vrm: 'Voltage regulator', powerSwitch: 'Power button', plug: 'Wall',
};
const PART_OF = { CPU: 'cpu', chipset: 'chipset', 'graphics card': 'gpu', SSD: 'ssd', keyboard: 'keyboard' };

// Who is sending and who is receiving at this moment of the tick: { cpu: 'sending', gpu:
// 'receiving' }. Only the story counts, not the housekeeping (see story.js). Each packet says when
// it is on the wire (`t`); between packets, the last one still stands, so a pause at the end of a
// tick shows who just finished talking.
export function talking(packets, phase, interrupt = false) {
  const turns = [];
  for (const p of packets) {
    if (p.routine) continue;
    if (p.proto === 'spi') {
      turns.push({ from: 'chipset', to: 'bios', t: [p.t[0], p.t[1]] }, { from: 'bios', to: 'chipset', t: [p.t[1], p.t[2]] });
    } else if (p.proto === 'ddr') {
      const reading = p.beats && p.beats.dir === 'read';
      turns.push({ from: reading ? 'ram' : 'cpu', to: reading ? 'cpu' : 'ram', t: [0, 1] });
    } else if (PART_OF[p.from] && PART_OF[p.to]) {
      turns.push({ from: PART_OF[p.from], to: PART_OF[p.to], t: p.t });
    }
  }
  if (interrupt) turns.push({ from: 'chipset', to: 'cpu', t: [0, 0.35] });
  const begun = turns.filter((x) => x.t[0] <= phase);
  const live = begun.filter((x) => phase < x.t[1]);
  const now = live.length ? live : begun.sort((a, b) => b.t[1] - a.t[1]).slice(0, 1);
  const roles = {};
  // A part passing something along is both: say that it is sending.
  for (const x of now) if (!roles[x.to]) roles[x.to] = 'receiving';
  for (const x of now) roles[x.from] = 'sending';
  return roles;
}
