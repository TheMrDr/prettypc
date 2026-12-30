// Inside the VRM: one phase opened up, then its two MOSFETs, both live from the simulation in
// buck.js. Two zoom levels:
//
//   - The phase: the choke's lid fades to show its copper coil, dots of current run from 12 V (or
//     from ground) through the choke to the CPU, and a scope panel draws the cycle.
//   - The MOSFETs: a cross-section of each, with electrons crossing the channel under a charged
//     gate, and the body diode carrying the current through the dead time.
//
// This part of the machine switches thousands of times slower than the CPU's clock, so it runs on
// its own clock here, and slows down even more around each switching edge, where all the action is.

import * as THREE from 'three';
import { BuckPhase, CYCLE_NS, RING, V_IN, V_DRIVE, V_THRESHOLD, conduction, gateVolts } from './buck.js';
import { label } from './gfx.js';

const HIGH = '#ffe14d';
const LOW = '#35d6ff';
const NODE = '#ff9a2e';
const AMPS = '#ffb36b';
const VOUT = '#7dff9e';
const BAD = '#ff5a7a';
const DIM = '#7f8f9b';
const WHITE = '#e8eef2';

const NS_PER_SECOND = 330; // how fast the close-up plays, away from the edges
const EDGE_SLOW = 12; // how much slower it goes while a MOSFET is switching
const EDGE_SLOW_CLOSE = 45; // ... with the camera on the MOSFETs
const MAX_DOTS = 90;

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function panelMesh(scene, w, h, px, y, x, z) {
  const canvas = document.createElement('canvas');
  canvas.width = px;
  canvas.height = Math.round((px * h) / w);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false }));
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.set(x, y, z);
  mesh.visible = false;
  mesh.renderOrder = 3;
  scene.add(mesh);
  const ctx = canvas.getContext('2d');
  const text = (s, tx, ty, size, color, align = 'left') => {
    ctx.font = `bold ${size}px Consolas, "Courier New", monospace`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.fillText(s, tx, ty);
  };
  const clear = (edge) => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'rgba(5, 9, 13, 0.95)';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = edge;
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, canvas.width - 4, canvas.height - 4);
  };
  return { mesh, tex, ctx, text, clear, W: canvas.width, H: canvas.height };
}

const SAY = {
  high: ['HIGH SIDE ON', '12 V pushes on the choke, and its current climbs.', HIGH],
  edge: ['HIGH SIDE SWITCHING', 'Part way on: voltage and current at once, which makes heat.', BAD],
  low: ['LOW SIDE ON', 'The choke keeps its current flowing, now from ground. It slowly falls.', LOW],
  dead: ['DEAD TIME', 'Both MOSFETs are off, so 12 V never meets ground. A built-in diode carries on.', BAD],
  idle: ['WAITING', 'Light load: the choke has emptied, so both MOSFETs rest until the next cycle.', DIM],
};

// parts: { choke, high, low } meshes of the phase to open up; at: the choke's x and z.
export function buildVrmInside({ scene, pickables, parts, at }) {
  const [cx, cz] = at;
  const fx = cx - 1.05; // the MOSFETs
  const zHigh = cz - 0.22;
  const zLow = cz + 0.22;
  const center = new THREE.Vector3(cx - 0.9, 0.2, cz);
  const fetCenter = new THREE.Vector3(fx, 0.24, cz);

  const group = new THREE.Group();
  group.visible = false;
  scene.add(group);

  // Copper pours on the board: 12 V in, ground, the switch node, and Vcore out.
  const copper = (points, width, color) => {
    for (let i = 1; i < points.length; i++) {
      const [x0, z0] = points[i - 1];
      const [x1, z1] = points[i];
      const m = new THREE.Mesh(new THREE.PlaneGeometry(Math.hypot(x1 - x0, z1 - z0) + width, width), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.85 }));
      m.rotation.x = -Math.PI / 2;
      m.rotation.z = -Math.atan2(z1 - z0, x1 - x0);
      m.position.set((x0 + x1) / 2, 0.022 + i * 0.001, (z0 + z1) / 2);
      group.add(m);
    }
  };
  const inHigh = [[cx - 3.3, cz - 0.52], [fx, cz - 0.52], [fx, zHigh]];
  const inLow = [[cx - 3.3, cz + 0.52], [fx, cz + 0.52], [fx, zLow]];
  const join = [cx - 0.55, cz];
  const out = [[cx + 0.4, cz], [cx + 1.5, cz]];
  copper(inHigh, 0.13, 0x5a4a12);
  copper(inLow, 0.13, 0x123f4c);
  copper([[fx, zHigh], [fx + 0.4, zHigh], join, [cx - 0.3, cz]], 0.13, 0x5a3212);
  copper([[fx, zLow], [fx + 0.4, zLow], join], 0.13, 0x5a3212);
  copper(out, 0.2, 0x1d4a2a);
  const tag = (s, x, z, w, color) => {
    const l = label(s, { width: w, height: 0.15, opacity: 0.95, color, font: 'bold 120px "Segoe UI", Arial, sans-serif' });
    l.position.set(x, 0.03, z);
    group.add(l);
  };
  tag('12 V IN', cx - 3.0, cz - 0.7, 0.9, HIGH);
  tag('GROUND', cx - 3.0, cz + 0.7, 0.9, LOW);
  tag('TO THE CPU', cx + 0.1, cz + 0.45, 0.85, VOUT);

  // The choke's coil.
  const turns = 5;
  const pts = [];
  for (let i = 0; i <= turns * 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    pts.push(new THREE.Vector3(cx - 0.32 + (0.64 * i) / (turns * 24), 0.31 + Math.cos(a) * 0.22, cz + Math.sin(a) * 0.24));
  }
  const coil = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 260, 0.04, 8, false), new THREE.MeshStandardMaterial({ color: 0xb8713a, metalness: 0.7, roughness: 0.35, emissive: 0xff8a2a, emissiveIntensity: 0 }));
  group.add(coil);

  // Dots of current: two ways in (from 12 V, or from ground), then one shared way out.
  const track = (points) => {
    const p = points.map(([x, z]) => new THREE.Vector3(x, 0.17, z));
    const lens = [0];
    for (let i = 1; i < p.length; i++) lens.push(lens[i - 1] + p[i].distanceTo(p[i - 1]));
    const total = lens[lens.length - 1];
    return {
      total,
      at(d, v) {
        let i = 1;
        while (i < p.length - 1 && lens[i] < d) i++;
        return v.lerpVectors(p[i - 1], p[i], (d - lens[i - 1]) / (lens[i] - lens[i - 1]));
      },
    };
  };
  const trackHigh = track([...inHigh, [fx + 0.4, zHigh], join]);
  const trackLow = track([...inLow, [fx + 0.4, zLow], join]);
  const trackOut = track([join, ...out]);
  const SPACING = 0.17;
  const dots = new THREE.InstancedMesh(new THREE.SphereGeometry(0.028, 10, 8), new THREE.MeshBasicMaterial({ color: 0xffffff }), MAX_DOTS);
  dots.frustumCulled = false;
  group.add(dots);
  const mtx = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const dotColor = { high: new THREE.Color(HIGH), low: new THREE.Color(LOW), out: new THREE.Color(NODE), dead: new THREE.Color(BAD) };

  const scope = panelMesh(scene, 4.3, 2.16, 2048, 0.34, cx - 1.7, cz + 2.0);
  const fets = panelMesh(scene, 1.3, 0.8, 2048, 0.24, fx, cz + 0.03);
  scope.mesh.userData.pick = { kind: 'chip', id: 'vrmPhase', info: { title: 'One switching cycle', text: 'What an oscilloscope on this phase would show. The gates take turns, the switch node jumps between 12 V and ground, and the choke turns that into a gentle ripple around the current the CPU wants. The bright part of each trace is this cycle so far; the dim part is the one before.' } };
  fets.mesh.userData.pick = { kind: 'chip', id: 'fet', info: { title: 'Inside the two MOSFETs', text: 'A slice through each chip. Charge on the gate pulls electrons to the wall of the trench, and that thin layer is the channel. A real power MOSFET is many thousands of these trenches side by side, all switching together. The logic gates inside the CPU are built from the same kind of device, much smaller. A flash cell is one too, with charge trapped under its gate.' } };
  pickables.push(scope.mesh, fets.mesh);

  // --- the simulation, played slowly ----------------------------------------------------------
  const buck = new BuckPhase();
  let load = 0;
  let volts = 0;
  let budget = 0;
  let nsRate = 0; // simulated ns per second right now, for "slowed N million times"
  let along = 0; // how far the shared dots have moved
  let alongIn = 0;
  let electrons = 0;
  let electronsHigh = 0;
  let level = { phase: 0, fet: 0 };
  let was = false;

  // Whether anything is switching: the interesting nanoseconds.
  const atEdge = () => (buck.qh > 0 && buck.qh < 1) || (buck.ql > 0 && buck.ql < 1) || (buck.qh <= 0 && buck.ql <= 0 && buck.i > 0);

  function settle() {
    for (let i = 0; i < CYCLE_NS * 50; i++) buck.step();
  }

  function play(dt, speed) {
    const slow = level.fet > 0.4 ? EDGE_SLOW_CLOSE : EDGE_SLOW;
    budget += dt * NS_PER_SECOND * speed;
    let ran = 0;
    for (;;) {
      const cost = atEdge() ? slow : 1;
      if (budget < cost) break;
      budget -= cost;
      buck.step();
      ran++;
      const moved = buck.i * 3.4e-4;
      along += moved;
      alongIn += moved;
      electrons += buck.i * 0.00042;
      if (buck.qh > 0) electronsHigh += buck.i * 0.00042;
      // The board's load jumps around far faster than this close-up plays. When it has moved a
      // lot, skip ahead to where the controller has caught up, between two cycles.
      if (buck.t === 0 && buck.stats && Math.abs(buck.stats.iAvg - buck.load) > 1) settle();
    }
    nsRate = dt > 0 ? nsRate + (ran / dt - nsRate) * Math.min(1, dt * 6) : 0;
  }

  function setCamera(p) {
    level = {
      phase: 1 - smooth(7.3, 8.0, p.distanceTo(center)),
      fet: 1 - smooth(2.1, 3.0, p.distanceTo(fetCenter)),
    };
    group.visible = level.phase > 0.02;
    for (const [m, r, least] of [[parts.choke, level.phase, 0.1], [parts.high, level.fet, 0], [parts.low, level.fet, 0]]) {
      m.material.transparent = true;
      m.material.opacity = 1 - r * (1 - least);
      m.visible = m.material.opacity > 0.02;
      m.material.depthWrite = r < 0.5;
    }
    scope.mesh.material.opacity = level.phase * (1 - level.fet);
    scope.mesh.visible = scope.mesh.material.opacity > 0.02;
    fets.mesh.material.opacity = level.fet;
    fets.mesh.visible = level.fet > 0.02;
    return level;
  }

  // --- drawing ----------------------------------------------------------------------------------
  function drawDots() {
    const state = buck.state;
    let n = 0;
    const put = (tr, offset, color) => {
      for (let d = ((offset % SPACING) + SPACING) % SPACING; d < tr.total && n < MAX_DOTS; d += SPACING) {
        tr.at(d, pos);
        mtx.makeTranslation(pos.x, pos.y, pos.z);
        dots.setMatrixAt(n, mtx);
        dots.setColorAt(n++, color);
      }
    };
    if (buck.i > 0.05 && level.fet < 0.5) {
      put(trackOut, along, dotColor.out);
      if (state === 'high' || state === 'edge') put(trackHigh, alongIn, dotColor.high);
      else put(trackLow, alongIn, state === 'dead' ? dotColor.dead : dotColor.low);
    }
    dots.count = n;
    dots.instanceMatrix.needsUpdate = true;
    if (dots.instanceColor) dots.instanceColor.needsUpdate = true;
  }

  // One trace of the scope: the last cycle dim, this one bright up to now.
  function trace(key, y0, y1, lo, hi, color) {
    const { ctx } = scope;
    const X = (t) => 330 + (t / CYCLE_NS) * 1680;
    const Y = (v) => y1 - ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (y1 - y0);
    for (const [arr, from, to, alpha] of [[buck.prev[key], buck.t, CYCLE_NS, 0.35], [buck.cur[key], 0, buck.t, 1]]) {
      if (to - from < 2) continue;
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = 5;
      ctx.beginPath();
      for (let t = from; t < to; t += 2) ctx[t === from ? 'moveTo' : 'lineTo'](X(t), Y(arr[t]));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    return { X, Y };
  }

  function drawScope(phases, on) {
    const { ctx, text, clear, W, H } = scope;
    clear('rgba(255, 154, 46, 0.55)');
    text('ONE PHASE, ONE SWITCHING CYCLE', 36, 48, 46, NODE);
    if (!on) {
      text('No power, so nothing is switching. Turn the computer on.', 36, 200, 46, WHITE);
      scope.tex.needsUpdate = true;
      return;
    }
    text(nsRate > 1 ? `slowed about ${Math.round(1e9 / nsRate / 1e6)} million times` : 'paused', W - 36, 48, 38, DIM, 'right');

    // Rows: gates, switch node, choke current, output voltage.
    const row = (y0, y1, name, lines) => {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.035)';
      ctx.fillRect(330, y0 - 8, 1680, y1 - y0 + 16);
      text(name, 306, (y0 + y1) / 2 - (lines ? 20 : 0), 36, WHITE, 'right');
      if (lines) text(lines, 306, (y0 + y1) / 2 + 22, 30, DIM, 'right');
    };
    row(106, 206, 'gates', 'high / low');
    trace('gl', 106, 206, 0, V_DRIVE, LOW);
    trace('gh', 106, 206, 0, V_DRIVE, HIGH);
    row(246, 416, 'switch node', '0 to 12 V');
    trace('vsw', 246, 416, -0.8, V_IN, NODE);
    const top = Math.max(16, Math.ceil(((buck.stats ? buck.stats.iMax : 10) + 1) / 4) * 4);
    row(456, 676, 'choke', `0 to ${top} A`);
    const amp = trace('i', 456, 676, 0, top, AMPS);
    ctx.setLineDash([14, 12]);
    ctx.strokeStyle = VOUT;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(330, amp.Y(buck.load));
    ctx.lineTo(2010, amp.Y(buck.load));
    ctx.stroke();
    ctx.setLineDash([]);
    text(`the CPU takes ${buck.load.toFixed(1)} A of it`, 1996, amp.Y(buck.load) - 24, 32, VOUT, 'right');
    // Every phase together, scaled to one phase, to show the ripples canceling.
    if (phases > 1) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.75)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      for (let t = 0; t < CYCLE_NS; t += 8) ctx[t ? 'lineTo' : 'moveTo'](amp.X(t), amp.Y(buck.together(t, phases) / phases));
      ctx.stroke();
      text(`white: all ${phases} phases averaged`, 1996, 480, 32, 'rgba(255, 255, 255, 0.85)', 'right');
    }
    row(716, 806, 'output', '±10 mV');
    trace('v', 716, 806, buck.vref - 0.01, buck.vref + 0.01, VOUT);
    // "Now".
    const x = 330 + (buck.t / CYCLE_NS) * 1680;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
    ctx.fillRect(x - 1.5, 98, 3, 716);
    for (let t = 0; t <= CYCLE_NS; t += 500) text(t === CYCLE_NS ? `${t} ns` : `${t}`, 330 + (t / CYCLE_NS) * 1680, 836, 28, DIM, t === CYCLE_NS ? 'right' : 'center');

    const [head, what, color] = SAY[buck.state];
    text(head, 36, 898, 46, color);
    text(what, 36 + head.length * 25.4 + 30, 898, 36, WHITE);
    const s = buck.stats;
    if (s) text(`${s.vAvg.toFixed(2)} V × ${s.iAvg.toFixed(1)} A = ${s.watts.toFixed(1)} W, and ${s.lost.toFixed(2)} W of heat (${Math.round(s.efficiency * 100)}% efficient). ${s.iMin > 0 ? `On for ${s.onNs} of ${CYCLE_NS} ns: about 1/12, like 1 V to 12 V.` : `Light load: short pulses, ${s.onNs} ns each.`}`, 36, H - 62, 31, '#b9c6cf');
    scope.tex.needsUpdate = true;
  }

  // A slice through one MOSFET. ox: left edge. d: { q, name, color, up, amps, diode, vds, watts }.
  const BOX_W = 940;
  const BOX_Y = 150;
  const TRENCHES = 5;
  const PITCH = BOX_W / TRENCHES;
  const LANES = Array.from({ length: 150 }, (_, i) => {
    const r = (k) => {
      const v = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453;
      return v - Math.floor(v);
    };
    return { trench: i % TRENCHES, side: i % 2 ? 1 : -1, off: r(1), spread: r(2), wob: r(3) };
  });
  function drawFet(ox, d) {
    const { ctx, text } = fets;
    const y = (v) => BOX_Y + v;
    const rect = (x, y0, w, h, c) => {
      ctx.fillStyle = c;
      ctx.fillRect(ox + x, y(y0), w, h);
    };
    const on = conduction(d.q);
    const vg = gateVolts(d.q);
    // Layers: source metal, p-type body, lightly doped drift region, drain.
    rect(0, 0, BOX_W, 60, '#4a5560');
    rect(0, 60, BOX_W, 210, '#3a1f3f');
    rect(0, 270, BOX_W, 240, '#0f2a35');
    rect(0, 510, BOX_W, 70, '#17485a');
    rect(0, 580, BOX_W, 50, '#4a5560');
    if (d.watts > 0.5) rect(0, 60, BOX_W, 520, `rgba(255, 60, 60, ${Math.min(0.4, d.watts / 120)})`);
    if (d.diode) rect(0, 235, BOX_W, 70, 'rgba(255, 90, 122, 0.45)');
    for (let i = 0; i < TRENCHES; i++) {
      const x = (i + 0.5) * PITCH;
      rect(x - 62, 60, 124, 44, '#1c6f8a'); // n+ source, both sides of the trench
      rect(x - 38, 60, 76, 280, '#c9d3da'); // oxide lining
      rect(x - 28, 72, 56, 256, '#22262c'); // the gate
      ctx.fillStyle = `rgba(255, 225, 77, ${0.1 + 0.85 * (vg / V_DRIVE)})`;
      const h = 256 * d.q;
      ctx.fillRect(ox + x - 28, y(328) - h, 56, h);
      // The channel: a thin sheet of electrons along the oxide, once the gate passes threshold.
      if (vg > V_THRESHOLD) {
        const c = `rgba(120, 235, 255, ${0.25 + 0.75 * on})`;
        rect(x - 47, 104, 9, 180, c);
        rect(x + 38, 104, 9, 180, c);
      }
    }
    // Electrons. Through the channel: from the source, down the channel, spreading to the drain.
    // `up`: the other way. Through the body diode: straight up the middle, no channel needed.
    if (d.amps > 0.05 && (on > 0 || d.diode)) {
      const flow = d.up ? -d.flow : d.flow;
      const n = Math.min(LANES.length, Math.round(30 + d.amps * 9));
      ctx.fillStyle = d.diode ? '#ff9db0' : '#bff4ff';
      for (let i = 0; i < n; i++) {
        const l = LANES[i];
        const u = (((l.off + flow) % 1) + 1) % 1;
        const x0 = (l.trench + 0.5) * PITCH;
        let ex;
        let ey;
        const mid = x0 + l.side * (PITCH / 2 - 6 - l.spread * 34);
        if (d.diode) {
          ex = mid;
          ey = 30 + u * 570;
        } else if (u < 0.12) {
          ex = x0 + l.side * (43 + l.wob * 16);
          ey = 30 + (u / 0.12) * 74;
        } else if (u < 0.45) {
          ex = x0 + l.side * 43;
          ey = 104 + ((u - 0.12) / 0.33) * 190;
        } else {
          const f = (u - 0.45) / 0.55;
          const wide = x0 + l.side * (12 + l.spread * (PITCH / 2 - 14));
          ex = x0 + l.side * 43 + (wide - (x0 + l.side * 43)) * Math.min(1, f * 1.6);
          ey = 294 + f * 306;
        }
        ctx.beginPath();
        ctx.arc(ox + ex, y(ey), 6.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    text(d.name, ox, BOX_Y - 34, 42, d.color);
    text(d.state, ox + BOX_W, BOX_Y - 34, 36, d.stateColor, 'right');
    text(d.sourceTag, ox + 14, y(30), 30, '#dfe7ec');
    text(d.drainTag, ox + 14, y(605), 30, '#dfe7ec');
    for (let i = 1; i < TRENCHES; i++) text('p', ox + i * PITCH, y(180), 30, 'rgba(255, 215, 255, 0.55)', 'center');
    text('n (drift region)', ox + 14, y(480), 28, 'rgba(200, 235, 245, 0.6)');
    text(`gate ${vg.toFixed(1)} V`, ox, y(668), 36, HIGH);
    text(`${d.vds.toFixed(1)} V across`, ox + 270, y(668), 36, WHITE);
    text(`${d.amps.toFixed(1)} A`, ox + 600, y(668), 36, AMPS);
    text(`${d.watts < 10 ? d.watts.toFixed(1) : Math.round(d.watts)} W heat`, ox + BOX_W, y(668), 36, d.watts > 5 ? BAD : DIM, 'right');
  }

  function drawFets(on) {
    const { ctx, text, clear, W, H } = fets;
    clear('rgba(255, 225, 77, 0.45)');
    text('A SLICE THROUGH EACH MOSFET', 50, 50, 40, WHITE);
    if (!on) {
      text('No power: the gates are empty and nothing flows.', 50, 200, 44, DIM);
      fets.tex.needsUpdate = true;
      return;
    }
    text(nsRate > 0.5 ? `slowed about ${Math.round(1e9 / nsRate / 1e6)} million times  ·  dots are electrons` : 'paused  ·  dots are electrons', W - 50, 50, 34, DIM, 'right');
    const s = buck.state;
    const highOn = buck.qh > 0.3;
    drawFet(50, {
      q: buck.qh, name: 'HIGH SIDE', color: HIGH, up: false, diode: false, flow: electronsHigh,
      amps: highOn ? buck.i : 0, vds: V_IN - buck.vsw, watts: buck.pHigh || 0,
      state: s === 'high' ? 'ON' : s === 'edge' ? 'SWITCHING' : 'off', stateColor: s === 'high' ? HIGH : s === 'edge' ? BAD : DIM,
      sourceTag: 'source: to the switch node', drainTag: 'drain: from 12 V',
    });
    const lowOn = conduction(buck.ql) > 0;
    const lowAmps = highOn ? 0 : buck.i;
    drawFet(1058, {
      q: buck.ql, name: 'LOW SIDE', color: LOW, up: true, diode: !lowOn && lowAmps > 0, flow: electrons,
      amps: lowAmps, vds: Math.abs(buck.vsw), watts: buck.pLow || 0,
      state: s === 'low' ? 'ON' : s === 'dead' ? 'BODY DIODE' : 'off', stateColor: s === 'low' ? LOW : s === 'dead' ? BAD : DIM,
      sourceTag: 'source: to ground', drainTag: 'drain: from the switch node',
    });

    // The last stretch of time, nanosecond by nanosecond.
    const x0 = 330;
    const x1 = W - 50;
    const y0 = 890;
    const y1 = 1090;
    const span = 160;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
    ctx.fillRect(x0, y0 - 8, x1 - x0, y1 - y0 + 16);
    const X = (n) => x1 - (n / span) * (x1 - x0); // n: ns ago
    ctx.fillStyle = 'rgba(255, 90, 122, 0.28)';
    for (let n = 0; n < span && n < buck.ns; n++) if (buck.ring.dead[(buck.ns - 1 - n) % RING]) ctx.fillRect(X(n + 1), y0 - 8, X(n) - X(n + 1) + 1, y1 - y0 + 16);
    const line = (arr, lo, hi, color) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 5;
      ctx.beginPath();
      for (let n = 0; n < span && n < buck.ns; n++) {
        const v = arr[(buck.ns - 1 - n) % RING];
        ctx[n ? 'lineTo' : 'moveTo'](X(n), y1 - ((v - lo) / (hi - lo)) * (y1 - y0));
      }
      ctx.stroke();
    };
    line(buck.ring.vsw, -0.8, V_IN, NODE);
    line(buck.ring.gl, 0, V_DRIVE, LOW);
    line(buck.ring.gh, 0, V_DRIVE, HIGH);
    text('high gate', 306, y0 + 14, 32, HIGH, 'right');
    text('low gate', 306, y0 + 62, 32, LOW, 'right');
    text('switch node', 306, y0 + 110, 32, NODE, 'right');
    text('dead time', 306, y0 + 158, 32, BAD, 'right');
    const [head, what, color] = SAY[s];
    text(head, 50, H - 104, 40, color);
    text(what, 50 + head.length * 22 + 26, H - 104, 34, WHITE);
    text(`the last ${span} ns`, x1, H - 104, 30, DIM, 'right');
    text(highOn && s === 'edge' ? 'The flat step in the gate trace is the Miller plateau: the gate\'s charge is busy swinging the switch node.' : 'A gate is a tiny capacitor. Past about 1.6 V it pulls enough electrons to the trench wall to form a channel.', 50, H - 48, 31, '#b9c6cf');
    fets.tex.needsUpdate = true;
  }

  // power: PowerModel. k: 0 slow .. 1 fast. running: false while the clock is paused.
  function update({ power, on, k, dt, running }) {
    const visible = group.visible || fets.mesh.visible;
    if (!visible) {
      was = false;
      return;
    }
    const share = on && power.phases ? Math.max(0, power.iVrm) / power.phases : 0;
    if (!on || !power.phases || power.vcore < 0.3) {
      buck.reset();
      load = 0;
      was = false;
    } else {
      load = was ? load + (share - load) * (1 - Math.exp(-dt / 0.7)) : share;
      volts = was ? volts + (power.vcore - volts) * (1 - Math.exp(-dt / 0.7)) : power.vcore;
      buck.set(volts, load);
      if (!was) settle();
      was = true;
      play(running ? dt : 0, 1 + 2 * k);
    }
    const lit = on && was;
    coil.material.emissiveIntensity = lit ? Math.min(1.1, buck.i / 12) : 0;
    drawDots();
    // The MOSFETs' lids glow with what is really going on in this phase.
    parts.high.material.emissiveIntensity = lit ? conduction(buck.qh) * 1.3 : 0;
    parts.low.material.emissiveIntensity = lit ? conduction(buck.ql) * 0.6 : 0;
    parts.choke.material.emissiveIntensity = 0;
    if (scope.mesh.visible) drawScope(power.phases, lit);
    if (fets.mesh.visible) drawFets(lit);
  }

  return { center, fetCenter, setCamera, update, buck, visible: () => group.visible || fets.mesh.visible };
}
