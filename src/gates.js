// The logic gates inside the ALU, drawn as a schematic in the ALU's footprint on the die. They
// appear when the camera gets close enough that the ALU's cover fades away.
//
// Eight identical columns, one per bit, bit 0 on the right so carries travel right to left the
// way you carry the 1 when adding by hand. Each column, top to bottom:
//   input pads A and B, an XOR that flips B when subtracting, an XOR and an AND on A and B,
//   an XOR and an AND that bring in the carry, an OR that makes the carry for the next column,
//   and the result pad. Under the columns: a NOR zero detector (Z flag), and on the left an XOR
//   that turns the final carry into the C flag.
//
// Coordinates are die units (see die.js). Everything sits below the ALU's top so it is hidden
// until the cover fades.

import * as THREE from 'three';
import { UP, textTexture } from './gfx.js';
import { byId, COLORS, sampleLine } from './signals.js';

const Y_PLATE = 0.08;
const Y_GATE = 0.13;
const Y_WIRE = 0.18;
const Y_PAD = 0.22;
const Y_TEXT = 0.24;

const GW = 0.8; // gate width
const GH = 0.9; // gate height
const XOR_GAP = 0.12; // the extra curved line on an XOR's inputs
const BUBBLE = 0.08; // the little circle on a NOR's output

const P = (u, v, y) => new THREE.Vector3(u - 50, y, v - 50);
const path = (pts, y = Y_WIRE) => pts.map(([u, v]) => ({ p: P(u, v, y), n: UP }));

const TYPE_COLOR = { AND: COLORS.addr, OR: COLORS.serial, XOR: COLORS.data, NOR: COLORS.ctrl };
const TYPE_TEXT = {
  AND: 'AND gate: the output is 1 only when both inputs are 1.',
  OR: 'OR gate: the output is 1 when either input (or both) is 1.',
  XOR: 'XOR gate ("exclusive or"): the output is 1 when the inputs are different. That is exactly one-bit addition without the carry.',
  NOR: 'NOR gate: the output is 1 only when every input is 0. Here it watches all eight result bits to spot an answer of zero.',
};

// Outline of a gate pointing down (+v), centered at 0,0, as [u, v] points.
function outline(type, w, h) {
  const pts = [];
  const N = 16;
  if (type === 'AND') {
    pts.push([-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, 0]);
    for (let i = 1; i < N; i++) {
      const a = (Math.PI * i) / N;
      pts.push([(w / 2) * Math.cos(a), (h / 2) * Math.sin(a)]);
    }
    pts.push([-w / 2, 0]);
    return pts;
  }
  // OR family: concave back, curved sides meeting in a point.
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const u = -w / 2 + w * t;
    pts.push([u, -h / 2 + 0.15 * h * (1 - (2 * u / w) ** 2)]);
  }
  for (let i = 1; i <= N; i++) {
    const t = i / N;
    // Quadratic curve from the right back corner to the tip.
    const u = (1 - t) ** 2 * (w / 2) + 2 * (1 - t) * t * (w / 2) + t * t * 0;
    const v = (1 - t) ** 2 * (-h / 2) + 2 * (1 - t) * t * (h * 0.1) + t * t * (h / 2);
    pts.push([u, v]);
  }
  for (let i = 1; i < N; i++) {
    const t = i / N;
    const u = (1 - t) ** 2 * 0 + 2 * (1 - t) * t * (-w / 2) + t * t * (-w / 2);
    const v = (1 - t) ** 2 * (h / 2) + 2 * (1 - t) * t * (h * 0.1) + t * t * (-h / 2);
    pts.push([u, v]);
  }
  return pts;
}

export function buildGates({ addTrace, traceOpts, pickables }) {
  const group = new THREE.Group();
  const trace = (id, pts, width) => addTrace(id, pts, width, { ...traceOpts, parent: group });
  const gates = []; // { mesh, line, color }
  const pads = []; // { mesh, line }

  // Dark plate under the schematic.
  const plate = new THREE.Mesh(new THREE.BoxGeometry(21.6, 0.05, 32.4), new THREE.MeshBasicMaterial({ color: 0x060912 }));
  plate.position.copy(P(69.9, 40.7, Y_PLATE));
  group.add(plate);
  const plateEdge = new THREE.LineSegments(new THREE.EdgesGeometry(plate.geometry), new THREE.LineBasicMaterial({ color: 0x4a3a20 }));
  plateEdge.position.copy(plate.position);
  group.add(plateEdge);

  const typeLabel = {};
  for (const t of ['AND', 'OR', 'XOR', 'NOR']) {
    typeLabel[t] = new THREE.MeshBasicMaterial({
      map: textTexture(t, { w: 256, h: 96, color: '#e9f2f8', font: 'bold 64px "Segoe UI", Arial, sans-serif' }),
      transparent: true,
      opacity: 0.7,
      depthWrite: false,
    });
  }

  function gate(type, gx, gz, outId, info, w = GW, h = GH) {
    const pts = outline(type, w, h);
    const shape = new THREE.Shape(pts.map(([u, v]) => new THREE.Vector2(u, -v)));
    const color = new THREE.Color(TYPE_COLOR[type]);
    const mat = new THREE.MeshBasicMaterial({ color: color.clone().multiplyScalar(0.12), side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(new THREE.ShapeGeometry(shape), mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.copy(P(gx, gz, Y_GATE));
    group.add(mesh);
    const lineMat = new THREE.LineBasicMaterial({ color });
    const loop = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts.map(([u, v]) => P(gx + u, gz + v, Y_GATE + 0.01))), lineMat);
    group.add(loop);
    if (type === 'XOR') {
      const arc = [];
      for (let i = 0; i <= 16; i++) {
        const u = -w / 2 + (w * i) / 16;
        arc.push(P(gx + u, gz - h / 2 - XOR_GAP + 0.15 * h * (1 - (2 * u / w) ** 2), Y_GATE + 0.01));
      }
      group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(arc), lineMat));
    }
    if (type === 'NOR') {
      const ring = new THREE.Mesh(new THREE.RingGeometry(BUBBLE * 0.55, BUBBLE, 20), new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.copy(P(gx, gz + h / 2 + BUBBLE, Y_GATE + 0.01));
      group.add(ring);
    }
    const lbl = new THREE.Mesh(new THREE.PlaneGeometry(Math.min(0.62, w * 0.75), 0.23), typeLabel[type]);
    lbl.rotation.x = -Math.PI / 2;
    lbl.position.copy(P(gx, gz - h * 0.08, Y_TEXT));
    group.add(lbl);
    mesh.userData.pick = { kind: 'gate', title: info.title, text: `${TYPE_TEXT[type]} ${info.text || ''}`.trim(), line: byId.get(outId) };
    pickables.push(mesh);
    gates.push({ mesh, line: byId.get(outId), color });
    const top = gz - h / 2 - (type === 'XOR' ? XOR_GAP : 0);
    return {
      left: [gx - 0.22, top + (type === 'AND' ? 0 : 0.04)],
      right: [gx + 0.22, top + (type === 'AND' ? 0 : 0.04)],
      out: [gx, gz + h / 2 + (type === 'NOR' ? 2 * BUBBLE : 0)],
    };
  }

  function pad(u, v, id, label) {
    const line = byId.get(id);
    const mat = new THREE.MeshBasicMaterial({ color: 0x111111 });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.05, 0.55), mat);
    mesh.position.copy(P(u, v, Y_PAD));
    group.add(mesh);
    mesh.userData.pick = { kind: 'gate', title: line.name, text: label, line };
    pickables.push(mesh);
    pads.push({ mesh, line, color: new THREE.Color(line.color) });
  }

  const wire = (id, pts) => trace(id, path(pts), 0.07);
  const colX = (i) => 77.4 - i * 2.3;
  const SUB_Z = 29.2;

  // The SUBTRACT control line runs across the top, entering from the right.
  wire('g.sub', [[80.4, SUB_Z], [59.9, SUB_Z]]);

  const orOut = [];
  for (let i = 0; i < 8; i++) {
    const cx = colX(i);
    const bitInfo = (t) => ({ title: `${t}, bit ${i}` });

    pad(cx - 0.55, 27.7, `g.a${i}`, 'An input bit of the first number (A).');
    pad(cx + 0.33, 27.7, `g.b${i}`, 'An input bit of the second number (B).');

    const xb = gate('XOR', cx + 0.55, 30.75, `g.x${i}`, { ...bitInfo('XOR: flip B if subtracting'), text: 'With SUBTRACT at 0, B passes straight through. At 1, every bit of B flips.' });
    const x1 = gate('XOR', cx - 0.55, 33.75, `g.s${i}`, { ...bitInfo('XOR: A plus B, no carry') });
    const a1 = gate('AND', cx + 0.55, 33.75, `g.g${i}`, { ...bitInfo('AND: carry made here'), text: 'If A and B are both 1, this column makes a carry.' });
    const x2 = gate('XOR', cx - 0.55, 37.35, `g.r${i}`, { ...bitInfo('XOR: the result bit'), text: 'Adds in the carry from the column to the right.' });
    const a2 = gate('AND', cx + 0.55, 37.35, `g.p${i}`, { ...bitInfo('AND: carry passed along'), text: 'If a carry came in and A XOR B is 1, the carry keeps going.' });
    const or = gate('OR', cx + 0.55, 41.0, `g.c${i + 1}`, { ...bitInfo('OR: carry out'), text: 'Either kind of carry goes on to the next column to the left.' });
    orOut.push(or.out);

    // B pad to the flip XOR, and SUBTRACT into it.
    wire(`g.b${i}`, [[cx + 0.33, 28.0], xb.left]);
    wire('g.sub', [[xb.right[0], SUB_Z], xb.right]);
    // A to the first XOR and AND.
    wire(`g.a${i}`, [[cx - 0.55, 28.0], [cx - 0.55, 32.5], [x1.left[0], 32.5], x1.left]);
    wire(`g.a${i}`, [[cx - 0.55, 28.0], [cx - 0.55, 32.5], [a1.left[0], 32.5], a1.left]);
    // Flipped B to the first XOR and AND.
    wire(`g.x${i}`, [xb.out, [xb.out[0], 31.9], [x1.right[0], 31.9], x1.right]);
    wire(`g.x${i}`, [xb.out, [xb.out[0], 31.9], [a1.right[0], 31.9], a1.right]);
    // A XOR B to the second XOR and AND.
    wire(`g.s${i}`, [x1.out, [x1.out[0], 35.4], [x2.left[0], 35.4], x2.left]);
    wire(`g.s${i}`, [x1.out, [x1.out[0], 35.4], [a2.left[0], 35.4], a2.left]);
    // Both carry sources down to the OR.
    wire(`g.g${i}`, [a1.out, [a1.out[0], 34.7], [cx + 0.98, 34.7], [cx + 0.98, 39.9], [or.right[0], 39.9], or.right]);
    wire(`g.p${i}`, [a2.out, [a2.out[0], 39.3], [or.left[0], 39.3], or.left]);
    // Carry in: from the column to the right, or SUBTRACT itself for bit 0.
    const cin = i === 0 ? 'g.sub' : `g.c${i}`;
    const start = i === 0 ? [[cx + 1.15, SUB_Z]] : [orOut[i - 1], [orOut[i - 1][0], 42.6], [cx + 1.15, 42.6]];
    wire(cin, [...start, [cx + 1.15, 36.2], [a2.right[0], 36.2], a2.right]);
    wire(cin, [...start, [cx + 1.15, 36.2], [x2.right[0], 36.2], x2.right]);
    // Result bit down to its pad.
    wire(`g.r${i}`, [x2.out, [x2.out[0], 50.0]]);
    pad(cx - 0.55, 50.3, `g.r${i}`, 'A bit of the answer.');
  }

  // Zero detector: NOR of all eight result bits.
  const nor = gate('NOR', 69.4, 53.0, 'g.z', { title: 'Zero detector (NOR)', text: 'Its output becomes the Z flag.' }, 3.0, 0.9);
  for (let i = 0; i < 8; i++) {
    const cx = colX(i);
    const left = i >= 4;
    const rank = left ? i - 4 : 3 - i;
    const pin = left ? 69.1 - (i - 4) * 0.35 : 69.7 + (3 - i) * 0.35;
    const z = 50.9 + rank * 0.22;
    wire(`g.r${i}`, [[cx - 0.55, 50.65], [cx - 0.55, z], [pin, z], [pin, nor.left[1] + 0.1]]);
  }
  wire('g.z', [nor.out, [nor.out[0], 53.8], [76.5, 53.8], [76.5, 57.9]]);

  // Carry flag: final carry XOR SUBTRACT (a carry for add, a borrow for subtract).
  const cg = gate('XOR', 61.85, 45.4, 'g.cf', { title: 'Carry flag (XOR)', text: 'Final carry XOR SUBTRACT: a carry when adding, a borrow when subtracting. Its output becomes the C flag.' });
  wire('g.c8', [orOut[7], [orOut[7][0], 44.2], [cg.right[0], 44.2], cg.right]);
  wire('g.sub', [[59.9, SUB_Z], [59.9, 44.2], [cg.left[0], 44.2], cg.left]);
  wire('g.cf', [cg.out, [cg.out[0], 56.4], [80, 56.4], [80, 57.9]]);

  // Bit numbers above the columns.
  for (let i = 0; i < 8; i++) {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(1.6, 0.6),
      new THREE.MeshBasicMaterial({ map: textTexture(`bit ${i}`, { w: 256, h: 96, color: '#9fb4c2', font: 'bold 64px "Segoe UI", Arial, sans-serif' }), transparent: true, depthWrite: false }),
    );
    m.rotation.x = -Math.PI / 2;
    m.position.copy(P(colX(i), 26.9, Y_TEXT));
    group.add(m);
  }

  const tmp = new THREE.Color();
  function update({ phase, k }) {
    const value = (line, s) => sampleLine(line, s, phase) * (1 - k) + Math.min(1, line.avg) * k;
    for (const g of gates) {
      const v = value(g.line, 0);
      g.mesh.material.color.copy(tmp.copy(g.color).multiplyScalar(0.1 + v * 0.8));
    }
    for (const p of pads) {
      const v = value(p.line, 0.5);
      p.mesh.material.color.copy(tmp.copy(p.color).multiplyScalar(0.08 + v * 1.6));
    }
  }

  return { group, update };
}
