// The power hardware, drawn and animated from power.js: the PSU (with its fan), the 12 V cables,
// the VRM's phases around the CPU socket (MOSFET pairs, chokes, and capacitor "tanks" you can see
// fill and drain), the VRM's PWM controller chip, and the power button.

import * as THREE from 'three';
import { box, label } from './gfx.js';
import { PHASES } from './power.js';
import { buildVrmInside } from './vrm-view.js';
import { buildPsuInside } from './psu-view.js';
import { COLORS } from './signals.js';

const HIGH = new THREE.Color(COLORS.ctrl);
const LOW = new THREE.Color(COLORS.addr);
const CHOKE = new THREE.Color(COLORS.data);
const FULL = new THREE.Color(0x4dff88);
const EMPTY = new THREE.Color(0xff4d3d);
// The power switch, in the board's top-left corner. board.js runs its PWRBTN# trace from here.
export const POWER_BUTTON = new THREE.Vector3(-12.9, 0, -8.95);

export function buildPowerParts({ scene, pickables }) {
  const pick = (mesh, id, title, text) => {
    mesh.userData.pick = { kind: 'chip', id, info: { title, text } };
    pickables.push(mesh);
  };

  // --- VRM phases around the socket ---------------------------------------------------------
  // Five up the left side of the socket, four along the top (none at the clock crystal). Phase 1
  // is the one at the bottom of the column: it never switches off, so it is the one that opens up
  // for a closer look (vrm-view.js), with room for the panel below it.
  const spots = [];
  for (let i = 0; i < 5; i++) spots.push({ choke: [-6.3, -0.6 - i * 1.2], axis: 'x' });
  for (const x of [-4.6, -3.5, -0.5, 0.6]) spots.push({ choke: [x, -7], axis: 'z' });

  const phases = spots.map(({ choke: [cx, cz], axis }, i) => {
    const choke = box(0.8, 0.6, 0.8, 0x2a2d33, { metalness: 0.5, roughness: 0.4, emissive: CHOKE });
    choke.position.set(cx, 0.3, cz);
    scene.add(choke);
    // MOSFETs one step outward from the choke, capacitor one more step out.
    const out = axis === 'x' ? [-1, 0] : [0, -1];
    const side = axis === 'x' ? [0, 1] : [1, 0];
    const mx = cx + out[0] * 1.05;
    const mz = cz + out[1] * 1.05;
    const fet = (s, color) => {
      const m = box(axis === 'x' ? 0.5 : 0.36, 0.12, axis === 'x' ? 0.36 : 0.5, 0x101216, { emissive: color });
      m.position.set(mx + side[0] * s, 0.06, mz + side[1] * s);
      scene.add(m);
      return m;
    };
    const high = fet(-0.22, HIGH);
    const low = fet(0.22, LOW);

    const capX = cx + out[0] * 2.15;
    const capZ = cz + out[1] * 2.15;
    const shell = new THREE.Mesh(
      new THREE.CylinderGeometry(0.33, 0.33, 1.0, 24, 1, true),
      new THREE.MeshPhysicalMaterial({ color: 0x9fb3c8, transparent: true, opacity: 0.22, roughness: 0.15, metalness: 0.1, side: THREE.DoubleSide, depthWrite: false }),
    );
    shell.position.set(capX, 0.5, capZ);
    scene.add(shell);
    const lid = new THREE.Mesh(new THREE.CircleGeometry(0.33, 24), new THREE.MeshStandardMaterial({ color: 0x7c8794, metalness: 0.8, roughness: 0.3 }));
    lid.rotation.x = -Math.PI / 2;
    lid.position.set(capX, 1.0, capZ);
    scene.add(lid);
    const fill = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 1, 20), new THREE.MeshBasicMaterial({ color: FULL.clone() }));
    fill.position.set(capX, 0.02, capZ);
    scene.add(fill);

    const n = i + 1;
    pick(choke, 'vrm', `VRM phase ${n}: choke`, 'An inductor. When its high-side MOSFET connects it to 12 V, current builds up in it; when the low-side MOSFET takes over, that current keeps flowing into the CPU. Its glow is the current through it.');
    pick(high, 'vrm', `VRM phase ${n}: high-side MOSFET`, 'A transistor switch to 12 V. It turns on for a short pulse, about 1/12 of the time, because 1 V is about 1/12 of 12 V. That ratio (the duty cycle) is how a buck converter steps voltage down.');
    pick(low, 'vrm', `VRM phase ${n}: low-side MOSFET`, 'A transistor switch to ground. It is on whenever the high side is off, giving the choke\'s current a path back around.');
    pick(shell, 'vrm', `Output capacitor (phase ${n})`, 'A capacitor is a little tank of charge. The fill level shows the CPU\'s core voltage. When the CPU suddenly gets busy, it drains a little faster than the VRM can respond (droop), then refills.');
    return { choke, high, low, fill, shell };
  });

  for (const m of [phases[0].high, phases[0].low]) m.userData.pick.fet = true;
  const vrmInside = buildVrmInside({ scene, pickables, parts: phases[0], at: spots[0].choke });

  // The PWM controller: the VRM's brain.
  const pwm = box(0.9, 0.16, 0.9, 0x15181c, { emissive: HIGH });
  pwm.position.set(-8.75, 0.08, -8.3);
  scene.add(pwm);
  const pwmLabel = label('PWM', { width: 0.7, height: 0.26, opacity: 0.8 });
  pwmLabel.position.set(-8.75, 0.17, -8.3);
  scene.add(pwmLabel);
  pick(pwm, 'vrm', 'VRM controller (PWM)', 'Measures the core voltage thousands of times a second and decides when each phase fires and for how long. At light load it switches phases off to save power (phase shedding). The CPU can even ask it for a different voltage.');

  // Live readout printed on the board beside the VRM.
  const readout = document.createElement('canvas');
  readout.width = 1024;
  readout.height = 300;
  const readTex = new THREE.CanvasTexture(readout);
  readTex.colorSpace = THREE.SRGBColorSpace;
  const readMesh = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 1.23), new THREE.MeshBasicMaterial({ map: readTex, transparent: true, depthWrite: false }));
  readMesh.rotation.x = -Math.PI / 2;
  readMesh.position.set(-10.9, 0.02, -6.2);
  scene.add(readMesh);
  let lastReadout = '';
  function drawReadout(lines) {
    const key = lines.join('|');
    if (key === lastReadout) return;
    lastReadout = key;
    const ctx = readout.getContext('2d');
    ctx.clearRect(0, 0, readout.width, readout.height);
    ctx.font = 'bold 64px Consolas, "Courier New", monospace';
    ctx.textBaseline = 'top';
    lines.forEach(([text, color], i) => {
      ctx.fillStyle = color;
      ctx.fillText(text, 12, 10 + i * 92);
    });
    readTex.needsUpdate = true;
  }

  // --- PSU, cables, connectors -----------------------------------------------------------------
  const psu = new THREE.Group();
  psu.position.set(-23, 1.4, -8.5);
  scene.add(psu);
  const psuBox = box(6, 2.8, 5, 0x22262d, { metalness: 0.6, roughness: 0.4 });
  psu.add(psuBox);
  const grille = new THREE.Mesh(new THREE.RingGeometry(0.3, 2.0, 40), new THREE.MeshStandardMaterial({ color: 0x0c0e12, side: THREE.DoubleSide }));
  grille.rotation.x = -Math.PI / 2;
  grille.position.y = 1.41;
  psu.add(grille);
  const fan = new THREE.Group();
  fan.position.y = 1.3;
  psu.add(fan);
  for (let i = 0; i < 7; i++) {
    const blade = box(1.8, 0.04, 0.42, 0x3a4250, { metalness: 0.3 });
    blade.position.x = 0.95;
    const arm = new THREE.Group();
    arm.rotation.y = (i / 7) * Math.PI * 2;
    blade.rotation.x = 0.35;
    arm.add(blade);
    fan.add(arm);
  }
  const psuLed = new THREE.Mesh(new THREE.SphereGeometry(0.12, 12, 8), new THREE.MeshBasicMaterial({ color: 0x331a00 }));
  psuLed.position.set(3.02, 0.9, 1.6);
  psu.add(psuLed);
  const psuLabel = label('PSU  ·  12 V', { width: 3, height: 0.6, opacity: 0.7 });
  psuLabel.position.set(0, 1.42, 2.0);
  psu.add(psuLabel);
  pick(psuBox, 'psu', 'Power supply (PSU)', 'Turns wall power into 12 V for the board. Even when the PC is off, a small 5 V standby supply stays alive so the power button works. Its fan speeds up with the load. Click it again from up close to look inside.');
  const lid = [psuBox, grille, psuLed, psuLabel];
  fan.traverse((m) => m.isMesh && lid.push(m));
  const psuInside = buildPsuInside({ scene, pickables, at: psu.position, lid });

  const connector = (w, h, d, x, z, title, text) => {
    const m = box(w, h, d, 0x1a1a1a, { roughness: 0.6 });
    m.position.set(x, h / 2, z);
    scene.add(m);
    pick(m, 'psu', title, text);
    m.userData.apart = true; // it belongs to the PSU, but it sits on the board
  };
  connector(1.4, 0.6, 0.8, -10.4, -9.4, '8-pin CPU power (EPS 12 V)', 'Carries 12 V from the PSU straight to the VRM, which turns it into the CPU\'s 1 V. This cable glows with the CPU\'s power draw.');
  connector(0.8, 0.7, 3.0, -14.3, -4.5, '24-pin ATX power', 'Power for everything else on the board: chipset, RAM, slots, and the POWER GOOD signal back from the PSU. Glows with the rest of the board\'s power draw.');

  const cableMat = () => new THREE.MeshStandardMaterial({ color: 0x1a1d22, roughness: 0.5, emissive: HIGH.clone(), emissiveIntensity: 0 });
  const cable = (points, radius) => {
    const m = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 80, radius, 10, false), cableMat());
    scene.add(m);
    return m;
  };
  const epsCable = cable([
    new THREE.Vector3(-20, 2.2, -9.6),
    new THREE.Vector3(-17, 2.4, -10.8),
    new THREE.Vector3(-13.6, 1.7, -10.6),
    new THREE.Vector3(-11.3, 0.9, -9.8),
    new THREE.Vector3(-10.5, 0.62, -9.4),
  ], 0.16);
  const atxCable = cable([
    new THREE.Vector3(-20, 1.2, -6.6),
    new THREE.Vector3(-17.8, 1.3, -5.6),
    new THREE.Vector3(-15.5, 0.95, -4.6),
    new THREE.Vector3(-14.7, 0.72, -4.5),
  ], 0.26);

  // --- Power button: an onboard momentary switch in the corner -------------------------------
  // Like the tactile power buttons on enthusiast boards (a case's front-panel button is wired to
  // the same two pins). It switches no power itself: pressing it just pulls PWRBTN# low for a
  // moment, and the chipset, running on standby power, does the rest.
  const button = new THREE.Group();
  button.position.copy(POWER_BUTTON);
  scene.add(button);
  const base = box(1.25, 0.3, 1.25, 0x15181c, { roughness: 0.5 });
  base.position.y = 0.15;
  button.add(base);
  const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.4, 0.22, 32), new THREE.MeshStandardMaterial({ color: 0x9aa3ad, metalness: 0.85, roughness: 0.3 }));
  cap.position.y = 0.4;
  button.add(cap);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.5, 0.05, 10, 40), new THREE.MeshBasicMaterial({ color: 0x331a00 }));
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.31;
  button.add(ring);
  const symbol = label('⏻', { width: 0.55, height: 0.55, opacity: 0.85, color: '#1b2630', font: 'bold 700px "Segoe UI Symbol", "Segoe UI", Arial, sans-serif' });
  symbol.position.y = 0.52;
  button.add(symbol);
  const silk = label('PWR', { width: 0.9, height: 0.3, opacity: 0.6 });
  silk.position.set(0, 0.01, 0.95);
  button.add(silk);
  for (const m of [base, cap]) {
    m.userData.pick = { kind: 'power' };
    pickables.push(m);
  }

  // --- animation ------------------------------------------------------------------------------
  let spin = 0;
  const levels = new Float32Array(PHASES).fill(0);
  let shownV = 0;
  let pressed = 0;

  // power: PowerModel. tick: the tick on screen. phase: 0..1 inside it. k: 0 slow .. 1 fast.
  function update({ power, on, tick, phase, k, dt, running = true, psu: supply }) {
    psuInside.update({ psu: supply, dt, running: running || !on || !supply.plugged });
    const vcore = on ? power.vcore : 0;
    shownV += (vcore - shownV) * (1 - Math.exp(-dt / (on ? 0.08 : 0.6)));
    const level = Math.max(0, Math.min(1, (shownV - 0.6) / (1.06 - 0.6)));
    // Healthy means close to the voltage the CPU asked for: in deep sleep (C6) it asks for less
    // on purpose, so a low tank is only a warning when it sags below the request (droop).
    const health = on ? Math.max(0, Math.min(1, 1 - ((power.vset ?? 1) - shownV) / 0.12)) : 0;
    const perPhase = power.phases ? power.iVrm / power.phases : 0;

    phases.forEach((p, i) => {
      const active = on && i < power.phases;
      const firing = active && power.phaseFiring(tick, i);
      // Slow: watch the pulse. Fast: the average (high side on ~1/12 of this phase's turns).
      const highSlow = firing && phase < 0.75 ? 1 : 0;
      const highFast = active ? 0.75 / power.phases : 0;
      const high = highSlow * (1 - k) + highFast * k;
      const low = active ? 1 - high : 0;
      p.high.material.emissiveIntensity = high * 1.6;
      p.low.material.emissiveIntensity = low * 0.35;
      const current = active ? perPhase * (firing && k < 0.5 ? 1.25 : 1) : 0;
      levels[i] += (current - levels[i]) * (1 - Math.exp(-dt / 0.06));
      p.choke.material.emissiveIntensity = Math.min(0.9, levels[i] / 12);
      // The tank: fill height = core voltage; color from red (sagging below what the CPU asked
      // for) to green (on target).
      const h = Math.max(0.001, level * 0.96);
      p.fill.scale.y = h;
      p.fill.position.y = 0.02 + h / 2;
      p.fill.material.color.copy(EMPTY).lerp(FULL, health).multiplyScalar(0.5);
    });
    vrmInside.update({ power, on, k, dt, running });
    pwm.material.emissiveIntensity = on ? 0.25 + 0.25 * (power.phases / PHASES) : 0;

    epsCable.material.emissiveIntensity = on ? Math.min(1.2, power.cpuWatts / 70) : 0;
    atxCable.material.emissiveIntensity = on ? Math.min(1.2, power.boardWatts / 35) : 0;
    spin += dt * (on ? 3 + (power.cpuWatts + power.boardWatts) / 12 : 0);
    fan.rotation.y = spin;
    psuLed.material.color.set(on && power.powerGood ? 0x4dff88 : supply.standby ? 0x553300 : 0x0c0804);

    // Button ring: green when on, a dim amber standby glow when off.
    ring.material.color.set(on ? 0x2bff6a : supply.standby ? 0x5a3a08 : 0x0c0804);
    pressed *= Math.exp(-dt / 0.15);
    cap.position.y = 0.4 - pressed * 0.1;

    if (on) {
      drawReadout([
        [`VCORE ${vcore.toFixed(2)} V${power.cstate === 6 ? '  C6' : power.cstate === 1 ? '  C1' : ''}`, health > 0.6 ? '#7dff9e' : '#ff8a6b'],
        [`${Math.max(0, power.iVrm).toFixed(0).padStart(3)} A  ${power.phases}/${PHASES} PHASES`, '#ffe14d'],
        [`CPU ${power.cpuWatts.toFixed(0).padStart(3)} W  BOARD ${power.boardWatts.toFixed(0)} W`, '#9fb4c2'],
      ]);
    } else {
      drawReadout([['VCORE 0.00 V', '#5d7685'], ['  0 A  0/9 PHASES', '#5d7685'], supply.standby ? ['STANDBY 5 V ONLY', '#a8782a'] : ['NO POWER AT ALL', '#5d7685']]);
    }
  }

  return {
    update,
    vrmInside,
    psuInside,
    press() {
      pressed = 1;
    },
  };
}
