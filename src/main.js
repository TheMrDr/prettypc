// Wires everything together: renderer, camera, the time-warp clock, input, and the frame loop.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { Machine, NOTE_BLOCKS } from './machine.js';
import { LBAS, PAGE_BYTES } from './ftl.js';
import { SignalModel, sampleLine } from './signals.js';
import { buildScene } from './board.js';
import { buildReal6502 } from './real6502.js';
import { buildSsdCtrl } from './ssd-ctrl.js';
import { Receipt } from './receipt.js';
import { KEY_BY_CODE } from './keylayout.js';
import { SPI_WINDOW } from './spi.js';
import { UI, MIN_HZ, MAX_HZ } from './ui.js';
import { disassemble } from './cpu.js';
import { Tour } from './tour.js';
import { Sound } from './audio.js';
import { Scanout, sliceInfo, SLICES_PER_TICK } from './gpu.js';
import { PowerModel, POWER_UP, STAGE, PLL_MULT } from './power.js';
import { PAD_KEYS, CODE_TO_USAGE, SHIFT, keyForChar } from './usb.js';
import { fitShot, talking, PART_NAMES } from './framing.js';
import { buildWireView } from './wire-view.js';
import { Psu, DT_MS, holdUp } from './psu.js';
import { autopilotKey, snakeHead } from './autopilot.js';

const CPU_CENTER = new THREE.Vector3(-2, 0.27, -3);

// --- renderer and scene --------------------------------------------------------------------------
const canvas = document.querySelector('#view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x050d14);
scene.fog = new THREE.Fog(0x050d14, 60, 140);

const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.03, 400);
const HOME = { pos: new THREE.Vector3(-6, 27, 45), target: new THREE.Vector3(0, 4.2, 0.5) };
camera.position.copy(HOME.pos);

const controls = new OrbitControls(camera, canvas);
controls.target.copy(HOME.target);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = Math.PI * 0.49;
controls.minDistance = 0.5;
controls.maxDistance = 90;

scene.add(new THREE.HemisphereLight(0xa4c8e4, 0x1c2834, 4.4));
const key = new THREE.DirectionalLight(0xffffff, 4);
key.position.set(12, 30, 18);
scene.add(key);
const rim = new THREE.DirectionalLight(0x3fa9ff, 1.4);
rim.position.set(-20, 10, -20);
scene.add(rim);

const BLOOM = { strength: 0.5, threshold: 0.5 };
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), BLOOM.strength, 0.4, BLOOM.threshold);
composer.addPass(bloom);
composer.addPass(new OutputPass());

const board = buildScene(scene);
// A real 6502, transistor by transistor, next to the RAM (loads its netlist in the background).
const m6502 = buildReal6502({ scene, pickables: board.pickables, focus: board.focus });

// --- simulation ------------------------------------------------------------------------------
const machine = new Machine();
// Flash keeps its data with the power off, so the disk's blocks are kept in the browser too:
// they are still on the SSD after a page reload. Storage can be blocked (private windows), hence
// the trys. (An older version kept only the note; that is carried over once.)
const DISK_KEY = 'prettypc.disk';
const NOTE_KEY = 'prettypc.note';
const isBytes = (a, n) => Array.isArray(a) && a.length <= n && a.every((b) => Number.isInteger(b) && b >= 0 && b < 256);
try {
  const disk = JSON.parse(localStorage.getItem(DISK_KEY) || 'null');
  if (Array.isArray(disk) && disk.length === LBAS && disk.every((b) => b === null || (isBytes(b, PAGE_BYTES) && b.length === PAGE_BYTES))) {
    machine.loadDisk(disk.map((b) => (b ? Uint8Array.from(b) : null)));
  } else {
    const saved = JSON.parse(localStorage.getItem(NOTE_KEY) || 'null');
    if (isBytes(saved, NOTE_BLOCKS * PAGE_BYTES)) {
      machine.files.find((f) => f.name === 'note').bytes = Uint8Array.from(saved);
      machine.loadDisk(machine.factoryImage()); // as if it had been saved once
    }
  }
} catch {}
machine.onFlashWritten = () => {
  try {
    localStorage.setItem(DISK_KEY, JSON.stringify(machine.diskImage().map((b) => (b ? Array.from(b) : null))));
  } catch {}
};
// Inside the SSD controller: its flash translation layer, live (see ftl.js and ssd-ctrl.js).
const SSD_CTRL = new THREE.Vector3(5.75, 0.35, 9.85);
const ssdCtrlView = buildSsdCtrl({ scene, pickables: board.pickables, chip: board.ssdCtrlChip, center: SSD_CTRL, files: machine.files });

const signals = new SignalModel();
// What each action costs: every tick is counted from a key press or power-on until things settle.
const receipt = new Receipt();
const keyName = (code) => {
  const k = KEY_BY_CODE.get(code);
  return k && k.text ? k.text : code;
};
const scanout = new Scanout(); // what the monitor shows: the pixels the GPU's beam has drawn
const power = new PowerModel(); // the PSU, VRM, and capacitors

const sim = {
  hz: 20,
  running: true,
  t: 0, // simulated time, in clock cycles
  executed: 0, // cycles run so far; cycle (executed - 1) is the one on screen
  stepTarget: null, // when stepping, run until t reaches this
  stopOnFetch: false,
  holdAt: null, // a tour hold: time stops at this point until Continue
};

const MAX_TICKS_PER_FRAME = 40000;
const MAX_SAMPLES_PER_FRAME = 900;

function stepRate() {
  return Math.min(Math.max(sim.hz, 1.5), 8);
}

function advance(dt) {
  if (!machine.powered) return; // no power, no clock
  if (sim.stepTarget !== null) {
    sim.t = Math.min(sim.stepTarget, sim.t + stepRate() * dt);
  } else if (sim.running) {
    sim.t += sim.hz * dt;
  }
  if (sim.holdAt !== null) sim.t = Math.min(sim.t, sim.holdAt);

  let toRun = Math.floor(sim.t) + 1 - sim.executed;
  if (toRun > MAX_TICKS_PER_FRAME) {
    // The browser fell behind (or the tab was hidden). Drop the backlog instead of freezing.
    sim.t = sim.executed + MAX_TICKS_PER_FRAME - 1 + (sim.t % 1);
    toRun = MAX_TICKS_PER_FRAME;
  }
  if (toRun <= 0) return;

  const stride = Math.max(1, Math.ceil(toRun / MAX_SAMPLES_PER_FRAME));
  const hash = machine.vram;
  const startedAt = sim.executed;
  const clicks = sound.enabled && toRun <= 2;
  for (let i = 0; i < toRun; i++) {
    // A tour asked to hold at the end of the tick it is explaining: run nothing past it.
    if (sim.holdAt !== null && sim.executed > sim.holdAt) {
      sim.t = sim.holdAt;
      break;
    }
    const ev = machine.tick();
    sim.executed++;
    receipt.add(ev, machine);
    if (ev.ecc || (ev.dram && (ev.dram.ecc || ev.dram.silent))) ui.eccEvent(ev);
    if (ev.pcie && ev.pcie.replay) ui.replayEvent(ev);
    if (ev.flow && ev.flow.fault && ev.flow.irq) ui.faultEvent(ev);
    if (ev.route && ev.route.dev === 'rom' && ev.kind === 'read') lastRomRead = { addr: ev.addr, data: ev.data, cycle: ev.cycle };
    // Rare events (PCIe traffic, USB key reports) always count, so the peak-hold can flash
    // them even when the clock is so fast that most ticks are skipped for drawing.
    const rare = (ev.route && ev.route.link === 'pcie') || (ev.usb && (ev.usb.stage === 'data' || ev.usb.stage === 'ack'));
    const sampled = i % stride === 0 || i === toRun - 1 || rare;
    if (sampled) signals.apply(ev, hash);
    power.step(ev);
    if (tour.active) tour.onTick(ev);
    if (clicks) sound.tick(ev);
    if (sim.stopOnFetch && ev.phase === 'fetch') {
      // Stop at the end of the cycle that fetched the next instruction.
      sim.stopOnFetch = false;
      sim.stepTarget = sim.executed - 1 + 0.999;
      if (!sampled) signals.apply(ev, hash);
      sim.t = Math.min(sim.t, sim.stepTarget);
      break;
    }
  }
  // The real 6502 runs on the same clock: one of its half-cycles per board tick, as far as the
  // per-frame budget allows.
  m6502.run(sim.executed - startedAt);
  if (sim.stepTarget !== null && sim.t >= sim.stepTarget) {
    sim.stepTarget = null;
  }
}

// --- UI --------------------------------------------------------------------------------------
function setHz(hz) {
  sim.hz = Math.min(MAX_HZ, Math.max(MIN_HZ, hz));
  ui.setSpeed(sim.hz, sim.running);
}

function pause() {
  sim.running = false;
  // Freeze at the end of the current cycle so its full picture stays visible.
  sim.t = Math.max(sim.t, Math.floor(sim.t) + 0.999);
  ui.setSpeed(sim.hz, sim.running);
}

const ui = new UI(machine, {
  setHz,
  togglePause() {
    if (sim.running) pause();
    else {
      sim.running = true;
      sim.stepTarget = null;
      sim.stopOnFetch = false;
      ui.setSpeed(sim.hz, sim.running);
    }
  },
  stepTick() {
    if (sim.running) pause();
    sim.stopOnFetch = false;
    sim.stepTarget = Math.floor(sim.t) + 1.999;
  },
  stepInstruction() {
    if (sim.running) pause();
    sim.stepTarget = Infinity;
    sim.stopOnFetch = true;
  },
  reboot() {
    setPower(false);
    setPower(true);
  },
  togglePower() {
    pressPowerButton();
  },
  resetView() {
    flyTo(HOME.target, HOME.pos);
  },
  lookInside() {
    flyToPart('cpu');
  },
  lookAtGates() {
    flyToPart('alu');
  },
  lookInsideGpu() {
    flyToPart('gpuDie');
  },
  lookInsideSsdCtrl() {
    flyToPart('ssdCtrl');
  },
  lookInsideKeyboard() {
    flyToPart('kbdInside');
  },
  lookInsideChipset() {
    flyToPart('chipsetDie');
  },
  lookInsideBios() {
    flyToPart('biosChip');
  },
  lookInside6502() {
    flyToPart('m6502die');
  },
  // Again while already inside a chip: on to the next one, and after the ECC chip back to the first.
  lookInsideRam() {
    const at = flight && flight.ram !== undefined ? flight.ram : board.ramInside.inView(camera.position, controls.target);
    flyToRamChip(at < 0 ? 0 : (at + 1) % 9);
  },
  lookInsidePsu() {
    flyToPart('psuIn');
  },
  togglePlug() {
    togglePlug();
  },
  explainWire() {
    wireView.open();
  },
  lookInsideVrm() {
    flyToPart('vrmPhase');
  },
  lookInsideFet() {
    flyToPart('fet');
  },
  lookInsideSsd() {
    flyToPart('nand');
  },
  countFromNow() {
    receipt.start('Since you clicked count from now', machine, { manual: true });
  },
  toggleCache() {
    machine.setCache(!machine.cache.enabled);
  },
  togglePipeline() {
    machine.setPipeline(!machine.cpu.pipeline);
  },
  toggleEcc() {
    machine.setEcc(!machine.dram.ecc);
  },
  noiseOnLink() {
    if (!machine.powered) return;
    machine.noiseOnLink();
    ui.notice('Noise armed: the next packet the CPU sends over DMI or to the graphics card will have one bit flipped on its way.', 'ray');
  },
  cosmicRay(where) {
    if (!machine.powered && where === 'ram') return; // RAM is empty with the power off
    const hit = machine.cosmicRay(where);
    board.cosmicRay(where, hit.bit);
    ui.cosmicRay(hit);
    // Already looking inside the RAM: go to the chip that was hit.
    const chip = Math.min(8, hit.bit);
    const at = where === 'ram' ? board.ramInside.inView(camera.position, controls.target) : -1;
    if (at >= 0 && at !== chip) flyToRamChip(chip);
  },
  toggleRefresh() {
    machine.dram.refreshOn = !machine.dram.refreshOn;
    return machine.dram.refreshOn;
  },
  toggleTour(name) {
    if (tour.active) tour.stop();
    else {
      // The tours follow one step per tick across the board: with the cache on, many bytes never
      // leave the CPU, and pipelining folds two steps into one tick.
      if (machine.cache.enabled) machine.setCache(false);
      machine.setPipeline(false);
      if (!psu.plugged) setPlug(true); // every tour assumes wall power
      tour.start(name);
    }
  },
  toggleAutopilot() {
    autopilotOn = !autopilotOn;
    return autopilotOn;
  },
  toggleSound() {
    return sound.toggle();
  },
});
ui.setSpeed(sim.hz, sim.running);

function flyToPart(id) {
  const f = board.focus[id];
  flyTo(f.target, f.target.clone().add(f.offset));
}

// RAM chip 0-7 (one per data bit) or 8, the ECC chip.
function flyToRamChip(i) {
  flyToPart(i ? `dram${i}` : 'dram');
  flight.ram = i;
}

// Run the machine flat out, without drawing, until `done()` is true. Used to skip ahead.
function fastForward(done, limit = 400000) {
  let ev = null;
  for (let i = 0; i < limit && !done(); i++) {
    ev = machine.tick();
    sim.executed++;
    receipt.add(ev, machine);
  }
  if (ev) signals.apply(ev, machine.vram);
  sim.t = sim.executed - 1 + 0.999;
  sim.stepTarget = null;
  sim.stopOnFetch = false;
}

// Get an app open and ready, skipping ahead at full speed: back out to the OS menu with the
// MENU key (Esc), pick the app, and wait for it to settle.
// The power button. Off: no clock, no ticks, RAM forgets, every wire goes dark, and the monitor
// collapses to a dot. On: the power-up sequence from power.js, then the CPU's first tick.
function setPower(on, { keepTour = false } = {}) {
  if (on === machine.powered && on) return;
  if (on && !psu.plugged) setPlug(true); // a tour that needs the PC on plugs it back in
  if (!keepTour) tour.stop();
  if (on) {
    machine.powerOn();
    receipt.start('Power on, up to the menu', machine);
  } else machine.powerOff();
  m6502.setPower(on);
  signals.reset();
  scanout.reset();
  power.reset();
  continueTour();
  sim.t = 0;
  sim.executed = 0;
  sim.stepTarget = null;
  sim.stopOnFetch = false;
  sim.running = true;
  autopilotOn = false;
  ui.setAutopilot(false);
  board.pressPower();
  board.setMonitor(on);
  board.drawScreen(scanout.pixels, null);
  ui.setPower(on);
  ui.setSpeed(sim.hz, sim.running);
}

// --- The power supply ----------------------------------------------------------------------------
// It runs on its own clock, in thousandths of a second: far too slow to follow at the CPU's pace.
const psu = new Psu();
for (let t = 0; t < 70; t += DT_MS) psu.step(); // it has been plugged in for a while
const PSU_MS_PER_SECOND = 8;
let psuBudget = 0;
let outageRate = 4; // ms per second while the capacitor holds the PC up
let standbyShown = true;

function pressPowerButton() {
  if (!machine.powered && !psu.plugged) {
    board.pressPower();
    ui.notice('Click. Nothing happens: the cord is out of the wall. Plug it back in first (Alt+4).', 'bad');
    return;
  }
  setPower(!machine.powered);
}

function setPlug(plugged) {
  const survived = plugged && machine.powered;
  psu.setPlug(plugged);
  // Stretch the few milliseconds the capacitor can last into about five seconds.
  if (!plugged) outageRate = Math.max(4, holdUp(psu.load, psu.vBulk) / 5);
  if (survived) ui.notice(`That blink lasted ${psu.blink.toFixed(1)} ms. The PSU's capacitor covered it, and the PC never noticed.`, 'good');
  if (plugged && !psu.standby) for (let t = 0; t < 20; t += DT_MS) psu.step(); // standby comes straight back
  showPlug();
}

function togglePlug() {
  setPlug(!psu.plugged);
  if (!psu.plugged && machine.powered) ui.notice('Unplugged! The PSU\'s big capacitor is all that keeps the PC running. Plug it back in before POWER GOOD drops and it will never know.', 'bad');
}

function showPlug() {
  standbyShown = psu.standby;
  ui.setPlug(psu.plugged, psu.standby);
  if (!machine.powered) signals.standby(psu.standby);
  else signals.standbyAlive = psu.standby;
}

function runPsu(dt, running) {
  psu.on = machine.powered;
  if (machine.powered) psu.load += (power.cpuWatts + power.boardWatts - psu.load) * (1 - Math.exp(-dt / 0.5));
  if (!running && machine.powered && psu.plugged) return; // paused
  psuBudget += dt * (psu.plugged ? PSU_MS_PER_SECOND : psu.v12 > 11.4 ? outageRate : psu.v12 > 1 ? 20 : 150);
  for (; psuBudget >= DT_MS; psuBudget -= DT_MS) {
    psu.step();
    // The board watches POWER GOOD. The moment it drops, everything goes into reset.
    if (!psu.plugged && machine.powered && !psu.good) {
      const lasted = psu.unpluggedFor;
      setPower(false, { keepTour: tour.name === 'power' }); // that tour pulls the plug on purpose
      psu.on = false;
      if (!psu.dying) ui.notice('Unplugged before the PSU had finished starting. POWER GOOD never came up, so the PC never really got going.', 'bad');
      else ui.notice(`The capacitor lasted ${lasted.toFixed(1)} ms. Then the PSU dropped POWER GOOD, and the board reset the CPU while its supply was still clean. Anything not saved to the SSD is gone.`, 'bad');
    }
  }
  if (psu.standby !== standbyShown) showPlug();
}

function prepareApp(name) {
  if (!machine.powered) setPower(true, { keepTour: true }); // a tour may be powering it on
  const waiting = () => machine.idleForKey();
  const menuShown = () => machine.screenText().startsWith('PRETTY-OS') && waiting();
  if (!menuShown()) {
    machine.typeChar('\x1b');
    fastForward(menuShown);
  }
  machine.typeChar(String(1 + ['calc', 'snake', 'type'].indexOf(name)));
  if (name === 'snake') {
    fastForward(() => machine.screenText().includes('@') && machine.screenText().includes('*') && machine.keysIdle());
  } else {
    fastForward(() => waiting() && machine.appName === name && !machine.screenText().startsWith('PRETTY-OS'));
  }
}

// --- Snake autopilot ---------------------------------------------------------------------------
let autopilotOn = false;
let lastHead = -1;
function runAutopilot() {
  if (!autopilotOn || !machine.powered || machine.appName !== 'snake' || !machine.keysIdle()) return;
  if (!machine.screenText().includes('@')) return;
  const head = snakeHead(machine);
  if (head === lastHead) return; // one decision per move
  lastHead = head;
  if (machine.screenText().slice(112).startsWith('GAME OVER')) {
    machine.typeChar(' ');
    return;
  }
  const key = autopilotKey(machine);
  if (key) pressKey(key);
}

const sound = new Sound();
let simpleMix = ui.simple ? 1 : 0; // eases between the simple view (1) and everything (0)
ui.onSimple = () => {
  showTourText();
  reframe(); // the panels changed
};

// Tour text comes as a plain string, or as [plain words, every detail]; the simple view picks
// which one to show, and switching views swaps it in place.
let tourText = '';
let tourDetail = '';
let tourSpot = null; // where the tour last flew to, for "Take me back": { ids, target, offset }
function showTourText() {
  const pick = (t) => (Array.isArray(t) ? t[ui.simple ? 0 : 1] : t);
  document.querySelector('#tour-text').textContent = pick(tourText);
  document.querySelector('#tour-detail').textContent = pick(tourDetail);
}

const tourView = {
  // place: { goal, stops, did, story }: what this tour follows, the names of all its stops, what
  // happened at the stop before this one, and the line groups this step is about.
  show(n, total, title, text, { goal, stops, did, story }) {
    document.body.classList.add('touring');
    document.querySelector('#tour-step').textContent = goal;
    const trail = document.querySelector('#tour-trail');
    trail.textContent = '';
    stops.forEach((name, i) => {
      const li = document.createElement('li');
      li.textContent = name;
      if (i < n - 1) li.className = 'done';
      if (i === n - 1) {
        li.className = 'here';
        li.setAttribute('aria-current', 'step');
      }
      trail.appendChild(li);
    });
    document.querySelector('#tour-did').textContent = did ? `Just now: ${did}` : '';
    document.querySelector('#tour-title').textContent = title;
    signals.story = story ? new Set(story) : null;
    tourText = text;
    tourDetail = '';
    showTourText();
  },
  // `hold`: freeze the clock until Continue (if the reader wants that), at the end of this tick,
  // or at `at` (0..1) part way through it, to stop a single transfer in the middle.
  // `minor`: a side note, which the simple view leaves out.
  detail(text, { hold = false, at = 0.999, minor = false } = {}) {
    if (minor && ui.simple) return;
    tourDetail = text;
    showTourText();
    if (hold && document.querySelector('#tour-holds').checked) sim.holdAt = sim.executed - 1 + at;
  },
  hide() {
    document.body.classList.remove('touring');
    signals.story = null;
    tourSpot = null;
    showTags([]);
    document.body.classList.remove('docked');
    continueTour();
  },
};
document.querySelector('#tour-back').addEventListener('click', () => {
  if (tourSpot) tourFly(tourSpot.ids);
});

// Fly to one part, or, given a list, to a shot that holds them all: when parts are talking, you
// want to see both ends. The camera keeps them clear of the panels.
const SHOT_FROM = [0.05, 1.45, 1];
const SHOT_STEEP = [0.12, 2.7, 1]; // over the top of the graphics card, to the lanes behind it
function tourFly(ids) {
  const readout = READOUTS.includes(ids);
  // A readout needs the middle of the screen, so on a wide window the tour's own panel moves over.
  document.body.classList.toggle('docked', readout && window.innerWidth >= 1100);
  const shot = Array.isArray(ids) || readout ? sharedShot([].concat(ids), readout ? board.focus[ids].offset.toArray() : null) : board.focus[ids];
  tourSpot = { ids, target: shot.target, offset: shot.offset };
  flyTo(shot.target, shot.target.clone().add(shot.offset), 1.3);
  showTags(Array.isArray(ids) ? ids : []);
}

// The shot is worked out before the step's text is in. If the tour's panel then grows over what it
// is showing (it does on a phone), or the window changes shape, frame it again. Never when the
// panel shrinks, so the camera does not fidget, and never if the reader has moved the camera.
let roomLeft = 0; // the panel height the current shot allows for
function reframe() {
  if (tourSpot && (Array.isArray(tourSpot.ids) || READOUTS.includes(tourSpot.ids)) && !strayed()) tourFly(tourSpot.ids);
}
new ResizeObserver(() => {
  if (!document.body.classList.contains('docked') && document.querySelector('#tour').offsetHeight > roomLeft + 4) reframe();
}).observe(document.querySelector('#tour'));

// Close-ups with a panel to read. They open up by distance, so when a tour has to hold one from
// farther back to fit the window, the view is told how much farther.
const READOUTS = ['psuIn', 'vrmPhase', 'fet'];
function tourZoom(id) {
  if (!tourSpot || tourSpot.ids !== id) return 1;
  return Math.max(1, (tourSpot.offset.length() / board.focus[id].offset.length()) * 1.1);
}

function sharedShot(ids, from) {
  const W = window.innerWidth;
  const H = window.innerHeight;
  const rect = (sel) => document.querySelector(sel).getBoundingClientRect(); // all zeros while hidden
  const left = rect('#controls');
  const right = rect('#cpu');
  const docked = document.body.classList.contains('docked');
  const panel = rect('#tour');
  roomLeft = Math.max(panel.height, 230);
  // The tour's text grows as it goes, so leave it room.
  const box = { l: left.width && left.width < W / 2 ? left.right : 0, r: docked ? panel.left : right.width && right.width < W / 2 ? right.left : W, b: docked ? H : H - roomLeft - 16 };
  const pad = Math.min(48, W * 0.06);
  const safe = { l: ((box.l + pad) / W) * 2 - 1, r: ((box.r - pad) / W) * 2 - 1, t: 1 - (44 / H) * 2, b: 1 - (Math.max(box.b - 16, H * 0.35) / H) * 2 };
  const { position, target } = fitShot(ids.flatMap((id) => board.partCorners(id)), { from: from || (ids.includes('gpu') && ids.includes('cpu') ? SHOT_STEEP : SHOT_FROM), fov: camera.fov, aspect: camera.aspect, safe });
  const t = new THREE.Vector3(...target);
  return { target: t, offset: new THREE.Vector3(...position).sub(t) };
}

// Name tags over the parts in a shared shot. The one sending right now is lit, and so is the one
// it is sending to.
let tags = [];
function showTags(ids) {
  for (const t of tags) t.el.remove();
  tags = ids.map((id) => {
    const el = document.createElement('div');
    el.className = 'tag';
    const name = document.createElement('b');
    name.textContent = PART_NAMES[id];
    const role = document.createElement('span');
    el.append(name, role);
    document.querySelector('#tags').appendChild(el);
    const c = board.partCorners(id);
    const mid = (i) => (Math.min(...c.map((p) => p[i])) + Math.max(...c.map((p) => p[i]))) / 2;
    // Over the part's back edge, so the tag stands above it instead of covering it. The regulators
    // wrap around the CPU's corner, so theirs goes over the row on the left.
    const at = id === 'vrm' ? new THREE.Vector3(-7.4, 1, -6.2) : new THREE.Vector3(mid(0), Math.max(...c.map((p) => p[1])), Math.min(...c.map((p) => p[2])));
    return { id, el, role, at };
  });
}

const tagSpot = new THREE.Vector3();
function updateTags(phase, slow) {
  if (!tags.length) return;
  const irq = signals.lines.find((l) => l.id === 'irq').act;
  const roles = slow && machine.powered ? talking(signals.lastPackets, phase, !!irq && irq.old === 0 && irq.new === 1) : {};
  for (const t of tags) {
    tagSpot.copy(t.at).project(camera);
    t.el.style.display = tagSpot.z < 1 ? '' : 'none';
    t.el.style.transform = `translate(-50%, -100%) translate(${((tagSpot.x + 1) / 2) * window.innerWidth}px, ${((1 - tagSpot.y) / 2) * window.innerHeight - 6}px)`;
    const role = roles[t.id] || '';
    if (t.role.textContent !== role) {
      t.role.textContent = role;
      t.el.className = `tag ${role}`;
    }
  }
}

// Has the reader wandered off from what the tour is showing? Then offer the way back.
function strayed() {
  if (!tourSpot || flight) return false;
  const f = tourSpot;
  const near = f.offset.length();
  return controls.target.distanceTo(f.target) > near * 0.35 || camera.position.distanceTo(controls.target) > near * 1.8;
}

// Continue: let the clock run again, or, on a step that only waits for the reader, move on.
function clickContinue() {
  if (tour.waiting) tour.next();
  else continueTour();
}
function continueTour() {
  sim.holdAt = null;
  document.body.classList.remove('holding');
}
document.querySelector('#tour-continue').addEventListener('click', clickContinue);
document.querySelector('#tour-holds').addEventListener('change', (e) => {
  if (!e.target.checked) continueTour();
});

const tour = new Tour({
  machine,
  sim,
  view: tourView,
  setHz(hz) {
    sim.running = true;
    sim.stepTarget = null;
    setHz(hz);
  },
  fly: tourFly,
  plug: setPlug,
  supply: () => ({ watts: psu.load, ms: psu.unpluggedFor }),
  pausing: () => document.querySelector('#tour-holds').checked,
  home() {
    tourSpot = null;
    showTags([]);
    document.body.classList.remove('docked');
    flyTo(HOME.target, HOME.pos);
  },
  pressKey: (ch) => pressKey(ch),
  typeText: (text) => typeText(text),
  power: (on) => setPower(on, { keepTour: true }),
  phase: () => sim.t - Math.floor(sim.t), // how far through the current tick, 0..1
  holding: () => sim.holdAt !== null,
  prepareApp(name) {
    prepareApp(name);
    sim.running = true;
  },
  autopilot(on) {
    autopilotOn = on;
    lastHead = -1;
    ui.setAutopilot(on);
  },
  finish(completed, name) {
    if (completed && name === 'key') {
      setHz(40);
      flyTo(HOME.target, HOME.pos);
    }
    ui.setTour(null);
  },
});
document.querySelector('#tour-skip').addEventListener('click', () => tour.stop());

// --- camera flights ----------------------------------------------------------------------------
let flight = null;
function flyTo(target, position, seconds = 0.9) {
  flight = {
    seconds,
    fromT: controls.target.clone(),
    fromP: camera.position.clone(),
    toT: target.clone(),
    toP: position.clone(),
    t: 0,
  };
}

function updateFlight(dt) {
  if (!flight) return;
  flight.t = Math.min(1, flight.t + dt / flight.seconds);
  const e = flight.t < 0.5 ? 4 * flight.t ** 3 : 1 - (-2 * flight.t + 2) ** 3 / 2;
  controls.target.lerpVectors(flight.fromT, flight.toT, e);
  camera.position.lerpVectors(flight.fromP, flight.toP, e);
  if (flight.t >= 1) flight = null;
}

// --- input -----------------------------------------------------------------------------------
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let pointerPx = { x: 0, y: 0 };
let pointerInside = false;
let downAt = null;
let hover = null;

// Hidden things (the CPU lid once it fades, the die while the lid is on) cannot be picked.
function shown(obj) {
  for (let o = obj; o; o = o.parent) if (!o.visible) return false;
  return true;
}

function pick() {
  raycaster.setFromCamera(pointer, camera);
  const hit = raycaster.intersectObjects(board.pickables, false).find((h) => shown(h.object));
  if (!hit) return null;
  const info = hit.object.userData.pick;
  if (info.kind === 'line') {
    const s = hit.object.geometry.getAttribute('aS');
    const at = s && hit.face ? s.getX(hit.face.a) : 0.5;
    return { ...info, at };
  }
  return info;
}

function trackPointer(e) {
  pointer.x = (e.clientX / window.innerWidth) * 2 - 1;
  pointer.y = -(e.clientY / window.innerHeight) * 2 + 1;
  pointerPx = { x: e.clientX, y: e.clientY };
  pointerInside = true;
}
canvas.addEventListener('pointermove', trackPointer);
canvas.addEventListener('pointerleave', () => {
  pointerInside = false;
});
canvas.addEventListener('pointerdown', (e) => {
  trackPointer(e);
  downAt = { x: e.clientX, y: e.clientY };
});
canvas.addEventListener('pointerup', (e) => {
  // A click is a press and release without dragging the camera.
  if (!downAt || Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 5) return;
  downAt = null;
  trackPointer(e);
  const info = pick();
  if (!info) return;
  if (info.kind === 'key') clickKey(info);
  else if (info.kind === 'power') pressPowerButton();
  else if (info.kind === 'plug') togglePlug();
  else if (info.kind === 'chip' && info.id === 'psu' && camera.position.distanceTo(board.psuInside.center) < 19) flyToPart('psuIn');
  else if (info.kind === 'chip' && info.id === 'die.alu') flyToPart('alu');
  // First click on the GPU shows the card; clicking it again from there goes inside the chip.
  else if (info.kind === 'chip' && info.id === 'gpu' && camera.position.distanceTo(board.gpuCenter) < 14) flyToPart('gpuDie');
  else if (info.kind === 'chip' && info.id === 'ssd' && camera.position.distanceTo(board.nandCenter) < 11) flyToPart('nand');
  // The VRM opens in two steps: one phase, then (clicking a MOSFET from there) the MOSFETs.
  else if (info.kind === 'chip' && info.fet && camera.position.distanceTo(board.vrmInside.center) < 7.6) flyToPart('fet');
  else if (info.kind === 'chip' && info.id === 'vrm' && camera.position.distanceTo(board.vrmInside.center) < 11) flyToPart('vrmPhase');
  else if (info.kind === 'chip' && info.ram !== undefined && (info.id === 'dram' || camera.position.distanceTo(board.dramCenter) < 22)) flyToRamChip(info.ram);
  else if (info.kind === 'chip' && info.id === 'chipset' && camera.position.distanceTo(board.chipsetCenter) < 15) flyToPart('chipsetDie');
  else if (info.kind === 'chip' && info.id === 'bios' && camera.position.distanceTo(board.biosCenter) < 9) flyToPart('biosChip');
  else if (info.kind === 'chip' && info.id === 'm6502' && camera.position.distanceTo(m6502.dieCenter) < 12) flyToPart('m6502die');
  else if (info.kind === 'chip' && board.focus[info.id] && !(info.id === 'cpu' && board.dieGroup.visible)) {
    const f = board.focus[info.id];
    flyTo(f.target, f.target.clone().add(f.offset));
  }
});

// Press a number-pad key by its label ('7', '+', 'MENU'...), through the real USB path. Used by
// the tours and the Snake autopilot.
function pressKey(ch) {
  const usage = PAD_KEYS[ch];
  receipt.start(`Key ${ch === '\x82' ? 'F2' : ch === '\x83' ? 'F3' : ch}`, machine);
  if (usage !== undefined) {
    machine.pressKey(usage);
    board.pressVisual(ch);
    return;
  }
  // Function keys (the Typewriter's F2 and F3).
  const k = keyForChar(ch);
  if (!k) return;
  machine.pressKey(k.usage, k.mod);
  board.pressVisual({ '\x82': 'F2', '\x83': 'F3' }[ch] || ch);
}

// Type text into the running app at full speed, waiting for each key to be handled.
function typeText(text) {
  for (const ch of text) {
    machine.typeChar(ch);
    fastForward(() => !machine.idleForKey());
    fastForward(() => machine.idleForKey());
  }
}

// A click on a 3D key: modifier keys latch for the next key; everything else is sent with its
// USB key code (plus any latched Shift).
function clickKey(info) {
  if (info.modifier) {
    board.keyboard.latch(info.code);
    return;
  }
  board.pressVisual(info.code);
  if (info.usage === undefined) return;
  receipt.start(`Key ${info.label}`, machine);
  machine.pressKey(info.usage, board.keyboard.takeModifiers());
}

// Every real key goes to the toy PC as its USB key code, with Shift as a modifier bit, exactly
// like a USB keyboard. Simulator controls live on Alt so letters stay free for typing.
const SHORTCUTS = {
  KeyP: () => ui.h.togglePause(),
  Period: () => ui.h.stepTick(),
  KeyN: () => ui.h.stepInstruction(),
  KeyI: () => ui.h.lookInside(),
  KeyG: () => ui.h.lookAtGates(),
  KeyU: () => ui.h.lookInsideGpu(),
  KeyF: () => ui.h.lookInsideSsd(),
  KeyR: () => ui.h.lookInsideRam(),
  Digit6: () => ui.h.lookInside6502(),
  Digit1: () => ui.h.lookInsideVrm(),
  Digit5: () => ui.h.explainWire(),
  Digit2: () => ui.h.lookInsideFet(),
  KeyB: () => ui.h.lookInsideBios(),
  KeyK: () => ui.h.lookInsideChipset(),
  KeyY: () => ui.h.lookInsideKeyboard(),
  KeyJ: () => ui.h.lookInsideSsdCtrl(),
  KeyO: () => pressPowerButton(),
  Digit3: () => ui.h.lookInsidePsu(),
  Digit4: () => togglePlug(),
  KeyH: () => ui.h.resetView(),
  KeyM: () => document.querySelector('#btn-sound').click(),
  KeyT: () => ui.h.toggleTour('key'),
  KeyS: () => ui.h.toggleTour('snake'),
  KeyL: () => ui.h.toggleTour('save'),
  KeyE: () => ui.h.toggleEcc(),
  KeyZ: () => ui.h.cosmicRay('ram'),
  KeyX: () => ui.h.cosmicRay('flash'),
  KeyQ: () => ui.h.noiseOnLink(),
  KeyW: () => ui.h.toggleTour('boot'),
  KeyV: () => ui.toggleClean(),
  KeyA: () => ui.toggleSimple(),
  KeyC: () => clickContinue(),
  KeyD: () => ui.h.toggleTour('power'),
};
// The explainer about wires is its own small page over this one. #wire in the address opens it.
const wireView = buildWireView();
if (location.hash === '#wire') wireView.open();

window.addEventListener('keydown', (e) => {
  if (wireView.isOpen()) return; // its keys are its own, not the toy PC's
  if (e.target instanceof HTMLInputElement && e.target.type !== 'range') return;
  if (e.altKey && SHORTCUTS[e.code]) {
    e.preventDefault();
    SHORTCUTS[e.code]();
    return;
  }
  if (e.repeat) return;
  board.pressVisual(e.code); // light the matching 3D key, modifiers included
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const usage = CODE_TO_USAGE[e.code];
  if (usage === undefined) return; // Shift and friends are bits, not key codes
  e.preventDefault();
  receipt.start(`Key ${e.shiftKey ? 'Shift+' : ''}${keyName(e.code)}`, machine);
  machine.pressKey(usage, e.shiftKey ? SHIFT : 0);
});

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  composer.setSize(window.innerWidth, window.innerHeight);
  reframe();
});

// --- frame loop --------------------------------------------------------------------------------
const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

let last = performance.now();
let lastScreen = 0;
let lastBeam = -1;
let lastNoSignal = false;
let hoverFrame = 0;

// What the CPU die should show this frame.
const OP_WORDS = { '+': '+', '-': '−', cmp: 'vs', '&': 'AND' };
const dieTexts = { alu: 'idle', dec: '', at: 0 };
function dieState(ev, slow, phase, now) {
  const cpu = machine.cpu;
  // While a cycle is playing in slow motion, registers keep their old value until the moment the
  // new one is latched near the end of the tick.
  const latch = ev && ev.flow && ev.flow.alu ? 0.92 : 0.85;
  const regs = slow && ev && ev.before && phase < latch ? ev.before : cpu.snapshot();
  if (slow || now - dieTexts.at > 150) {
    dieTexts.at = now;
    const al = ev && ev.flow && ev.flow.alu;
    if (al) {
      dieTexts.alu = al.op === 'cmp' ? `${al.inA} vs ${al.inB}` : `${al.inA} ${OP_WORDS[al.op]} ${al.inB} = ${al.result}`;
    } else if (slow) {
      dieTexts.alu = 'idle';
    }
    dieTexts.dec = disassemble((a) => machine.peek(a), cpu.instrAddr, ui.addrNames).text;
  }
  const cc = ev && ev.cache;
  const activity = slow
    ? {
        biu: ev && ev.kind !== 'internal' && !(cc && cc.hit) ? 1 : 0,
        cache: cc ? 1 : ev && ev.snoop ? 0.8 : 0,
        alu: ev && ev.flow && ev.flow.alu ? 1 : 0,
        dec: ev && ev.phase === 'fetch' ? 1 : 0.25,
      }
    : { biu: 0.7, alu: 0.45, dec: 0.6, cache: machine.cache.enabled ? 0.6 : 0 };
  return { regs, texts: { alu: dieTexts.alu, dec: dieTexts.dec }, activity, cache: cacheView(ev, slow) };
}

// What the cache block on the die shows: its lines, and which one this tick touched.
function cacheView(ev, slow) {
  const c = machine.cache;
  let active = null;
  if (slow && ev) {
    const cc = ev.cache;
    if (ev.snoop) active = { line: ev.snoop.line, kind: 'snoop' };
    else if (cc && cc.hit) active = { line: cc.line, kind: 'hit' };
    else if (cc && cc.write) active = cc.updated ? { line: cc.line, kind: 'write' } : null;
    else if (cc) active = { line: cc.line, kind: 'miss' };
  }
  return {
    enabled: c.enabled,
    hits: c.hits,
    misses: c.misses,
    active,
    lines: c.lines.map((l, i) => ({ valid: l.valid.slice(), data: Array.from(l.data), base: l.tag < 0 ? -1 : c.base(i) })),
  };
}

// What the SSD's flash cells show: the open file (or the first one), and the byte last read or
// programmed. While a block is being erased, the old contents drain away.
// The NAND cells show the physical page the SSD touched last (a block's 32 bytes), or block 2.
function ssdState() {
  if (!board.nandGroup.visible) return null;
  const fl = machine.flash;
  const busy = machine.dma.active;
  if (busy && fl.op === 'erase') return { bytes: fl.old || new Uint8Array(32).fill(0xff), at: -1, name: `erase block ${fl.block}`, op: 'erase', drain: fl.progress };
  const ppage = fl.ppage >= 0 && fl.ppage !== undefined ? fl.ppage : machine.ftl.map[2];
  const bytes = machine.ftl.flash.subarray(ppage * 32, ppage * 32 + 32);
  const lba = machine.ftl.owner[ppage];
  return { bytes, at: fl.op ? fl.at : -1, name: `page ${ppage} (block ${lba})`, op: busy ? fl.op : null };
}

// What the BIOS chip shows: the byte it is sending right now (in slow motion, bit by bit as the
// SPI clock ticks), or the last one it sent.
let lastRomRead = null;
function biosState(cur, slow, phase) {
  if (!board.biosGroup.visible) return null;
  const now = slow && cur && cur.route && cur.route.dev === 'rom' && cur.kind === 'read';
  const w = SPI_WINDOW;
  const progress = now ? Math.max(0, Math.min(1, (phase - w.t0) / (w.t1 - w.t0))) : 1;
  return { read: now ? { addr: cur.addr, data: cur.data } : lastRomRead, rom: machine.rom, progress, powered: machine.powered };
}

// What the RAM chips' capacitors show: their charge right now, and what this tick did to the RAM.
// At full speed each event is shown once, so a refresh flashes instead of sticking.
let lastDramEvent = null;
function dramState(cur, slow, phase) {
  if (!board.ramInside.visible()) return null;
  const fresh = cur !== lastDramEvent;
  lastDramEvent = cur;
  const touch = cur && cur.dram && (slow || fresh) ? cur.dram : null;
  const now = slow && cur ? cur.cycle + phase : machine.cycle;
  return { dram: machine.dram, ram: machine.ram, now, touch, powered: machine.powered };
}

// How a serial wire's bits look at true scale (1 scene unit is about 1 cm; see LINKS in signals.js).
function bitScale(l) {
  const len = (u) => (u >= 100 ? `${(u / 100).toFixed(u >= 1000 ? 1 : 2)} m` : `${u.toFixed(1)} cm`);
  const head = `True to scale for ${l.link}: one bit is ${len(l.bitLen)} long here`;
  if (l.bitLen >= l.len) return `${head}, longer than this whole ${len(l.len)} wire, so the entire wire is one level at a time and flips between 0 and 1 all at once.`;
  return `${head}, so this ${len(l.len)} wire holds about ${Math.round(l.len / l.bitLen)} bits at once, each patch of copper at its own voltage.`;
}

const REG_BITS = { pc: 16, sp: 16, x: 16, y: 16, tmp: 16, ir: 8, a: 8, b: 8 };
function regTooltip(reg) {
  const cpu = machine.cpu;
  if (reg === 'flags') return `Z = ${cpu.z ? 1 : 0}   C = ${cpu.c ? 1 : 0}`;
  const v = cpu[reg];
  const bits = REG_BITS[reg];
  const hex = v.toString(16).toUpperCase().padStart(bits / 4, '0');
  let extra = '';
  if (reg === 'ir') extra = ` = ${disassemble(() => v, 0).text.split(' ')[0]}`;
  else if (bits === 8 && v >= 32 && v < 127) extra = ` = "${String.fromCharCode(v)}"`;
  return `$${hex} = ${v} = ${v.toString(2).padStart(bits, '0')}${extra}`;
}

function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;

  advance(dt);
  signals.endFrame(dt);
  signals.easeFocus(dt);
  simpleMix += ((ui.simple ? 1 : 0) - simpleMix) * (1 - Math.exp(-dt / 0.25));
  tour.onFrame(dt);
  ui.setTour(tour.active ? tour.name : null);
  document.body.classList.toggle('waiting', tour.waiting);
  document.body.classList.toggle('strayed', tour.active && strayed());
  document.body.classList.toggle('holding', sim.holdAt !== null && sim.t >= sim.holdAt - 1e-6);
  runAutopilot();

  const phase = sim.t - Math.floor(sim.t);
  const effectiveHz = sim.stepTarget !== null ? stepRate() : sim.running ? sim.hz : 0;
  // k blends from "watch single pulses" (0) to "everything is a blur" (1).
  const k = smooth(6, 60, effectiveHz || 0);
  const slow = k < 0.5;
  sound.frame(effectiveHz);

  // Chip glow: the current cycle when slow, the average when fast. The clock always ticks.
  const hits = {};
  const cur = signals.lastEvent;
  const keysFor = (ev) => {
    if (!ev) return {};
    const r = ev.route;
    return {
      cpu: ev.flow && ev.flow.sleep ? 0.04 : 1, // asleep: the core goes dark
      // (The simple view does not flash the whole stick for a refresh.)
      ram: (r && r.dev === 'ram') || ev.dma || (ev.dram && !(ui.simple && ev.dram.who === 'refresh' && !ev.dram.beats)) ? 1 : 0,
      chipset: (r && r.link === 'dmi') || ev.dma ? 1 : 0,
      bios: r && r.dev === 'rom' ? 1 : 0,
      ssd: (r && r.dev === 'ssd') || ev.dma ? 1 : 0,
      gpu: r && r.link === 'pcie' ? 1 : 0,
      vram: r && r.dev === 'vram' && ev.kind === 'write' ? 1 : 0,
    };
  };
  const slowHits = keysFor(cur);
  for (const id of ['cpu', 'ram', 'chipset', 'bios', 'ssd', 'gpu', 'vram']) {
    hits[id] = (slowHits[id] || 0) * (1 - k) + (signals.chipHits[id] || 0) * k;
  }
  if (machine.cpu.halted) hits.cpu = 0;
  hits.clock = cur && cur.kind !== 'power' ? (cur.cycle % PLL_MULT < PLL_MULT / 2 ? 1 : 0.15) * (1 - k) + 0.5 * k : sampleLine({ act: { type: 2, t0: 0, t1: 0.5, tt: 0, wrap: 1, from: 0 }, kind: 'window' }, 0, phase) * (1 - k) + 0.5 * k;
  // The crystal only oscillates once the power-up sequence reaches it.
  if (!machine.powered || (cur && cur.kind === 'power' && cur.stage < STAGE.clock)) hits.clock = 0;

  // Hover (raycast at most every other frame).
  if (pointerInside && !flight && (hoverFrame++ & 1) === 0) hover = pick();
  if (!pointerInside) hover = null;
  const hoverLine = hover && hover.kind === 'line' ? hover.line : null;
  const hoverChip = hover && hover.kind === 'chip' ? hover.id : null;

  // How far the CPU lid has faded: gone once the camera is within about 5 units of the chip.
  const gpuReveal = 1 - smooth(2.6, 4.2, camera.position.distanceTo(board.gpuCenter));
  board.setGpuReveal(gpuReveal);
  const nandReveal = 1 - smooth(1.6, 3.0, camera.position.distanceTo(board.nandCenter));
  board.setNandReveal(nandReveal);
  const dramReveal = board.ramInside.setCamera(camera.position);
  const vrmReveal = board.vrmInside.setCamera(camera.position, { phase: tourZoom('vrmPhase'), fet: tourZoom('fet') });
  const psuReveal = board.psuInside.setCamera(camera.position, tourZoom('psuIn'));
  const ssdCtrlReveal = 1 - smooth(3.45, 3.9, camera.position.distanceTo(SSD_CTRL));
  ssdCtrlView.setReveal(ssdCtrlReveal);
  ssdCtrlView.update({ ftl: machine.ftl, ev: cur && cur.ssd ? cur.ssd : null, powered: machine.powered });
  const kbdReveal = 1 - smooth(24, 27, camera.position.distanceTo(board.keyboardCenter));
  board.keyboard.setReveal(kbdReveal);
  board.keyboard.updateInside(cur && cur.kbd ? cur.kbd : null, machine.powered, machine.kbd.down);
  const chipsetReveal = 1 - smooth(4.3, 5.8, camera.position.distanceTo(board.chipsetCenter));
  board.setChipsetReveal(chipsetReveal);
  const biosReveal = 1 - smooth(2.75, 3.8, camera.position.distanceTo(board.biosCenter));
  board.setBiosReveal(biosReveal);
  const m6502Reveal = 1 - smooth(2.3, 3.5, camera.position.distanceTo(m6502.dieCenter));
  m6502.setReveal(m6502Reveal);
  m6502.update(dt);
  const gateReveal = 1 - smooth(1.15, 1.9, camera.position.distanceTo(board.aluCenter));
  board.setReveal(1 - smooth(5.5, 8.5, camera.position.distanceTo(CPU_CENTER)), gateReveal);
  // Up close, wires are many pixels wide, so full-strength bloom would wash everything out.
  const closeUp = Math.max(gateReveal, gpuReveal * 0.8, nandReveal, dramReveal, m6502Reveal, biosReveal, chipsetReveal * 0.7, kbdReveal * 0.6, ssdCtrlReveal * 0.7, vrmReveal.phase * 0.7, vrmReveal.fet, psuReveal * 0.8);
  // These close-ups come with a panel to read, so the color key and the receipt step aside.
  document.body.classList.toggle('reading', Math.max(vrmReveal.phase, vrmReveal.fet, psuReveal, board.ramInside.eccOpen()) > 0.5);
  bloom.strength = BLOOM.strength - 0.28 * closeUp;
  bloom.threshold = BLOOM.threshold + 0.2 * closeUp;
  // The near clipping plane follows the zoom: tiny when peering at gates, larger out on the
  // board so distant surfaces do not flicker.
  const near = Math.min(0.3, Math.max(0.002, camera.position.distanceTo(controls.target) * 0.02));
  if (Math.abs(near - camera.near) / camera.near > 0.1) {
    camera.near = near;
    camera.updateProjectionMatrix();
  }

  // The GPU's beam: draw everything scanned up to this instant. The GPU leaves reset together
  // with the CPU (its PCIe reset is released with RESET#), so its clock of scanned slices only
  // starts once the power-up stages are over; until then the monitor has no signal.
  const gpuTicks = Math.max(0, sim.t - POWER_UP.length);
  const gpuDone = Math.max(0, sim.executed - POWER_UP.length);
  const beamSlice = Math.min(Math.floor(gpuTicks * SLICES_PER_TICK), gpuDone * SLICES_PER_TICK);
  const noSignal = machine.powered && machine.powerStage < POWER_UP.length;
  scanout.drawTo(machine.vram, beamSlice);
  const gpuState = board.gpuDieGroup.visible
    ? { beam: sliceInfo(machine.vram, beamSlice), activity: { host: hits.gpu || 0, vram: Math.max(0.4, hits.vram || 0) } }
    : null;

  const hoverId = hover ? (hover.kind === 'reg' ? `reg.${hover.reg}` : hover.kind === 'chip' ? hover.id : null) : null;
  runPsu(dt, effectiveHz > 0 && sim.holdAt === null);
  const powerState = { power, psu, on: machine.powered, tick: cur ? cur.cycle : 0, running: effectiveHz > 0 && sim.holdAt === null };
  board.update({ simple: simpleMix, phase, k, dt, hits, hoverLine, hoverChip: hoverId, gpuState, powerState, ssdState: ssdState(), dramState: dramState(cur, slow, phase), biosState: biosState(cur, slow, phase), chipsetState: board.chipsetGroup.visible ? { machine, ev: cur, slow, now, powered: machine.powered } : null, dieState: board.dieGroup.visible ? dieState(cur, slow, phase, now) : null });

  // Paint the monitor from the scanned pixels.
  const beam = slow ? sliceInfo(machine.vram, beamSlice) : null;
  const beamKey = beam ? beam.slice : -1;
  if ((scanout.changed || beamKey !== lastBeam || noSignal !== lastNoSignal) && now - lastScreen > 33) {
    scanout.changed = false;
    lastBeam = beamKey;
    lastNoSignal = noSignal;
    lastScreen = now;
    board.drawScreen(scanout.pixels, noSignal ? null : beam, { noSignal });
  }

  updateTags(phase, slow);
  ui.frame(now, cur, slow, sim.hz, phase, signals.lastPackets, machine.powered);
  ui.renderReceipt(receipt.current, now);

  if (hover) {
    if (hover.kind === 'line') {
      const l = hover.line;
      let value;
      if (slow) {
        const v = sampleLine(l, hover.at, phase);
        value = `Right here, right now: ${v ? '1 (lit)' : '0 (dark)'}`;
      } else {
        value = `Busy: lit about ${Math.round(Math.min(1, l.avg * (l.kind === 'serial' ? 2.6 : 1)) * 100)}% of the time`;
      }
      ui.tooltip({ title: l.name, value, text: l.bitLen ? `${l.desc} ${bitScale(l)}` : l.desc }, pointerPx.x, pointerPx.y);
    } else if (hover.kind === 'chip') {
      ui.tooltip({ title: hover.info.title, text: hover.info.text }, pointerPx.x, pointerPx.y);
    } else if (hover.kind === 'plug') {
      ui.tooltip({ title: 'Wall plug', text: psu.plugged ? 'Click to yank it out. The PSU\'s big capacitor keeps the PC alive for a moment: plug it back in quickly enough and the PC never notices.' : 'Click to plug it back in.' }, pointerPx.x, pointerPx.y);
    } else if (hover.kind === 'gate') {
      const v = slow ? sampleLine(hover.line, 0, phase) : null;
      const value = v === null ? 'Switching too fast to read' : `Output right now: ${v}`;
      ui.tooltip({ title: hover.title, value, text: hover.text }, pointerPx.x, pointerPx.y);
    } else if (hover.kind === 'reg') {
      ui.tooltip({ title: hover.title, value: regTooltip(hover.reg), text: hover.text }, pointerPx.x, pointerPx.y);
    } else if (hover.kind === 'key') {
      const value = hover.modifier
        ? `Modifier: bit ${Math.log2(hover.modifier)} of the report's first byte`
        : hover.usage !== undefined
          ? `USB key code $${hover.usage.toString(16).toUpperCase().padStart(2, '0')}`
          : '';
      const text = hover.modifier ? 'Not a key code at all. Click to latch it for the next key.' : 'Click to press it.';
      ui.tooltip({ title: `${hover.label} key`, value, text }, pointerPx.x, pointerPx.y);
    }
    canvas.style.cursor = hover.kind === 'line' ? 'help' : 'pointer';
  } else {
    ui.tooltip(null);
    canvas.style.cursor = '';
  }

  updateFlight(dt);
  controls.update();
  composer.render();
  requestAnimationFrame(frame);
}

// The computer starts switched off: press the power button.
machine.powerOff();
board.setMonitor(false, true);
board.drawScreen(scanout.pixels, null);
ui.setPower(false);
requestAnimationFrame(frame);

// Handle for poking at things from the browser console, e.g. prettyPC.machine.cpu.a
window.prettyPC = { board, power, psu, machine, signals, sim, camera, controls, flyTo, tour, THREE, m6502 };
