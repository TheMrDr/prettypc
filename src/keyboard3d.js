// A full-size keyboard: function row, main block, arrows, and number pad (US ANSI layout, 95
// keys; see keylayout.js). Every key is clickable and sends its real USB key code; keys also light up when
// you type on your real keyboard. Shift, Ctrl, Alt, and Win are modifier bits, not key codes;
// clicking a 3D Shift key latches it for the next key.

import * as THREE from 'three';
import { CODE_TO_USAGE, MODIFIER_BITS } from './usb.js';
import { COLORS } from './signals.js';
import { U, WIDTH, DEPTH, KEYS } from './keylayout.js';

function capTexture(text, w) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(128 * Math.min(w, 3));
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#a9c2d2';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const size = text.length > 3 ? 40 : text.length > 1 ? 50 : 70;
  ctx.font = `bold ${size}px "Segoe UI", "Segoe UI Symbol", Arial, sans-serif`;
  ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 4);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

export function buildKeyboard({ scene, pickables, position }) {
  const group = new THREE.Group();
  group.position.copy(position);
  scene.add(group);
  const base = new THREE.Mesh(
    new THREE.BoxGeometry(WIDTH * U + 0.7, 0.5, DEPTH * U + 0.7),
    new THREE.MeshStandardMaterial({ color: 0x14171c, roughness: 0.5 }),
  );
  group.add(base);

  const keys = new Map(); // code -> mesh
  const glow = new THREE.Color(COLORS.addr);
  function addKey(code, text, x, z, w = 1, d = 1) {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(w * U - 0.12, 0.42, d * U - 0.12),
      new THREE.MeshStandardMaterial({ color: 0x23272e, roughness: 0.55, emissive: glow, emissiveIntensity: 0 }),
    );
    mesh.position.set((x + w / 2 - WIDTH / 2) * U, 0.42, (z + d / 2 - DEPTH / 2) * U);
    if (text) {
      const cap = new THREE.Mesh(
        new THREE.PlaneGeometry(Math.min(w, 3) * U * 0.82, U * 0.82),
        new THREE.MeshBasicMaterial({ map: capTexture(text, w), transparent: true, opacity: 0.9, depthWrite: false }),
      );
      cap.rotation.x = -Math.PI / 2;
      cap.position.y = 0.215;
      mesh.add(cap);
    }
    const modifier = MODIFIER_BITS[code];
    mesh.userData.pick = { kind: 'key', code, label: text || 'Space', usage: CODE_TO_USAGE[code], modifier };
    mesh.userData.baseY = mesh.position.y;
    mesh.userData.press = 0;
    group.add(mesh);
    pickables.push(mesh);
    keys.set(code, mesh);
  }

  for (const k of KEYS) addKey(k.code, k.text, k.x, k.z, k.w, k.d);

  // The keyboard's controller chip, top right, where the matrix wires end.
  const mcu = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.12, 0.34), new THREE.MeshStandardMaterial({ color: 0x15181c, emissive: new THREE.Color(COLORS.serial), emissiveIntensity: 0 }));
  mcu.position.set((WIDTH * U) / 2 - 0.1, 0.31, -(DEPTH * U) / 2 - 0.12);
  mcu.userData.pick = { kind: 'chip', id: 'kbdmcu', info: { title: 'Keyboard controller', text: 'A tiny computer inside the keyboard. It drives the matrix rows one at a time, reads the columns to find closed switches, waits for each change to hold for two scans (debouncing), and answers the PC\'s USB polls with reports of which keys are down.' } };
  pickables.push(mcu);
  group.add(mcu);

  // What the controller is doing, on a panel standing behind the keyboard (Inside the keyboard).
  const panelCanvas = document.createElement('canvas');
  panelCanvas.width = 2048;
  panelCanvas.height = 330;
  const panelTex = new THREE.CanvasTexture(panelCanvas);
  panelTex.colorSpace = THREE.SRGBColorSpace;
  const panel = new THREE.Mesh(new THREE.PlaneGeometry(12, 1.93), new THREE.MeshBasicMaterial({ map: panelTex, transparent: true, depthWrite: false }));
  panel.position.set(-1, 1.5, -(DEPTH * U) / 2 - 0.9);
  panel.rotation.x = -0.75;
  panel.visible = false;
  group.add(panel);
  let panelKey = '';
  let lastFound = null;
  const hex2 = (v) => '$' + v.toString(16).toUpperCase().padStart(2, '0');
  const MOD_NAMES = [[0x01, 'Ctrl'], [0x02, 'Shift'], [0x04, 'Alt'], [0x08, 'Win'], [0x10, 'Ctrl'], [0x20, 'Shift'], [0x40, 'Alt'], [0x80, 'Win']];

  // r: 0 = keycaps solid .. 1 = see-through, showing the matrix underneath.
  function setReveal(r) {
    for (const key of keys.values()) {
      const see = r > 0.01;
      if (key.material.transparent !== see) {
        key.material.transparent = see;
        key.material.needsUpdate = true; // three.js rebuilds a material when transparency changes
      }
      key.material.opacity = 1 - 0.85 * r;
      key.material.depthWrite = r < 0.5;
      const cap = key.children[0];
      if (cap) cap.material.opacity = 0.9 * (1 - 0.6 * r);
    }
    panel.visible = r > 0.05;
    panel.material.opacity = r;
  }

  // ev: this tick's scan ({ row, closed, change, report }) or null. down: the switches closed
  // right now (also lights keys typed from code, not clicked). powered: the PC is on (the
  // keyboard runs on the USB cable's 5 V).
  function updateInside(ev, powered, down = null) {
    mcu.material.emissiveIntensity = powered ? 0.35 : 0;
    if (down) for (const code of down) {
      const k = keys.get(code);
      if (k) k.userData.press = Math.max(k.userData.press, 0.8);
    }
    if (!panel.visible) return;
    if (ev && ev.change) lastFound = ev.change;
    const lines = [];
    if (!powered) lines.push(['KEYBOARD CONTROLLER: no power (it runs on the USB cable\'s 5 V)', '#6f8796']);
    else {
      lines.push([`KEYBOARD CONTROLLER · driving row ${ev ? ev.row : '-'} of 6, reading all 18 columns`, '#d8a8ff']);
      if (ev && ev.closed.length) lines.push([`Row ${ev.row}: column${ev.closed.length > 1 ? 's' : ''} ${ev.closed.join(', ')} answered: a key is down there`, '#ffb36b']);
      else lines.push(['No column answers in this row: no key down here', '#8aa0ad']);
      if (lastFound) {
        const k = keys.get(lastFound.code);
        const name = k ? k.userData.pick.label : lastFound.code;
        lines.push([`Last change (after 2 matching scans): row ${lastFound.row} x column ${lastFound.col} = ${name} ${lastFound.down ? 'DOWN' : 'UP'}`, '#9fe9ff']);
      } else lines.push(['Last change: none yet. Press a key and watch its row and column meet.', '#8aa0ad']);
      const rep = ev ? ev.report : { usage: 0, mod: 0 };
      const mods = MOD_NAMES.filter(([b]) => rep.mod & b).map(([, n]) => n);
      lines.push([`Report for the PC: modifiers ${hex2(rep.mod)}${mods.length ? ` (${mods.join('+')})` : ''}, key ${hex2(rep.usage)}`, '#7dff9e']);
    }
    const key = JSON.stringify(lines);
    if (key === panelKey) return;
    panelKey = key;
    const ctx = panelCanvas.getContext('2d');
    ctx.clearRect(0, 0, panelCanvas.width, panelCanvas.height);
    ctx.fillStyle = 'rgba(10, 8, 20, 0.82)';
    ctx.fillRect(0, 0, panelCanvas.width, panelCanvas.height);
    ctx.font = 'bold 56px Consolas, "Courier New", monospace';
    ctx.textBaseline = 'middle';
    lines.forEach(([t, col], i) => {
      ctx.fillStyle = col;
      ctx.fillText(t, 30, 45 + i * 80, panelCanvas.width - 60);
    });
    panelTex.needsUpdate = true;
  }

  let latched = null; // a clicked Shift key waiting for the next key

  return {
    group,
    setReveal,
    updateInside,
    // Animate a key going down (by KeyboardEvent.code).
    press(code) {
      const key = keys.get(code);
      if (key) key.userData.press = 1;
    },
    // Clicking a 3D Shift key latches it; returns the modifier bits for the next key.
    latch(code) {
      latched = latched === code ? null : code;
    },
    takeModifiers() {
      const bits = latched ? MODIFIER_BITS[latched] : 0;
      latched = null;
      return bits;
    },
    update(dt) {
      for (const key of keys.values()) {
        key.userData.press *= Math.exp(-dt / 0.18);
        const held = key.userData.pick.code === latched ? 0.6 : 0;
        key.position.y = key.userData.baseY - Math.max(key.userData.press, held) * 0.18;
        key.material.emissiveIntensity = Math.max(key.userData.press * 1.5, held);
      }
    },
  };
}
