// The on-screen panels: time warp controls, narrator, CPU registers, program listing, legend,
// and the hover tooltip. Plain DOM; main.js wires it to the simulation.

import { DEVICE_NAMES } from './machine.js';
import { disassemble } from './cpu.js';
import { explainPacket } from './explain.js';
import { ddrSay } from './ddr.js';
import { POWER_UP } from './power.js';

const $ = (sel) => document.querySelector(sel);
const hex = (v, n) => '$' + v.toString(16).toUpperCase().padStart(n, '0');
const bin8 = (v) => v.toString(2).padStart(8, '0');
const charName = (v) => (v >= 32 && v < 127 ? `"${String.fromCharCode(v)}"` : '');

// Slider position 0..1 maps to 0.1 Hz .. 1 MHz on a log scale.
export const MIN_HZ = 0.1;
export const MAX_HZ = 1e6;
export const sliderToHz = (v) => MIN_HZ * Math.pow(MAX_HZ / MIN_HZ, v);
export const hzToSlider = (hz) => Math.log(hz / MIN_HZ) / Math.log(MAX_HZ / MIN_HZ);

export function formatHz(hz) {
  if (hz >= 1e6) return `${(hz / 1e6).toFixed(hz >= 1e7 ? 0 : 2)} MHz`;
  if (hz >= 1e3) return `${(hz / 1e3).toFixed(hz >= 1e5 ? 0 : 1)} kHz`;
  if (hz >= 10) return `${hz.toFixed(0)} Hz`;
  return `${hz.toFixed(hz >= 1 ? 1 : 2)} Hz`;
}

function bigNumber(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} billion`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} million`;
  return Math.round(n).toLocaleString('en-US');
}

// What the program is up to, keyed by the nearest label at or before the current instruction.
const ACTIVITY = {
  reset: 'Powering on: the BIOS is starting up',
  post: 'POST: testing RAM, row by row ($55, then $AA)',
  p_page: 'POST: testing RAM, row by row ($55, then $AA)',
  p_row: 'POST: testing RAM, row by row ($55, then $AA)',
  p_bad: 'POST: a RAM byte read back wrong!',
  p_fail: 'POST failed: RAM is broken, halting',
  menu: 'Shell (a user program): drawing the menu',
  m_ent: 'Shell: asking the kernel for each directory entry (DIRENT) and listing the apps',
  m_next: 'Shell: asking the kernel for each directory entry (DIRENT) and listing the apps',
  m_done: 'Shell: the menu is drawn',
  crashed: 'Shell: the last program was killed; waiting for a key',
  quit: 'The program is done: EXIT syscall, back to the shell',
  ustart: 'Kernel: starting task 0 afresh, in user mode',
  fault: 'Kernel: a program broke the rules (protection fault). Killing it',
  f_dev: 'Kernel: a program broke the rules (protection fault). Killing it',
  f_ins: 'Kernel: a program broke the rules (protection fault). Killing it',
  f_say: 'Kernel: saying why the program was killed',
  sys_exit: 'Syscall EXIT: the program is done',
  sys_dirent: 'Syscall DIRENT: copying one directory entry to the program',
  de_l: 'Syscall DIRENT: copying one directory entry to the program',
  uptr: 'Kernel: checking that an address the program handed over is its own',
  bad_ptr: 'Kernel: refusing an address that is not the program\'s',
  rogue: 'ROGUE is starting',
  r_loop: 'ROGUE: waiting for you to pick a rule to break',
  r_kbd: 'ROGUE: reading the keyboard controller directly (not allowed)',
  r_kern: 'ROGUE: writing to the kernel\'s memory (not allowed)',
  r_di: 'ROGUE: turning interrupts off (not allowed)',
  choose: 'Shell: waiting for you to pick an app',
  c_ent: 'Shell: finding the app you picked in the directory',
  c_next: 'Shell: finding the app you picked in the directory',
  c_found: 'Shell: asking the kernel to read the app into RAM',
  run: 'Jumping into the app',
  getkey: 'Asking the kernel for a key (syscall GETKEY)',
  pollkey: 'Asking the kernel for a key, without waiting (syscall POLLKEY)',
  kinit: 'Kernel: setting up its three tasks',
  pcienum: 'BIOS: looking for PCIe devices (Configuration Reads to each slot)',
  pe_slot: 'BIOS: looking for PCIe devices (Configuration Reads to each slot)',
  pe_gpu: 'BIOS: found a display device (class 3): the graphics card',
  pe_ssd: 'BIOS: found a storage device (class 1): the SSD',
  pe_bar: 'BIOS: sizing the device\'s window (BAR0), giving it an address, switching it on',
  pe_next: 'BIOS: on to the next slot',
  r_nogpu: 'BIOS: printing what it found',
  r_nossd: 'BIOS: printing what it found',
  ksave: 'Kernel: writing down where the running task\'s stack is',
  ks0: 'Kernel: writing down where the running task\'s stack is',
  ks1: 'Kernel: writing down where the running task\'s stack is',
  setret: 'Kernel: putting the answer into the task\'s saved A',
  sched: 'Kernel: choosing which task runs next',
  run0: 'Kernel: switching to task 0 (the shell or app)',
  run1: 'Kernel: switching to task 1 (the clock)',
  resume: 'Kernel: switching stacks and popping that task\'s registers back',
  setcur: 'Kernel: choosing which task runs next',
  sc_x: 'Kernel: choosing which task runs next',
  isr_t: 'Interrupt (vector 16, the timer): save the task, wake the clock',
  isr_k: 'Interrupt (vector 17, the keyboard): save the task, move the key into the mailbox',
  isr_d: 'Interrupt (vector 18, the SSD): save the task; the SSD finished a command',
  d_wake: 'Interrupt: the SSD is done, task 0 may run again',
  k_mask: 'Interrupt: mailbox full, masking the keyboard at the interrupt controller',
  eoi: 'Interrupt: end of interrupt, then the scheduler picks who runs',
  isr_sp: 'Spurious interrupt: the request went away before the CPU asked; nothing to do',
  sys_getkey: 'Syscall GETKEY: if no key is waiting, this task sleeps and another runs',
  sys_pollkey: 'Syscall POLLKEY: is a key waiting?',
  takekey: 'Kernel: taking the key from the mailbox',
  tk_raw: 'Kernel: looking up which character that USB key code means',
  tk_x: 'Kernel: back to the syscall',
  sys_open: 'Syscall OPEN: looking a name up in the directory',
  o_ent: 'Syscall OPEN: looking a name up in the directory',
  o_ch: 'Syscall OPEN: comparing names letter by letter',
  o_end: 'Syscall OPEN: found it',
  o_next: 'Syscall OPEN: trying the next directory entry',
  sys_read: 'Syscall READ: the disk driver tells the SSD what to copy into RAM',
  sys_write: 'Syscall WRITE: the disk driver tells the SSD what to save',
  dmago: 'Disk driver: "go". This task sleeps until the SSD is done',
  dmaaddr: 'Disk driver: telling the SSD where in RAM',
  sys_full: 'Syscall FULL: who owns the screen corner',
  sys_sleep: 'Syscall SLEEP: the clock sleeps until the next timer tick',
  clock: 'Task 1, the clock: turning the spinner in the corner',
  idle: 'Task 2, idle: nobody has anything to do, so the CPU sleeps (WAI)',
  calc: 'The calculator app is starting',
  snake: 'Snake is starting',
  s_loop: 'Snake: waiting between moves (and checking the keyboard)',
  s_wait1: 'Snake: waiting between moves (and checking the keyboard)',
  s_nokey: 'Snake: waiting between moves (and checking the keyboard)',
  s_move: 'Snake: working out where the head goes next',
  s_ck4: 'Snake: checking for walls',
  s_ckv: 'Snake: checking for walls',
  s_peek: 'Snake: asking the GPU what is on screen at the new spot',
  s_eat: 'Snake: eating! Growing longer',
  s_grow: 'Snake: drawing the snake in its new spot',
  s_food: 'Snake: placing new food on an empty spot',
  s_steer: 'Snake: turning',
  s_st4: 'Snake: turning',
  s_st8: 'Snake: turning',
  s_st2: 'Snake: turning',
  s_set: 'Snake: turning (but never straight back)',
  s_sx: 'Snake: turning',
  s_dead: 'Snake: game over',
  type: 'The typewriter is starting',
  t_loop: 'Typewriter: waiting for you to type',
  t_wrap: 'Typewriter: moving the cursor',
  t_enter: 'Typewriter: starting a new line',
  t_back: 'Typewriter: backspace',
  t_save: 'Typewriter (F2): getting ready to save',
  t_s1: 'Typewriter: reading the screen back from the GPU into RAM',
  t_sdma: 'Typewriter: telling the SSD to save the note by itself (DMA)',
  t_load: 'Typewriter (F3): asking the SSD for the saved note',
  t_l1: 'Typewriter: copying the loaded note from RAM onto the screen',
  t_none: 'Typewriter: the flash is still erased, nothing was saved',
  t_home: 'Typewriter: putting the cursor back',
  print: 'Drawing text on the screen',
  pdone: 'Drawing text on the screen',
  cls: 'Clearing the screen',
  clrn: 'Clearing the screen',
  clrl: 'Clearing the screen',
  clrrow2: 'Clearing the screen',
  new: 'Getting ready for a new calculation',
  fresh: 'Getting ready for a new calculation',
  main: 'Figuring out which key you pressed',
  dispatch: 'Figuring out which key you pressed',
  digit: 'Adding the digit to the number you are typing',
  opkey: 'Remembering which operation you picked',
  equals: 'Working out the answer',
  apply: 'Doing the math',
  doadd: 'Adding',
  dosub: 'Subtracting',
  astore: 'Saving the result',
  aret: 'Doing the math',
  domul: 'Multiplying, by adding over and over',
  mloop: 'Multiplying, by adding over and over',
  mdone: 'Multiplying, by adding over and over',
  mul10: 'Multiplying by 10 to make room for the next digit',
  m10x: 'Multiplying by 10 to make room for the next digit',
  printnum: 'Turning the answer into digits (dividing by subtracting)',
  pdigit: 'Turning the answer into digits (dividing by subtracting)',
  pdl: 'Turning the answer into digits (dividing by subtracting)',
  pdd: 'Turning the answer into digits (dividing by subtracting)',
  pout: 'Putting a digit on screen',
  pret: 'Turning the answer into digits (dividing by subtracting)',
  error: 'The answer does not fit in 8 bits: showing ERR',
  done: 'Waiting for a key to start over',
};

export class UI {
  constructor(machine, handlers) {
    this.machine = machine;
    this.h = handlers;
    this.lastListingAddr = -1;
    this.lastScroll = 0;
    this.lastText = 0;

    // Labels per program image ("rom" or an app), for "what is the program doing" and for
    // naming addresses in disassembly. Several apps share addresses, so the image matters.
    const labelImage = new Map();
    for (const row of machine.asm.listing) if (row.label) labelImage.set(row.label, row.image);
    this.codeLabels = [...machine.asm.symbols.entries()]
      .filter(([name]) => ACTIVITY[name])
      .map(([name, addr]) => ({ name, addr, image: labelImage.get(name) }))
      .sort((a, b) => a.addr - b.addr);
    this.namesByImage = new Map();
    for (const [name, addr] of machine.asm.symbols) {
      const image = labelImage.get(name) || 'const';
      if (!this.namesByImage.has(image)) this.namesByImage.set(image, new Map());
      const names = this.namesByImage.get(image);
      if (!names.has(addr)) names.set(addr, name);
    }

    this.buildControls();
    this.buildListing();
  }

  buildControls() {
    const slider = $('#speed');
    slider.addEventListener('input', () => this.h.setHz(sliderToHz(slider.value / 1000)));
    $('#btn-pause').addEventListener('click', () => this.h.togglePause());
    $('#btn-tick').addEventListener('click', () => this.h.stepTick());
    $('#btn-instr').addEventListener('click', () => this.h.stepInstruction());
    $('#btn-reset').addEventListener('click', () => this.h.reboot());
    $('#btn-view').addEventListener('click', () => this.h.resetView());
    $('#btn-inside').addEventListener('click', () => this.h.lookInside());
    $('#btn-power').addEventListener('click', () => this.h.togglePower());
    $('#btn-gates').addEventListener('click', () => this.h.lookAtGates());
    $('#btn-gpu').addEventListener('click', () => this.h.lookInsideGpu());
    $('#btn-ram').addEventListener('click', () => this.h.lookInsideRam());
    $('#btn-wire').addEventListener('click', () => this.h.explainWire());
    $('#btn-psu').addEventListener('click', () => this.h.lookInsidePsu());
    $('#btn-plug').addEventListener('click', () => this.h.togglePlug());
    $('#btn-vrm').addEventListener('click', () => this.h.lookInsideVrm());
    $('#btn-fet').addEventListener('click', () => this.h.lookInsideFet());
    $('#btn-ssd').addEventListener('click', () => this.h.lookInsideSsd());
    $('#btn-6502').addEventListener('click', () => this.h.lookInside6502());
    $('#btn-bios').addEventListener('click', () => this.h.lookInsideBios());
    $('#btn-chipset').addEventListener('click', () => this.h.lookInsideChipset());
    $('#btn-kbd').addEventListener('click', () => this.h.lookInsideKeyboard());
    $('#btn-receipt').addEventListener('click', () => this.h.countFromNow());
    $('#btn-ssdctrl').addEventListener('click', () => this.h.lookInsideSsdCtrl());
    $('#btn-refresh').addEventListener('click', () => this.h.toggleRefresh());
    $('#btn-ecc').addEventListener('click', () => this.h.toggleEcc());
    $('#btn-ray-ram').addEventListener('click', () => this.h.cosmicRay('ram'));
    $('#btn-ray-ssd').addEventListener('click', () => this.h.cosmicRay('flash'));
    $('#btn-noise').addEventListener('click', () => this.h.noiseOnLink());
    $('#btn-cache').addEventListener('click', () => this.h.toggleCache());
    $('#btn-pipe').addEventListener('click', () => this.h.togglePipeline());
    $('#btn-tour').addEventListener('click', () => this.h.toggleTour('key'));
    $('#btn-tour-snake').addEventListener('click', () => this.h.toggleTour('snake'));
    $('#btn-tour-save').addEventListener('click', () => this.h.toggleTour('save'));
    $('#btn-tour-boot').addEventListener('click', () => this.h.toggleTour('boot'));
    $('#btn-tour-power').addEventListener('click', () => this.h.toggleTour('power'));
    $('#btn-auto').addEventListener('click', () => this.setAutopilot(this.h.toggleAutopilot()));
    $('#btn-sound').addEventListener('click', () => {
      const on = this.h.toggleSound();
      $('#btn-sound').textContent = on ? 'Sound: on' : 'Sound: off';
      $('#btn-sound').classList.toggle('on', on);
    });
    this.touring = null;
    document.querySelectorAll('[data-hz]').forEach((b) =>
      b.addEventListener('click', () => this.h.setHz(Number(b.dataset.hz))),
    );
    $('#btn-panel').addEventListener('click', () => {
      document.body.classList.toggle('hide-cpu');
      this.saveLayout();
    });

    // Collapsible panels and the "hide everything" view, remembered between visits.
    document.querySelectorAll('[data-collapse]').forEach((b) =>
      b.addEventListener('click', () => this.togglePanel(b.dataset.collapse)),
    );
    document.querySelectorAll('[data-clean]').forEach((b) => b.addEventListener('click', () => this.toggleClean()));
    document.querySelectorAll('[data-simple]').forEach((b) => b.addEventListener('click', () => this.toggleSimple()));
    this.loadLayout();
    // On narrow windows the CPU panel stops above the receipt (see the CSS), so it needs to know
    // how tall the receipt is right now (it grows and collapses).
    const receiptBox = $('#receipt');
    new ResizeObserver(() => document.documentElement.style.setProperty('--receipt-h', `${receiptBox.offsetHeight}px`)).observe(receiptBox);
  }

  togglePanel(id) {
    const panel = document.getElementById(id);
    const collapsed = panel.classList.toggle('collapsed');
    const btn = panel.querySelector(`[data-collapse="${id}"]`);
    if (btn && btn.textContent !== '×') btn.textContent = collapsed ? '+' : '−';
    this.saveLayout();
  }

  toggleClean() {
    document.body.classList.toggle('clean');
    this.saveLayout();
  }

  // The simple view fades the housekeeping (see story.js), leaves routine packets out of the
  // list, and tells the tours in plain words. It is on until the reader asks for everything.
  setSimple(on) {
    this.simple = on;
    this.shownPackets = null; // list them again, in the new way
    document.body.classList.toggle('simple', on);
    for (const b of document.querySelectorAll('[data-simple]')) {
      b.textContent = on ? 'Show everything' : 'Simple view';
      b.title = on
        ? 'Alt+A: bring back every wire at full brightness, every packet, and the full technical detail'
        : 'Alt+A: fade the housekeeping (acknowledgments, "anything new?", RAM refresh, the clock) so the story stands out';
    }
    if (this.onSimple) this.onSimple();
  }

  toggleSimple() {
    this.setSimple(!this.simple);
    this.saveLayout();
  }

  saveLayout() {
    const layout = {
      collapsed: [...document.querySelectorAll('.panel.collapsed')].map((p) => p.id),
      clean: document.body.classList.contains('clean'),
      hideCpu: document.body.classList.contains('hide-cpu'),
      everything: !this.simple,
    };
    try {
      localStorage.setItem('prettypc.layout', JSON.stringify(layout));
    } catch {
      // Storage can be unavailable (private windows); the layout just will not be remembered.
    }
  }

  loadLayout() {
    let layout = null;
    try {
      layout = JSON.parse(localStorage.getItem('prettypc.layout') || 'null');
    } catch {
      layout = null;
    }
    this.setSimple(!(layout && layout.everything));
    if (!layout) {
      // First visit: the open color key would cover the controls on a short window, so it starts
      // collapsed there (a click on + opens it).
      const room = window.innerHeight - $('#controls').getBoundingClientRect().bottom;
      const key = $('#legend').offsetHeight; // 0 when the window is too narrow to show it
      if (key && room < key + 28) this.togglePanel('legend');
      return;
    }
    for (const id of layout.collapsed || []) if (document.getElementById(id)) this.togglePanel(id);
    document.body.classList.toggle('clean', !!layout.clean);
    document.body.classList.toggle('hide-cpu', !!layout.hideCpu);
    this.saveLayout();
  }

  // Which program an address belongs to right now: the BIOS, or the app loaded into RAM.
  imageAt(addr) {
    return addr < 0x1000 ? 'rom' : this.machine.appName || 'rom';
  }

  // Address -> name lookup for the code at `addr` (labels of that program, then constants).
  get addrNames() {
    const image = this.imageAt(this.machine.cpu.instrAddr);
    const own = this.namesByImage.get(image) || new Map();
    const rom = this.namesByImage.get('rom') || new Map();
    const consts = this.namesByImage.get('const') || new Map();
    return { get: (a) => own.get(a) || (a < 0x1000 ? rom.get(a) : undefined) || consts.get(a) };
  }

  buildListing() {
    const box = $('#listing');
    box.textContent = '';
    this.rowByAddr = new Map();
    for (const row of this.machine.asm.listing) {
      if (!row.label && !row.code && !row.comment) continue;
      const div = document.createElement('div');
      div.className = 'ln' + (row.isCode ? ' code' : '');
      const addr = document.createElement('span');
      addr.className = 'addr';
      addr.textContent = row.addr !== null && (row.isCode || row.label) ? row.addr.toString(16).toUpperCase().padStart(4, '0') : '';
      const label = document.createElement('span');
      label.className = 'lbl';
      label.textContent = row.label ? row.label + ':' : '';
      const code = document.createElement('span');
      code.className = 'op';
      code.textContent = row.code;
      const cmt = document.createElement('span');
      cmt.className = 'cmt';
      cmt.textContent = row.comment ? '; ' + row.comment : '';
      div.append(addr, label, code, cmt);
      box.appendChild(div);
      if (row.isCode) this.rowByAddr.set(`${row.image}:${row.addr}`, div);
    }
  }

  setSpeed(hz, running) {
    $('#speed').value = Math.round(hzToSlider(hz) * 1000);
    $('#hz').textContent = formatHz(hz);
    const slower = 3e9 / hz;
    $('#hz-note').textContent =
      `A 3 GHz CPU is ${bigNumber(slower)}× faster.` + (hz < 2 ? ` One tick every ${(1 / hz).toFixed(1)} s.` : '');
    $('#btn-pause').textContent = running ? 'Pause' : 'Play';
    $('#btn-pause').classList.toggle('on', !running);
    document.querySelectorAll('[data-hz]').forEach((b) => b.classList.toggle('on', Math.abs(Number(b.dataset.hz) - hz) / hz < 0.01));
  }

  // name: which tour is running ('key', 'snake') or null.
  setTour(name) {
    if (name === this.touring) return;
    this.touring = name;
    $('#btn-tour').textContent = name === 'key' ? 'Stop the tour' : 'Tour: a key press';
    $('#btn-tour').classList.toggle('on', name === 'key');
    $('#btn-tour-snake').textContent = name === 'snake' ? 'Stop the tour' : 'Tour: one Snake move';
    $('#btn-tour-snake').classList.toggle('on', name === 'snake');
    $('#btn-tour-save').textContent = name === 'save' ? 'Stop the tour' : 'Tour: saving to flash';
    $('#btn-tour-save').classList.toggle('on', name === 'save');
    $('#btn-tour-power').textContent = name === 'power' ? 'Stop the tour' : 'Tour: wall to CPU';
    $('#btn-tour-power').classList.toggle('on', name === 'power');
    $('#btn-tour-boot').textContent = name === 'boot' ? 'Stop the tour' : 'Tour: power on & POST';
    $('#btn-tour-boot').classList.toggle('on', name === 'boot');
  }

  // The wall plug. standby: whether the PSU's little 5 V supply still has power.
  setPlug(plugged, standby) {
    this.plugged = plugged;
    this.standby = standby;
    this.offShown = false;
    $('#btn-plug').textContent = plugged ? 'Yank the plug' : 'Plug it back in';
    $('#btn-plug').classList.toggle('warn', !plugged);
  }

  setPower(on) {
    $('#btn-power').textContent = on ? '⏻  Power off' : '⏻  Power on';
    $('#btn-power').classList.toggle('on', on);
    document.body.classList.toggle('powered-off', !on);
  }

  setAutopilot(on) {
    $('#btn-auto').textContent = on ? 'Snake autopilot: on' : 'Snake autopilot: off';
    $('#btn-auto').classList.toggle('on', on);
  }

  activity() {
    const m = this.machine;
    if (!m.powered || m.powerStage < POWER_UP.length) return 'Powering up';
    const pc = m.cpu.instrAddr;
    // The vectors are data, not code: no label describes them.
    if (pc === m.cpu.resetVector) return 'Power-on: reading the reset vector to find the BIOS';
    if (pc === m.cpu.irqVector) return 'Interrupt: reading the IRQ vector to find the handler';
    const image = this.imageAt(pc);
    let best = null;
    for (const l of this.codeLabels) {
      if (l.image === image && l.addr <= pc && (!best || l.addr >= best.addr)) best = l;
    }
    if (!best) return '';
    let text = ACTIVITY[best.name];
    if (best.name === 'load') text += ` (${Math.min(100, Math.round(this.machine.loadProgress() * 100))}%)`;
    return text;
  }

  // What happened inside the CPU chip this tick, as a path: "PC → address bus → out ...".
  describeInside(ev) {
    if (!ev) return '';
    const f = ev.flow;
    if (ev.kind === 'wait') return 'Nothing moves: the core is stalled while the bus interface holds the address and the memory controller works the DDR bus.';
    const name = (r) => {
      if (!r) return '';
      const half = /Lo$/.test(r) ? ' (low byte)' : /Hi$/.test(r) ? ' (high byte)' : '';
      return r.replace(/(Lo|Hi)$/, '').toUpperCase() + half;
    };
    if (ev.overlap) {
      let last = this.describeInside({ kind: 'internal', phase: 'execute', note: ev.overlap.note, flow: ev.overlap.flow });
      if (last === 'Nothing moves this tick.') last = 'The last step moves nothing inside.';
      else if (!last.endsWith('.')) last += '.';
      return `${last}   At the same time: PC → address bus → ${ev.cache && ev.cache.hit ? 'cache hit' : 'bus interface → out of the chip … opcode comes back'} → IR`;
    }
    if (ev.kind === 'read' && ev.cache) {
      const from = f.addrFrom ? name(f.addrFrom) : 'A fixed vector address, built into the CPU,';
      if (ev.cache.hit) return `${from} → address bus → cache: line ${ev.cache.line} has it! → data bus → ${name(f.dataTo)}. Nothing leaves the chip.`;
      return `${from} → address bus → cache: line ${ev.cache.line} misses → bus interface → out of the chip … byte comes back → data bus → ${name(f.dataTo)}, and a copy is kept in cache line ${ev.cache.line}`;
    }
    if (ev.kind === 'read') {
      const from = f.addrFrom ? name(f.addrFrom) : 'A fixed vector address, built into the CPU,';
      return `${from} → address bus → bus interface → out of the chip … byte comes back → data bus → ${name(f.dataTo)}`;
    }
    if (ev.kind === 'write') {
      const what = f.dataFrom ? name(f.dataFrom) : 'the flags';
      return `${name(f.addrFrom)} → address bus, ${what} → data bus → bus interface → out of the chip`;
    }
    if (f && f.alu) {
      const al = f.alu;
      const b = al.bFrom ? `${name(al.bFrom)} → data bus → ALU input B` : 'the number 1 → ALU input B';
      const out = al.out ? `answer ${al.result} → data bus → ${name(al.out)}` : 'only the flags keep the answer';
      const verb = { '+': 'adds', '-': 'subtracts', cmp: 'compares', '&': 'ANDs the bits' }[al.op];
      return `${al.inA} → ALU input A, ${b} (${al.inB}). The ALU ${verb}; ${out}`;
    }
    if (f && f.move) return `${name(f.move.from)} → data bus → ${name(f.move.to)}`;
    if (f && f.waking) return 'Power is coming back to the core and the PLL is relocking. No instructions yet.';
    if (f && f.sleep && f.cstate === 6) return 'The core is powered off (C6). Its registers are saved in a small always-on memory. Only the IRQ pin is being watched.';
    if (f && f.sleep) return 'The core\'s clock is stopped (C1): no instructions, no register changes. Only the IRQ pin is being watched.';
    if (f && f.irq) return 'The decoder saw the IRQ pin up between instructions, so instead of fetching the next one it starts the interrupt sequence.';
    return 'Nothing moves this tick.';
  }

  // Plain-language description of one clock cycle, plus what the cache and RAM chips did.
  describe(ev) {
    if (ev && ev.overlap) {
      const last = this.describeTick({ kind: 'internal', phase: 'execute', note: ev.overlap.note, flow: ev.overlap.flow, cycle: ev.cycle });
      const dis = disassemble((a) => this.machine.peek(a), ev.addr, this.addrNames).text;
      const from = ev.cache && ev.cache.hit ? 'the cache' : ev.addr < 0x1000 ? 'the BIOS chip' : 'RAM';
      return {
        main: `Two things at once (pipelining). ${last.main} Meanwhile the next instruction is fetched from ${from}: ${dis}`,
        sub: 'This last step of the instruction does not need the bus, so the bus interface fetches the next opcode during it instead of after it. The next instruction starts a tick sooner. A 6502 does exactly this.',
      };
    }
    const cc = ev && ev.cache;
    const where = (addr) => (addr < 0x1000 ? 'the BIOS chip' : 'RAM');
    if (cc && cc.hit) {
      return {
        main: `Cache hit! ${ev.note}: ${hex(ev.addr, 4)} is answered from the CPU's own cache (line ${cc.line}).`,
        sub: `Byte ${hex(ev.data, 2)} (${bin8(ev.data)}). No wires leave the CPU: the cache kept a copy from an earlier read. Without it this would be a trip across the board to ${where(ev.addr)}. (Here memory answers in one tick anyway; on a real PC RAM takes around a hundred CPU cycles, which is why caches matter so much.)`,
      };
    }
    let out = this.describeTick(ev);
    if (cc && !cc.hit && !cc.write) {
      const old = cc.evicted !== null && cc.evicted !== undefined ? ` Line ${cc.line} held ${hex(cc.evicted, 4)} and nearby bytes, which are thrown out.` : '';
      out = { main: `Cache miss. ${out.main}`, sub: `${out.sub} The cache did not have it, so the byte comes from memory and a copy is kept in line ${cc.line}.${old}` };
    } else if (cc && cc.write) {
      out = { main: out.main, sub: `${out.sub} Write-through: memory always gets the byte${cc.updated ? `, and the copy in cache line ${cc.line} is updated to match` : ''}.` };
    }
    if (ev && ev.snoop) {
      out = { main: out.main, sub: `${out.sub} The cache snooped this DMA write and dropped line ${ev.snoop.line}: its copy of ${hex(ev.snoop.addr, 4)} is out of date now.` };
    }
    if (ev && ev.pcie && ev.pcie.replay) {
      const r = ev.pcie.replay;
      return {
        main: `Noise! A bit flipped on lane ${r.lane % (r.link === 'pcie' ? 4 : 2)} of ${r.link === 'pcie' ? 'the graphics card link' : 'DMI'}. The packet is NAKed and sent again.`,
        sub: `The receiver recomputed the 32-bit LCRC and it did not match, so it dropped packet #${ev.pcie.seq} and answered NAK. The sender still had a copy in its replay buffer (it keeps every packet until it is ACKed) and sent it again; this time it checked out. ${this.describeTick(ev).main}`,
      };
    }
    const dr = ev && ev.dram;
    const ecc = this.eccSay(ev);
    if (ecc) return { main: ecc.main, sub: `${ecc.sub} ${out.main}` };
    if (!dr) return out;
    if (dr.lost && this.machine.dram.ecc) {
      return {
        main: `RAM row ${dr.rows ? dr.rows.join(', ') : dr.row} went too long without a refresh: ${dr.lost} bits leaked away.`,
        sub: 'Its capacitors fell below half, so the sense amps read those 1s as 0s. ECC is on, so a byte with one bad bit will be fixed when it is read; a byte with two will be caught (and stop the machine). Leaking capacitors tend to take several bits at once, so ECC only buys a little time.',
      };
    }
    if (dr.lost) {
      return {
        main: `Data lost! RAM row ${dr.rows ? dr.rows.join(', ') : dr.row} went too long without a refresh: ${dr.lost} bits came back as 0.`,
        sub: 'Its capacitors had leaked below half, so when the row was opened the sense amps read those 1s as 0s and wrote 0s back. Whatever was stored there is now corrupted. Reboot to recover.',
      };
    }
    if (dr.cmd === 'REF' || dr.cmd === 'PREA') {
      return { main: out.main, sub: `Also this tick, on the DDR bus: ${ddrSay(dr)}. ${dr.cmd === 'REF' ? 'Each bank reads that row and writes it straight back before the capacitors leak too far. ' : ''}${out.sub}` };
    }
    const who = (dr.who || (dr.beats && dr.beats.who)) === 'dma' ? ' (for the SSD)' : '';
    const cell = `On the DDR bus${who}: ${ddrSay(dr)}.`;
    return { main: out.main, sub: out.sub ? `${out.sub} ${cell}` : cell };
  }

  describeTick(ev) {
    if (!ev) return { main: 'Powering on…', sub: '' };
    if (ev.kind === 'power') return { main: ev.note, sub: ev.detail };
    if (ev.flash && ev.flash.op === 'erase') {
      return {
        main: `The SSD is erasing a flash block (${Math.round(ev.flash.progress * 100)}%).`,
        sub: 'Flash cannot overwrite a byte. First every cell in the block is drained of its trapped electrons, so every bit reads 1. Erasing is slow, so it takes several ticks. The CPU sleeps through it.',
      };
    }
    if (ev.dma && ev.dma.dir === 'write') {
      return {
        main: `The SSD is writing block ${ev.ssd ? ev.ssd.lba : '?'} by itself (DMA): RAM ${hex(ev.dma.addr, 4)} → byte ${hex(ev.dma.data, 2)}${charName(ev.dma.data) ? ' ' + charName(ev.dma.data) : ''}.`,
        sub: `${ev.dma.left} bytes to go. The SSD asks the CPU's memory controller for each byte (a Memory Read packet up through the chipset), gets it back, and programs it into a fresh flash page: electrons are pushed into exactly the cells whose bits are 0.`,
      };
    }
    if (ev.dma) {
      return {
        main: `The SSD is reading block ${ev.ssd ? ev.ssd.lba : '?'} into RAM by itself (DMA): ${hex(ev.dma.data, 2)} → ${hex(ev.dma.addr, 4)}.`,
        sub: `${ev.dma.left} bytes to go. The SSD sends Memory Write packets up through the chipset, and the CPU's memory controller writes them into RAM. The CPU core itself is ${ev.flow && ev.flow.sleep ? 'asleep' : 'busy with something else'}.`,
      };
    }
    if (ev.flow && ev.flow.fault && ev.flow.irq) {
      return {
        main: 'Protection fault! The program broke a rule, so the CPU stops it and hands over to the kernel.',
        sub: 'In user mode a program may only touch its own RAM, its stack, the screen, and the BIOS chip\'s library code, and may not turn interrupts off or halt the CPU. The CPU refused the access, then raised the fault: it switches to kernel mode, saves where the program was and why (a fault code), and jumps to the kernel\'s fault handler, which kills the program.',
      };
    }
    if (ev.flow && ev.flow.fault) {
      return {
        main: `REFUSED: ${ev.note.replace(/^.*REFUSED\.? ?/, '')}`,
        sub: 'The CPU checks every address against the memory protection while a program runs in user mode (the U flag). This access never leaves the chip. When the instruction ends, the CPU raises a protection fault.',
      };
    }
    if (ev.kind === 'wait') {
      return {
        main: `Waiting for RAM. ${ev.note.replace(/: waiting for RAM$/, '')}.`,
        sub: 'RAM is slow: the CPU handed the address to its memory controller, which has to send DDR commands and wait for the chips. The core stalls until the data comes back. (A real CPU waits around 100 cycles for RAM; that is why it has caches.)',
      };
    }
    if (ev.kind === 'internal') {
      if (ev.flow && ev.flow.waking) {
        return {
          main: `${ev.note}.`,
          sub: 'Deep sleep saves the most power, but it costs time to come back: the core\'s voltage has to come up, its PLL has to lock again, and its registers are restored from where C6 parked them. Operating systems pick how deep to sleep by guessing how long they will be idle.',
        };
      }
      if (ev.flow && ev.flow.sleep && ev.flow.cstate === 6) {
        return {
          main: 'Deep sleep (C6): the CPU core is switched off. Under half an amp.',
          sub: 'After a while asleep, the core saved its registers, cut its own power, and stopped its PLL. The VRM drops Vcore and sheds phases. Only a sliver of the chip still watches the IRQ wire. Waking will take a few ticks.',
        };
      }
      if (ev.flow && ev.flow.sleep) {
        return {
          main: 'The CPU is asleep (WAI, C1). The core\'s clock is gated off: nothing switches.',
          sub: 'It wakes on the very next tick when the chipset raises the IRQ wire. A switching transistor is what burns power, so a stopped clock saves most of it. If it stays asleep long enough it will go deeper, to C6.',
        };
      }
      if (ev.flow && ev.flow.irq) {
        return {
          main: 'IRQ! The chipset raised the interrupt wire.',
          sub: 'The CPU finished its instruction. Now it saves its place and its flags on the stack, then jumps to the interrupt handler, whose address is stored at the top of the BIOS chip.',
        };
      }
      return { main: `Inside the CPU: ${ev.note}.`, sub: 'No wires leave the CPU this tick. All the action is inside the chip.' };
    }
    const dev = DEVICE_NAMES[ev.route.dev];
    const a = hex(ev.addr, 4);
    const d = `${hex(ev.data, 2)} (${bin8(ev.data)})`;
    if (ev.kind === 'write') {
      if (ev.route.dev === 'vram') {
        return {
          main: `Writing ${charName(ev.data)} to the screen.`,
          sub: `CPU sends a PCIe packet: address ${a}, byte ${d}. The GPU stores it in VRAM; it appears on screen when the scanout beam next passes that spot.`,
        };
      }
      if (ev.route.dev === 'ssd') {
        return { main: `Asking the SSD to open file ${ev.data}.`, sub: `The chipset passes it on to the SSD controller, which finds where that file starts.` };
      }
      return { main: `${ev.note}: writing ${dev}.`, sub: `Address ${a}, byte ${d}.` };
    }
    if (ev.route.dev === 'kbd') {
      if (ev.addr === 0xf000) {
        return {
          main: ev.data ? 'Asking the keyboard controller "any key?" … Yes!' : 'Asking the keyboard controller "any key?" … Nope.',
          sub: `DMI packet to the chipset reading ${a}, answer ${d}.`,
        };
      }
      if (ev.addr === 0xf002) {
        return {
          main: `Reading the modifier bits: Shift is ${ev.data & 0x22 ? 'held' : 'not held'}.`,
          sub: `Byte ${d}. Bit 1 is left Shift, bit 5 is right Shift. Shift is not a key code; it rides along as a bit.`,
        };
      }
      return {
        main: `Taking the raw USB key code: ${hex(ev.data, 2)}. Not a letter yet, just "key number ${ev.data}".`,
        sub: `Byte ${d}. Next the BIOS looks it up in its key table to find out which character it means.`,
      };
    }
    if (ev.route.dev === 'ssd') {
      if (ev.addr === 0xf012) {
        return { main: `Asking the SSD "more bytes in this file?" … ${ev.data ? 'Yes.' : 'No, that was the last one.'}`, sub: `CPU → chipset (DMI) → SSD (NVMe) and back. Byte ${d}.` };
      }
      return { main: 'Reading the next byte of the app from the SSD.', sub: `CPU → chipset (DMI) → SSD (NVMe) and back. Byte ${d}.` };
    }
    if (ev.route.dev === 'rom' && ev.phase === 'data' && ev.addr >= 0x400 && ev.addr < 0x600) {
      const shifted = ev.addr >= 0x500;
      return {
        main: `Looking up key code ${hex(ev.addr & 0xff, 2)} in the BIOS key table${shifted ? ' (the Shift one)' : ''}: it means ${ev.data ? charName(ev.data) || `character ${ev.data}` : 'nothing'}.`,
        sub: `Reading ${a} = table start + key code → ${d}. This one table is how "key number ${ev.addr & 0xff}" becomes a letter.`,
      };
    }
    if (ev.phase === 'fetch') {
      const dis = disassemble((x) => this.machine.peek(x), ev.addr, this.addrNames);
      return {
        main: `Fetching the next instruction from ${dev}: ${dis.text}`,
        sub: `Address ${a} → byte ${d}. ${dis.ins ? dis.ins.desc + '.' : ''}`,
      };
    }
    if (ev.phase === 'operand') {
      return { main: `Fetching the rest of the instruction from ${dev}.`, sub: `Address ${a} → byte ${d}.` };
    }
    return { main: `${ev.note}: reading ${dev}.`, sub: `Address ${a} → byte ${d}.` };
  }

  // The receipt panel: what the current (or last) action cost. Throttled to a few times a second.
  renderReceipt(cur, now) {
    if (now - (this.receiptAt || 0) < 200) return;
    this.receiptAt = now;
    if (!cur) return;
    const c = cur.c;
    const n = (v) => v.toLocaleString('en-US');
    const rows = [
      ['Clock ticks', c.ticks],
      ['Instructions', c.instructions],
      ['Interrupts', c.interrupts],
      ['Key matrix rows scanned', c.scans],
      ['USB packets', c.usb],
      ['CPU-chipset packets (DMI)', c.dmi],
      ['BIOS bytes over SPI', c.spi],
      ['Packets to the graphics card', c.pcie],
      ['Pixels sent to the monitor', c.pixels],
      ['Chipset-SSD packets (NVMe)', c.nvme],
      ['Flash operations', c.flash],
      ['DDR commands to RAM', c.ddr],
      ['DRAM refreshes', c.refresh],
    ];
    if (c.ecc) rows.push(['Bad bits ECC fixed or caught', c.ecc]);
    const html = rows.map(([label, v]) => `<span${v ? '' : ' class="z"'}>${label}</span><span${v ? '' : ' class="z"'}>${n(v)}</span>`).join('');
    const title = `${cur.label}${cur.done ? '' : cur.manual ? ' (counting)' : ' (still going)'}`;
    const secs = c.ticks / 3e9;
    const real = secs < 1e-6 ? `${(secs * 1e9).toFixed(0)} nanoseconds` : `${(secs * 1e6).toFixed(1)} microseconds`;
    const note = `At 3 GHz, ${n(c.ticks)} ticks would take ${real}.`;
    const key = title + html + note;
    if (key === this.receiptKey) return;
    this.receiptKey = key;
    $('#receipt-title').textContent = title;
    $('#receipt-rows').innerHTML = html;
    $('#receipt-note').textContent = note;
  }

  // A message that stays up for a few seconds whatever the clock speed (ECC events, cosmic rays).
  notice(text, kind = 'info') {
    $('#notice').textContent = text;
    $('#notice').className = kind;
    this.noticeUntil = performance.now() + 9000;
  }

  // What ECC did this tick, in words, or null.
  eccSay(ev) {
    if (!ev) return null;
    const bitName = (r) => (r.bit >= 0 ? `bit ${r.bit}` : 'one of its check bits');
    if (ev.ecc) {
      const r = ev.ecc;
      if (r.status === 'uncorrectable') {
        return {
          main: `The SSD found two bad bits in one byte (block ${r.lba}, byte ${r.offset}). Its ECC can tell, but cannot fix it.`,
          sub: 'A real SSD reports an unrecoverable read error to the computer, and the operating system says the file is damaged. This toy kernel does not check, so the damaged byte goes to RAM anyway.',
        };
      }
      return {
        main: `The SSD's ECC fixed a bad bit: block ${r.lba}, byte ${r.offset} (flash page ${r.ppage}) read back as ${hex(r.was, 2)}, and its check bits pointed at ${bitName(r)}. ${hex(r.data, 2)} went on to RAM.`,
        sub: 'The check bits sit in the page\'s spare area. The cell itself is still wrong, so every read fixes it again, until the page is copied by garbage collection or rewritten. Real SSDs do this all day: flash cells go bad far more often than RAM.',
      };
    }
    const dr = ev.dram;
    if (dr && dr.ecc) {
      const r = dr.ecc;
      const at = hex(0x8000 + (r.offset ?? (dr.beats ? dr.beats.offset : dr.offset)), 4);
      if (r.status === 'uncorrectable') {
        return {
          main: `Machine check! RAM byte ${at} has two bad bits. ECC caught it but cannot fix it, so the CPU stops.`,
          sub: 'With two bits wrong, the check bits no longer point at one position, so the memory controller cannot know the right byte. Running on with data it knows is bad would be worse than stopping, so a real PC halts here too (on Windows, a blue screen). Reboot to recover.',
        };
      }
      return {
        main: `ECC fixed a bad bit! RAM byte ${at} read back as ${hex(r.was, 2)}, and its check bits pointed at ${bitName(r)}${r.bit >= 0 ? ` (RAM chip ${r.bit})` : ''}. The right byte is ${hex(r.data, 2)}.`,
        sub: 'The memory controller recomputed the byte\'s 5 check bits, compared them with the ones the ninth chip sent over the CB wires, and the difference spelled out exactly which bit had flipped. It flips it back and writes the good byte to RAM.',
      };
    }
    if (dr && dr.silent) {
      const off = dr.beats ? dr.beats.offset : dr.offset;
      const at = hex(0x8000 + off, 4);
      return {
        main: `This byte, ${at}, was hit by a cosmic ray, and without ECC nobody can tell: it is read as ${hex(this.machine.ram[off], 2)}.`,
        sub: 'There are no check bits to compare against, so the wrong value is simply believed. If it is part of an instruction, the program goes off the rails; if it is data, the answer is quietly wrong.',
      };
    }
    return null;
  }

  // The kernel is about to kill a program that broke the rules.
  faultEvent(ev) {
    const why = (ev.note.match(/code (\d)/) || [])[1];
    const what = { 1: 'touched memory that is not its own (the kernel\'s)', 2: 'touched a device directly (only the kernel may)', 3: 'tried a privileged instruction' }[why] || 'broke a rule';
    this.notice(`Protection fault: the program ${what}. The CPU refused, switched to kernel mode, and the kernel killed the program. The rest of the computer carries on.`, 'bad');
  }

  // A packet was damaged and replayed this tick.
  replayEvent(ev) {
    const r = ev.pcie.replay;
    const name = r.link === 'pcie' ? 'the graphics card\'s link' : 'DMI (the CPU-chipset link)';
    this.notice(`Packet #${ev.pcie.seq} on ${name} arrived with a bit flipped on lane ${r.lane % (r.link === 'pcie' ? 4 : 2)}. The receiver's LCRC check failed, so it sent a NAK, and the sender replayed the packet from its replay buffer. The program never knew: the link fixed it in a few nanoseconds.`, 'good');
  }

  // ECC did something on a tick: keep it on screen even when the clock is too fast to narrate.
  eccEvent(ev) {
    const say = this.eccSay(ev);
    if (!say) return;
    const bad = (ev.ecc && ev.ecc.status === 'uncorrectable') || (ev.dram && ev.dram.ecc && ev.dram.ecc.status === 'uncorrectable') || (ev.dram && ev.dram.silent);
    this.notice(say.main, bad ? 'bad' : 'good');
  }

  // A cosmic ray just landed (see machine.cosmicRay).
  cosmicRay(hit) {
    const m = this.machine;
    if (hit.where === 'flash') {
      const cell = hit.bit < 8 ? `bit ${hit.bit}` : `check bit ${hit.bit - 8} in the spare area`;
      this.notice(`Cosmic ray! It flipped ${cell} of block ${hit.lba} (part of ${hit.file}), byte ${hit.offset}, in flash page ${hit.ppage}. Nothing notices until the block is read; then the SSD's ECC (always on) fixes it.`, 'ray');
      return;
    }
    const cell = hit.bit < 8 ? `bit ${hit.bit} (RAM chip ${hit.bit})` : `check bit ${hit.bit - 8} (in the ECC chip)`;
    const what = m.appName ? `the running program, ${m.appName}` : 'RAM';
    const then = m.dram.ecc ? 'With ECC on, the next read of that byte fixes it.' : 'ECC is off, so whatever reads that byte will believe the wrong value.';
    this.notice(`Cosmic ray! It flipped ${cell} of ${hex(hit.addr, 4)}, in ${what}. Nothing notices until that byte is read. ${then}`, 'ray');
  }

  // Called every frame. `slow` is true when individual cycles are watchable.
  frame(now, ev, slow, hz, phase, packets = [], powered = true) {
    const m = this.machine;
    const cpu = m.cpu;
    if (!powered) {
      if (this.noticeUntil && now > this.noticeUntil) {
        this.noticeUntil = 0;
        $('#notice').textContent = '';
      }
      if (this.offShown) return;
      this.offShown = true;
      $('#activity').textContent = 'Powered off';
      $('#narr-main').textContent = 'The computer is off. No clock, no ticks, and RAM has forgotten everything.';
      if (this.plugged === false) $('#narr-sub').textContent = `The cord is out of the wall, so the power button does nothing. ${this.standby ? 'The standby supply is living on the last of the capacitor\'s charge.' : 'Even the standby supply is out.'} Plug it back in with the button in the panel, the plug itself, or Alt+4.`;
      else $('#narr-sub').textContent = 'Only the PSU\'s little 5 V standby supply is alive, watching the power button. Press it: the switch in the board\'s top-left corner, Power on in the panel, or Alt+O. The red and yellow wires along the edge are the standby circuit.';
      $('#narr-inside').textContent = '';
      this.renderPackets([]);
      $('#phase-fill').style.width = '0%';
      $('#cycle-no').textContent = '';
      return;
    }
    this.offShown = false;

    // The refresh button follows the machine (a reboot turns refresh back on).
    if (this.refreshShown !== m.dram.refreshOn) {
      this.refreshShown = m.dram.refreshOn;
      $('#btn-refresh').textContent = m.dram.refreshOn ? 'RAM refresh: on' : 'RAM refresh: OFF';
      $('#btn-refresh').classList.toggle('warn', !m.dram.refreshOn);
    }

    if (this.eccShown !== m.dram.ecc) {
      this.eccShown = m.dram.ecc;
      $('#btn-ecc').textContent = m.dram.ecc ? 'RAM ECC: on' : 'RAM ECC: off';
      $('#btn-ecc').classList.toggle('on', m.dram.ecc);
    }
    if (this.noticeUntil && now > this.noticeUntil) {
      this.noticeUntil = 0;
      $('#notice').textContent = '';
    }

    if (this.cacheShown !== m.cache.enabled) {
      this.cacheShown = m.cache.enabled;
      $('#btn-cache').textContent = m.cache.enabled ? 'CPU cache: on' : 'CPU cache: off';
      $('#btn-cache').classList.toggle('on', m.cache.enabled);
    }
    if (this.pipeShown !== m.cpu.pipeline) {
      this.pipeShown = m.cpu.pipeline;
      $('#btn-pipe').textContent = m.cpu.pipeline ? 'Pipelining: on' : 'Pipelining: off';
      $('#btn-pipe').classList.toggle('on', m.cpu.pipeline);
    }

    // Text updates are throttled so they stay readable and cheap at high speed.
    if (slow || now - this.lastText > 120) {
      this.lastText = now;
      $('#activity').textContent = this.activity();
      if (slow) {
        const { main, sub } = this.describe(ev);
        $('#narr-main').textContent = main;
        $('#narr-sub').textContent = sub;
        $('#narr-inside').textContent = this.describeInside(ev);
        this.renderPackets(packets);
        $('#phase-fill').style.width = `${Math.round(phase * 100)}%`;
        $('#cycle-no').textContent = `Tick ${ev ? ev.cycle.toLocaleString('en-US') : 0}`;
      } else {
        $('#narr-main').textContent = `Too fast to narrate: about ${bigNumber(hz / 2.9)} instructions per second.`;
        $('#narr-sub').textContent = 'Every trace is blurring into a steady glow, the way they would look to your eye. Slow the clock down to see single bits.';
        $('#narr-inside').textContent = '';
        this.renderPackets([]);
        $('#phase-fill').style.width = '100%';
        $('#cycle-no').textContent = `Tick ${m.cycle.toLocaleString('en-US')}`;
      }

      const reg = (id, v) => ($(id).textContent = v);
      reg('#r-a', `${hex(cpu.a, 2)}  ${bin8(cpu.a)}`);
      reg('#r-b', `${hex(cpu.b, 2)}  ${bin8(cpu.b)}`);
      reg('#r-x', hex(cpu.x, 4));
      reg('#r-y', hex(cpu.y, 4));
      reg('#r-pc', hex(cpu.pc, 4));
      reg('#r-sp', hex(cpu.sp, 4));
      reg('#r-ir', hex(cpu.ir, 2));
      reg('#r-tmp', hex(cpu.tmp, 4));
      $('#f-z').classList.toggle('on', cpu.z);
      $('#f-c').classList.toggle('on', cpu.c);
      $('#f-u').classList.toggle('on', cpu.user);
      reg('#r-ins', cpu.instrCount.toLocaleString('en-US'));
      const kv = (n) => m.peekRam(m.asm.symbols.get(n) - 0x8000);
      if (m.timer.on) {
        const cur = kv('cur');
        reg('#r-task', cur === 1 ? '1 clock' : cur === 2 ? '2 idle' : `0 ${m.appName && m.screenText().indexOf('PRETTY-OS') !== 0 ? m.appName : 'shell'}`);
        reg('#r-sw', kv('switches'));
        reg('#r-jif', m.timer.fired.toLocaleString('en-US'));
      } else {
        reg('#r-task', 'none yet (the kernel has not started)');
        reg('#r-sw', '0');
        reg('#r-jif', '0');
      }
    }

    // Highlight the instruction being executed in the listing.
    const rowKey = `${this.imageAt(cpu.instrAddr)}:${cpu.instrAddr}`;
    if (rowKey !== this.lastListingAddr) {
      const prev = this.rowByAddr.get(this.lastListingAddr);
      if (prev) prev.classList.remove('cur');
      const row = this.rowByAddr.get(rowKey);
      if (row) {
        row.classList.add('cur');
        if (now - this.lastScroll > (slow ? 0 : 150) && !document.body.classList.contains('hide-cpu')) {
          this.lastScroll = now;
          const box = $('#listing');
          const top = row.offsetTop - box.clientHeight / 2;
          box.scrollTop = Math.max(0, top);
        }
      }
      this.lastListingAddr = rowKey;
    }
  }

  // The "On the wire" section: one plain sentence per packet, then its fields. Hover a field for
  // what it means.
  renderPackets(packets) {
    if (packets === this.shownPackets) return;
    this.shownPackets = packets;
    const box = $('#narr-packets');
    box.textContent = '';
    const shown = this.simple ? packets.filter((p) => !p.routine) : packets;
    const left = packets.length - shown.length;
    for (const p of shown) {
      const { say, parts } = explainPacket(p);
      const row = document.createElement('div');
      row.className = 'pk';
      const s = document.createElement('div');
      s.className = 'pk-say';
      s.textContent = say;
      const f = document.createElement('div');
      f.className = 'pk-fields';
      for (const part of parts) {
        const span = document.createElement('span');
        span.textContent = part.text;
        if (part.tip) {
          span.className = 'term';
          span.title = part.tip;
        }
        f.appendChild(span);
      }
      row.append(s, f);
      box.appendChild(row);
    }
    if (left) {
      const note = document.createElement('div');
      note.className = 'pk-left';
      note.textContent = `${shown.length ? '+ ' : ''}${left} routine ${left === 1 ? 'message' : 'messages'}`;
      note.title = 'Confirmations, "anything new?" questions, and RAM refresh. "Show everything" lists them.';
      box.appendChild(note);
    }
  }

  tooltip(info, x, y) {
    const tip = $('#tip');
    if (!info) {
      tip.style.display = 'none';
      return;
    }
    tip.style.display = 'block';
    tip.querySelector('.t-title').textContent = info.title;
    tip.querySelector('.t-value').textContent = info.value || '';
    tip.querySelector('.t-value').style.display = info.value ? 'block' : 'none';
    tip.querySelector('.t-text').textContent = info.text || '';
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    tip.style.left = `${Math.min(window.innerWidth - w - 12, x + 16)}px`;
    tip.style.top = `${Math.min(window.innerHeight - h - 12, y + 16)}px`;
  }
}
