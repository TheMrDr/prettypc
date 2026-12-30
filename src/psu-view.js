// Inside the power supply: its lid fades to show the parts, laid out in the order the power passes
// through them, with a scope panel in front. Also the wall socket and the cord you can yank.
// Everything shown comes from the simulation in psu.js.

import * as THREE from 'three';
import { box, label, panelMesh } from './gfx.js';
import { HISTORY, HISTORY_MS, WALL_PEAK, V_BULK, V_OUT, V_WARN, CHOP_US, bulkJoules, holdUp, chopAt } from './psu.js';

const WALL = '#35d6ff';
const AMPS = '#ffb347';
const BULK = '#ff6f91';
const OUT = '#7dff9e';
const CHOP = '#b98cff';
const DIM = '#7f8f9b';
const WHITE = '#e8eef2';
const MAX_DOTS = 80;
const US_PER_SECOND = 3; // how fast the chopping plays: another 3,000 times slower than the rest

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// at: the PSU's center. lid: the meshes that fade as the camera comes in.
export function buildPsuInside({ scene, pickables, at, lid }) {
  const center = new THREE.Vector3(at.x, at.y, at.z);
  const group = new THREE.Group();
  group.position.set(at.x, at.y - 1.3, at.z);
  group.visible = false;
  scene.add(group);

  // The circuit board, in two halves with a gap no wire crosses.
  const half = (x0, x1, color) => {
    const m = box(x1 - x0, 0.06, 4.7, color, { roughness: 0.8 });
    m.position.set((x0 + x1) / 2, 0, 0);
    group.add(m);
  };
  half(-2.95, 0.48, 0x2a1214);
  half(0.72, 2.95, 0x10261a);

  const tag = (s, x, z, color = '#d6e2ea') => {
    const w = 0.2 + s.length * 0.16; // wide enough for the text, so every label is the same size
    const l = label(s, { width: w, height: 0.3, opacity: 0.95, color, font: `bold ${Math.round((1024 * 0.21) / w)}px "Segoe UI", Arial, sans-serif` });
    l.position.set(x, 0.05, z);
    l.material.depthTest = false;
    l.renderOrder = 4;
    group.add(l);
  };
  const info = (mesh, title, text) => {
    mesh.userData.pick = { kind: 'chip', id: 'psuIn', info: { title, text } };
    pickables.push(mesh);
  };
  const part = (geo, color, x, y, z, opts = {}) => {
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, roughness: 0.5, metalness: 0.2, emissive: 0x000000, ...opts }));
    m.position.set(x, y, z);
    group.add(m);
    return m;
  };

  const bridge = part(new THREE.BoxGeometry(0.5, 0.6, 0.7), 0x22262d, -2.4, 0.33, -1.3, { emissive: 0x35d6ff, emissiveIntensity: 0 });
  info(bridge, 'Bridge rectifier', 'Four diodes that flip the wall\'s negative half-waves up, so the current always pushes the same way.');
  tag('RECTIFIER', -2.35, -0.78);
  const coil = (x, z, r) => {
    const m = part(new THREE.TorusGeometry(r, r * 0.42, 14, 36), 0xb8713a, x, 0.3, z, { metalness: 0.7, roughness: 0.35, emissive: 0xff8a2a, emissiveIntensity: 0 });
    m.rotation.x = -Math.PI / 2;
    return m;
  };
  const pfc = coil(-1.35, -1.3, 0.4);
  info(pfc, 'PFC choke', 'Power factor correction. A switch and this coil draw current in step with the wall\'s voltage, instead of in short gulps, and boost it to 390 V.');
  tag('PFC BOOST', -1.3, -0.5);

  // The bulk capacitor: a glass can, filled to show the energy left in it.
  const can = part(new THREE.CylinderGeometry(0.72, 0.72, 1.7, 40, 1, true), 0x9fb8c8, -1.75, 0.88, 0.95, { transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false });
  info(can, 'Bulk capacitor', 'The PSU\'s reserve. It fills the gaps between the wall\'s waves, and runs the whole PC for a moment when the power fails. It can hold a dangerous charge long after the plug is out, which is why you never open a power supply.');
  const fill = new THREE.Mesh(new THREE.CylinderGeometry(0.66, 0.66, 1, 40), new THREE.MeshBasicMaterial({ color: 0xff6f91 }));
  fill.position.set(-1.75, 0.03, 0.95);
  group.add(fill);
  tag('BULK CAPACITOR', -1.75, 1.95, BULK);

  const heatsink = part(new THREE.BoxGeometry(0.12, 0.9, 1.5), 0x6d7a85, -0.12, 0.48, 0.1, { metalness: 0.8, roughness: 0.35 });
  info(heatsink, 'Heatsink', 'Carries heat from the two chopper MOSFETs into the fan\'s airflow.');
  const switches = [-0.3, 0.5].map((z) => {
    const m = part(new THREE.BoxGeometry(0.14, 0.42, 0.42), 0x1b1e24, -0.27, 0.42, z, { emissive: 0xb98cff, emissiveIntensity: 0 });
    info(m, 'Chopper MOSFET', 'Two of these take turns connecting the transformer to the 390 V, 100,000 times a second. They are the same kind of switch as in the VRM.');
    return m;
  });
  tag('CHOPPER', -0.25, 1.2, CHOP);

  const core = part(new THREE.BoxGeometry(1.0, 0.8, 1.3), 0x2b2f36, 0.6, 0.45, 0.1, { emissive: 0xb98cff, emissiveIntensity: 0 });
  const tape = part(new THREE.BoxGeometry(0.72, 0.9, 0.86), 0xd9b233, 0.6, 0.48, 0.1, { emissive: 0xb98cff, emissiveIntensity: 0 });
  for (const m of [core, tape]) info(m, 'Transformer', 'Two coils around one iron-like core. The chopped 390 V side makes a flipping magnetic field, and that field makes a lower voltage in the other coil. No wire joins the two, so the wall can never reach the 12 V side. Chopping fast keeps it this small: at the wall\'s 60 Hz it would weigh as much as a brick.');
  tag('TRANSFORMER', 0.62, -0.78, '#ffd95a');

  const sync = part(new THREE.BoxGeometry(0.3, 0.3, 0.8), 0x1b1e24, 1.5, 0.2, 0.1, { emissive: 0x7dff9e, emissiveIntensity: 0 });
  info(sync, 'Output rectifiers', 'MOSFETs again, switched in step with the chopper so the output only ever pushes one way.');
  const outCoil = coil(2.1, -1.0, 0.36);
  info(outCoil, 'Output choke', 'Smooths the pulses into steady current, just like the chokes in the VRM.');
  const outCaps = [0.55, 1.15, 1.75].map((z) => part(new THREE.CylinderGeometry(0.22, 0.22, 0.8, 24), 0x24435a, 2.35, 0.43, z, { emissive: 0x7dff9e, emissiveIntensity: 0 }));
  for (const m of outCaps) info(m, 'Output capacitors', 'Take out the last of the ripple. What leaves here is steady 12 V.');
  tag('SMOOTHING', 2.15, -0.42);
  tag('12 V OUT', 2.45, 2.15, OUT);

  const standby = part(new THREE.BoxGeometry(0.62, 0.5, 0.5), 0xd9b233, 0.6, 0.3, 1.75, { emissive: 0xff3d6e, emissiveIntensity: 0 });
  info(standby, 'Standby supply', 'A second, tiny power supply that never switches off. Its 5 V keeps the power button working while the PC is off.');
  tag('5 V STANDBY', 0.6, 2.15, '#ff7d9c');
  tag('390 V SIDE', -1.0, -2.15, '#ff8a94');
  tag('SAFE SIDE', 1.85, -2.15, '#8dffb0');

  // Energy on the move: from the wall to the capacitor, and from the capacitor to the board.
  const track = (points) => {
    const p = points.map(([x, z]) => new THREE.Vector3(x, 0.16, z));
    const lens = [0];
    for (let i = 1; i < p.length; i++) lens.push(lens[i - 1] + p[i].distanceTo(p[i - 1]));
    return {
      total: lens[lens.length - 1],
      at(d, v) {
        let i = 1;
        while (i < p.length - 1 && lens[i] < d) i++;
        return v.lerpVectors(p[i - 1], p[i], (d - lens[i - 1]) / (lens[i] - lens[i - 1]));
      },
    };
  };
  const inTrack = track([[-2.95, -1.75], [-2.4, -1.75], [-1.35, -1.9], [-0.75, -1.3], [-0.8, 0.2], [-1.2, 0.6]]);
  const outTrack = track([[-1.0, 1.0], [-0.5, 1.0], [-0.45, 0.1], [1.3, 0.1], [1.85, -0.2], [2.6, -0.1], [2.75, 1.2], [2.95, 1.2]]);
  const dots = new THREE.InstancedMesh(new THREE.SphereGeometry(0.055, 10, 8), new THREE.MeshBasicMaterial({ color: 0xffffff }), MAX_DOTS);
  dots.frustumCulled = false;
  group.add(dots);
  const mtx = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const colorIn = new THREE.Color(WALL);
  const colorHot = new THREE.Color(BULK);
  const colorOut = new THREE.Color(OUT);

  const panel = panelMesh(scene, 7.4, 4.3, 2048, 0.34, at.x, at.z + 5.2);
  panel.mesh.userData.pick = { kind: 'chip', id: 'psuIn', info: { title: 'Inside the power supply', text: 'The last 60 thousandths of a second at the wall, in the big capacitor, and at the 12 V output, and one far faster look at the chopping. Yank the plug (Alt+4) and watch the capacitor carry the PC until POWER GOOD drops.' } };
  pickables.push(panel.mesh);

  // --- the wall socket and cord -----------------------------------------------------------------
  const wall = new THREE.Group();
  wall.position.set(at.x - 7.2, 0, at.z);
  scene.add(wall);
  const plate = box(0.25, 2.6, 1.8, 0x8f989e, { roughness: 0.6 });
  plate.position.y = 1.6;
  wall.add(plate);
  const slot = (y, z, h, w) => {
    const m = box(0.02, h, w, 0x15181c);
    m.position.set(0.13, y, z);
    wall.add(m);
  };
  for (const y of [1.0, 2.15]) {
    slot(y + 0.08, -0.17, 0.3, 0.07);
    slot(y + 0.08, 0.17, 0.24, 0.07);
    slot(y - 0.2, 0, 0.12, 0.12);
  }
  const plug = new THREE.Group();
  const body = box(0.75, 0.62, 0.62, 0x2a2f36, { roughness: 0.55 });
  body.position.x = 0.5;
  plug.add(body);
  for (const z of [-0.17, 0.17]) {
    const prong = box(0.3, 0.2, 0.05, 0xc9b26a, { metalness: 0.9, roughness: 0.3 });
    prong.position.set(0.02, 0.05, z);
    plug.add(prong);
  }
  wall.add(plug);
  // The cord is redrawn as the plug moves.
  const cordMat = new THREE.MeshStandardMaterial({ color: 0x2a2f36, roughness: 0.6, emissive: 0x35d6ff, emissiveIntensity: 0 });
  const cord = new THREE.Mesh(new THREE.BufferGeometry(), cordMat);
  wall.add(cord);
  for (const m of [plate, body, cord]) {
    m.userData.pick = { kind: 'plug' };
    pickables.push(m);
  }
  let out = 0; // 0: in the socket, 1: on the floor
  let drawnOut = -1;
  function placePlug() {
    if (Math.abs(out - drawnOut) < 0.002) return;
    drawnOut = out;
    const slide = Math.min(1, out * 2.5);
    const drop = smooth(0.35, 1, out);
    plug.position.set(slide * 0.7 + drop * 0.5, 1.0 - drop * 0.68, drop * 0.9);
    plug.rotation.y = -drop * 0.7;
    const end = new THREE.Vector3(0.85, 0, 0).applyEuler(plug.rotation).add(plug.position);
    const inlet = new THREE.Vector3(4.2, 1.1, -1.5);
    const curve = new THREE.CatmullRomCurve3([end, new THREE.Vector3(end.x + 0.6, Math.max(0.1, end.y - 0.55), end.z), new THREE.Vector3(3.0, 0.12, -0.5), new THREE.Vector3(3.75, 0.6, -1.4), inlet]);
    cord.geometry.dispose();
    cord.geometry = new THREE.TubeGeometry(curve, 48, 0.09, 8, false);
  }
  placePlug();

  // --- animation ----------------------------------------------------------------------------------
  let reveal = 0;
  let us = 0;
  let alongIn = 0;
  let alongOut = 0;

  // zoom: how much farther back than usual a tour is holding this view, to fit a small window.
  function setCamera(p, zoom = 1) {
    reveal = 1 - smooth(13.5, 14.5, p.distanceTo(center) / zoom);
    group.visible = reveal > 0.02;
    for (const m of lid) {
      m.material.transparent = true;
      m.material.opacity = (m.userData.solid ??= m.material.opacity) * (1 - reveal);
      m.material.depthWrite = reveal < 0.5;
      m.visible = reveal < 0.98;
    }
    panel.mesh.material.opacity = reveal;
    panel.mesh.visible = reveal > 0.02;
    return reveal;
  }

  function drawDots(psu) {
    let n = 0;
    const put = (tr, offset, spacing, colorAt) => {
      for (let d = ((offset % spacing) + spacing) % spacing; d < tr.total && n < MAX_DOTS; d += spacing) {
        tr.at(d, pos);
        mtx.makeTranslation(pos.x, pos.y, pos.z);
        dots.setMatrixAt(n, mtx);
        dots.setColorAt(n++, colorAt(pos.x));
      }
    };
    if (psu.plugged && psu.on) put(inTrack, alongIn, 0.3, () => colorIn);
    if (psu.chopping) put(outTrack, alongOut, 0.3, (x) => (x < 0.6 ? colorHot : colorOut));
    dots.count = n;
    dots.instanceMatrix.needsUpdate = true;
    if (dots.instanceColor) dots.instanceColor.needsUpdate = true;
  }

  const SAY = {
    standby: () => ['PLUGGED IN, SWITCHED OFF', 'Only the tiny 5 V standby supply runs, so the power button works.', DIM],
    starting: () => ['STARTING', 'The PFC fills the capacitor to 390 V, then the chopper starts.', AMPS],
    running: () => ['RUNNING', 'The wall gives nothing at each zero crossing. The capacitor fills those gaps.', OUT],
    holding: (p) => [`UNPLUGGED ${p.unpluggedFor.toFixed(1)} ms AGO`, `The capacitor alone runs the PC: about ${holdUp(p.load, p.vBulk).toFixed(0)} ms left.`, AMPS],
    warned: () => ['POWER GOOD IS DOWN', 'The board has already reset the CPU, while the 12 V is still clean.', BULK],
    sagging: () => ['12 V IS FADING', 'Nothing is running on it by now, so nothing gets scrambled.', BULK],
    embers: () => ['THE LAST OF THE CHARGE', 'It keeps standby alive for a moment, like a board light after you unplug.', DIM],
    dead: (p) => ['NO POWER', `Even standby is out. The capacitor still holds ${p.vBulk.toFixed(0)} V: never open a real PSU.`, DIM],
  };

  function draw(psu) {
    const { ctx, text, clear, W, H } = panel;
    clear('rgba(255, 111, 145, 0.5)');
    text('FROM THE WALL TO 12 V', 36, 52, 46, WHITE);
    text(`the last ${HISTORY_MS} ms`, W - 36, 52, 36, DIM, 'right');
    const x0 = 400;
    const x1 = W - 36;
    const n = Math.min(HISTORY, psu.recorded);
    const X = (ago) => x1 - (ago / HISTORY) * (x1 - x0);
    const at = (arr, ago) => arr[(psu.recorded - 1 - ago) % HISTORY];
    const row = (y0, y1, name, value, color) => {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.035)';
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      text(name, 36, (y0 + y1) / 2 - 26, 38, color);
      text(value, 36, (y0 + y1) / 2 + 22, 36, WHITE);
    };
    const line = (arr, y0, y1, lo, hi, color, width = 5) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      for (let i = 0; i < n; i++) ctx[i ? 'lineTo' : 'moveTo'](X(i), y1 - ((Math.min(hi, Math.max(lo, at(arr, i))) - lo) / (hi - lo)) * (y1 - y0));
      ctx.stroke();
    };
    const level = (y, name, color) => {
      ctx.setLineDash([14, 12]);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(x0, y);
      ctx.lineTo(x1, y);
      ctx.stroke();
      ctx.setLineDash([]);
      text(name, x0 + 12, y + 24, 28, color);
    };
    const h = psu.hist;

    row(92, 286, 'WALL', psu.plugged ? `${Math.round(psu.vWall)} V` : 'unplugged', WALL);
    line(h.amps, 98, 280, -3.5, 3.5, AMPS, 3.5);
    line(h.wall, 98, 280, -WALL_PEAK * 1.05, WALL_PEAK * 1.05, WALL);
    text('voltage', 262, 163, 28, WALL);
    text('current', 262, 211, 28, AMPS);

    row(306, 500, 'CAPACITOR', `${psu.vBulk.toFixed(0)} V`, BULK);
    const Y = (v) => 500 - (v / 420) * 190;
    ctx.fillStyle = 'rgba(255, 111, 145, 0.16)';
    ctx.beginPath();
    ctx.moveTo(X(0), 500);
    for (let i = 0; i < n; i++) ctx.lineTo(X(i), Y(at(h.bulk, i)));
    ctx.lineTo(X(Math.max(0, n - 1)), 500);
    ctx.fill();
    line(h.bulk, 310, 500, 0, 420, BULK);
    level(Y(V_WARN), `below ${V_WARN} V: drop POWER GOOD`, 'rgba(255, 225, 77, 0.8)');

    row(520, 660, '12 V OUT', `${psu.v12.toFixed(1)} V`, OUT);
    line(h.out, 526, 654, 0, 14, OUT);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.035)';
    ctx.fillRect(x0, 672, x1 - x0, 36);
    text('POWER GOOD', 36, 690, 34, psu.good ? OUT : BULK);
    // One stripe per stretch where it stayed the same.
    for (let i = 0; i < n;) {
      let j = i;
      while (j < n && at(h.good, j) === at(h.good, i)) j++;
      ctx.fillStyle = at(h.good, i) ? 'rgba(125, 255, 158, 0.75)' : 'rgba(255, 90, 122, 0.45)';
      ctx.fillRect(X(j), 680, X(i) - X(j), 20);
      i = j;
    }

    // The chopping, on a clock thousands of times faster.
    row(742, 926, 'CHOPPER', psu.chopping ? `${Math.round(psu.duty * 100)}% on` : 'stopped', CHOP);
    const span = CHOP_US * 3;
    ctx.lineWidth = 5;
    for (const [key, color, scale] of [['primary', CHOP, 270], ['secondary', OUT, 270 / 3]]) {
      ctx.strokeStyle = color;
      ctx.beginPath();
      for (let i = 0; i <= 600; i++) {
        const c = psu.chopping ? chopAt(us - span + (i / 600) * span, psu.vBulk, psu.duty) : { primary: 0, secondary: 0 };
        ctx[i ? 'lineTo' : 'moveTo'](x0 + (i / 600) * (x1 - x0), 834 - (c[key] / scale) * 84);
      }
      ctx.stroke();
    }
    text('in', 262, 808, 28, CHOP);
    text('out', 262, 856, 28, OUT);
    text(`${span} millionths of a second`, x1 - 8, 908, 28, DIM, 'right');

    const [head, what, color] = SAY[psu.state](psu);
    text(head, 36, 978, 46, color);
    text(what, 36, 1034, 37, WHITE);
    const joules = bulkJoules(psu.vBulk);
    const from = Math.round(psu.wattsIn);
    text(psu.state === 'running' ? `${from} W from the wall, ${Math.round(psu.wattsOut)} W to the PC. The rest is mostly heat. Unplugged now, it would last about ${holdUp(psu.load, psu.vBulk).toFixed(0)} ms.` : `Left in the capacitor: ${joules.toFixed(1)} joules, of ${bulkJoules(V_BULK).toFixed(1)} when full.`, 36, H - 60, 34, '#b9c6cf');
    panel.tex.needsUpdate = true;
  }

  // running: whether time is passing. dt: seconds.
  function update({ psu, dt, running }) {
    const goal = psu.plugged ? 0 : 1;
    out += Math.max(-dt * 2.4, Math.min(dt * 1.8, goal - out));
    placePlug();
    cordMat.emissiveIntensity = psu.plugged ? 0.12 + (psu.on ? 0.25 : 0) : 0;
    if (!group.visible) return;

    if (running) {
      us += dt * US_PER_SECOND;
      alongIn += dt * Math.min(3, (psu.vWall * psu.iWall) / 90) * 1.1;
      alongOut += dt * Math.min(2, 0.3 + psu.load / 90) * 0.9;
    }
    const c = psu.chopping ? chopAt(us, psu.vBulk, psu.duty) : { side: 0 };
    bridge.material.emissiveIntensity = psu.plugged && psu.on ? (Math.abs(psu.vWall) / WALL_PEAK) * 0.7 : 0;
    pfc.material.emissiveIntensity = Math.min(1, Math.abs(psu.iWall) / 2.5) * 0.8;
    switches[0].material.emissiveIntensity = c.side > 0 ? 1.4 : 0;
    switches[1].material.emissiveIntensity = c.side < 0 ? 1.4 : 0;
    core.material.emissiveIntensity = c.side ? 0.35 : 0;
    tape.material.emissiveIntensity = c.side ? 0.25 : 0;
    sync.material.emissiveIntensity = c.side ? 0.9 : 0.1;
    outCoil.material.emissiveIntensity = psu.chopping ? Math.min(0.8, psu.load / 130) : 0;
    for (const m of outCaps) m.material.emissiveIntensity = (psu.v12 / V_OUT) * 0.6;
    standby.material.emissiveIntensity = psu.standby ? 0.45 : 0;
    const tall = Math.max(0.01, 1.6 * (bulkJoules(psu.vBulk) / bulkJoules(V_BULK * 1.02)));
    fill.scale.y = tall;
    fill.position.y = 0.05 + tall / 2;
    fill.material.color.set(psu.vBulk > V_WARN ? 0xb8506a : 0x7a2f42);
    drawDots(psu);
    draw(psu);
  }

  return { center, setCamera, update };
}
