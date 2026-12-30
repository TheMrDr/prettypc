// The ECC check, worked out on a panel under the ninth RAM chip. The chip itself only stores bits,
// exactly like its neighbors; this arithmetic happens in the CPU's memory controller (see ecc.js).
//
// The panel shows the last byte read from RAM: its 13 bits in Hamming order, which positions each
// check covers, whether each check came out even, and what the pattern of failures points at. A
// fault stays up for a few seconds, even when the clock is too fast to follow.

import * as THREE from 'three';
import { COLUMNS, workCheck } from './ecc.js';

const W = 2048;
const H = 900;
const CELL = 118; // one of the 13 columns
const X0 = 405; // left edge of the first column
const HOLD_MS = 8000; // how long a fault stays on the panel
const FAST_MS = 250; // redraw at most this often when reads fly by

const DATA = '#ff9a2e';
const CHECK = '#ffe14d';
const GOOD = '#7dff9e';
const BAD = '#ff5a7a';
const DIM = '#7a8a96';

const hex = (v, n) => '$' + v.toString(16).toUpperCase().padStart(n, '0');

export function buildEccPanel({ scene, position, width }) {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, (width * H) / W), new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false }));
  mesh.position.copy(position);
  mesh.rotation.y = -Math.PI / 2;
  mesh.visible = false;
  mesh.renderOrder = 2;
  scene.add(mesh);

  const ctx = canvas.getContext('2d');
  const text = (s, x, y, size, color, align = 'left') => {
    ctx.font = `bold ${size}px Consolas, "Courier New", monospace`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(s, x, y);
  };

  function clear() {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(6, 10, 14, 0.94)';
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(255, 225, 77, 0.55)';
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, W - 4, H - 4);
    ctx.textBaseline = 'middle';
    text('THE CHECK, DONE INSIDE THE CPU\'S MEMORY CONTROLLER', 36, 52, 46, CHECK);
  }

  function drawMessage(lines) {
    clear();
    lines.forEach((l, i) => text(l, 36, 190 + i * 74, 50, i ? '#a9b8c4' : '#e8eef2'));
    tex.needsUpdate = true;
  }

  function drawCheck(c) {
    clear();
    const { bits, covers, failed, syndrome } = workCheck(c.was, c.check);
    const r = c.result;
    const single = r.status === 'corrected';
    const double = r.status === 'uncorrectable';
    // The column a single error points at: the syndrome's position, or the parity bit itself.
    const badCol = single ? (syndrome ? syndrome - 1 : 12) : -1;
    text(`last read: ${hex(0x8000 + c.offset, 4)}`, W - 36, 52, 46, '#e8eef2', 'right');

    text('position', X0 - 24, 122, 34, DIM, 'right');
    text('from', X0 - 24, 166, 34, DIM, 'right');
    COLUMNS.forEach((col, i) => {
      const x = X0 + i * CELL + CELL / 2;
      const color = col.bit < 8 ? DATA : CHECK;
      text(col.pos <= 12 ? String(col.pos) : 'all', x, 122, 34, DIM, 'center');
      text(col.name, x, 166, 38, color, 'center');
      ctx.fillStyle = i === badCol ? BAD : bits[i] ? color : 'rgba(255, 255, 255, 0.07)';
      ctx.fillRect(x - 44, 194, 88, 88);
      text(String(bits[i]), x, 240, 62, i === badCol || bits[i] ? '#0a0d10' : '#93a3af', 'center');
    });
    text('bits read', X0 - 24, 240, 40, '#e8eef2', 'right');

    covers.forEach((row, k) => {
      const y = 340 + k * 74;
      const fail = failed[k];
      const color = fail ? BAD : GOOD;
      text(k < 4 ? `check ${1 << k}` : 'whole word', X0 - 24, y, 40, fail ? BAD : '#a9b8c4', 'right');
      row.forEach((on, i) => {
        if (!on) return;
        const x = X0 + i * CELL + CELL / 2;
        ctx.beginPath();
        ctx.arc(x, y, bits[i] ? 20 : 11, 0, Math.PI * 2);
        ctx.fillStyle = bits[i] ? color : 'rgba(150, 170, 185, 0.45)';
        ctx.fill();
      });
      text(fail ? 'odd' : 'even', W - 24, y, 34, color, 'right');
    });

    // The verdict.
    const col = badCol >= 0 ? COLUMNS[badCol] : null;
    let a;
    let b;
    if (double) {
      a = 'Checks failed, but the whole word is even: TWO bits flipped.';
      b = 'They no longer point at one position, so it cannot be fixed. The CPU stops.';
    } else if (single) {
      const where = col.bit < 8 ? `data bit ${col.bit}, in RAM chip ${col.bit}` : `check bit ${col.name}, in the ECC chip`;
      const sum = [0, 1, 2, 3].filter((k) => failed[k]).map((k) => 1 << k);
      a = syndrome ? `Failed checks: ${sum.join(' + ')}${sum.length > 1 ? ` = ${syndrome}` : ''}. Position ${syndrome} is wrong: ${where}.` : `Only the whole-word check failed, so ${where}, is the wrong one.`;
      b = col.bit < 8 ? `Flip it back: ${hex(c.was, 2)} becomes ${hex(r.data, 2)}. The CPU never sees the bad byte.` : `The byte itself, ${hex(r.data, 2)}, was fine. Fresh check bits are written.`;
    } else {
      a = 'Every check comes out even, so the byte is good.';
      b = `${hex(r.data, 2)} goes to the CPU. A failed check would point at the bad bit.`;
    }
    text(a, 36, 752, 48, single ? CHECK : double ? BAD : GOOD);
    text(b, 36, 826, 44, '#c8d4dc');
    tex.needsUpdate = true;
  }

  let key = '';
  let drawnAt = 0;
  let fault = null;
  let holdUntil = 0;

  return {
    mesh,
    setReveal(r) {
      mesh.material.opacity = r;
      mesh.visible = r > 0.02;
    },
    update({ dram, powered, slow }) {
      if (!mesh.visible) return;
      const now = performance.now();
      if (dram.lastFault !== fault) {
        fault = dram.lastFault;
        holdUntil = fault ? now + HOLD_MS : 0;
      }
      const c = fault && now < holdUntil ? fault : dram.lastCheck;
      const next = !powered ? 'off' : !dram.ecc ? 'ecc off' : !c ? 'waiting' : `${c.n}`;
      if (next === key) return;
      if (!slow && c && c !== fault && now - drawnAt < FAST_MS) return;
      key = next;
      drawnAt = now;
      if (!powered) drawMessage(['The computer is off.']);
      else if (!dram.ecc) {
        drawMessage([
          'ECC is off, so nothing is being checked.',
          'The ninth chip has power, but no check bits are written to it.',
          'Turn on "RAM ECC" (Alt+E), then fire a cosmic ray (Alt+Z).',
          'The next read of that byte will find the bad bit and fix it here.',
        ]);
      } else if (!c) drawMessage(['Waiting for the next read from RAM...']);
      else drawCheck(c);
    },
  };
}
