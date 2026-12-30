// Inside the RAM chips: 4 banks of 8 x 32 DRAM cells each, every cell a capacitor drawn as a
// little tank whose level is its charge. A chip's lid fades when the camera gets close to it.
//
// What to watch:
// - Tanks slowly drain as the capacitors leak. A refresh tops up one row in every bank at once.
// - ACTIVATE is destructive: the row's tanks dump into its bank's sense amps (the strip under
//   each bank, its "row buffer"), which decide 1 or 0 and fill the row back up. The row then
//   stays in the sense amps until a PRECHARGE closes it, so each bank can hold an open row.
// - READ and WRITE light a column's bit line; the data follows on the next tick.
// - The row decoder on the left lights the row being opened; a refresh lights it in white.
// - Turn refresh off and the tanks run down. Once one drops below half (it turns red), the next
//   time its row opens the sense amp reads a 0 and the bit is gone.
//
// Chips 0-7 hold one bit of every byte each. They get the same commands and open the same rows at
// the same time; only their data wire (and their cells' leak rates) differ. The ninth chip, for
// ECC, is no smarter: same commands, same rows. It just stores what the memory controller sends it,
// and here that is 5 check bits per byte, so each of its columns is 5 slim tanks. (Real ECC memory
// protects 64 bits with 8, so there the ninth chip is the same part as the others.) The checking is
// done in the memory controller, and drawn on a panel under the chip (ecc-view.js).
//
// A cell a cosmic ray has flipped is ringed until something rewrites the byte.

import * as THREE from 'three';
import { DRAM_ROWS, DRAM_COLS, SENSE_LEVEL, BANKS, ROWS_PER_BANK, bankOf } from './dram.js';
import { eccEncode, CHECK_BITS } from './ecc.js';
import { buildEccPanel } from './ecc-view.js';

const P = 0.0235; // cell pitch
const AX0 = -0.42; // left edge of the cell grid
const AY0 = 0.43; // top edge of the cell grid
const TANK_W = 0.0148;
const TANK_H = 0.018;
const AMP_GAP = 0.05; // room under each bank for its sense amps
const BANK_H = ROWS_PER_BANK * P + AMP_GAP;
export const ECC_CHIP = 8; // chips 0-7 hold data bits 0-7; this one holds the check bits
const MAX_MARKS = 24; // cosmic-ray hits ringed at once, per chip

const cellX = (c) => AX0 + (c + 0.5) * P;
const cellY = (r) => AY0 - ((r % ROWS_PER_BANK) + 0.5) * P - bankOf(r) * BANK_H;
const ampY = (b) => AY0 - b * BANK_H - ROWS_PER_BANK * P - 0.018;

function textPlane(w, h, px = 1024) {
  const canvas = document.createElement('canvas');
  canvas.width = px;
  canvas.height = Math.round((px * h) / w);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
  let last = '';
  // lines: [{ text, color, size }] drawn top to bottom.
  function draw(lines, align = 'center') {
    const key = JSON.stringify(lines);
    if (key === last) return;
    last = key;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    const step = canvas.height / lines.length;
    lines.forEach((l, i) => {
      ctx.fillStyle = l.color || '#ffc58f';
      ctx.font = `bold ${l.size || 40}px Consolas, "Courier New", monospace`;
      ctx.fillText(l.text, align === 'center' ? canvas.width / 2 : 8, step * (i + 0.5), canvas.width - 16);
    });
    tex.needsUpdate = true;
  }
  return { mesh, draw };
}

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// One chip. `which`: 0-7 (the bit it holds) or ECC_CHIP. `fade`: other things to fade with the lid.
function buildChipCells({ scene, pickables, chip, center, which, fade = [] }) {
  const ecc = which === ECC_CHIP;
  const wide = ecc ? CHECK_BITS : 1; // cells per column
  const SUB = P / wide;
  const tankW = ecc ? SUB * 0.72 : TANK_W;
  const subX = (c, s) => cellX(c) + (s - (wide - 1) / 2) * SUB;
  // The bits this chip keeps for one byte, and how full one of its cells is.
  const stored = (dram, ram, i) => (ecc ? (dram.ecc ? dram.check[i] : 0) : (ram[i] >> which) & 1);
  const chargeOf = (dram, r, c, s, now) => (ecc ? dram.checkCharge(r, c, s, now) : dram.charge(r, c, which, now));
  const name = ecc ? 'the ECC chip' : `RAM chip ${which}`;
  const group = new THREE.Group();
  group.position.copy(center);
  group.rotation.y = -Math.PI / 2; // local x = along the stick, local z = out of the chip
  group.visible = false;
  scene.add(group);

  const plate = new THREE.Mesh(new THREE.PlaneGeometry(1.18, 1.1), new THREE.MeshBasicMaterial({ color: 0x0b0704 }));
  plate.position.y = -0.03;
  group.add(plate);
  plate.userData.pick = {
    kind: 'chip',
    id: 'dram',
    info: {
      title: ecc ? 'DRAM cells (the ECC chip)' : `DRAM cells (RAM chip ${which})`,
      text: ecc ? 'The same kind of chip as its neighbors, doing the same job: it opens the same rows, leaks, and gets refreshed on the same commands. It has no idea that its bits are check bits. The memory controller in the CPU works them out, sends them here with every write, and checks them on every read. Each column holds the 5 check bits of one byte. Real ECC sticks use 8 check bits for every 64 data bits, so their ninth chip is identical to the other eight.' : 'Each bit is a tiny capacitor: charged is 1, empty is 0. The chip is split into 4 banks, each with its own sense amps, so each bank can keep a different row open. Capacitors leak, so the memory controller refreshes every row over and over. Opening a row is destructive: the charge dumps into the bank\'s sense amps, which decide each bit and refill the row. This chip holds bit ' + which + ' of every byte. The other chips do exactly the same thing at the same moment with their own bit. A real chip holds billions of these, in 16 or 32 banks.',
    },
    ram: which,
  };
  pickables.push(plate);

  const count = DRAM_ROWS * DRAM_COLS * wide;
  const cellAt = (r, c, s) => (r * DRAM_COLS + c) * wide + s;
  const quad = new THREE.PlaneGeometry(1, 1);
  const mtx = new THREE.Matrix4();
  const color = new THREE.Color();

  // Glass tank outlines, then the charge inside them.
  const shells = new THREE.InstancedMesh(quad, new THREE.MeshBasicMaterial({ color: 0x6a4a2c, transparent: true, opacity: 0.5, depthWrite: false }), count);
  const fills = new THREE.InstancedMesh(quad, new THREE.MeshBasicMaterial({ color: 0xffffff }), count);
  for (let r = 0; r < DRAM_ROWS; r++) {
    for (let c = 0; c < DRAM_COLS; c++) {
      for (let s = 0; s < wide; s++) {
        mtx.makeScale(ecc ? SUB * 0.94 : TANK_W + 0.004, TANK_H + 0.004, 1);
        mtx.setPosition(subX(c, s), cellY(r), 0.002);
        shells.setMatrixAt(cellAt(r, c, s), mtx);
      }
    }
  }
  group.add(shells, fills);

  // Rings around cells a cosmic ray has flipped.
  const ring = new THREE.InstancedMesh(new THREE.RingGeometry(0.62, 1, 20), new THREE.MeshBasicMaterial({ color: 0xc9b0ff, transparent: true, depthWrite: false }), MAX_MARKS);
  ring.count = 0;
  ring.frustumCulled = false;
  group.add(ring);

  // The open row's word line and the selected column's bit line, behind the tanks.
  const lineMat = (hex) => new THREE.MeshBasicMaterial({ color: hex, transparent: true, opacity: 0, depthWrite: false });
  const wordLine = new THREE.Mesh(quad, lineMat(0xffb15c));
  wordLine.scale.set(DRAM_COLS * P + 0.01, P * 0.92, 1);
  wordLine.position.set(AX0 + (DRAM_COLS * P) / 2, 0, 0.001);
  const bitLine = new THREE.Mesh(quad, lineMat(0x7fe3ff));
  bitLine.scale.set(P * 0.8, ROWS_PER_BANK * P + 0.03, 1);
  group.add(wordLine, bitLine);

  // Row decoder LEDs down the left; each bank's sense amps (its row buffer) under it.
  const decoder = new THREE.InstancedMesh(quad, new THREE.MeshBasicMaterial({ color: 0xffffff }), DRAM_ROWS);
  for (let r = 0; r < DRAM_ROWS; r++) {
    mtx.makeScale(0.03, P * 0.7, 1);
    mtx.setPosition(AX0 - 0.03, cellY(r), 0.002);
    decoder.setMatrixAt(r, mtx);
  }
  const amps = new THREE.InstancedMesh(quad, new THREE.MeshBasicMaterial({ color: 0xffffff }), BANKS * DRAM_COLS * wide);
  for (let b = 0; b < BANKS; b++) {
    for (let c = 0; c < DRAM_COLS; c++) {
      for (let s = 0; s < wide; s++) {
        mtx.makeScale(SUB * 0.8, 0.02, 1);
        mtx.setPosition(subX(c, s), ampY(b), 0.002);
        amps.setMatrixAt((b * DRAM_COLS + c) * wide + s, mtx);
      }
    }
  }
  group.add(decoder, amps);

  const caption = textPlane(1.16, 0.085, 2048);
  caption.mesh.position.set(0, 0.48, 0.003);
  const rowLabel = textPlane(0.9, 0.05);
  rowLabel.mesh.rotation.z = Math.PI / 2;
  rowLabel.mesh.position.set(AX0 - 0.085, AY0 - (BANKS * BANK_H) / 2, 0.003);
  rowLabel.draw([{ text: 'ROW DECODER', color: '#ffb15c', size: 44 }]);
  group.add(caption.mesh, rowLabel.mesh);
  // A label beside each bank: its number and which row its sense amps hold.
  const bankLabels = [];
  for (let b = 0; b < BANKS; b++) {
    const l = textPlane(0.2, 0.12, 512);
    l.mesh.position.set(AX0 + DRAM_COLS * P + 0.12, AY0 - b * BANK_H - (ROWS_PER_BANK * P) / 2 - 0.01, 0.003);
    group.add(l.mesh);
    bankLabels.push(l);
  }

  const full = new THREE.Color(ecc ? 0xffd92e : 0xff9a2e);
  const leaking = new THREE.Color(0xff2a55);
  const ampOn = new THREE.Color(0xffd08a);
  const dark = new THREE.Color(0x1a120a);
  const refreshC = new THREE.Color(0xffffff);

  function setReveal(r) {
    chip.material.transparent = true;
    chip.material.opacity = 1 - r;
    chip.visible = r < 0.97;
    for (const m of fade) m.visible = r < 0.5;
    group.visible = r > 0.02;
  }

  // Charge of a row that is being opened this tick, through the tick: it dumps into the sense
  // amps, sits there while they decide, and is written back full.
  const dumpLevel = (p) => (p < 0.15 ? 1 : p < 0.35 ? 1 - ((p - 0.15) / 0.2) * 0.6 : p < 0.6 ? 0.4 : 0.4 + ((p - 0.6) / 0.4) * 0.6);

  let glow = { rows: [], col: -1, bank: -1, white: false, v: 0 };

  // dram: the Dram model. ram: RAM bytes. now: cycles, fractional. touch: what the memory
  // controller did on the bus this tick (memctl.js), or null. phase: 0..1 inside the tick.
  // k: 0 slow motion .. 1 a blur.
  function update({ dram, ram, now, touch, phase, k, powered, dt }) {
    if (!group.visible) return;
    const slow = k < 0.5;
    const live = touch && slow ? touch : null;
    const p = live ? phase : 1;
    const cmd = live ? live.cmd : null;
    const beats = live ? live.beats : null;
    if (touch) {
      const rows = touch.cmd === 'REF' ? touch.rows : touch.cmd === 'ACT' ? [touch.row] : [];
      const col = touch.cmd === 'RD' || touch.cmd === 'WR' ? touch.col : touch.beats ? touch.beats.col : -1;
      const bank = col >= 0 ? (touch.cmd === 'RD' || touch.cmd === 'WR' ? touch.bank : touch.beats.bank) : -1;
      glow = { rows, col, bank, white: touch.cmd === 'REF', v: 1 };
    } else glow.v *= Math.exp(-dt / (k > 0.5 ? 0.25 : 0.8));
    const opening = cmd === 'ACT' ? [live.row] : cmd === 'REF' ? live.rows : [];
    // A written cell keeps its old bit until the data arrives on DQ.
    const writing = beats && beats.dir === 'write' && beats.index === 0 && beats.bytes[0] !== null ? beats : null;
    const oldBits = writing && p < 0.3 ? (ecc ? (dram.ecc ? eccEncode(writing.old) : 0) : (writing.old >> which) & 1) : -1;
    for (let r = 0; r < DRAM_ROWS; r++) {
      const dumping = opening.includes(r);
      for (let c = 0; c < DRAM_COLS; c++) {
        for (let s = 0; s < wide; s++) {
          let q = powered ? chargeOf(dram, r, c, s, now) : 0;
          if (writing && writing.row === r && writing.col === c && oldBits >= 0) q = (oldBits >> s) & 1;
          if (dumping && q > 0) q = dumpLevel(p);
          const h = Math.max(0.0015, TANK_H * q);
          mtx.makeScale(tankW, h, 1);
          mtx.setPosition(subX(c, s), cellY(r) - TANK_H / 2 + h / 2, 0.003);
          fills.setMatrixAt(cellAt(r, c, s), mtx);
          if (q === 0) color.copy(dark);
          else if (q < SENSE_LEVEL && !dumping) color.copy(leaking).multiplyScalar(0.9);
          else color.copy(full).multiplyScalar((0.45 + 0.75 * q) * (ecc ? 0.55 : 1)); // slim tanks sit close together: dimmer, or they glare
          if (glow.rows.includes(r) && glow.v > 0.05 && q > 0) color.lerp(refreshC, 0.35 * glow.v);
          fills.setColorAt(cellAt(r, c, s), color);
        }
      }
    }
    fills.instanceMatrix.needsUpdate = true;
    fills.instanceColor.needsUpdate = true;

    // Ring the cells cosmic rays have flipped, pulsing so they are easy to spot.
    let marks = 0;
    if (powered) {
      const size = 0.021 + 0.005 * Math.sin(performance.now() / 160);
      for (const [offset, mask] of dram.hits) {
        for (let s = 0; s < wide && marks < MAX_MARKS; s++) {
          if (!((mask >> (ecc ? 8 + s : which)) & 1)) continue;
          const r = Math.floor(offset / DRAM_COLS);
          mtx.makeScale(size, size, 1);
          mtx.setPosition(subX(offset % DRAM_COLS, s), cellY(r), 0.005);
          ring.setMatrixAt(marks++, mtx);
        }
      }
    }
    ring.count = marks;
    ring.instanceMatrix.needsUpdate = true;

    // Word line (the row being opened) and bit line (the column being read or written).
    const lit = glow.v;
    const wordRow = glow.rows.length ? glow.rows[0] : -1;
    wordLine.material.opacity = wordRow >= 0 && (!live || opening.length) ? 0.55 * lit : 0;
    wordLine.position.y = cellY(Math.max(0, wordRow));
    wordLine.material.color.set(glow.white ? 0xffffff : 0xffb15c);
    bitLine.material.opacity = glow.col >= 0 ? 0.4 * lit : 0;
    bitLine.position.set(cellX(Math.max(0, glow.col)), AY0 - Math.max(0, glow.bank) * BANK_H - (ROWS_PER_BANK * P) / 2 - 0.012, 0.001);
    for (let r = 0; r < DRAM_ROWS; r++) {
      if (glow.rows.includes(r) && lit > 0.05) color.copy(glow.white ? refreshC : ampOn).multiplyScalar(0.4 + 1.2 * lit);
      else if (r % ROWS_PER_BANK === dram.refreshRow) color.set(0x5a5a5a); // the rows the refresh counter will pick next
      else color.copy(dark).multiplyScalar(2);
      decoder.setColorAt(r, color);
    }
    decoder.instanceColor.needsUpdate = true;

    // Each bank's sense amps hold its open row. In slow motion: they latch a row part way through
    // ACTIVATE (or a refresh, which then closes it again), and empty part way through PRECHARGE.
    for (let b = 0; b < BANKS; b++) {
      let open = powered ? dram.openRows[b] : -1;
      if (live) {
        if (cmd === 'ACT' && live.bank === b && p < 0.35) open = -1;
        if (cmd === 'PRE' && live.bank === b && p < 0.5) open = live.prev;
        if (cmd === 'PREA' && p < 0.5) open = live.prevRows[b];
        if (cmd === 'REF') open = p >= 0.3 && p < 0.7 ? live.rows[b] : -1;
      }
      for (let c = 0; c < DRAM_COLS; c++) {
        let bits = open >= 0 ? stored(dram, ram, open * DRAM_COLS + c) : 0;
        if (writing && writing.row === open && writing.col === c && oldBits >= 0) bits = oldBits;
        for (let s = 0; s < wide; s++) {
          const bit = (bits >> s) & 1;
          if (open < 0) color.copy(dark);
          else color.copy(bit ? ampOn : dark).multiplyScalar(bit ? (c === glow.col && b === glow.bank && lit > 0.05 ? 1.6 : 0.9) : 2.2);
          amps.setColorAt((b * DRAM_COLS + c) * wide + s, color);
        }
      }
      bankLabels[b].draw([
        { text: `BANK ${b}`, color: '#ffb15c', size: 92 },
        { text: open >= 0 ? `row ${open} open` : 'closed', color: open >= 0 ? '#ffd9b0' : '#8a7560', size: 74 },
        { text: '↓ sense amps', color: '#8a7560', size: 60 },
      ]);
    }
    amps.instanceColor.needsUpdate = true;

    // Caption: what is happening in the chip this tick.
    let what;
    const t = touch;
    if (!powered) what = 'Power is off: every capacitor has drained';
    else if (ecc && !dram.ecc) what = 'ECC is off: this chip gets no data, so its capacitors stay empty';
    else if (!t) what = dram.refreshOn ? 'Idle. Tanks leak slowly; refresh tops them up, a row in every bank at a time' : 'REFRESH IS OFF: every tank keeps leaking';
    else if (t.cmd === 'ACT') what = `ACTIVATE row ${t.row}: its cells dump into bank ${t.bank}'s sense amps, which write them back full`;
    else if (t.cmd === 'RD') what = `READ column ${t.col} of bank ${t.bank}'s open row${t.hit ? ' (a row hit)' : ''}: the data follows next tick`;
    else if (t.cmd === 'WR') what = `WRITE column ${t.col} of bank ${t.bank}'s open row${t.hit ? ' (a row hit)' : ''}: the data follows next tick`;
    else if (t.cmd === 'PRE') what = `PRECHARGE bank ${t.bank}: row ${t.prev} is closed`;
    else if (t.cmd === 'PREA') what = 'PRECHARGE ALL: every bank closes its row, to refresh';
    else if (t.cmd === 'REF') what = `REFRESH rows ${t.rows.join(', ')}: each read into its bank's sense amps and written back full`;
    else if (t.beats && t.beats.dir === 'read') what = ecc ? 'Data out on CB0-CB4: the check bits, for the memory controller to compare' : `Data out on DQ${which}, two bytes this tick: this chip sends bit ${which} of each`;
    else if (t.beats && t.beats.bytes[0] !== null) what = ecc ? `Data in on CB0-CB4: the new byte's 5 check bits go in column ${t.beats.col}` : `Data in on DQ${which}: this chip stores bit ${which} of the new byte in column ${t.beats.col}`;
    else what = 'The rest of the write burst is masked: nothing else changes';
    const lines = [
      { text: ecc ? 'THE ECC CHIP · 5 CHECK BITS FOR EVERY BYTE · 4 BANKS · 5120 CAPACITORS' : `RAM CHIP ${which} · BIT ${which} OF EVERY BYTE · 4 BANKS · 1024 CAPACITORS`, color: ecc ? '#ffe14d' : '#ffb15c', size: 40 },
      { text: what, color: t && t.cmd === 'REF' ? '#ffffff' : '#ffd9b0', size: 44 },
    ];
    if (marks) lines.push({ text: `Ringed: ${marks === 1 ? 'a cell' : `${marks} cells`} a cosmic ray flipped in ${name}`, color: '#c9b0ff', size: 40 });
    if (dram.lost) lines.push({ text: `${dram.lost} bits lost to leaking since power-on`, color: '#ff5a7a', size: 40 });
    caption.draw(lines);
  }

  return { group, setReveal, update };
}

// All nine chips on the stick, plus the ECC panel. `chips`: their meshes, the ECC chip last.
// `depth`: from a chip's middle to just in front of its face.
export function buildRamInside({ scene, pickables, chips, depth, eccLabel }) {
  const centers = chips.map((c) => c.position.clone().add(new THREE.Vector3(-depth, 0, 0)));
  const cells = chips.map((chip, which) => buildChipCells({ scene, pickables, chip, center: centers[which], which, fade: which === ECC_CHIP ? [eccLabel] : [] }));
  // Under the ECC chip, a little in front of the stick.
  const panel = buildEccPanel({ scene, position: centers[ECC_CHIP].clone().add(new THREE.Vector3(-0.05, -0.98, 0)), width: 1.84 });

  return {
    centers,
    visible: () => cells.some((c) => c.group.visible) || panel.mesh.visible,

    // Fade the lids of the chips near the camera. Returns how far the nearest one has opened, 0..1.
    setCamera(pos) {
      let most = 0;
      cells.forEach((c, i) => {
        const d = pos.distanceTo(centers[i]);
        const r = i === ECC_CHIP ? 1 - smooth(3.0, 3.8, d) : 1 - smooth(2.3, 3.6, d);
        c.setReveal(r);
        if (i === ECC_CHIP) panel.setReveal(r);
        most = Math.max(most, r);
      });
      return most;
    },

    // How far the ECC chip and its panel have opened, 0..1.
    eccOpen: () => (panel.mesh.visible ? panel.mesh.material.opacity : 0),

    // Which chip the camera is looking inside, or -1 if it is not close to any.
    inView(pos, target) {
      let best = -1;
      let near = Infinity;
      centers.forEach((c, i) => {
        const d = target.distanceTo(c);
        if (d < near && pos.distanceTo(c) < 3.3) {
          near = d;
          best = i;
        }
      });
      return best;
    },

    update(state) {
      for (const c of cells) c.update(state);
      panel.update({ dram: state.dram, powered: state.powered, slow: state.k < 0.5 });
    },
  };
}
