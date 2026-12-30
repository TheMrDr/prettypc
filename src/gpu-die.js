// The inside of the GPU chip, revealed (like the CPU) when the camera gets close and the chip's
// lid fades. It shows the scanout from gpu.js happening live:
//
//   PCIe host interface (bottom): where the CPU's packets arrive
//   VRAM controller (lower left): stores characters, and feeds the scanout codes to draw
//   Scanout counters (top middle): where the beam is: scanline, column, and VRAM address
//   Character latch (middle): the code just read from VRAM
//   Font ROM (top right): that character's 8 x 8 shape, with the current scanline lit up
//   Pixel shifter (right): the 8 pixels of that scanline, on their way out
//   Video out (top left): pixels encoded onto the 4 DisplayPort lanes to the monitor
//
// Die coordinates are 0..100 across, top to bottom, like die.js; the group stands upright on
// the graphics card's face.

import * as THREE from 'three';
import { UP, box, textTexture } from './gfx.js';
import { dieShotTexture } from './die.js';
import { COLORS } from './signals.js';
import { FONT } from './font.js';

export const GPU_DIE_SIZE = 1.7; // scene units
const S = GPU_DIE_SIZE / 100;
const Y_BLOCK = 0.35;
const Y_LINE = 0.55;
const Y_LED = 0.7;
const Y_LABEL = 0.9;
const P = (u, v, y) => new THREE.Vector3(u - 50, y, v - 50);
const diePath = (pts, y = Y_LINE) => pts.map(([u, v]) => ({ p: P(u, v, y), n: UP }));

export function buildGpuDie({ addTrace, pickables }) {
  const group = new THREE.Group();
  group.scale.setScalar(S);
  group.rotation.x = Math.PI / 2; // stand upright: die "up" faces out of the card
  const traceOpts = { parent: group, scale: S, bit: 0.03, spark: 0.03 };
  const trace = (id, pts, w) => addTrace(id, diePath(pts), w, traceOpts);
  const blocks = {};

  const base = new THREE.Mesh(new THREE.BoxGeometry(100, 1, 100), new THREE.MeshBasicMaterial({ map: dieShotTexture() }));
  base.position.y = -0.5;
  group.add(base);

  function block(id, u0, v0, u1, v1, color, title, text) {
    const m = box(u1 - u0, 0.4, v1 - v0, 0x111726, { emissive: color, roughness: 0.8 });
    m.position.copy(P((u0 + u1) / 2, (v0 + v1) / 2, Y_BLOCK - 0.2));
    group.add(m);
    const edge = new THREE.LineSegments(new THREE.EdgesGeometry(m.geometry), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.5 }));
    edge.position.copy(m.position);
    group.add(edge);
    m.userData.pick = { kind: 'chip', id, info: { title, text } };
    pickables.push(m);
    blocks[id] = m;
  }

  function label(text, u, v, w, h, color = '#9fb4c2') {
    const tex = textTexture(text, { w: 512, h: Math.max(64, Math.round((512 * h) / w)), color, font: `bold ${Math.round(Math.min(300, (512 * h) / w) * 0.62)}px "Segoe UI", Arial, sans-serif` });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.copy(P(u, v, Y_LABEL));
    group.add(mesh);
  }

  // A label whose text changes as the beam moves.
  function liveLabel(u, v, w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = Math.round((1024 * h) / w);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.copy(P(u, v, Y_LABEL));
    group.add(mesh);
    let last = '';
    return (text, color = '#e8f6ff') => {
      if (text === last) return;
      last = text;
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = color;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      // Shrink the font until the text fits.
      let size = Math.round(canvas.height * 0.6);
      ctx.font = `bold ${size}px Consolas, "Courier New", monospace`;
      const fit = (canvas.width * 0.94) / ctx.measureText(text).width;
      if (fit < 1) {
        size = Math.floor(size * fit);
        ctx.font = `bold ${size}px Consolas, "Courier New", monospace`;
      }
      ctx.fillText(text, canvas.width / 2, canvas.height / 2);
      tex.needsUpdate = true;
    };
  }

  // --- blocks -------------------------------------------------------------------------------
  block('gpu.out', 3, 4, 30, 30, COLORS.video, 'Video output (DisplayPort)',
    'Takes the pixels from the shifter and encodes them onto the four DisplayPort lanes to the monitor. A real port also has an AUX channel (the GPU asks the monitor what resolutions it supports), hot-plug detect, and power: 20 pins in all.');
  block('gpu.crtc', 34, 4, 64, 40, COLORS.addr, 'Scanout counters',
    'Where the beam is. They count across each scanline, cell by cell, then down a line, then back to the top for the next frame, forever. Row and column together make the VRAM address of the character to draw next.');
  block('gpu.latch', 34, 45, 64, 62, COLORS.data, 'Character latch',
    'Holds the character code just read from video memory. The screen stores codes, not pictures: "A" is just the number 65 here.');
  block('gpu.font', 68, 4, 97, 48, COLORS.ctrl, 'Font ROM (character generator)',
    'A lookup table of character shapes, 8 x 8 pixels each. The address is code x 8 + scanline, and out comes one row of 8 pixels. Change this table and every letter on screen changes shape.');
  block('gpu.shift', 68, 53, 97, 64, COLORS.serial, 'Pixel shifter',
    'Takes the 8 pixels from the font ROM and sends them out one at a time, left to right, as the beam sweeps across.');
  block('gpu.vram', 3, 56, 30, 80, COLORS.data, 'VRAM controller',
    'Talks to the video memory chip. It stores the characters the CPU sends over PCIe, and reads them back for the scanout over and over, every frame.');
  block('gpu.host', 34, 84, 97, 97, COLORS.serial, 'PCIe host interface',
    'Where the CPU\'s PCIe packets arrive and get checked (LCRC) and acknowledged. Addresses from $E0000000 up land here; that window was assigned to the card at boot.');

  label('VIDEO OUT', 16.5, 26, 22, 3.4);
  label('SCANOUT', 49, 7, 22, 3.4);
  label('LINE', 39, 15, 8, 2.6);
  label('COLUMN', 39.5, 22, 9, 2.6);
  label('VRAM ADDR', 40, 29, 11, 2.6);
  label('CHARACTER', 49, 48, 22, 3.2);
  label('FONT ROM', 82.5, 7, 22, 3.4);
  label('PIXELS OUT', 82.5, 55.5, 22, 3.2);
  label('VRAM', 16.5, 60, 16, 3.4);
  label('PCIe HOST INTERFACE  ·  BAR $E0000000', 65.5, 90.5, 55, 3.6);
  const charText = liveLabel(49, 57, 26, 6);
  const crtcText = liveLabel(49, 36, 28, 3.6);
  const fontText = liveLabel(82.5, 45, 27, 3.4);

  // --- wires: mirrors of the real board signals where they enter and leave the chip ---------
  ['tx0p', 'tx1p', 'tx2p', 'tx3p', 'rx0p', 'rx1p', 'rx2p', 'rx3p'].forEach((s, i) => trace(`pcie.${s}`, [[40 + i * 7, 97], [40 + i * 7, 100]], 0.8));
  for (let i = 0; i < 8; i++) {
    // VRAM controller out to the edge (toward the VRAM chip), and into the character latch.
    trace(`vbus.d${i}`, [[30, 62 + i * 2], [0, 62 + i * 2]], 0.6);
    trace(`vbus.d${i}`, [[34, 47.5 + i * 1.8], [30, 47.5 + i * 1.8], [30, 58 + i * 0.2]], 0.5);
  }
  for (let i = 0; i < 4; i++) {
    // Pixels from the shifter, across the top, into video out, and off the chip's edge.
    trace(`video.l${i}`, [[68, 56 + i * 2], [66, 56 + i * 2], [66, 1.5 + i * 0.6], [30, 1.5 + i * 0.6]], 0.45);
    trace(`video.l${i}`, [[3, 10 + i * 3], [0, 10 + i * 3]], 0.9);
  }

  // --- LEDs ---------------------------------------------------------------------------------
  const leds = [];
  const ledRow = (n, u0, v, color, w = 2.6, gap = 3.3) => {
    const start = leds.length;
    for (let i = 0; i < n; i++) leds.push({ u: u0 + (n - 1 - i) * gap, v, w, h: 2.2, color: new THREE.Color(color) });
    return start; // bit i is at start + i
  };
  // The counters count blanking too: lines 0-71 (7 bits) and slots 0-19 (5 bits).
  const lineLeds = ledRow(7, 45, 15, COLORS.addr, 2.4, 2.75);
  const colLeds = ledRow(5, 45, 22, COLORS.addr, 2.4, 2.75);
  const addrLeds = ledRow(7, 47, 29, COLORS.addr, 2.2, 2.4);
  const charLeds = ledRow(8, 37, 52, COLORS.data, 2.4, 3.2);
  const fontStart = leds.length;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) leds.push({ u: 72 + c * 3.2, v: 12 + r * 3.8, w: 2.8, h: 3.2, color: new THREE.Color(COLORS.ctrl) });
  }
  const shiftLeds = ledRow(8, 72, 60, COLORS.serial, 2.8, 3.2);

  const ledMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 0.5, 1), new THREE.MeshBasicMaterial({ color: 0xffffff }), leds.length);
  const mtx = new THREE.Matrix4();
  leds.forEach((l, i) => {
    mtx.makeScale(l.w, 1, l.h);
    mtx.setPosition(P(l.u, l.v, Y_LED));
    ledMesh.setMatrixAt(i, mtx);
    ledMesh.setColorAt(i, new THREE.Color(0x101418));
  });
  group.add(ledMesh);

  const col = new THREE.Color();
  const setLed = (i, level) => {
    col.copy(leds[i].color).multiplyScalar(level);
    ledMesh.setColorAt(i, col);
  };
  const setBits = (start, n, value) => {
    for (let b = 0; b < n; b++) setLed(start + b, (value >> b) & 1 ? 2.2 : 0.07);
  };

  // beam: sliceInfo() for the slice being drawn. activity: { host, vram } 0..1.
  function update({ beam, activity }) {
    if (beam.blank) {
      // Blanking: no pixels, no video memory reads. The line and column counters keep counting.
      setBits(lineLeds, 7, beam.y);
      setBits(colLeds, 5, beam.col);
      setBits(addrLeds, 7, 0);
      setBits(charLeds, 8, 0);
      for (let i = 0; i < 64; i++) setLed(fontStart + i, 0.05);
      for (let c = 0; c < 8; c++) setLed(shiftLeds + c, 0.07);
      ledMesh.instanceColor.needsUpdate = true;
      charText(beam.vblank ? 'vertical blanking' : 'horizontal blanking');
      crtcText(`line ${beam.y}  slot ${beam.col}${beam.hsync ? '  HSYNC' : ''}${beam.vsync ? '  VSYNC' : ''}`);
      fontText('no pixels: video memory is free', '#8fa6c4');
      blocks['gpu.host'].material.emissiveIntensity = activity.host * 0.2;
      blocks['gpu.vram'].material.emissiveIntensity = 0.06;
      for (const id of ['gpu.crtc', 'gpu.latch', 'gpu.font', 'gpu.shift', 'gpu.out']) blocks[id].material.emissiveIntensity = id === 'gpu.crtc' ? 0.12 : 0.03;
      return;
    }
    setBits(lineLeds, 7, beam.y);
    setBits(colLeds, 5, beam.col);
    setBits(addrLeds, 7, beam.cell);
    setBits(charLeds, 8, beam.code);
    for (let r = 0; r < 8; r++) {
      const bits = FONT[beam.code * 8 + r];
      for (let c = 0; c < 8; c++) {
        const on = (bits >> (7 - c)) & 1;
        // The scanline being read right now is bright; the rest of the glyph glows faintly.
        setLed(fontStart + r * 8 + c, on ? (r === beam.line ? 2.6 : 0.5) : r === beam.line ? 0.18 : 0.05);
      }
    }
    // The shifter's leftmost pixel goes out first, so show it on the left like the screen.
    for (let c = 0; c < 8; c++) setLed(shiftLeds + (7 - c), (beam.bits >> (7 - c)) & 1 ? 2.2 : 0.07);
    ledMesh.instanceColor.needsUpdate = true;

    const ch = beam.code >= 32 && beam.code < 127 ? String.fromCharCode(beam.code) : '?';
    charText(`"${ch}"  $${beam.code.toString(16).toUpperCase().padStart(2, '0')}  =  ${beam.code}`);
    crtcText(`row ${beam.row}  col ${beam.col}  line ${beam.line}`);
    fontText(`addr ${beam.code} × 8 + ${beam.line} = ${beam.code * 8 + beam.line}`, '#ffe98a');

    blocks['gpu.host'].material.emissiveIntensity = activity.host * 0.2;
    blocks['gpu.vram'].material.emissiveIntensity = 0.06 + activity.vram * 0.15;
    for (const id of ['gpu.crtc', 'gpu.latch', 'gpu.font', 'gpu.shift', 'gpu.out']) blocks[id].material.emissiveIntensity = 0.07;
  }

  return { group, update };
}
