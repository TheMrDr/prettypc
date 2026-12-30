// Builds the 3D scene: motherboard, chips, cards, monitor, keyboard, and one glowing mesh per
// trace. Traces are flat ribbons routed like a real PCB (right angles with 45-degree corners),
// and the RAM bus is length-matched with serpentine squiggles, just like real DDR routing.

import * as THREE from 'three';
import { byId, COLORS, sampleLine } from './signals.js';

import { UP, FRONT, chamfer, jogRoute, lRoute, spread, ribbonGeometry, traceMaterial, setActivityUniforms, label, box } from './gfx.js';
import { buildDie } from './die.js';
import { corners } from './framing.js';
import { buildGpuDie } from './gpu-die.js';
import { PAD_CODES } from './usb.js';
import { buildKeyboard } from './keyboard3d.js';
import { KEYS, MATRIX_ROWS, MATRIX_COLS, U, WIDTH, DEPTH, keyCenter, rowZ } from './keylayout.js';
import { buildSsdCells } from './ssd-cells.js';
import { buildRamInside } from './dram-cells.js';
import { buildBiosCells } from './bios-cells.js';
import { buildChipsetDie } from './chipset-die.js';
import { buildPowerParts, POWER_BUTTON } from './power-parts.js';

const TRACE_Y = 0.012;
const ROUTINE_GAIN = 0.14; // how bright the simple view leaves housekeeping traffic
const BIT_WORLD = 0.22; // a serial bit's length on wires with no real-world speed (scene units)
const CARD_Z = 4.5; // graphics card position
const CARD_FACE = CARD_Z + 0.075;

const boardPath = (pts, y = TRACE_Y) => pts.map(([x, z]) => ({ p: new THREE.Vector3(x, y, z), n: UP }));
const cardPath = (pts) => pts.map(([x, y]) => ({ p: new THREE.Vector3(x, y, CARD_FACE), n: FRONT }));

// --- the board --------------------------------------------------------------------------------

export function buildScene(scene) {
  const pickables = [];
  const traces = []; // { line, mesh }
  const chips = {}; // id -> { meshes, color, glow, info }


  // Register a part for hover info and activity glow. Meshes listed in `quiet` can be hovered
  // but never glow (big circuit boards look silly lit up).
  function addChip(id, meshes, color, info, quiet = []) {
    chips[id] = { meshes, color: new THREE.Color(color), glow: 0, info };
    for (const m of [...meshes, ...quiet]) {
      m.userData.pick = { kind: 'chip', id, info };
      pickables.push(m);
    }
    for (const m of meshes) {
      if (m.material.emissive && m.userData.bit === undefined) m.material.emissive.set(color);
    }
  }

  // Add a glowing trace for a signal line. The CPU die is a small, scaled-down group, so it passes
  // its own `parent`, the `scale` from its units to scene units, and smaller bit and spark sizes
  // (in scene units). A line can have several meshes, like a board trace and its mirror on the die.
  function addTrace(lineId, path, width, { parent = scene, scale = 1, bit = BIT_WORLD, spark = 0.35 } = {}) {
    const line = byId.get(lineId);
    const { geo, length } = ribbonGeometry(path, width);
    const mat = traceMaterial(line.color);
    const mesh = new THREE.Mesh(geo, mat);
    const worldLen = length * scale;
    // Serial links use their true bit length at real-world speed (see LINKS in signals.js): a
    // fraction of the wire on fast links, many times the wire's length on slow ones.
    const bitLen = line.bitLen ?? bit;
    if (!line.len) {
      line.len = worldLen;
      line.bl = bitLen / worldLen;
    }
    mat.uniforms.uBL.value = bitLen / worldLen;
    mesh.userData.bl0 = bitLen / worldLen;
    mat.uniforms.uSpark.value = spark / worldLen;
    mesh.userData.pick = { kind: 'line', line };
    parent.add(mesh);
    traces.push({ line, mesh });
    pickables.push(mesh);
    return mesh;
  }

  function addCable(lineId, points, radius) {
    const line = byId.get(lineId);
    const curve = new THREE.CatmullRomCurve3(points);
    const geo = new THREE.TubeGeometry(curve, 160, radius, 10, false);
    const uv = geo.getAttribute('uv');
    const s = new Float32Array(uv.count);
    for (let i = 0; i < uv.count; i++) s[i] = uv.getX(i);
    geo.setAttribute('aS', new THREE.BufferAttribute(s, 1));
    const mat = traceMaterial(line.color);
    const mesh = new THREE.Mesh(geo, mat);
    const length = curve.getLength();
    line.len = length;
    line.bl = (line.bitLen ?? BIT_WORLD * 2.5) / length;
    mat.uniforms.uBL.value = line.bl;
    mesh.userData.bl0 = line.bl;
    mesh.userData.pick = { kind: 'line', line };
    scene.add(mesh);
    traces.push({ line, mesh });
    pickables.push(mesh);
  }

  // Floor: a Tron grid.
  const grid = new THREE.GridHelper(160, 80, 0x0b5f7a, 0x06303f);
  grid.position.y = -0.6;
  scene.add(grid);

  // Motherboard PCB.
  const pcb = box(30, 0.16, 22, 0x06140f, { roughness: 0.85, metalness: 0.05 });
  pcb.position.set(0, -0.08, 0);
  scene.add(pcb);
  const edge = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(30, 0.16, 22)),
    new THREE.LineBasicMaterial({ color: 0x1d6b5a }),
  );
  edge.position.copy(pcb.position);
  scene.add(edge);
  for (const [x, z] of [[-14, -10], [14, -10], [-14, 10], [14, 10], [3.5, -10], [3.5, 10]]) {
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.22, 0.38, 24), new THREE.MeshStandardMaterial({ color: 0xb08d3a, metalness: 0.8, roughness: 0.3 }));
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(x, 0.005, z);
    scene.add(ring);
  }
  const brand = label('PRETTY PC  ·  REV 1.0', { width: 7, height: 0.6, opacity: 0.4 });
  brand.position.set(9.5, 0.01, -10.2);
  scene.add(brand);

  // --- CPU ----------------------------------------------------------------------------------
  const socket = box(6, 0.12, 6, 0x1a1d22, { roughness: 0.7 });
  socket.position.set(-2, 0.06, -3);
  scene.add(socket);
  const substrate = box(5, 0.14, 5, 0x0f3b2a, { roughness: 0.6 });
  substrate.position.set(-2, 0.19, -3);
  scene.add(substrate);
  const ihs = box(3.8, 0.28, 3.8, 0x9aa3ad, { metalness: 0.85, roughness: 0.32, emissive: 0x00e5ff });
  ihs.position.set(-2, 0.4, -3);
  scene.add(ihs);
  const cpuLabel = label('GLOW-8\n8-BIT CPU', { width: 3.2, height: 1.5, opacity: 0.85, color: '#1b2630', font: 'bold 150px "Segoe UI", Arial, sans-serif' });
  cpuLabel.position.set(-2, 0.545, -3);
  scene.add(cpuLabel);
  addChip('cpu', [ihs, substrate], 0x00e5ff, {
    title: 'GLOW-8 CPU',
    text: 'The brain. Every clock tick it fetches an instruction byte, reads or writes memory, or does math in its ALU. It is a made-up 8-bit design; a real desktop CPU has around 20 billion transistors.',
  });
  // Power delivery (PSU, cables, VRM phases, capacitors, power button): see power-parts.js.
  const powerParts = buildPowerParts({ scene, pickables });

  // Clock crystal.
  const crystal = box(1.3, 0.35, 0.7, 0xc9d1d9, { metalness: 0.9, roughness: 0.25, emissive: COLORS.clock });
  crystal.position.set(-2, 0.18, -9.1);
  scene.add(crystal);
  addChip('clock', [crystal], COLORS.clock, {
    title: 'Clock crystal',
    text: 'A sliver of quartz that vibrates at a steady rate, and the clock generator it drives. It sends a 100 MHz reference clock to the CPU; the CPU\'s PLL multiplies that by 30 into its 3 GHz core clock, one step per tick. The trace shows the reference: one cycle per 30 ticks. The time-warp slider changes how fast time runs.',
  });
  addTrace('clk', boardPath([[-2, -8.75], [-2, -6]]), 0.1);
  const clkLabel = label('CLOCK', { width: 1.4, height: 0.35 });
  clkLabel.position.set(-2, 0.01, -9.95);
  scene.add(clkLabel);

  // --- RAM: DIMM slots and a stick --------------------------------------------------------
  const DIMM_X = 6.5;
  const DIMM_Z0 = -9.5;
  const DIMM_Z1 = 3.5;
  for (const x of [DIMM_X, 8.0]) {
    const slot = box(0.5, 0.45, DIMM_Z1 - DIMM_Z0 + 0.6, 0x14161a);
    slot.position.set(x, 0.22, (DIMM_Z0 + DIMM_Z1) / 2);
    scene.add(slot);
    for (const z of [DIMM_Z0 - 0.45, DIMM_Z1 + 0.45]) {
      const latch = box(0.55, 0.7, 0.3, 0x8c959c);
      latch.position.set(x, 0.35, z);
      scene.add(latch);
    }
  }
  const stick = box(0.1, 2.8, DIMM_Z1 - DIMM_Z0, 0x0a2a1c, { roughness: 0.7 });
  stick.position.set(DIMM_X, 1.75, (DIMM_Z0 + DIMM_Z1) / 2);
  scene.add(stick);
  const fingers = box(0.11, 0.25, DIMM_Z1 - DIMM_Z0 - 0.4, 0xc8a043, { metalness: 0.9, roughness: 0.3 });
  fingers.position.set(DIMM_X, 0.5, (DIMM_Z0 + DIMM_Z1) / 2);
  scene.add(fingers);
  const ramChips = [];
  for (let i = 0; i < 8; i++) {
    const chip = box(0.12, 1.1, 1.2, 0x101214, { emissive: COLORS.data });
    const z = DIMM_Z0 + 0.85 + i * 1.4;
    chip.position.set(DIMM_X - 0.1, 1.95, z);
    scene.add(chip);
    ramChips.push(chip);
    chip.userData.bit = i;
  }
  // The ninth chip: ECC check bits (see dram.js). Idle unless ECC is turned on.
  const eccChip = box(0.12, 1.1, 1.2, 0x101214, { emissive: COLORS.ctrl });
  eccChip.position.set(DIMM_X - 0.1, 1.95, DIMM_Z0 + 0.85 + 8 * 1.4);
  eccChip.userData.ecc = true;
  scene.add(eccChip);
  const eccLabel = label('ECC', { width: 0.7, height: 0.28, opacity: 0.7, color: '#8aa0ad', normal: FRONT, font: 'bold 300px "Segoe UI", Arial, sans-serif' });
  eccLabel.rotation.y = -Math.PI / 2;
  eccLabel.position.set(DIMM_X - 0.17, 1.95, eccChip.position.z);
  scene.add(eccLabel);
  addChip('ram', [...ramChips, eccChip], COLORS.data, {
    title: 'RAM stick (DIMM)',
    text: 'Working memory: 1 KB here, about 16 million times less than a typical PC. Each of the first 8 chips stores one bit of every byte, which is how old 30-pin memory sticks worked too. The ninth chip holds ECC check bits: 5 per byte, so a flipped bit can be found and fixed (turn ECC on to use it). The calculator app runs from here once it is opened.',
  }, [stick]);
  // Inside every chip: its grid of DRAM capacitors (see dram-cells.js). A click has to know which
  // chip it landed on.
  [...ramChips, eccChip].forEach((chip, i) => {
    chip.userData.pick = { ...chip.userData.pick, ram: i };
  });
  const ramInside = buildRamInside({ scene, pickables, chips: [...ramChips, eccChip], depth: 0.063, eccLabel });
  const dramCenter = ramInside.centers[0];
  const ramLabel = label('DDR  ·  1 KB', { width: 3.2, height: 0.4 });
  ramLabel.rotation.set(-Math.PI / 2, 0, Math.PI / 2);
  ramLabel.position.set(7.25, 0.01, -3);
  scene.add(ramLabel);

  // RAM bus: DDR, 27 parallel wires, length-matched: clock, four command wires, five shared
  // address wires (row, then column), two bank wires, A10/AP, eight data wires, five ECC
  // check-bit wires, and the data strobe.
  const ramIds = ['ram.ck', 'ram.cs', 'ram.ras', 'ram.cas', 'ram.we'];
  for (let i = 0; i < 5; i++) ramIds.push(`ram.a${i}`);
  ramIds.push('ram.ba0', 'ram.ba1', 'ram.ap');
  for (let i = 0; i < 8; i++) ramIds.push(`ram.dq${i}`);
  for (let i = 0; i < 5; i++) ramIds.push(`ram.cb${i}`);
  ramIds.push('ram.dqs');
  const ramRoutes = jogRoute({
    axis: 'x',
    start: 1.0,
    end: DIMM_X - 0.25,
    src: spread(ramIds.length, -5.4, -0.6),
    dst: spread(ramIds.length, -8.6, 2.6),
    turn0: 1.35,
    pitch: 0.12,
    match: { gap: 0.25, bw: 0.12, h: 0.25, hMax: 0.3, side: -1 },
  });
  ramIds.forEach((id, i) => addTrace(id, boardPath(ramRoutes[i]), 0.065));

  // --- GPU card -----------------------------------------------------------------------------
  const slotX0 = -14;
  const slotX1 = -1.6;
  const pcieSlot = box(slotX1 - slotX0, 0.45, 0.5, 0x14161a);
  pcieSlot.position.set((slotX0 + slotX1) / 2, 0.22, CARD_Z);
  scene.add(pcieSlot);
  // A low-profile card, so it does not hide the CPU behind it.
  const card = box(12, 4.0, 0.12, 0x0b1626, { roughness: 0.7 });
  card.position.set(-7.8, 2.3, CARD_Z);
  scene.add(card);
  const cardFingers = box(11, 0.3, 0.13, 0xc8a043, { metalness: 0.9, roughness: 0.3 });
  cardFingers.position.set(-7.8, 0.45, CARD_Z);
  scene.add(cardFingers);
  const gpuChip = box(2.0, 2.0, 0.18, 0x15181c, { emissive: COLORS.video });
  gpuChip.position.set(-7.5, 2.5, CARD_Z + 0.15);
  scene.add(gpuChip);
  const gpuLabel = label('GPU', { width: 1.5, height: 0.6, opacity: 0.75, color: '#8aa0ad', normal: FRONT, font: 'bold 300px "Segoe UI", Arial, sans-serif' });
  gpuLabel.position.set(-7.5, 2.5, CARD_Z + 0.245);
  scene.add(gpuLabel);
  const vramChip = box(1.4, 1.4, 0.14, 0x15181c, { emissive: COLORS.data });
  vramChip.position.set(-11.2, 2.4, CARD_Z + 0.13);
  scene.add(vramChip);
  const vramLabel = label('VRAM', { width: 1.1, height: 0.36, opacity: 0.75, color: '#8aa0ad', normal: FRONT, font: 'bold 300px "Segoe UI", Arial, sans-serif' });
  vramLabel.position.set(-11.2, 2.4, CARD_Z + 0.205);
  scene.add(vramLabel);
  const bracket = box(0.08, 4.6, 1.6, 0x9aa3ad, { metalness: 0.85, roughness: 0.35 });
  bracket.position.set(-13.85, 2.3, CARD_Z - 0.2);
  scene.add(bracket);
  const cardName = label('PRETTY GRAPHICS  ·  PCIe x4', { width: 5.0, height: 0.4, opacity: 0.5, normal: FRONT });
  cardName.position.set(-7.6, 4.0, CARD_FACE + 0.002);
  scene.add(cardName);
  addChip('gpu', [gpuChip], COLORS.video, {
    title: 'Graphics card',
    text: 'The CPU sends it characters over PCIe, a serial link that sends bits one after another as packets. The GPU stores them in its own memory (VRAM) and streams pixels to the monitor nonstop, whether anything changed or not.',
  }, [card]);
  addChip('vram', [vramChip], COLORS.data, {
    title: 'Video memory (VRAM)',
    text: 'Holds the 32 characters on screen. A real graphics card has billions of bytes here; this one has 32.',
  });

  // PCIe x4: 16 wires from the CPU, into the slot, and up the card to the GPU.
  const pcieIds = [];
  for (let l = 0; l < 4; l++) for (const d of ['tx', 'rx']) for (const p of ['p', 'n']) pcieIds.push(`pcie.${d}${l}${p}`);
  const pcieSrc = spread(16, -4.7, -2.5);
  const pcieDst = spread(16, -7.4, -4.4);
  const pcieBoard = jogRoute({ axis: 'z', start: 0, end: CARD_Z - 0.2, src: pcieSrc, dst: pcieDst, turn0: 0.9, pitch: 0.12 });
  const pcieCard = jogRoute({ axis: 'y', start: 0.3, end: 1.5, src: pcieDst, dst: spread(16, -8.35, -6.65), turn0: 0.62, pitch: 0.052 });
  pcieIds.forEach((id, i) => {
    const xT = pcieDst[i];
    const path = boardPath(pcieBoard[i]);
    path[path.length - 1].n = FRONT;
    path.push({ p: new THREE.Vector3(xT, 0.3, CARD_Z - 0.2), n: UP });
    path.push(...cardPath(pcieCard[i]));
    addTrace(id, path, 0.075);
  });
  const pcieLabel = label('PCIe x4', { width: 1.6, height: 0.35 });
  pcieLabel.position.set(-3.6, 0.01, 3.3);
  scene.add(pcieLabel);

  // On the card: GPU to VRAM (8 data wires) and GPU to the display connector (4 lanes).
  const vbusRoutes = jogRoute({ axis: 'x', start: -8.5, end: -10.5, src: spread(8, 2.05, 2.85), dst: spread(8, 1.95, 2.75), turn0: -8.85, pitch: 0.1 });
  vbusRoutes.forEach((pts, i) => addTrace(`vbus.d${i}`, cardPath(pts), 0.06));
  const videoRoutes = jogRoute({ axis: 'x', start: -8.5, end: -13.75, src: spread(4, 3.05, 3.4), dst: spread(4, 3.5, 3.85), turn0: -8.85, pitch: 0.12 });
  videoRoutes.forEach((pts, i) => addTrace(`video.l${i}`, cardPath(pts), 0.08));

  // --- Chipset and friends -------------------------------------------------------------------
  const chipset = box(3, 0.25, 3, 0x15181c, { emissive: COLORS.serial });
  chipset.position.set(9, 0.125, 7);
  scene.add(chipset);
  const chipsetLabel = label('CHIPSET', { width: 2.4, height: 0.6, opacity: 0.8, font: 'bold 220px "Segoe UI", Arial, sans-serif' });
  chipsetLabel.position.set(9, 0.255, 7);
  scene.add(chipsetLabel);
  // Inside the chipset: its blocks and interrupt logic, live (see chipset-die.js).
  const chipsetCenter = new THREE.Vector3(9, 0.03, 7);
  const chipsetDie = buildChipsetDie({ scene, pickables, chip: chipset, center: chipsetCenter });
  addChip('chipset', [chipset], COLORS.serial, {
    title: 'Chipset',
    text: 'The CPU\'s assistant for slow devices. The CPU talks to it over DMI (serial packets), and it talks to the BIOS chip, the SSD, and the USB keyboard. It also holds the keyboard\'s waiting key in a small register, and a timer that interrupts the CPU every so often so the operating system can switch tasks.',
  });

  const dmiIds = [];
  for (let l = 0; l < 2; l++) for (const d of ['tx', 'rx']) for (const p of ['p', 'n']) dmiIds.push(`dmi.${d}${l}${p}`);
  const dmiRoutes = lRoute({ src: spread(8, -1.5, 0.1), z0: 0, zBase: 5.8, pitch: 0.28, xEnd: 7.5 });
  dmiIds.forEach((id, i) => addTrace(id, boardPath(dmiRoutes[i]), 0.08));
  const dmiLabel = label('DMI x2', { width: 1.4, height: 0.35 });
  dmiLabel.position.set(3.5, 0.01, 5.2);
  scene.add(dmiLabel);

  // The interrupt wire: chipset to CPU.
  addTrace('irq', boardPath(chamfer([[0.6, 0], [0.6, 4.75], [8.6, 4.75], [8.6, 5.5]], 0.15)), 0.1);
  const irqLabel = label('IRQ', { width: 0.8, height: 0.3 });
  irqLabel.position.set(5.6, 0.01, 4.42);
  scene.add(irqLabel);
  // The CPU's reset line, beside it: the chipset holds the CPU in reset until power is good.
  addTrace('pwr.rst', boardPath(chamfer([[8.85, 5.5], [8.85, 4.6], [0.8, 4.6], [0.8, 0]], 0.15)), 0.08);
  const rstLabel = label('RESET#', { width: 1.2, height: 0.3 });
  rstLabel.position.set(2.7, 0.01, 4.3);
  scene.add(rstLabel);

  // Power control, from the 24-pin ATX connector and the power switch to the chipset: down the
  // left edge, along the bottom, and up into the chipset (see the pwr.* lines in signals.js).
  // Lines that turn down further right leave the connector higher up, so none of them cross.
  const ATX_X = -13.9; // the 24-pin connector's right face
  const pwrLines = [
    { id: 'pwr.sb5', exitZ: -4.6, w: 0.11 },
    { id: 'pwr.pson', exitZ: -5.0, w: 0.07 },
    { id: 'pwr.ok', exitZ: -5.4, w: 0.07 },
    { id: 'pwr.btn', exitZ: null, w: 0.07 }, // from the switch, above
  ];
  pwrLines.forEach(({ id, exitZ, w }, i) => {
    const col = -13.55 + i * 0.15;
    const bottom = 10.9 - i * 0.12;
    const up = 9.95 - i * 0.15;
    const start = exitZ === null ? [[POWER_BUTTON.x, POWER_BUTTON.z + 0.62], [POWER_BUTTON.x, -7.9], [col, -7.7]] : [[ATX_X, exitZ], [col, exitZ]];
    const mesh = addTrace(id, boardPath(chamfer([...start, [col, bottom], [up, bottom], [up, 8.5]], 0.15)), w);
    // Dimmer than the data wires: these rest high for as long as the PC is plugged in.
    mesh.material.uniforms.uColor.value.multiplyScalar(0.45);
  });
  const pwrLabel = label('5VSB  ·  PS_ON#  ·  PWR_OK  ·  PWRBTN#', { width: 4.6, height: 0.28 });
  pwrLabel.rotation.set(-Math.PI / 2, 0, -Math.PI / 2);
  pwrLabel.position.set(-12.72, 0.01, 1.2);
  scene.add(pwrLabel);

  // BIOS flash over SPI.
  const bios = box(1.0, 0.22, 1.3, 0x15181c, { emissive: COLORS.ctrl });
  bios.position.set(12.8, 0.11, 9.6);
  scene.add(bios);
  const biosLabel = label('BIOS', { width: 0.9, height: 0.35, opacity: 0.85, font: 'bold 300px "Segoe UI", Arial, sans-serif' });
  biosLabel.position.set(12.8, 0.225, 9.6);
  scene.add(biosLabel);
  // Inside the BIOS chip: the SPI shift register and its NOR flash cells (see bios-cells.js).
  const biosCenter = new THREE.Vector3(12.8, 0.03, 9.6);
  const biosCells = buildBiosCells({ scene, pickables, chip: bios, center: biosCenter });
  addChip('bios', [bios], COLORS.ctrl, {
    title: 'BIOS flash chip',
    text: 'The first code the CPU ever runs. It sits behind the chipset on SPI, a slow four-wire serial link, so every instruction byte takes a long trip: CPU to chipset, chipset to BIOS, and all the way back.',
  });
  const spiRoutes = jogRoute({ axis: 'x', start: 10.5, end: 12.3, src: spread(4, 7.6, 8.3), dst: spread(4, 9.25, 9.95), turn0: 10.9, pitch: 0.2 });
  ['spi.sck', 'spi.cs', 'spi.mosi', 'spi.miso'].forEach((id, i) => addTrace(id, boardPath(spiRoutes[i]), 0.07));
  const spiLabel = label('SPI', { width: 0.8, height: 0.3 });
  spiLabel.position.set(11.4, 0.01, 7.3);
  scene.add(spiLabel);

  // M.2 SSD lying flat.
  const ssd = box(5.9, 0.08, 1.4, 0x0a1f33, { roughness: 0.7 });
  ssd.position.set(3.75, 0.3, 9.8);
  scene.add(ssd);
  const ssdCtrl = box(1.2, 0.12, 1.0, 0x15181c, { emissive: COLORS.serial });
  ssdCtrl.position.set(5.6, 0.39, 9.8);
  scene.add(ssdCtrl);
  const nand = [];
  for (const x of [2.0, 3.7]) {
    const n = box(1.4, 0.12, 1.1, 0x15181c, { emissive: COLORS.serial });
    n.position.set(x, 0.39, 9.8);
    scene.add(n);
    nand.push(n);
  }
  // Inside the first NAND chip: a page of flash cells (see ssd-cells.js).
  const nandCenter = new THREE.Vector3(2.0, 0.335, 9.8);
  const ssdCells = buildSsdCells({ scene, pickables, chip: nand[0], center: nandCenter });
  const ssdLabel = label('M.2 SSD', { width: 1.6, height: 0.4, opacity: 0.85 });
  ssdLabel.position.set(1.4, 0.01, 8.6);
  scene.add(ssdLabel);
  addChip('ssd', [ssdCtrl, ...nand], COLORS.serial, {
    title: 'M.2 SSD',
    text: 'Long-term storage. The calculator app lives here until you open it. Then the BIOS copies it into RAM one byte at a time, which is what "loading" really is.',
  }, [ssd]);
  const nvmeIds = [];
  for (let l = 0; l < 2; l++) for (const d of ['tx', 'rx']) for (const p of ['p', 'n']) nvmeIds.push(`nvme.${d}${l}${p}`);
  const nvmeRoutes = lRoute({ src: spread(8, 7.9, 9.1), z0: 8.5, zBase: 9.2, pitch: 0.15, xEnd: 6.7 });
  nvmeIds.forEach((id, i) => addTrace(id, boardPath(nvmeRoutes[i]), 0.06));

  // USB header, keyboard cable, keyboard.
  const usb = box(1.2, 0.5, 0.6, 0x1b2b6b);
  usb.position.set(13.6, 0.25, 5.0);
  scene.add(usb);
  const usbLabel = label('USB', { width: 0.9, height: 0.3 });
  usbLabel.position.set(13.6, 0.01, 4.4);
  scene.add(usbLabel);
  const usbRoutes = jogRoute({ axis: 'x', start: 10.5, end: 13.0, src: [5.9, 6.15], dst: [4.9, 5.15], turn0: 11.2, pitch: 0.2 });
  addTrace('usb.dp', boardPath(usbRoutes[0]), 0.08);
  addTrace('usb.dn', boardPath(usbRoutes[1]), 0.08);
  addCable('usb.cable', [
    new THREE.Vector3(13.6, 0.5, 5.0),
    new THREE.Vector3(14.8, 0.9, 5.6),
    new THREE.Vector3(15.8, 0.3, 9),
    new THREE.Vector3(13.6, -0.3, 12.5),
    new THREE.Vector3(8.0, -0.25, 13.2),
    new THREE.Vector3(5.0, -0.05, 13.55),
  ], 0.12);

  // A full-size keyboard on the desk in front of the board.
  const KB = new THREE.Vector3(0.5, -0.35, 16.7);
  const keyboard = buildKeyboard({ scene, pickables, position: KB });
  const kbBase = keyboard.group.children[0];

  // Inside it, the key matrix (see keylayout.js): six row wires straight along the rows of keys
  // out to the controller at the right edge, and a column wire per position along a row, coming
  // in from the top edge and stepping sideways between rows to reach each of its keys (columns
  // zigzag on real keyboard circuit boards too). Each key is a switch where its row crosses its
  // column. Hidden under the keys until the keycaps fade (Inside the keyboard).
  {
    const y = KB.y + 0.262;
    const at = (x, z) => ({ p: new THREE.Vector3(KB.x + x, y, KB.z + z), n: UP });
    const right = (WIDTH * U) / 2 + 0.12;
    const top = -(DEPTH * U) / 2 - 0.12;
    for (let r = 0; r < MATRIX_ROWS; r++) {
      const inRow = KEYS.filter((k) => k.row === r).map(keyCenter);
      const x0 = Math.min(...inRow.map((c) => c.x)) - 0.3;
      addTrace(`kbd.r${r}`, [at(right, rowZ(r)), at(x0, rowZ(r))], 0.05);
    }
    for (let c = 0; c < MATRIX_COLS; c++) {
      const stops = KEYS.filter((k) => k.col === c).sort((a, b) => a.row - b.row);
      const pts = [];
      stops.forEach((k, i) => {
        const p = keyCenter(k);
        if (i === 0) pts.push([p.x, top]);
        else {
          // Step sideways under the gap between this row and the one above, at a height of
          // its own so neighboring columns' steps never overlap.
          const zm = rowZ(k.row) - 0.62 + c * 0.018;
          const prev = pts[pts.length - 1];
          pts.push([prev[0], zm], [p.x, zm]);
        }
        pts.push([p.x, p.z]);
      });
      addTrace(`kbd.c${c}`, pts.map(([x, z]) => at(x, z)), 0.04);
    }
  }
  addChip('keyboard', [], COLORS.serial, {
    title: 'Keyboard',
    text: 'Click the keys or type on your real keyboard. A keyboard never sends letters: it sends a USB key code for which key went down (the A key is $04, the number pad 7 is $5F), plus a modifier byte where Shift, Ctrl, Alt, and Win are single bits. The chipset asks it for news every few ticks; the BIOS turns codes into characters with a lookup table. Esc is the MENU key.',
  }, [kbBase]);

  // --- Monitor ------------------------------------------------------------------------------
  const mon = new THREE.Group();
  mon.position.set(0, 0, -18);
  scene.add(mon);
  const bezel = box(21, 11.2, 0.7, 0x111317, { roughness: 0.4, metalness: 0.3 });
  bezel.position.set(0, 8.8, 0);
  mon.add(bezel);
  const neck = box(1.2, 4.2, 0.5, 0x1a1d22);
  neck.position.set(0, 2.0, -0.6);
  mon.add(neck);
  const foot = box(7, 0.3, 3.5, 0x1a1d22);
  foot.position.set(0, -0.45, -0.3);
  mon.add(foot);

  const screenCanvas = document.createElement('canvas');
  screenCanvas.width = 2048;
  screenCanvas.height = 1024;
  const screenTex = new THREE.CanvasTexture(screenCanvas);
  screenTex.colorSpace = THREE.SRGBColorSpace;
  screenTex.anisotropy = 8;
  const screenMat = new THREE.MeshBasicMaterial({ map: screenTex });
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(19.6, 9.8), screenMat);
  screen.position.set(0, 8.8, 0.36);
  mon.add(screen);
  addChip('monitor', [], COLORS.video, {
    title: 'Monitor',
    text: '8 rows of 16 characters, 128 in all. Every one is a byte the CPU wrote into the graphics card\'s memory. The GPU\'s character generator decides what each code looks like: the snake\'s @, o, and * codes are drawn as blocks and a dot.',
  }, [bezel, screen]);

  // Monitor power: switching off collapses the picture to a bright line, then a dot, like an old
  // CRT; switching on shows the screen again (the GPU's scanout fills it in).
  const crt = { on: true, t: 1, map: screenMat.map };
  function setMonitor(on, instant = false) {
    crt.on = on;
    if (on) {
      crt.t = 1;
      screenMat.map = crt.map;
      screenMat.color.setScalar(1);
      screen.scale.set(1, 1, 1);
      screen.visible = true;
      screenMat.needsUpdate = true;
    } else {
      screenMat.map = null;
      screenMat.color.setRGB(1.6, 2.2, 1.8);
      if (instant) screen.visible = false;
      screenMat.needsUpdate = true;
    }
  }
  function animateMonitor(dt) {
    if (crt.on || !screen.visible) return;
    crt.t = Math.max(0, crt.t - dt / 0.45);
    const t = crt.t;
    screen.scale.set(t > 0.5 ? 1 : Math.max(0.004, t * 2), t > 0.5 ? Math.max(0.006, (t - 0.5) * 2) : 0.006, 1);
    if (t === 0) screen.visible = false;
  }

  // Paint the monitor from the pixels the GPU's beam has drawn (128 x 64, one byte per pixel).
  // `beam` (or null) is the slice being drawn right now, highlighted when the clock is slow.
  // noSignal: the monitor is on but nothing is coming down the cable yet (the GPU is still in
  // reset), so it shows its own little message, like a real one.
  function drawScreen(pixels, beamIn, { noSignal = false } = {}) {
    const beam = beamIn && !beamIn.blank ? beamIn : null; // blanking draws nothing
    const ctx = screenCanvas.getContext('2d');
    const W = 128;
    const H = 64;
    const px = screenCanvas.width / W; // 16 canvas pixels per screen pixel
    ctx.fillStyle = '#020806';
    ctx.fillRect(0, 0, screenCanvas.width, screenCanvas.height);
    if (noSignal) {
      ctx.fillStyle = '#3a6e88';
      ctx.font = 'bold 110px "Segoe UI", Arial, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('NO SIGNAL', screenCanvas.width / 2, screenCanvas.height / 2);
      screenTex.needsUpdate = true;
      return;
    }
    if (beam) {
      // The scanline being drawn, as a faint bar.
      ctx.fillStyle = 'rgba(120, 255, 170, 0.08)';
      ctx.fillRect(0, beam.y * px, screenCanvas.width, px);
    }
    ctx.fillStyle = '#5cff8f';
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (pixels[y * W + x]) ctx.fillRect(x * px + 1, y * px + 1, px - 3, px - 3);
      }
    }
    if (beam) {
      // The slice the beam is drawing this instant: 8 pixels, outlined.
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 3;
      ctx.strokeRect(beam.col * 8 * px, beam.y * px, 8 * px, px);
    }
    screenTex.needsUpdate = true;
  }

  addCable('video.cable', [
    new THREE.Vector3(-13.9, 3.7, CARD_Z - 0.2),
    new THREE.Vector3(-15.6, 3.4, CARD_Z - 0.6),
    new THREE.Vector3(-17.2, 2.6, 0),
    new THREE.Vector3(-16.4, 2.0, -11),
    new THREE.Vector3(-11.5, 3.0, -17.4),
    new THREE.Vector3(-8.5, 4.6, -18.4),
  ], 0.14);

  // --- the CPU die, under the lid ------------------------------------------------------------
  const die = buildDie({ addTrace, pickables });
  die.group.position.set(-2, 0.27, -3);
  die.group.visible = false;
  scene.add(die.group);
  ihs.material.transparent = true;
  cpuLabel.renderOrder = 1;

  die.group.updateMatrixWorld(true);
  const aluCenter = die.group.localToWorld(die.aluCenter.clone());

  // r: 0 = lid closed, 1 = lid gone and the die fully visible.
  // gateR: the same for the ALU's cover over its logic gates.
  // The GPU chip has its own die inside, revealed the same way.
  const gpuDie = buildGpuDie({ addTrace, pickables });
  gpuDie.group.position.set(-7.5, 2.5, CARD_Z + 0.16);
  gpuDie.group.visible = false;
  scene.add(gpuDie.group);
  gpuChip.material.transparent = true;
  gpuLabel.renderOrder = 1;
  const gpuCenter = new THREE.Vector3(-7.5, 2.5, CARD_Z + 0.2);

  function setGpuReveal(r) {
    gpuChip.material.opacity = 1 - r;
    gpuChip.material.depthWrite = r < 0.5;
    gpuChip.visible = r < 0.97;
    gpuLabel.material.opacity = 0.75 * (1 - r);
    gpuLabel.visible = r < 0.97;
    gpuDie.group.visible = r > 0.02;
  }

  let cpuReveal = 0;
  let biosReveal = 0;
  let chipsetReveal = 0;
  function setChipsetReveal(r) {
    chipsetReveal = r;
    chipsetDie.setReveal(r);
    chipsetLabel.material.opacity = 0.8 * (1 - r);
    chipsetLabel.visible = r < 0.97;
  }
  // Up close, the BIOS chip's lid, label, and glow give way to its insides.
  function setBiosReveal(r) {
    biosReveal = r;
    biosCells.setReveal(r);
    biosLabel.material.opacity = 0.85 * (1 - r);
    biosLabel.visible = r < 0.97;
  }
  function setReveal(r, gateR = 0) {
    cpuReveal = r;
    die.setGateReveal(r > 0.5 ? gateR : 0);
    ihs.material.opacity = 1 - r;
    ihs.visible = r < 0.97;
    ihs.material.depthWrite = r < 0.5;
    cpuLabel.material.opacity = 0.85 * (1 - r);
    cpuLabel.visible = r < 0.97;
    die.group.visible = r > 0.02;
  }

  // --- per-frame update ---------------------------------------------------------------------
  // phase: 0..1 position inside the current clock cycle. k: 0 = show single pulses, 1 = show
  // the blurred average. hover: the line or chip under the mouse. dieState: what the die shows.
  // simple: 0..1, how far the simple view has faded the housekeeping (see story.js).
  function update({ simple = 0, phase, k, dt, hits, hoverLine, hoverChip, dieState, gpuState, powerState, ssdState, dramState, biosState, chipsetState }) {
    const tailDecay = Math.exp(-dt / 0.3);
    // Afterglow is per line, not per mesh (a line can have a board trace and a die mirror).
    for (const line of lineSet) line.tail = Math.max(sampleLine(line, 0.5, phase), line.tail * tailDecay);
    for (const { line, mesh } of traces) {
      // Skip traces hidden inside the CPU (the die, or the gates inside the ALU).
      if (mesh.parent !== scene && !(mesh.parent.visible && mesh.parent.parent.visible)) continue;
      const u = mesh.material.uniforms;
      u.uBL.value = mesh.userData.bl0;
      setActivityUniforms(u, line);
      u.uPhase.value = phase;
      u.uK.value = k;
      const gain = line.group === 'video' ? 1.3 : line.kind === 'serial' ? 2.6 : 1.0;
      // Peak-hold keeps rare packets visible as a flash at high speed.
      u.uAvg.value = Math.min(1, Math.max(line.avg * gain, line.peak * 0.7));
      u.uTail.value = line.tail * (1 - k);
      u.uHover.value = line === hoverLine ? 1 : 0;
      u.uGain.value = 1 - simple * (1 - ROUTINE_GAIN) * (1 - line.focus);
    }
    if (die.group.visible && dieState) die.update({ ...dieState, phase, k, hoverId: hoverChip });
    if (gpuDie.group.visible && gpuState) gpuDie.update(gpuState);
    if (powerState) powerParts.update({ ...powerState, phase, k, dt });
    if (ssdState) ssdCells.update(ssdState);
    if (dramState) ramInside.update({ ...dramState, phase, k, dt });
    if (biosState) biosCells.update(biosState);
    if (chipsetState) chipsetDie.update({ ...chipsetState, dt });
    animateMonitor(dt);

    const chipDecay = Math.exp(-dt / 0.25);
    for (const id in chips) {
      const c = chips[id];
      const target = hits[id] || 0;
      c.glow = Math.max(target, c.glow * chipDecay);
      const hoverBoost = id === hoverChip ? 0.35 : 0;
      // Up close, the CPU package's glow would wash the die out in a teal haze.
      const dim = id === 'cpu' ? 1 - cpuReveal : id === 'bios' ? 1 - biosReveal : id === 'chipset' ? 1 - chipsetReveal : 1;
      for (const m of c.meshes) {
        if (m.userData.bit !== undefined) continue;
        m.material.emissiveIntensity = (c.glow * 0.28 + hoverBoost) * dim;
      }
    }
    // Each RAM chip lights with its own data bit, the ECC chip with any of its check bits.
    const lineGlow = (line) => sampleLine(line, 1, phase) * (1 - k) + Math.min(1, line.avg) * k;
    for (const chip of ramChips) {
      const v = lineGlow(byId.get(`ram.dq${chip.userData.bit}`));
      chip.material.emissiveIntensity = v * 0.8 + (hoverChip === 'ram' ? 0.35 : 0);
    }
    let cb = 0;
    for (let i = 0; i < 5; i++) cb = Math.max(cb, lineGlow(byId.get(`ram.cb${i}`)));
    eccChip.material.emissiveIntensity = cb * 0.8 + (hoverChip === 'ram' ? 0.35 : 0);
    // Cosmic rays: a streak from the sky that fades, and the cell it hit flashes.
    for (let i = rays.length - 1; i >= 0; i--) {
      const r = rays[i];
      r.age += dt;
      const t = r.age / RAY_LIFE;
      r.beam.material.opacity = Math.max(0, 1 - t) * 0.9;
      r.spark.material.opacity = Math.max(0, 1 - t * 1.5);
      r.spark.scale.setScalar(1 + t * 3);
      if (t >= 1) {
        scene.remove(r.beam, r.spark);
        r.beam.geometry.dispose();
        r.beam.material.dispose();
        r.spark.geometry.dispose();
        r.spark.material.dispose();
        rays.splice(i, 1);
      }
    }
    keyboard.update(dt);
  }

  // Animate a key going down: a keypad character ('7', 'MENU'...) or a KeyboardEvent.code.
  function pressVisual(chOrCode) {
    keyboard.press(PAD_CODES[chOrCode] || chOrCode);
  }

  // A cosmic ray hits: RAM chip `bit` (8-12: the ECC chip), or the SSD's flash.
  const rays = [];
  const RAY_LIFE = 1.6;
  function cosmicRay(where, bit) {
    const target = where === 'flash' ? nand[0].position.clone().add(new THREE.Vector3(0, 0.07, 0)) : (bit < 8 ? ramChips[bit] : eccChip).position.clone().add(new THREE.Vector3(-0.07, 0.3, 0));
    const from = target.clone().add(new THREE.Vector3(-6, 30, -4));
    const dir = target.clone().sub(from);
    const beam = new THREE.Mesh(
      new THREE.CylinderGeometry(0.03, 0.03, dir.length(), 6, 1, true),
      new THREE.MeshBasicMaterial({ color: 0xd9c8ff, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    beam.position.copy(from).add(dir.clone().multiplyScalar(0.5));
    beam.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
    const spark = new THREE.Mesh(
      new THREE.SphereGeometry(0.12, 12, 8),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    spark.position.copy(target);
    scene.add(beam, spark);
    rays.push({ beam, spark, age: 0 });
  }

  // Face to face with one RAM chip. The ECC chip is seen from a little farther back and lower, to
  // fit the panel under it that works through the check.
  function ramFocus(i) {
    const c = ramInside.centers[i].clone();
    if (i === 8) return { target: c.add(new THREE.Vector3(0, -0.42, 0)), offset: new THREE.Vector3(-2.75, 0.2, 0.05) };
    return { target: c.add(new THREE.Vector3(0, -0.16, 0)), offset: new THREE.Vector3(-2.15, 0.17, 0.05) };
  }

  // Where the camera should go to look at each part.
  const focus = {
    // Close enough that the lid fades away and the die is the whole view.
    cpu: { target: new THREE.Vector3(-2, 0.27, -2.95), offset: new THREE.Vector3(0, 4.1, 2.0) },
    // Closer still: inside the ALU, at the logic gates.
    alu: { target: aluCenter, offset: new THREE.Vector3(0, 0.95, 0.42) },
    vrm: { target: new THREE.Vector3(-6.5, 0, -6), offset: new THREE.Vector3(-2.5, 8.8, 6) },
    // One phase, close enough that its choke opens up and the scope panel appears.
    vrmPhase: { target: powerParts.vrmInside.center.clone().add(new THREE.Vector3(-0.7, 0, 1.22)), offset: new THREE.Vector3(0, 6.6, 0.5) },
    // Closer still: a slice through its two MOSFETs.
    fet: { target: powerParts.vrmInside.fetCenter.clone().add(new THREE.Vector3(0.045, 0, 0.03)), offset: new THREE.Vector3(0, 1.8, 0.1) },
    // The PSU with its lid off, and its scope panel in front.
    psuIn: { target: new THREE.Vector3(-22.7, 0.3, -6.0), offset: new THREE.Vector3(0, 13.4, 1.2) },
    psu: { target: new THREE.Vector3(-21, 1, -8), offset: new THREE.Vector3(5, 7, 11) },
    clock: { target: new THREE.Vector3(-2, 0, -7.5), offset: new THREE.Vector3(2, 6, 6) },
    ram: { target: new THREE.Vector3(4, 0.8, -3), offset: new THREE.Vector3(-7, 9, 10) },
    // The power switch in the corner, with the standby wires running down the board's edge.
    powerSwitch: { target: new THREE.Vector3(-12.2, 0, -5.5), offset: new THREE.Vector3(4, 8.5, 6.5) },
    // Over the PCIe x4 lanes between the CPU and the graphics card's slot.
    pcieLanes: { target: new THREE.Vector3(-4.6, 0.05, 1.8), offset: new THREE.Vector3(1.5, 7.5, -4.5) },
    // Low over the DDR wires between the CPU and the RAM stick.
    ddrBus: { target: new THREE.Vector3(3.8, 0.05, -3), offset: new THREE.Vector3(-2.3, 7.3, 6) },
    gpu: { target: new THREE.Vector3(-7.5, 2.0, CARD_Z), offset: new THREE.Vector3(2, 4, 11) },
    // Close enough that the GPU chip's lid fades and its die fills the view.
    gpuDie: { target: new THREE.Vector3(-7.5, 2.5, CARD_Z + 0.2), offset: new THREE.Vector3(0, 0.15, 2.15) },
    vram: { target: new THREE.Vector3(-10, 2.4, CARD_Z), offset: new THREE.Vector3(1, 2, 7) },
    chipset: { target: new THREE.Vector3(9.5, 0, 7.5), offset: new THREE.Vector3(0, 9, 8) },
    // Close enough that the chipset's lid fades to show its blocks.
    chipsetDie: { target: new THREE.Vector3(9, 0.03, 7.05), offset: new THREE.Vector3(0, 3.4, 1.6) },
    bios: { target: new THREE.Vector3(11.8, 0, 8.6), offset: new THREE.Vector3(0, 5, 5) },
    // Close enough that the BIOS chip's lid fades to show its SPI register and flash cells.
    biosChip: { target: new THREE.Vector3(12.8, 0.05, 9.65), offset: new THREE.Vector3(0, 2.25, 1.35) },
    ssd: { target: new THREE.Vector3(5.5, 0, 9), offset: new THREE.Vector3(0, 7, 7) },
    nand: { target: new THREE.Vector3(2.0, 0.4, 9.75), offset: new THREE.Vector3(0, 1.45, 1.05) },
    // Close enough that the SSD controller's lid fades to show its flash translation layer.
    ssdCtrl: { target: new THREE.Vector3(5.75, 0.35, 9.85), offset: new THREE.Vector3(0, 2.9, 1.5) },
    // Face to face with RAM chip 0, close enough that its lid fades to show the capacitors.
    dram: ramFocus(0),
    keyboard: { target: new THREE.Vector3(0.5, 0, 16.4), offset: new THREE.Vector3(0, 22, 18) },
    // Close enough that the keycaps fade to show the key matrix (the main block of keys).
    kbdInside: { target: new THREE.Vector3(0.5, -0.2, 15.6), offset: new THREE.Vector3(0, 21.5, 7.5) },
    monitor: { target: new THREE.Vector3(1.5, 8.0, -18), offset: new THREE.Vector3(0, 2, 27) },
  };

  for (let i = 1; i < 9; i++) focus[`dram${i}`] = ramFocus(i);

  // The corners of the space a part takes up, for shots that hold several parts (see framing.js).
  const spaces = new Map();
  function partCorners(id) {
    if (!spaces.has(id)) {
      const space = new THREE.Box3();
      for (const m of pickables) {
        const p = m.userData.pick;
        if (m.userData.apart) continue;
        m.updateWorldMatrix(true, false); // this can run before anything has been drawn
        if (p && (p.id === id || (id === 'powerSwitch' && p.kind === 'power') || (id === 'plug' && p.kind === 'plug'))) space.expandByObject(m);
      }
      if (id === 'vrmPhase') space.expandByPoint(new THREE.Vector3(-9.4, 0, -1.3)).expandByPoint(new THREE.Vector3(-4.6, 1, 0.3)); // the phase itself, above its panel
      spaces.set(id, corners(space.min.toArray(), space.max.toArray()));
    }
    return spaces.get(id);
  }

  const lineSet = new Set(traces.map((t) => t.line));
  return { pickables, traces, chips, keyboard, update, drawScreen, pressVisual, focus, partCorners, setReveal, setGpuReveal, dieGroup: die.group, gpuDieGroup: gpuDie.group, aluCenter, gpuCenter, pressPower: powerParts.press, setMonitor, nandCenter, setNandReveal: ssdCells.setReveal, nandGroup: ssdCells.group, dramCenter, ramInside, vrmInside: powerParts.vrmInside, psuInside: powerParts.psuInside, biosCenter, setBiosReveal, biosGroup: biosCells.group, chipsetCenter, setChipsetReveal, chipsetGroup: chipsetDie.group, keyboardCenter: KB.clone(), ssdCtrlChip: ssdCtrl, cosmicRay };
}
