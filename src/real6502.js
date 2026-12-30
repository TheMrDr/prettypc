// A real MOS 6502 on the board, simulated transistor by transistor (chip6502.js) from the
// Visual6502 netlist. Its layout data: Greg James, www.visual6502.org, CC BY-NC-SA 3.0 (see
// vendor/visual6502/NOTICE.md).
//
// It sits in a 40-pin package to the right of the RAM, runs a tiny program from its own little
// memory, and counts in binary on eight LEDs. Get close and the package fades to show the actual
// die: every polygon of metal, polysilicon, and diffusion from the real chip, lit when its node
// is high.
//
// The die is drawn by a shader. Once, at load, every layout polygon is rasterized into a map
// that stores which node owns each pixel (and which layer it is on). Each frame only the
// 1,725 node values are uploaded, and the shader looks each pixel's node up.

import * as THREE from 'three';
import { parseNetlist } from './netlist.js';
import { Chip6502 } from './chip6502.js';

export const LED_PORT = 0x8000;
const MAP = 2048; // pixels across the die map
const CHIP_UNITS = 10000; // Visual6502 layout coordinates run 0..10000
const PACKAGE_POS = new THREE.Vector3(11.8, 0, -3.5);
const DIE_W = 1.05; // scene units

// The 6502's program: count up forever, showing the count on the LEDs.
//         LDX #0
//   loop: STX $8000   show X on the LEDs
//         INX
//         JMP loop
const PROGRAM = [0xa2, 0x00, 0x8e, 0x00, 0x80, 0xe8, 0x4c, 0x02, 0x00];
const OPCODES = {
  0xa2: ['LDX #', 'load X with a number'],
  0x8e: ['STX abs', 'store X at $8000, the LED latch'],
  0xe8: ['INX', 'X = X + 1, in the ALU'],
  0x4c: ['JMP abs', 'jump back to the top of the loop'],
};

// Labeled blocks on the die, found from the netlist's node names (non-metal polygons only, so
// long wires do not stretch the boxes).
const REGIONS = [
  { key: 'pla', re: /^op-/, label: 'INSTRUCTION DECODER (PLA)' },
  { key: 'ir', re: /^(not)?ir[0-7]$/, label: 'INSTRUCTION REGISTER', hidden: true },
  { key: 'y', re: /^y[0-7]$/, label: 'Y' },
  { key: 'x', re: /^x[0-7]$/, label: 'X' },
  { key: 's', re: /^s[0-7]$/, label: 'S' },
  { key: 'alu', re: /^alu[0-7]$/, label: 'ALU' },
  { key: 'a', re: /^a[0-7]$/, label: 'A' },
  { key: 'pc', re: /^pc[lh][0-7]$/, label: 'PC' },
  { key: 'dor', re: /^dor[0-7]$/, label: 'DATA OUT' },
];

function boxOf(segs, nodes) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const s of segs) {
    if (!nodes.has(s.node) || s.layer === 0) continue;
    for (let i = 0; i < s.coords.length; i += 2) {
      b[0] = Math.min(b[0], s.coords[i]);
      b[1] = Math.min(b[1], s.coords[i + 1]);
      b[2] = Math.max(b[2], s.coords[i]);
      b[3] = Math.max(b[3], s.coords[i + 1]);
    }
  }
  return b;
}

function findRegions(net) {
  const named = Object.entries(net.names);
  const regions = REGIONS.map((r) => ({ ...r, box: boxOf(net.segs, new Set(named.filter(([k]) => r.re.test(k)).map(([, v]) => v))) }));
  // Where each bit of X lives, so its live value can be printed beside it.
  const xBits = [];
  for (let i = 0; i < 8; i++) {
    const b = boxOf(net.segs, new Set([net.names[`x${i}`]]));
    xBits.push({ x: b[2], y: (b[1] + b[3]) / 2 });
  }
  return { regions, xBits };
}

// Fill one polygon into the map (even-odd rule, sampled at pixel centers).
function fillPolygon(map, coords, value) {
  const s = MAP / CHIP_UNITS;
  const n = coords.length / 2;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  let y0 = Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    xs[i] = coords[2 * i] * s;
    ys[i] = coords[2 * i + 1] * s; // map row 0 is the layout's bottom edge (and the die's)
    y0 = Math.min(y0, ys[i]);
    y1 = Math.max(y1, ys[i]);
  }
  const hits = [];
  for (let py = Math.max(0, Math.floor(y0)); py <= Math.min(MAP - 1, Math.ceil(y1)); py++) {
    const yc = py + 0.5;
    hits.length = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ya = ys[j];
      const yb = ys[i];
      if ((ya <= yc && yb > yc) || (yb <= yc && ya > yc)) hits.push(xs[j] + ((yc - ya) * (xs[i] - xs[j])) / (yb - ya));
    }
    hits.sort((a, b) => a - b);
    for (let k = 0; k + 1 < hits.length; k += 2) {
      const xa = Math.max(0, Math.ceil(hits[k] - 0.5));
      const xb = Math.min(MAP - 1, Math.floor(hits[k + 1] - 0.5));
      const row = py * MAP;
      for (let px = xa; px <= xb; px++) map[row + px] = value;
    }
  }
}

// Two maps: diffusion and polysilicon underneath (poly drawn last, on top), metal above.
// Each pixel holds (node + 1) | layer << 12, or 0 for bare silicon.
function rasterize(segs, gnd, pwr) {
  const lower = new Uint16Array(MAP * MAP);
  const metal = new Uint16Array(MAP * MAP);
  const order = [1, 2, 3, 4, 5]; // diffusion kinds first, polysilicon on top
  for (const layer of order) {
    for (const s of segs) {
      if (s.layer !== layer) continue;
      // Ground and power diffusion keep their own layers (3 and 4) whatever node they carry.
      fillPolygon(lower, s.coords, (s.node + 1) | (layer << 12));
    }
  }
  for (const s of segs) if (s.layer === 0) fillPolygon(metal, s.coords, (s.node + 1) | (s.node === gnd ? 3 << 12 : s.node === pwr ? 4 << 12 : 0));
  const rgba = new Uint8Array(MAP * MAP * 4);
  for (let i = 0; i < MAP * MAP; i++) {
    rgba[4 * i] = lower[i] & 255;
    rgba[4 * i + 1] = lower[i] >> 8;
    rgba[4 * i + 2] = metal[i] & 255;
    rgba[4 * i + 3] = metal[i] >> 8;
  }
  return rgba;
}

const DIE_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// Layers: 1 switched diffusion, 2 input diode, 3 grounded diffusion, 4 powered diffusion,
// 5 polysilicon; metal is the separate top map.
const DIE_FRAG = /* glsl */ `
  uniform sampler2D uMap;
  uniform sampler2D uState;
  uniform float uOpacity;
  uniform float uPowered;
  varying vec2 vUv;
  float nodeHigh(float id) {
    return texture2D(uState, vec2((id + 0.5) / 2048.0, 0.5)).r * uPowered;
  }
  void main() {
    vec4 m = texture2D(uMap, vUv);
    float lower = floor(m.r * 255.0 + 0.5) + floor(m.g * 255.0 + 0.5) * 256.0;
    float metal = floor(m.b * 255.0 + 0.5) + floor(m.a * 255.0 + 0.5) * 256.0;
    vec3 col = vec3(0.016, 0.02, 0.035);
    if (lower > 0.0) {
      float layer = floor(lower / 4096.0);
      float node = lower - layer * 4096.0 - 1.0;
      float on = nodeHigh(node);
      vec3 base = vec3(1.0, 0.72, 0.18);                    // diffusion: amber
      if (layer > 4.5) base = vec3(1.0, 0.16, 0.35);        // polysilicon: red
      else if (layer > 3.5) base = vec3(0.9, 0.25, 0.1);    // power
      else if (layer > 2.5) base = vec3(0.2, 0.45, 0.3);    // ground
      col = base * (layer > 2.5 && layer < 4.5 ? 0.22 : 0.1 + 0.95 * on);
    }
    if (metal > 0.0) {
      float layer = floor(metal / 4096.0);
      float node = metal - layer * 4096.0 - 1.0;
      float on = layer > 0.5 ? 0.25 : nodeHigh(node);
      vec3 mc = vec3(0.25, 0.7, 1.0) * (0.12 + 0.8 * on);
      col = mix(col, mc, 0.42);
    }
    gl_FragColor = vec4(col, uOpacity);
  }
`;

function caption(width, height, px = 2048) {
  const canvas = document.createElement('canvas');
  canvas.width = px;
  canvas.height = Math.round((px * height) / width);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
  mesh.rotation.x = -Math.PI / 2;
  let last = '';
  mesh.userData.draw = (lines) => {
    const key = JSON.stringify(lines);
    if (key === last) return;
    last = key;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const step = canvas.height / lines.length;
    lines.forEach((l, i) => {
      ctx.fillStyle = l.color;
      ctx.font = `bold ${l.size}px Consolas, "Courier New", monospace`;
      ctx.fillText(l.text, canvas.width / 2, step * (i + 0.5), canvas.width - 20);
    });
    tex.needsUpdate = true;
  };
  return mesh;
}

// Builds the package and LEDs right away; the chip itself loads in the background.
export function buildReal6502({ scene, pickables, focus }) {
  const group = new THREE.Group();
  group.position.copy(PACKAGE_POS);
  scene.add(group);

  // The 40-pin DIP package, long side along the board's z axis, with 20 legs a side.
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(1.5, 0.32, 5.2),
    new THREE.MeshStandardMaterial({ color: 0x141518, roughness: 0.75, metalness: 0.1 }),
  );
  body.position.y = 0.3;
  group.add(body);
  const legMat = new THREE.MeshStandardMaterial({ color: 0xc9ccd2, metalness: 0.9, roughness: 0.3 });
  const legGeo = new THREE.BoxGeometry(0.22, 0.34, 0.12);
  const legs = new THREE.Group();
  group.add(legs);
  for (let i = 0; i < 20; i++) {
    for (const side of [-1, 1]) {
      const leg = new THREE.Mesh(legGeo, legMat);
      leg.position.set(side * 0.82, 0.16, -2.375 + i * 0.25);
      legs.add(leg);
    }
  }
  const notch = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.02, 20, 1, false, 0, Math.PI), new THREE.MeshBasicMaterial({ color: 0x050506 }));
  notch.position.set(0, 0.47, -2.6);
  group.add(notch);
  const label = caption(1.35, 2.6, 1024);
  label.position.set(0, 0.47, 0.4);
  label.rotation.z = Math.PI / 2;
  label.userData.draw([
    { text: 'MOS', color: '#c9ccd2', size: 150 },
    { text: '6502', color: '#e4e6ea', size: 230 },
    { text: '3,510 TRANSISTORS', color: '#9aa0aa', size: 70 },
  ]);
  group.add(label);
  const info = {
    title: 'A real MOS 6502',
    text: 'The chip in the Apple II, the Commodore 64, and the NES, simulated transistor by transistor: 3,510 transistors and 1,725 wires from the Visual6502 project\'s map of the real die. It counts in binary on the eight LEDs. Click again (or zoom in) to see the die light up. Layout: Greg James, visual6502.org.',
  };
  body.userData.pick = { kind: 'chip', id: 'm6502', info };
  pickables.push(body);

  // Eight LEDs, one per bit of the byte the 6502 writes to $8000. Bit 0 is nearest the notch.
  const leds = [];
  const ledGeo = new THREE.BoxGeometry(0.24, 0.14, 0.24);
  for (let i = 0; i < 8; i++) {
    const m = new THREE.Mesh(ledGeo, new THREE.MeshStandardMaterial({ color: 0x0a1a0a, emissive: new THREE.Color(0x4dff6a), emissiveIntensity: 0 }));
    m.position.set(1.75, 0.1, -1.75 + i * 0.5);
    m.userData.pick = { kind: 'chip', id: 'm6502', info: { title: `LED ${i}`, text: `Bit ${i} of the last byte the 6502 wrote to $8000.` } };
    pickables.push(m);
    group.add(m);
    leds.push(m);
  }
  const ledLabel = caption(1.6, 0.36, 1024);
  ledLabel.position.set(1.75, 0.02, 2.55);
  ledLabel.userData.draw([{ text: '$8000', color: '#6fdc84', size: 150 }]);
  group.add(ledLabel);

  // The die, under the package's lid.
  const dieCenter = new THREE.Vector3(PACKAGE_POS.x, 0.47, PACKAGE_POS.z);
  const aspect = 9630 / 8770; // the layout's height over its width
  const dieGroup = new THREE.Group();
  dieGroup.position.copy(dieCenter);
  dieGroup.visible = false;
  scene.add(dieGroup);
  const stateData = new Uint8Array(2048);
  const stateTex = new THREE.DataTexture(stateData, 2048, 1, THREE.RedFormat, THREE.UnsignedByteType);
  stateTex.needsUpdate = true;
  const dieMat = new THREE.ShaderMaterial({
    uniforms: { uMap: { value: null }, uState: { value: stateTex }, uOpacity: { value: 1 }, uPowered: { value: 0 } },
    vertexShader: DIE_VERT,
    fragmentShader: DIE_FRAG,
    transparent: true,
  });
  // The layout spans 0..10000 in both directions; show only the part with silicon on it.
  const u0 = 214 / CHIP_UNITS;
  const u1 = 8983 / CHIP_UNITS;
  const v0 = 179 / CHIP_UNITS;
  const v1 = 9807 / CHIP_UNITS;
  const dieGeo = new THREE.PlaneGeometry(DIE_W, DIE_W * aspect);
  const uv = dieGeo.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) uv.setXY(i, u0 + uv.getX(i) * (u1 - u0), v0 + uv.getY(i) * (v1 - v0));
  const die = new THREE.Mesh(dieGeo, dieMat);
  die.rotation.x = -Math.PI / 2;
  dieGroup.add(die);
  die.userData.pick = { kind: 'chip', id: 'm6502.die', info: { title: 'The 6502 die', text: 'The real chip\'s layout. Amber is diffusion (where transistors conduct), red is polysilicon (transistor gates), and the translucent blue is metal wiring. A wire lights up when it is high. Layout data: Greg James, www.visual6502.org, CC BY-NC-SA 3.0.' } };
  pickables.push(die);
  // Labels over and around the die. The overlay is wider than the die, so the registers can be
  // named in the margins: X's eight bits big in the left margin, each level with the row of
  // transistors that stores it, and the register names below, on leader lines.
  const DIE_H = DIE_W * aspect;
  const MARGIN_B = 0.2; // room below the die for the register names
  const OW = DIE_W * 1.9;
  const OH = DIE_H + MARGIN_B;
  const overlayCanvas = document.createElement('canvas');
  overlayCanvas.width = 3072;
  overlayCanvas.height = Math.round((3072 * OH) / OW);
  const K = overlayCanvas.width / OW; // canvas pixels per scene unit
  const DIE_LEFT = ((OW - DIE_W) / 2) * K;
  const overlayTex = new THREE.CanvasTexture(overlayCanvas);
  overlayTex.colorSpace = THREE.SRGBColorSpace;
  overlayTex.anisotropy = 8;
  const overlay = new THREE.Mesh(new THREE.PlaneGeometry(OW, OH), new THREE.MeshBasicMaterial({ map: overlayTex, transparent: true, depthWrite: false }));
  overlay.rotation.x = -Math.PI / 2;
  overlay.position.set(0, 0.002, MARGIN_B / 2); // top edge level with the die's top edge
  dieGroup.add(overlay);
  let layout = null; // regions and X's bit positions, once the netlist has loaded
  let overlayKey = '';
  const toCanvas = (x, y) => [
    DIE_LEFT + ((x / CHIP_UNITS - u0) / (u1 - u0)) * DIE_W * K,
    (1 - (y / CHIP_UNITS - v0) / (v1 - v0)) * DIE_H * K,
  ];
  // Which blocks the current instruction is using.
  const BUSY = { 0xa2: ['x'], 0x8e: ['x', 'dor'], 0xe8: ['x', 'alu'], 0x4c: ['pc'] };
  // Names below the die. Y, X, and S sit side by side, so their names are staggered.
  const BELOW = { y: 0, x: 1, s: 2, alu: 0, a: 1, pc: 0, dor: 1 };
  function drawOverlay(xval, op) {
    if (!layout) return;
    const key = `${xval}|${op}`;
    if (key === overlayKey) return;
    overlayKey = key;
    const ctx = overlayCanvas.getContext('2d');
    ctx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    const busy = BUSY[op] || [];
    const dieBottom = DIE_H * K;
    const green = '#9dff7a';
    const quiet = 'rgba(215, 228, 240, 0.8)';
    for (const r of layout.regions) {
      if (r.hidden) continue;
      const pad = r.key === 'pla' ? 40 : 30;
      const [x0, y0] = toCanvas(r.box[0] - pad, r.box[3] + pad);
      const [x1, y1] = toCanvas(r.box[2] + pad, r.box[1] - pad);
      const hot = busy.includes(r.key);
      ctx.strokeStyle = hot ? 'rgba(125, 255, 77, 0.95)' : 'rgba(210, 225, 240, 0.4)';
      ctx.lineWidth = hot ? 6 : 3;
      ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
      ctx.fillStyle = hot ? green : quiet;
      ctx.textAlign = 'center';
      if (r.key === 'pla') {
        ctx.font = 'bold 60px "Segoe UI", Arial, sans-serif';
        ctx.textBaseline = 'top';
        ctx.fillText(r.label, (x0 + x1) / 2, y0 + 12);
        continue;
      }
      // A leader line from the bottom of the block down to its name.
      const cx = (x0 + x1) / 2;
      const ly = dieBottom + 40 + BELOW[r.key] * 62;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx, y1);
      ctx.lineTo(cx, ly - 4);
      ctx.stroke();
      ctx.font = 'bold 48px "Segoe UI", Arial, sans-serif';
      ctx.textBaseline = 'top';
      ctx.fillText(r.label, cx, ly);
    }
    // X's eight bits in the left margin, each level with its row of transistors.
    const xr = layout.regions.find((r) => r.key === 'x');
    const [xLeft] = toCanvas(xr.box[0] - 30, 0);
    const digitX = DIE_LEFT * 0.55;
    let top = Infinity;
    layout.xBits.forEach((b, i) => {
      const [, cy] = toCanvas(b.x, b.y);
      top = Math.min(top, cy);
      const on = (xval >> i) & 1;
      ctx.strokeStyle = on ? 'rgba(125, 255, 77, 0.55)' : 'rgba(150, 170, 160, 0.22)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(digitX + 50, cy);
      ctx.lineTo(xLeft, cy);
      ctx.stroke();
      ctx.font = 'bold 84px Consolas, "Courier New", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = on ? green : 'rgba(150, 170, 160, 0.6)';
      ctx.fillText(String(on), digitX, cy);
      ctx.font = 'bold 34px "Segoe UI", Arial, sans-serif';
      ctx.fillStyle = 'rgba(190, 205, 215, 0.7)';
      ctx.textAlign = 'right';
      ctx.fillText(`bit ${i}`, digitX - 50, cy);
    });
    ctx.font = 'bold 50px "Segoe UI", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = busy.includes('x') ? green : quiet;
    ctx.fillText(`X = ${xval}`, digitX, top - 70);
    overlayTex.needsUpdate = true;
  }

  const dieCaption = caption(DIE_W * 1.6, 0.27);
  dieCaption.position.set(0, 0.005, -DIE_H / 2 - 0.165);
  dieGroup.add(dieCaption);
  const credit = caption(DIE_W * 1.6, 0.07);
  credit.position.set(0, 0.005, DIE_H / 2 + MARGIN_B + 0.05);
  credit.userData.draw([{ text: 'Layout: Greg James, www.visual6502.org (CC BY-NC-SA 3.0)', color: '#7f8a99', size: 48 }]);
  dieGroup.add(credit);

  focus.m6502 = { target: new THREE.Vector3(PACKAGE_POS.x + 0.9, 0.2, PACKAGE_POS.z), offset: new THREE.Vector3(-4.5, 6.5, 4) };
  focus.m6502die = { target: dieCenter.clone().add(new THREE.Vector3(0, 0, 0.08)), offset: new THREE.Vector3(0, 2.3, 0.35) };

  let chip = null;
  let ready = false;
  let leds8 = 0;
  let ledGlow = new Float32Array(8);
  let lastWrite = null;
  let lastOp = null; // the opcode most recently fetched (SYNC high): { addr, op }
  let error = null;

  async function load() {
    try {
      const get = (f) => fetch(`vendor/visual6502/${f}`).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${f}: ${r.status}`))));
      const [segdefs, transdefs, nodenames] = await Promise.all([get('segdefs.js'), get('transdefs.js'), get('nodenames.js')]);
      const net = parseNetlist({ segdefs, transdefs, nodenames });
      const memory = new Uint8Array(65536);
      memory.set(PROGRAM, 0);
      memory[0xfffc] = 0;
      memory[0xfffd] = 0;
      chip = new Chip6502(net, {
        read: (a, c) => {
          // SYNC is high while the 6502 fetches an opcode: that is a new instruction starting.
          if (c.high('sync')) lastOp = { addr: a, op: memory[a] };
          return memory[a];
        },
        write: (a, d) => {
          memory[a] = d;
          if (a === LED_PORT) leds8 = d;
          lastWrite = { a, d };
        },
      });
      const mapTex = new THREE.DataTexture(rasterize(net.segs, chip.gnd, chip.pwr), MAP, MAP, THREE.RGBAFormat, THREE.UnsignedByteType);
      mapTex.magFilter = THREE.NearestFilter;
      mapTex.minFilter = THREE.NearestFilter;
      mapTex.generateMipmaps = false;
      mapTex.needsUpdate = true;
      dieMat.uniforms.uMap.value = mapTex;
      layout = findRegions(net);
      ready = true;
    } catch (e) {
      error = e;
      console.error('The 6502 could not load:', e);
    }
  }
  load();

  // Power: the 6502 shares the board's power. Turning on resets it.
  let powered = false;
  function setPower(on) {
    powered = on;
    leds8 = 0;
    if (on && chip) {
      chip.reset();
      for (let i = 0; i < 8; i++) chip.halfStep(); // let it finish its reset sequence
    }
  }

  // Run in step with the board clock: one half-cycle per board tick, but never more than
  // `budget` per frame (each one settles thousands of transistors).
  let owed = 0;
  function run(ticks, budget = 40) {
    if (!ready || !powered) return;
    owed = Math.min(owed + ticks, budget);
    while (owed >= 1) {
      chip.halfStep();
      owed--;
    }
  }

  function setReveal(r) {
    body.material.transparent = true;
    body.material.opacity = 1 - r;
    body.visible = r < 0.97;
    label.material.opacity = 1 - r;
    label.visible = r < 0.97;
    notch.visible = r < 0.97;
    legs.visible = r < 0.9;
    dieGroup.visible = r > 0.02 && ready;
    dieMat.uniforms.uOpacity.value = Math.min(1, r * 1.3);
  }

  function update(dt) {
    const decay = Math.exp(-dt / 0.12);
    leds.forEach((m, i) => {
      const on = powered && (leds8 >> i) & 1 ? 1 : 0;
      ledGlow[i] = Math.max(on, ledGlow[i] * decay);
      m.material.emissiveIntensity = ledGlow[i] * 0.85;
    });
    if (!dieGroup.visible || !chip) return;
    dieMat.uniforms.uPowered.value = powered ? 1 : 0;
    for (let i = 0; i < chip.nodeCount; i++) stateData[i] = chip.state[i] ? 255 : 0;
    stateTex.needsUpdate = true;
    const r = chip.registers();
    const h2 = (v) => v.toString(16).toUpperCase().padStart(2, '0');
    const op = powered && lastOp ? lastOp.op : null;
    const what = op !== null && OPCODES[op] ? `NOW: ${OPCODES[op][0]}   ${OPCODES[op][1]}` : 'Starting up';
    drawOverlay(powered ? r.x : 0, op);
    dieCaption.userData.draw([
      { text: 'MOS 6502 · 3,510 TRANSISTORS · LIT = HIGH', color: '#ff7fa8', size: 56 },
      { text: powered ? what : '', color: '#9dff7a', size: 60 },
      {
        text: powered
          ? `PC=$${r.pc.toString(16).toUpperCase().padStart(4, '0')}  A=$${h2(r.a)}  X=$${h2(r.x)}  ${r.rw ? 'READ ' : 'WRITE'} $${r.ab.toString(16).toUpperCase().padStart(4, '0')}  DATA=$${h2(r.db)}`
          : 'POWER OFF',
        color: '#ffd1de',
        size: 52,
      },
    ]);
  }

  return {
    group,
    dieCenter,
    setPower,
    run,
    setReveal,
    update,
    get ready() {
      return ready;
    },
    get error() {
      return error;
    },
    get chip() {
      return chip;
    },
    get leds() {
      return leds8;
    },
    get lastWrite() {
      return lastWrite;
    },
  };
}
