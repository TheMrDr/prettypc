// The inside of the CPU: a silicon die laid out like a textbook datapath. It sits under the CPU's
// metal lid and appears as the camera gets close and the lid fades away.
//
// Layout, in die units (0..100 across, top to bottom):
//   - clock spine along the top, the 16-wire internal ADDRESS bus under it
//   - eight register columns on the left, one LED per bit (bit 15 at the top)
//   - the ALU in the middle right, fed by dedicated input wires, its answer dropping onto
//   - the 8-wire internal DATA bus across the lower half
//   - the decoder underneath, the cache beside it, and the bus interface down the right edge,
//     whose "pins" are mirrors of the real board traces leaving the chip

import * as THREE from 'three';
import { UP, box, textTexture } from './gfx.js';
import { byId, COLORS, REGS, ADDR_REGS, sampleLine } from './signals.js';
import { buildGates } from './gates.js';

export const DIE_SIZE = 3.6; // scene units
const S = DIE_SIZE / 100;
const Y_BLOCK = 0.35;
const Y_BUS = 0.55;
const Y_PORT = 0.7;
const Y_LED = 0.75;
const Y_LABEL = 0.95;

const P = (u, v, y) => new THREE.Vector3(u - 50, y, v - 50);
const diePath = (pts, y = Y_BUS) => pts.map(([u, v]) => ({ p: P(u, v, y), n: UP }));

// Register columns: name, left edge, width in bits, LED color, and what it is for.
const COLUMNS = [
  { reg: 'pc', x: 5, bits: 16, color: COLORS.addr, title: 'PC: program counter', text: 'Holds the address of the next byte of the program. It counts up by one after every fetch, and jumps change it.' },
  { reg: 'sp', x: 11, bits: 16, color: COLORS.addr, title: 'SP: stack pointer', text: 'Points at the next free spot on the stack, the scratch pile in RAM where CALL saves its return address.' },
  { reg: 'x', x: 17, bits: 16, color: COLORS.addr, title: 'X: pointer register', text: 'Holds an address. The BIOS uses it to walk through text and through the app while copying it into RAM.' },
  { reg: 'y', x: 23, bits: 16, color: COLORS.addr, title: 'Y: pointer register', text: 'Holds an address too. The programs use it as the screen cursor: where the next character goes.' },
  { reg: 'tmp', x: 29, bits: 16, color: COLORS.addr, title: 'TMP: temporary register', text: 'Holds operands and addresses fetched from memory while an instruction is being carried out. Programs cannot use it directly.' },
  { reg: 'ir', x: 35, bits: 8, color: COLORS.ctrl, title: 'IR: instruction register', text: 'Holds the opcode of the instruction being executed, so the decoder knows what to do.' },
  { reg: 'b', x: 41, bits: 8, color: COLORS.data, title: 'B register', text: 'A general purpose 8-bit register. The programs use it mostly as a counter.' },
  { reg: 'a', x: 47, bits: 8, color: COLORS.data, title: 'A register (accumulator)', text: 'The main 8-bit register. Almost all the math goes through here, and it is wired straight into the ALU.' },
];
const COL_W = 4.5;
const cellZ = (bit) => 20.5 + (15 - bit) * 2.15; // bit 15 at the top
const colTop = (c) => (c.bits === 16 ? 19.2 : cellZ(7) - 1.3);
const COL_BOTTOM = 54.2;

const ALU_TOP = 26;

export function buildDie({ addTrace, pickables }) {
  const group = new THREE.Group();
  group.scale.setScalar(S);
  const traceOpts = { parent: group, scale: S, bit: 0.05, spark: 0.05 };
  const trace = (id, pts, w, y) => addTrace(id, diePath(pts, y), w, traceOpts);
  const blocks = {}; // id -> { mesh, color }

  // --- silicon ---------------------------------------------------------------------------
  const base = new THREE.Mesh(new THREE.BoxGeometry(100, 1, 100), new THREE.MeshBasicMaterial({ map: dieShotTexture() }));
  base.position.y = -0.5;
  group.add(base);
  const rim = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(100, 1, 100)),
    new THREE.LineBasicMaterial({ color: 0x3a4a66 }),
  );
  rim.position.y = -0.5;
  group.add(rim);

  function block(id, u0, v0, u1, v1, color, info) {
    const m = box(u1 - u0, 0.4, v1 - v0, 0x111726, { emissive: color, roughness: 0.8 });
    m.position.copy(P((u0 + u1) / 2, (v0 + v1) / 2, Y_BLOCK - 0.2));
    group.add(m);
    const edge = new THREE.LineSegments(new THREE.EdgesGeometry(m.geometry), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.45 }));
    edge.position.copy(m.position);
    group.add(edge);
    if (info) {
      m.userData.pick = { kind: 'chip', id, info };
      pickables.push(m);
    }
    blocks[id] = { mesh: m, color: new THREE.Color(color) };
    return m;
  }

  function flatLabel(text, u, v, w, h, { color = '#8fa6b4', opacity = 0.8, rotate = 0, font } = {}) {
    const tex = textTexture(text, { w: 512, h: Math.max(64, Math.round((512 * h) / w)), color, font: font || `bold ${Math.round(Math.min(300, (512 * h) / w) * 0.7)}px "Segoe UI", Arial, sans-serif` });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity, depthWrite: false }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.rotation.z = rotate;
    mesh.position.copy(P(u, v, Y_LABEL));
    group.add(mesh);
    return mesh;
  }

  // A label whose text changes while running (ALU and decoder).
  function liveLabel(u, v, w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = Math.round((1024 * h) / w);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.copy(P(u, v, Y_LABEL));
    group.add(mesh);
    let last = null;
    const draw = (title, line, lineColor) => {
      const key = title + '|' + line + '|' + lineColor;
      if (key === last) return;
      last = key;
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#9fb4c2';
      ctx.font = `bold ${Math.round(canvas.height * 0.28)}px "Segoe UI", Arial, sans-serif`;
      ctx.fillText(title, canvas.width / 2, canvas.height * 0.3);
      ctx.fillStyle = lineColor;
      ctx.font = `bold ${Math.round(canvas.height * 0.3)}px Consolas, "Courier New", monospace`;
      ctx.fillText(line, canvas.width / 2, canvas.height * 0.72);
      tex.needsUpdate = true;
    };
    draw.mesh = mesh;
    return draw;
  }

  // --- clock -------------------------------------------------------------------------------
  trace('clk', [[50, 0], [50, 4]], 0.6);
  trace('clk', [[4, 4], [96, 4]], 0.6);
  flatLabel('CLOCK', 56, 1.9, 7, 1.8);

  // --- buses -------------------------------------------------------------------------------
  for (let i = 0; i < 16; i++) trace(`cpu.a${i}`, [[3, 8 + i * 0.55], [84, 8 + i * 0.55]], 0.3);
  for (let i = 0; i < 8; i++) trace(`cpu.d${i}`, [[3, 66 + i * 0.55], [84, 66 + i * 0.55]], 0.3);
  flatLabel('ADDRESS BUS  ·  16 WIRES', 45, 18.6, 19, 1.7);
  flatLabel('DATA BUS  ·  8 WIRES', 16, 72.2, 17, 1.7);

  // --- registers ---------------------------------------------------------------------------
  const ledColors = []; // per LED: { reg, bit, color }
  for (const c of COLUMNS) {
    const top = colTop(c);
    const m = block(`reg.${c.reg}`, c.x, top, c.x + COL_W, COL_BOTTOM, c.color);
    m.userData.pick = { kind: 'reg', reg: c.reg, title: c.title, text: c.text };
    pickables.push(m);
    for (let b = 0; b < c.bits; b++) ledColors.push({ reg: c.reg, bit: b, color: new THREE.Color(c.color), u: c.x + COL_W / 2, v: cellZ(b) });
    flatLabel(c.reg.toUpperCase(), c.x + COL_W / 2, 57.6, 5.5, 2.2, { color: '#c3d4df' });
    const cx = c.x + COL_W / 2;
    if (ADDR_REGS.includes(c.reg)) trace(`cpu.port.${c.reg}.a`, [[cx, top + 0.2], [cx, 7.4]], 0.7, Y_PORT);
    trace(`cpu.port.${c.reg}.d`, [[cx, 59.4], [cx, 70.4]], 0.7, Y_PORT);
  }
  // Flags live next to the ALU.
  ledColors.push({ reg: 'z', bit: 0, color: new THREE.Color(COLORS.ctrl), u: 76.5, v: 58.5 });
  ledColors.push({ reg: 'c', bit: 0, color: new THREE.Color(COLORS.ctrl), u: 80, v: 58.5 });
  flatLabel('Z', 76.5, 61.2, 2.4, 2);
  flatLabel('C', 80, 61.2, 2.4, 2);
  const flagHit = box(6.5, 0.3, 6, 0x111726);
  flagHit.position.copy(P(78.2, 59.6, Y_BLOCK - 0.25));
  flagHit.userData.pick = { kind: 'reg', reg: 'flags', title: 'Flags: Z and C', text: 'Z lights when the last result was zero. C lights when an add overflowed past 255 or a subtract went below zero. The jump instructions JZ, JNZ, JC, and JNC look at these.' };
  group.add(flagHit);
  pickables.push(flagHit);

  const ledGeo = new THREE.BoxGeometry(3.2, 0.5, 1.45);
  const ledMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const leds = new THREE.InstancedMesh(ledGeo, ledMat, ledColors.length);
  const mtx = new THREE.Matrix4();
  ledColors.forEach((l, i) => {
    const w = l.reg === 'z' || l.reg === 'c' ? 0.6 : 1;
    mtx.makeScale(w, 1, l.reg === 'z' || l.reg === 'c' ? 1.4 : 1);
    mtx.setPosition(P(l.u, l.v, Y_LED));
    leds.setMatrixAt(i, mtx);
    leds.setColorAt(i, new THREE.Color(0x101418));
  });
  group.add(leds);

  // --- ALU ---------------------------------------------------------------------------------
  // The classic ALU symbol: a wide top with a notch between the two inputs, narrowing to the
  // output at the bottom.
  const aluPts = [[60, ALU_TOP], [68.5, ALU_TOP], [70, 30], [71.5, ALU_TOP], [79, ALU_TOP], [74, 54], [65, 54]];
  const shape = new THREE.Shape(aluPts.map(([u, v]) => new THREE.Vector2(u - 50, -(v - 50))));
  const aluMesh = new THREE.Mesh(
    new THREE.ExtrudeGeometry(shape, { depth: 0.4, bevelEnabled: false }),
    new THREE.MeshStandardMaterial({ color: 0x111726, roughness: 0.8, emissive: new THREE.Color(COLORS.data), emissiveIntensity: 0 }),
  );
  aluMesh.rotation.x = -Math.PI / 2;
  aluMesh.position.y = Y_BLOCK - 0.4;
  group.add(aluMesh);
  const aluOutline = new THREE.LineLoop(
    new THREE.BufferGeometry().setFromPoints(aluPts.map(([u, v]) => P(u, v, Y_BLOCK + 0.02))),
    new THREE.LineBasicMaterial({ color: COLORS.data, transparent: true, opacity: 0.6 }),
  );
  group.add(aluOutline);
  const aluInfo = {
    title: 'ALU (arithmetic logic unit)',
    text: 'The calculator inside the calculator. It adds, subtracts, and compares two 8-bit numbers in a single tick. Input A comes straight from the A register; input B comes off the data bus. Click it (or zoom in close) to see its logic gates.',
  };
  aluMesh.userData.pick = { kind: 'chip', id: 'die.alu', info: aluInfo };
  pickables.push(aluMesh);
  blocks['die.alu'] = { mesh: aluMesh, color: new THREE.Color(COLORS.data) };
  const aluText = liveLabel(69.5, 40.5, 17, 7.5);
  aluMesh.material.transparent = true;

  // The logic gates inside, revealed as the ALU's cover fades.
  const gates = buildGates({ addTrace, traceOpts: { scale: S, bit: 0.01, spark: 0.012 }, pickables });
  gates.group.visible = false;
  group.add(gates.group);

  // 0 = ALU cover on, 1 = cover gone and the gates fully visible.
  function setGateReveal(r) {
    aluMesh.material.opacity = 1 - r;
    aluMesh.material.depthWrite = r < 0.5;
    aluMesh.visible = r < 0.97;
    aluOutline.material.opacity = 0.6 * (1 - r);
    aluText.mesh.material.opacity = 1 - r;
    aluText.mesh.visible = r < 0.97;
    gates.group.visible = r > 0.02;
  }

  // Input A: from the A register, up and over into the left half of the ALU's top.
  const aCol = COLUMNS.find((c) => c.reg === 'a');
  for (let k = 0; k < 8; k++) {
    const z = cellZ(k);
    const xv = 58.5 - k * 0.45;
    const zc = 25.2 - k * 0.6;
    const xe = 61 + k * 0.8;
    trace(`cpu.ina${k}`, [[aCol.x + COL_W, z], [xv, z], [xv, zc], [xe, zc], [xe, ALU_TOP]], 0.3);
  }
  // Input B: up from the data bus, over into the right half of the ALU's top.
  for (let k = 0; k < 8; k++) {
    const xv = 80.5 + k * 0.45;
    const zc = 25.2 - k * 0.6;
    const xe = 78 - k * 0.6;
    trace(`cpu.inb${k}`, [[xv, 65.6], [xv, zc], [xe, zc], [xe, ALU_TOP]], 0.3);
  }
  // The answer drops out of the bottom onto the data bus.
  for (let k = 0; k < 8; k++) {
    const x = 67.6 + k * 0.55;
    trace(`cpu.out${k}`, [[x, 54], [x, 65.6]], 0.3);
  }

  // --- decoder -----------------------------------------------------------------------------
  block('die.dec', 6, 75, 44, 92, COLORS.ctrl, {
    title: 'Decoder (control unit)',
    text: 'Reads the opcode in the instruction register and turns it into a sequence of steps: which register talks to which bus, when to read or write, and what the ALU should do.',
  });
  const decText = liveLabel(25, 83.5, 36, 13);
  const irCol = COLUMNS.find((c) => c.reg === 'ir');
  trace('cpu.ctl.dec', [[irCol.x + COL_W / 2 + 1.4, 59.4], [irCol.x + COL_W / 2 + 1.4, 75]], 0.5, Y_PORT);
  trace('cpu.ctl.alu', [[44, 77], [47, 77], [47, 72.8], [62, 72.8], [62, 45], [63.2, 45]], 0.5, Y_PORT);
  // Read and write requests go through the cache, which passes on the ones it cannot answer.
  trace('cpu.ctl.rd', [[44, 84], [49, 84]], 0.5, Y_PORT);
  trace('cpu.ctl.rd', [[82, 84], [84, 84]], 0.5, Y_PORT);
  trace('cpu.ctl.wr', [[44, 87], [49, 87]], 0.5, Y_PORT);
  trace('cpu.ctl.wr', [[82, 87], [84, 87]], 0.5, Y_PORT);
  // The IRQ pin, straight into the decoder: between instructions it checks this wire.
  trace('irq', [[38, 92], [38, 100]], 0.6, Y_PORT);

  // --- cache -------------------------------------------------------------------------------
  block('die.cache', 49, 74.5, 82, 92, COLORS.clock, {
    title: 'Cache (8 lines x 4 bytes)',
    text: 'A tiny fast memory that keeps copies of bytes from the BIOS chip and RAM. A read it can answer (a hit) never leaves the chip. A miss reads memory as usual and keeps a copy. It snoops DMA writes and drops copies that went stale. Use the CPU cache button to switch it on.',
  });
  const cacheCanvas = document.createElement('canvas');
  cacheCanvas.width = 1024;
  cacheCanvas.height = 560;
  const cacheTex = new THREE.CanvasTexture(cacheCanvas);
  cacheTex.colorSpace = THREE.SRGBColorSpace;
  cacheTex.anisotropy = 8;
  const cacheLabel = new THREE.Mesh(new THREE.PlaneGeometry(32, 17.5), new THREE.MeshBasicMaterial({ map: cacheTex, transparent: true, depthWrite: false }));
  cacheLabel.rotation.x = -Math.PI / 2;
  cacheLabel.position.copy(P(65.5, 83.25, Y_LABEL));
  group.add(cacheLabel);
  let cacheKey = '';
  const KIND = { hit: '#7dff4d', miss: '#ff6a5c', snoop: '#d65cff', write: '#00e5ff' };
  const hex = (v, n) => '$' + v.toString(16).toUpperCase().padStart(n, '0');
  // cache: { enabled, lines: [{ valid, data, base }], active: { line, kind }, hits, misses }
  function drawCache(c) {
    const key = JSON.stringify(c);
    if (key === cacheKey) return;
    cacheKey = key;
    const ctx = cacheCanvas.getContext('2d');
    const W = cacheCanvas.width;
    ctx.clearRect(0, 0, W, cacheCanvas.height);
    ctx.textBaseline = 'middle';
    ctx.fillStyle = c.enabled ? '#a6ff8a' : '#5d6b62';
    ctx.font = 'bold 44px "Segoe UI", Arial, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(c.enabled ? 'CACHE' : 'CACHE (OFF)', 16, 34);
    ctx.textAlign = 'right';
    ctx.font = 'bold 36px Consolas, "Courier New", monospace';
    ctx.fillText(`${c.hits} hits  ${c.misses} misses`, W - 16, 34);
    const h = 58;
    c.lines.forEach((l, i) => {
      const y = 92 + i * h;
      const act = c.active && c.active.line === i ? c.active.kind : null;
      if (act) {
        ctx.fillStyle = KIND[act] + '33';
        ctx.fillRect(8, y - h / 2 + 3, W - 16, h - 6);
      }
      ctx.textAlign = 'left';
      ctx.font = 'bold 40px Consolas, "Courier New", monospace';
      const any = l.valid.some(Boolean);
      ctx.fillStyle = act ? KIND[act] : any ? '#cfe8d4' : '#4a5550';
      // Each byte has its own valid bit; bytes not fetched yet show as --.
      const bytes = l.data.map((b, j) => (l.valid[j] ? b.toString(16).toUpperCase().padStart(2, '0') : '--')).join(' ');
      const addr = any ? hex(l.base, 4) : '-----';
      ctx.fillText(`${i}  ${addr}  ${bytes}`, 24, y);
      if (act) {
        ctx.textAlign = 'right';
        ctx.fillText(act.toUpperCase(), W - 20, y);
      }
    });
    cacheTex.needsUpdate = true;
  }

  // --- bus interface and the pins leaving the chip -----------------------------------------
  block('die.biu', 84, 6, 97, 92, COLORS.serial, {
    title: 'Bus interface',
    text: 'The chip\'s front door. It takes addresses and bytes from the internal buses and turns them into signals for the outside world: the parallel RAM bus, PCIe packets to the graphics card, and DMI packets to the chipset.',
  });
  flatLabel('BUS INTERFACE', 90.5, 49, 40, 4.5, { rotate: Math.PI / 2, color: '#b48ad0' });
  // The memory controller's DDR pins: the four command wires and the eight data wires.
  const ramPins = ['ram.cs', 'ram.ras', 'ram.cas', 'ram.we', ...Array.from({ length: 8 }, (_, i) => `ram.dq${i}`)];
  ramPins.forEach((id, i) => trace(id, [[93, 28 + i * 1.8], [100, 28 + i * 1.8]], 0.5, Y_PORT));
  flatLabel('TO RAM', 98.6, 24.5, 9, 1.6, { rotate: Math.PI / 2 });
  const pciePins = ['tx0p', 'tx1p', 'tx2p', 'tx3p', 'rx0p', 'rx1p', 'rx2p', 'rx3p'].map((s) => `pcie.${s}`);
  pciePins.forEach((id, i) => {
    const z = 93.5 + i * 0.75;
    const x = 14 + i * 1.6;
    trace(id, [[88, z], [x, z], [x, 100]], 0.4, Y_PORT);
  });
  flatLabel('TO GRAPHICS CARD (PCIe)', 40, 98.3, 18, 1.5);
  const dmiPins = ['tx0p', 'tx1p', 'rx0p', 'rx1p'].map((s) => `dmi.${s}`);
  dmiPins.forEach((id, i) => trace(id, [[89 + i * 1.8, 92], [89 + i * 1.8, 100]], 0.5, Y_PORT));

  // --- per-frame update ----------------------------------------------------------------------
  const lit = new THREE.Color();
  const portBrightness = (id, phase, k) => {
    const line = byId.get(id);
    if (!line) return 0;
    return sampleLine(line, 0.5, phase) * (1 - k) + Math.min(1, line.avg * 1.5) * k;
  };

  // regs: register values to show. texts: { alu, dec }. activity: { biu, alu, dec } 0..1.
  function update({ regs, phase, k, texts, activity, hoverId, cache }) {
    ledColors.forEach((l, i) => {
      let on;
      if (l.reg === 'z' || l.reg === 'c') on = regs[l.reg] ? 1 : 0;
      else on = (regs[l.reg] >> l.bit) & 1;
      lit.copy(l.color).multiplyScalar(on ? 2.4 : 0.07);
      leds.setColorAt(i, lit);
    });
    leds.instanceColor.needsUpdate = true;

    for (const c of COLUMNS) {
      let v = portBrightness(`cpu.port.${c.reg}.d`, phase, k);
      if (ADDR_REGS.includes(c.reg)) v = Math.max(v, portBrightness(`cpu.port.${c.reg}.a`, phase, k));
      const b = blocks[`reg.${c.reg}`];
      b.mesh.material.emissiveIntensity = v * 0.22 + (hoverId === `reg.${c.reg}` ? 0.15 : 0);
    }
    for (const id of ['die.alu', 'die.dec', 'die.biu', 'die.cache']) {
      const key = id.slice(4);
      const scale = id === 'die.alu' ? 0.14 : id === 'die.cache' ? 0.16 : 0.1;
      blocks[id].mesh.material.emissiveIntensity = (activity[key] || 0) * scale + (hoverId === id ? 0.12 : 0);
    }
    aluText('ALU', texts.alu, '#ffb36b');
    decText('DECODER', texts.dec, '#ffe98a');
    if (cache) drawCache(cache);
    if (gates.group.visible) gates.update({ phase, k });
  }

  // Middle of the ALU, in die-local coordinates (for camera targeting).
  const aluCenter = P(69.9, 40.2, 0);
  return { group, update, setGateReveal, aluCenter };
}

// A faint procedural "die shot": thousands of tiny rectangles, like standard cells under a
// microscope. Kept dark so it never blooms.
export function dieShotTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 1024;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#080b14';
  ctx.fillRect(0, 0, 1024, 1024);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const tints = ['#121a2c', '#161230', '#0f1f24', '#1a1626', '#101828'];
  for (let row = 0; row < 1024; row += 8) {
    let x = 0;
    while (x < 1024) {
      const w = 3 + rnd() * 22;
      ctx.fillStyle = tints[(rnd() * tints.length) | 0];
      ctx.fillRect(x, row + 1, w - 1, 6);
      x += w;
    }
  }
  ctx.strokeStyle = 'rgba(120,140,190,0.08)';
  for (let i = 0; i < 1024; i += 64) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, 1024);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}
