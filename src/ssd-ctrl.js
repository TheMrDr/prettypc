// Inside the SSD's controller chip: its flash translation layer at work (see ftl.js). Revealed
// (the lid fades) when the camera gets close. Drawn as one canvas, redrawn only on changes:
//   the flash     every erase block (column) and page (row), labeled with the logical block it
//                 holds and colored by the file the file system put there, gray when stale,
//                 dark when erased; each erase block's erase count underneath
//   the map       each logical block, in order, and the physical page it lives in
// The SSD itself knows only block numbers; the colors and names come from the factory's layout,
// to make the picture readable.
//   status        what the controller is doing this tick: a read through the map, writing to a
//                 fresh page, copying a valid page out, or erasing a block

import * as THREE from 'three';
import { BLOCKS, PAGES_PER_BLOCK, LBAS } from './ftl.js';

const W = 2.3; // scene units
const H = 1.95;
const PX = 2048;
const FILE_COLORS = ['#00e5ff', '#7dff4d', '#ffb36b', '#ff6b6b', '#ff5ad2'];
const DIR_COLOR = '#c9a8e8';

export function buildSsdCtrl({ scene, pickables, chip, center, files }) {
  const group = new THREE.Group();
  group.position.copy(center);
  group.visible = false;
  scene.add(group);
  const canvas = document.createElement('canvas');
  canvas.width = PX;
  canvas.height = Math.round((PX * H) / W);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  const plate = new THREE.Mesh(new THREE.PlaneGeometry(W, H), new THREE.MeshBasicMaterial({ map: tex, transparent: true }));
  plate.rotation.x = -Math.PI / 2;
  group.add(plate);
  plate.userData.pick = {
    kind: 'chip',
    id: 'ssdCtrlDie',
    info: {
      title: 'Inside the SSD controller',
      text: 'The SSD offers the computer numbered blocks and knows nothing about files. Flash cannot be overwritten in place, so the controller never tries: it writes every new version of a block to a fresh page, keeps a map of where each block really lives, and lets old copies go stale. When fresh pages run low it collects garbage (copies valid pages out of an erase block and erases it), and it spreads the erases over all blocks so none wears out early (wear leveling). 12 of its 64 pages are spare and never offered to the computer.',
    },
  };
  pickables.push(plate);

  let lastKey = '';
  let lastOp = null;
  // Which file the file system put a logical block in (for colors and names only).
  const fileOf = (lba) => {
    if (lba < 3) return { name: 'dir', color: DIR_COLOR };
    const i = files.findIndex((f) => lba >= f.lba && lba < f.lba + Math.max(f.capacity || 0, Math.ceil(f.bytes.length / 32)));
    return i >= 0 ? { name: files[i].name, color: FILE_COLORS[i] } : { name: 'free', color: '#8fa6c4' };
  };

  function setReveal(r) {
    chip.material.transparent = true;
    chip.material.opacity = 1 - r;
    chip.visible = r < 0.97;
    group.visible = r > 0.02;
  }

  // ftl: the Ftl. ev: this tick's SSD event ({ op, ... }) or null. powered: the PC is on.
  function update({ ftl, ev, powered }) {
    if (!group.visible) return;
    if (ev) lastOp = ev;
    const hot = new Set();
    if (lastOp) {
      if (lastOp.op === 'copy') hot.add(lastOp.from).add(lastOp.to);
      else if (lastOp.op === 'erase') for (let i = 0; i < PAGES_PER_BLOCK; i++) hot.add(lastOp.block * PAGES_PER_BLOCK + i);
      else hot.add(lastOp.ppage);
    }
    const key = JSON.stringify([ftl.state, ftl.erases, ftl.map, lastOp, powered]);
    if (key === lastKey) return;
    lastKey = key;

    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#0a0d16';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = '#3a4a70';
    ctx.lineWidth = 8;
    ctx.strokeRect(6, 6, canvas.width - 12, canvas.height - 12);
    const text = (s, x, y, size, col, align = 'left') => {
      ctx.font = `bold ${size}px Consolas, "Courier New", monospace`;
      ctx.fillStyle = col;
      ctx.textAlign = align;
      ctx.textBaseline = 'middle';
      ctx.fillText(s, x, y, canvas.width - 80);
    };
    text('SSD CONTROLLER · FLASH TRANSLATION LAYER', PX / 2, 70, 64, '#c8d8ff', 'center');

    // The flash: blocks as columns, pages as rows.
    const gx = 120;
    const gy = 170;
    const cw = (PX - 240) / BLOCKS;
    const ch = 110;
    text(`THE FLASH: ${BLOCKS} ERASE BLOCKS x ${PAGES_PER_BLOCK} PAGES · each page shows the logical block it holds`, gx, gy - 40, 40, '#8fa6c4');
    for (let b = 0; b < BLOCKS; b++) {
      for (let i = 0; i < PAGES_PER_BLOCK; i++) {
        const p = b * PAGES_PER_BLOCK + i;
        const x = gx + b * cw + 6;
        const y = gy + i * ch + 6;
        const st = ftl.state[p];
        const o = ftl.owner[p];
        ctx.fillStyle = st === 'free' ? '#121826' : st === 'stale' ? '#3a3e48' : st === 'pending' ? '#ffffff55' : fileOf(o).color + 'cc';
        ctx.fillRect(x, y, cw - 12, ch - 12);
        if (hot.has(p)) {
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 8;
          ctx.strokeRect(x, y, cw - 12, ch - 12);
        }
        if (o >= 0 && st !== 'free') text(`${o}`, x + (cw - 12) / 2, y + (ch - 12) / 2, 40, st === 'stale' ? '#8a8f99' : '#0a0d16', 'center');
      }
      text(`b${b}`, gx + b * cw + cw / 2, gy + PAGES_PER_BLOCK * ch + 28, 32, '#8fa6c4', 'center');
      text(`${ftl.erases[b]}x`, gx + b * cw + cw / 2, gy + PAGES_PER_BLOCK * ch + 68, 32, '#ffb36b', 'center');
    }
    text('erases', gx - 20, gy + PAGES_PER_BLOCK * ch + 68, 28, '#ffb36b', 'right');

    // The map: logical block -> physical page (erase block.page), in rows of 12.
    let y = gy + PAGES_PER_BLOCK * ch + 150;
    text(`THE MAP: logical block -> where it really lives (erase block.page), ${LBAS} blocks`, gx, y, 40, '#8fa6c4');
    for (let row = 0; row < Math.ceil(LBAS / 13); row++) {
      y += 58;
      for (let k = 0; k < 13; k++) {
        const lba = row * 13 + k;
        if (lba >= LBAS) break;
        const p = ftl.map[lba];
        const where = p < 0 ? '--' : `${Math.floor(p / PAGES_PER_BLOCK)}.${p % PAGES_PER_BLOCK}`;
        text(`${String(lba).padStart(2)}:${where.padEnd(5)}`, gx + k * 140, y, 30, p < 0 ? '#4a5670' : fileOf(lba).color);
      }
    }

    // Status.
    y += 90;
    const where = (p) => `erase block ${Math.floor(p / PAGES_PER_BLOCK)}, page ${p % PAGES_PER_BLOCK}`;
    let status;
    if (!powered) status = 'Power off. The flash keeps everything; the map lives in flash too.';
    else if (!lastOp) status = `Idle. ${ftl.freeAvailable()} fresh pages, ${ftl.count('stale')} stale, one block kept in reserve.`;
    else if (lastOp.op === 'read') status = lastOp.ppage < 0 ? `READ block ${lastOp.lba}: never written, so it reads as zeros` : `READ block ${lastOp.lba} (${fileOf(lastOp.lba).name}): the map says ${where(lastOp.ppage)}`;
    else if (lastOp.op === 'program') status = `WRITE block ${lastOp.lba} (${fileOf(lastOp.lba).name}) to a fresh page: ${where(lastOp.ppage)}`;
    else if (lastOp.op === 'copy') status = `GARBAGE COLLECTION: copying valid block ${lastOp.owner} out of ${where(lastOp.from)}`;
    else status = `GARBAGE COLLECTION: erasing erase block ${lastOp.block} (${Math.round(lastOp.progress * 100)}%)`;
    text(status, gx, y, 42, '#ffffff');
    tex.needsUpdate = true;
  }

  return { group, setReveal, update };
}
