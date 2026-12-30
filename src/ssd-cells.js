// Inside the SSD's NAND flash chip: a page of memory cells, each a tiny tank of trapped
// electrons. Revealed (the chip's lid fades) when the camera gets close.
//
// A flash cell is a transistor with an extra "floating gate" wrapped in insulation. Programming
// pushes electrons onto it through the insulation, where they stay trapped for years with no
// power. Reading checks whether the trapped charge stops the transistor from turning on.
// In NAND flash an empty (erased) cell reads as 1, and a charged (programmed) cell reads as 0.
// Each row here is one byte; the row being read right now glows.

import * as THREE from 'three';

const COLS = 8; // bits per byte
const ROWS = 8; // bytes shown (one small page)
const PITCH = 0.13;
const TANK_H = 0.12;

export function buildSsdCells({ scene, pickables, chip, center }) {
  const group = new THREE.Group();
  group.position.copy(center);
  group.visible = false;
  scene.add(group);

  const plate = new THREE.Mesh(new THREE.BoxGeometry(COLS * PITCH + 0.12, 0.02, ROWS * PITCH + 0.12), new THREE.MeshBasicMaterial({ color: 0x070a14 }));
  group.add(plate);
  plate.userData.pick = {
    kind: 'chip',
    id: 'nand',
    info: {
      title: 'NAND flash cells',
      text: 'Each cell stores one bit as electrons trapped on a floating gate, sealed in insulation so the charge stays for years without power. Charged cells (tall) read as 0, empty cells as 1. Each row is one byte of the app on the SSD; the glowing row is the byte being read right now. A real SSD has hundreds of billions of these, often storing 3 or 4 bits per cell as different charge levels.',
    },
  };
  pickables.push(plate);

  const count = COLS * ROWS;
  const tanks = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.042, 0.042, 1, 14), new THREE.MeshBasicMaterial({ color: 0xffffff }), count);
  group.add(tanks);
  const shells = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(0.05, 0.05, TANK_H, 14, 1, true),
    new THREE.MeshBasicMaterial({ color: 0x3a5a7a, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }),
    count,
  );
  group.add(shells);
  const mtx = new THREE.Matrix4();
  const pos = (r, c) => new THREE.Vector3((c - (COLS - 1) / 2) * PITCH, 0, (r - (ROWS - 1) / 2) * PITCH);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const p = pos(r, c);
      mtx.makeTranslation(p.x, 0.01 + TANK_H / 2, p.z);
      shells.setMatrixAt(r * COLS + c, mtx);
    }
  }

  // A caption floating behind the cells.
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 160;
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const caption = new THREE.Mesh(new THREE.PlaneGeometry(1.3, 0.2), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
  caption.rotation.x = -Math.PI / 2;
  caption.position.set(0, 0.02, -(ROWS * PITCH) / 2 - 0.16);
  group.add(caption);
  let lastCaption = '';

  const color = new THREE.Color();
  const charged = new THREE.Color(0x00e5ff);

  function setReveal(r) {
    chip.material.transparent = true;
    chip.material.opacity = 1 - r;
    chip.visible = r < 0.97;
    group.visible = r > 0.02;
  }

  // bytes: the file on the SSD. at: index of the byte being read or programmed (or -1).
  // name: file name. op: 'read', 'program', 'erase', or null. drain: erase progress, 0..1.
  function update({ bytes, at, name, op = null, drain = 0 }) {
    if (!group.visible) return;
    const pageStart = Math.max(0, at) - (Math.max(0, at) % ROWS);
    for (let r = 0; r < ROWS; r++) {
      const i = pageStart + r;
      const value = i < bytes.length ? bytes[i] : 0xff; // past the end: erased, all 1s
      const hot = i === at;
      for (let c = 0; c < COLS; c++) {
        const bit = (value >> (7 - c)) & 1;
        // 0 = charged (electrons trapped), 1 = empty. While erasing, the charge drains away.
        const h = bit ? 0.012 : Math.max(0.012, TANK_H * (1 - drain));
        const p = pos(r, c);
        mtx.makeScale(1, h, 1);
        mtx.setPosition(p.x, 0.01 + h / 2, p.z);
        tanks.setMatrixAt(r * COLS + c, mtx);
        color.copy(charged).multiplyScalar(bit ? 0.12 : hot ? 1.6 : 0.55);
        tanks.setColorAt(r * COLS + c, color);
      }
    }
    tanks.instanceMatrix.needsUpdate = true;
    tanks.instanceColor.needsUpdate = true;

    const byteHex = at >= 0 && at < bytes.length ? `$${bytes[at].toString(16).toUpperCase().padStart(2, '0')}` : '';
    let text;
    if (op === 'erase') text = `${name}: ERASING the block · draining every cell (${Math.round(drain * 100)}%)`;
    else if (op === 'program' && at >= 0) text = `${name}: PROGRAMMING byte ${at} = ${byteHex} · charging its 0 bits`;
    else if (at >= 0) text = `${name}: bytes ${pageStart}-${pageStart + ROWS - 1} · reading byte ${at} = ${byteHex}`;
    else text = `${name}: bytes 0-${ROWS - 1} · tall = charged = 0`;
    if (text !== lastCaption) {
      lastCaption = text;
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#9fe9ff';
      ctx.font = 'bold 56px Consolas, "Courier New", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, canvas.width / 2, canvas.height / 2, canvas.width - 20);
      tex.needsUpdate = true;
    }
  }

  return { group, setReveal, update };
}
