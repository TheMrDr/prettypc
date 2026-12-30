// Inside the BIOS chip: a 4 KB NOR flash with an SPI interface. Revealed (the chip's lid fades)
// when the camera gets close.
//
// Top: the SPI shift register. Each read is 40 clocks: the command $03 (READ) and a 24-bit
// address shift in on MOSI, one bit per clock, most significant first, and then the 8 bits of
// the byte shift out on MISO. In slow motion the bits fill in as they cross the wires.
// Bottom: the flash cells around the byte being read, as charge tanks (tall = charged = 0, like
// the SSD's). NOR flash wires every cell so any single byte can be read directly, which is why
// firmware lives in NOR; the SSD's NAND trades that for density and reads whole pages.

import * as THREE from 'three';
import { spiBits, SPI_WINDOW } from './spi.js';

const W = 1.5; // plate size, scene units
const H = 1.5;
const BIT = 0.036; // SPI cell pitch
const ROWS = 8; // bytes of flash shown
const PITCH = 0.072; // flash cell pitch
const TANK_H = 0.05;

export function buildBiosCells({ scene, pickables, chip, center }) {
  const group = new THREE.Group();
  group.position.copy(center);
  group.visible = false;
  scene.add(group);

  const plate = new THREE.Mesh(new THREE.BoxGeometry(W, 0.02, H), new THREE.MeshBasicMaterial({ color: 0x0a0a06 }));
  group.add(plate);
  plate.userData.pick = {
    kind: 'chip',
    id: 'biosChip',
    info: {
      title: 'Inside the BIOS chip',
      text: 'NOR flash behind an SPI interface. Every byte the CPU fetches from the BIOS costs 40 clocks of SPI: the READ command ($03) and a 24-bit address go in one bit at a time, then the byte comes back one bit at a time. NOR flash can read any single byte directly, which is why firmware lives in it.',
    },
  };
  pickables.push(plate);

  // SPI cells: 32 going in (8 command + 24 address), 8 coming out.
  const spiX = (i) => -0.62 + i * BIT + (i >= 8 ? 0.03 : 0);
  const MOSI_Z = -0.38;
  const MISO_Z = -0.2;
  const cellGeo = new THREE.BoxGeometry(BIT * 0.8, 0.012, BIT * 0.9);
  const spi = new THREE.InstancedMesh(cellGeo, new THREE.MeshBasicMaterial({ color: 0xffffff }), 40);
  const mtx = new THREE.Matrix4();
  for (let i = 0; i < 32; i++) {
    mtx.makeTranslation(spiX(i), 0.02, MOSI_Z);
    spi.setMatrixAt(i, mtx);
  }
  for (let i = 0; i < 8; i++) {
    mtx.makeTranslation(spiX(i + 8), 0.02, MISO_Z);
    spi.setMatrixAt(32 + i, mtx);
  }
  group.add(spi);

  // Flash cells.
  const flashX = (c) => -0.13 + c * PITCH;
  const flashZ = (r) => 0.02 + r * PITCH;
  const count = ROWS * 8;
  const tanks = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.024, 0.024, 1, 12), new THREE.MeshBasicMaterial({ color: 0xffffff }), count);
  const shells = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(0.03, 0.03, TANK_H, 12, 1, true),
    new THREE.MeshBasicMaterial({ color: 0x6a5a2a, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }),
    count,
  );
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < 8; c++) {
      mtx.makeTranslation(flashX(c), 0.01 + TANK_H / 2, flashZ(r));
      shells.setMatrixAt(r * 8 + c, mtx);
    }
  }
  group.add(tanks, shells);

  // All the text, on one canvas lying over the plate.
  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = Math.round((2048 * H) / W);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  const text = new THREE.Mesh(new THREE.PlaneGeometry(W, H), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
  text.rotation.x = -Math.PI / 2;
  text.position.y = 0.012;
  group.add(text);
  const px = (x, z) => [((x + W / 2) / W) * canvas.width, ((z + H / 2) / H) * canvas.height];
  let lastKey = '';

  const color = new THREE.Color();
  const cmdC = new THREE.Color(0xffe14d);
  const addrC = new THREE.Color(0x00e5ff);
  const dataC = new THREE.Color(0xff8a1f);
  const off = new THREE.Color(0x1d1b12);
  const charged = new THREE.Color(0xffc84d);

  function setReveal(r) {
    chip.material.transparent = true;
    chip.material.opacity = 1 - r;
    chip.visible = r < 0.97;
    group.visible = r > 0.02;
  }

  const hex = (v, n) => '$' + v.toString(16).toUpperCase().padStart(n, '0');

  // read: { addr, data } of the BIOS read to show, or null. rom: the chip's bytes. progress:
  // how far through the 40 clocks (1 = done). powered: false shows an idle chip.
  function update({ read, rom, progress = 1, powered = true }) {
    if (!group.visible) return;
    const shown = powered && read;
    const bits = shown ? spiBits(read.addr, read.data) : null;
    const w = SPI_WINDOW;
    const tNow = w.t0 + progress * (w.t1 - w.t0);
    const mosiCount = shown ? Math.max(0, Math.min(32, Math.floor(((tNow - w.t0) / (w.split - w.t0)) * 32))) : 0;
    const misoCount = shown ? Math.max(0, Math.min(8, Math.floor(((tNow - w.split) / (w.t1 - w.split)) * 8))) : 0;
    for (let i = 0; i < 32; i++) {
      const sent = i < mosiCount;
      const b = sent ? bits.mosi[i] : 0;
      color.copy(sent ? (i < 8 ? cmdC : addrC) : off).multiplyScalar(sent ? (b ? 1.3 : 0.22) : 1);
      spi.setColorAt(i, color);
    }
    for (let i = 0; i < 8; i++) {
      const sent = i < misoCount;
      const b = sent ? bits.miso[i] : 0;
      color.copy(sent ? dataC : off).multiplyScalar(sent ? (b ? 1.3 : 0.22) : 1);
      spi.setColorAt(32 + i, color);
    }
    spi.instanceColor.needsUpdate = true;

    // The 8 bytes around the one being read.
    const at = shown ? read.addr : 0;
    const base = at & ~7;
    const readingCells = shown && misoCount > 0;
    for (let r = 0; r < ROWS; r++) {
      const v = rom[(base + r) & 0xfff];
      const hot = shown && base + r === at;
      for (let c = 0; c < 8; c++) {
        const bit = (v >> (7 - c)) & 1;
        const h = bit ? 0.008 : TANK_H; // charged cells read as 0
        mtx.makeScale(1, h, 1);
        mtx.setPosition(flashX(c), 0.01 + h / 2, flashZ(r));
        tanks.setMatrixAt(r * 8 + c, mtx);
        color.copy(charged).multiplyScalar(bit ? 0.1 : hot && readingCells ? 1.6 : 0.45);
        tanks.setColorAt(r * 8 + c, color);
      }
    }
    tanks.instanceMatrix.needsUpdate = true;
    tanks.instanceColor.needsUpdate = true;

    const key = `${shown ? read.addr : -1}|${shown ? read.data : -1}|${mosiCount}|${misoCount}|${powered}`;
    if (key === lastKey) return;
    lastKey = key;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.textBaseline = 'middle';
    const write = (s, x, z, size, col, align = 'left') => {
      const [cx, cy] = px(x, z);
      ctx.font = `bold ${size}px Consolas, "Courier New", monospace`;
      ctx.fillStyle = col;
      ctx.textAlign = align;
      ctx.fillText(s, cx, cy);
    };
    write('BIOS CHIP · 4 KB NOR FLASH · SPI', 0, -0.66, 66, '#ffe98a', 'center');
    if (!shown) {
      write(powered ? 'Waiting for the chipset to ask for a byte' : 'Power off', 0, -0.56, 48, '#bba86a', 'center');
    } else {
      write(`READ ${hex(read.addr, 6)}  →  ${misoCount === 8 ? hex(read.data, 2) : '...'}`, 0, -0.56, 54, '#fff3c4', 'center');
    }
    write('MOSI', spiX(0) - 0.03, MOSI_Z, 32, '#c9c0a0', 'right');
    write('MISO', spiX(8) - 0.03, MISO_Z, 32, '#c9c0a0', 'right');
    write('$03 = READ', spiX(0), MOSI_Z - 0.055, 32, '#ffe14d');
    write(shown ? `24-bit address ${hex(read.addr, 6)}` : '24-bit address', spiX(14), MOSI_Z - 0.055, 32, '#7fefff');
    write(`data ${shown && misoCount === 8 ? hex(read.data, 2) : ''}`, spiX(8), MISO_Z - 0.055, 32, '#ffb36b');
    write('one bit per SPI clock, most significant first · 40 clocks per byte', 0, -0.1, 30, '#9a9070', 'center');
    for (let r = 0; r < ROWS; r++) {
      const a = base + r;
      const hot = shown && a === at;
      write(hex(a, 4), flashX(0) - 0.07, flashZ(r), 36, hot ? '#fff3c4' : '#9a9070', 'right');
      write(hex(rom[a & 0xfff], 2), flashX(7) + 0.07, flashZ(r), 36, hot ? '#fff3c4' : '#9a9070');
    }
    write('NOR flash: any byte can be read directly · tall = charged = 0', 0, 0.68, 30, '#9a9070', 'center');
    tex.needsUpdate = true;
  }

  return { group, setReveal, update };
}
