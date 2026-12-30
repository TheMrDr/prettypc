// Inside the chipset: the CPU's helper for everything slow. Revealed (the lid fades) when the
// camera gets close. One block per job, each showing its live state and lighting up when it
// works:
//   DMI link          the serial link to the CPU; every request from the CPU arrives here
//   SPI controller    reads the BIOS chip (see spi.js)
//   USB host          polls the keyboard every few ticks; set it up (enumeration) at power-on
//   keyboard ctrl     the little register where a key code waits for the CPU
//   SSD / DMA engine  passes requests on to the SSD; during DMA the SSD reaches RAM through here
//   interrupt ctrl    the timer, keyboard, and SSD requests, the mask, which one is in service,
//                     and the IRQ wire to the CPU
// Drawn as one canvas: text-heavy, so it is redrawn only when something on it changes.

import * as THREE from 'three';

const SIZE = 2.8; // scene units, the chipset is 3 x 3
const PX = 2048;

const hex = (v, n) => '$' + (v >>> 0).toString(16).toUpperCase().padStart(n, '0');

export function buildChipsetDie({ scene, pickables, chip, center }) {
  const group = new THREE.Group();
  group.position.copy(center);
  group.visible = false;
  scene.add(group);

  const canvas = document.createElement('canvas');
  canvas.width = PX;
  canvas.height = PX;
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  const die = new THREE.Mesh(new THREE.PlaneGeometry(SIZE, SIZE), new THREE.MeshBasicMaterial({ map: tex, transparent: true }));
  die.rotation.x = -Math.PI / 2;
  group.add(die);
  die.userData.pick = {
    kind: 'chip',
    id: 'chipsetDie',
    info: {
      title: 'Inside the chipset',
      text: 'The CPU\'s helper for slow devices. Requests from the CPU arrive over DMI; the chipset answers some itself (the keyboard register), passes some on (the BIOS over SPI, the SSD over its own PCIe lanes), polls the USB keyboard on its own, and raises the IRQ wire when something needs the CPU.',
    },
  };
  pickables.push(die);

  // Blocks, in canvas pixels: x, y, w, h.
  const B = {
    dmi: { x: 70, y: 210, w: 900, h: 470, title: 'DMI LINK  ⇄  CPU', color: '#d65cff' },
    irq: { x: 1030, y: 210, w: 950, h: 650, title: 'INTERRUPT CONTROLLER', color: '#ffe14d' },
    kbd: { x: 70, y: 740, w: 900, h: 360, title: 'KEYBOARD CONTROLLER', color: '#ffe14d' },
    usb: { x: 1030, y: 920, w: 950, h: 520, title: 'USB HOST  ⇄  KEYBOARD', color: '#00e5ff' },
    ssd: { x: 70, y: 1160, w: 900, h: 580, title: 'SSD LINK + DMA ENGINE', color: '#d65cff' },
    spi: { x: 1030, y: 1500, w: 950, h: 420, title: 'SPI CONTROLLER  →  BIOS', color: '#7dff4d' },
  };
  const glow = { dmi: 0, irq: 0, kbd: 0, usb: 0, ssd: 0, spi: 0 };
  const info = { dmi: null, spi: null, usb: null }; // the last thing each block did
  let lastKey = '';
  let lastDraw = 0;

  function setReveal(r) {
    chip.material.transparent = true;
    chip.material.opacity = 1 - r;
    chip.visible = r < 0.97;
    group.visible = r > 0.02;
  }

  function wire(ctx, pts, on) {
    ctx.strokeStyle = on ? '#ffe14d' : '#4a4630';
    ctx.lineWidth = on ? 9 : 6;
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (const p of pts.slice(1)) ctx.lineTo(p[0], p[1]);
    ctx.stroke();
  }

  // machine: the Machine. ev: the tick being shown (or the latest). slow: one tick at a time.
  function update({ machine, ev, slow, dt, now, powered }) {
    if (!group.visible) return;
    const decay = Math.exp(-dt / (slow ? 0.6 : 0.25));
    for (const k in glow) glow[k] *= decay;
    if (powered && ev) {
      const r = ev.route;
      if (r && r.link === 'dmi') {
        glow.dmi = 1;
        info.dmi = { kind: ev.kind, addr: ev.addr, data: ev.data, dev: r.dev };
        if (r.dev === 'kbd') glow.kbd = 1;
        if (r.dev === 'ssd') glow.ssd = 1;
        if (r.dev === 'rom' && ev.kind === 'read') {
          glow.spi = 1;
          info.spi = { addr: ev.addr, data: ev.data };
        }
      }
      if (ev.dma || (ev.flash && ev.flash.op === 'erase')) glow.ssd = 1;
      if (ev.usb) {
        glow.usb = 1;
        info.usb = ev.usb;
        if (ev.usb.stage === 'ack' && ev.usb.report && ev.usb.report.usage) glow.kbd = 1;
      }
      if (ev.irq) glow.irq = 1;
    }

    const m = machine;
    const keyWaiting = powered && m.keyQueue.length > 0;
    const kbdEn = powered && m.kbdIrqEnabled;
    const dmaDone = powered && m.dma.done;
    const reqs = powered ? m.picRequests() : 0;
    const irq = powered && m.picNext() >= 0;
    const u = m.usb;
    const d = m.dma;
    const state = [
      powered,
      reqs,
      m.pic.mask,
      m.pic.inService,
      keyWaiting ? m.keyQueue[0].usage : -1,
      kbdEn,
      dmaDone,
      u.address,
      u.timer,
      u.phase,
      u.enumStep,
      d.active,
      d.ptr,
      d.erase,
      `${m.ssdLba}/${m.ssdCount}`,
      JSON.stringify(info.dmi),
      JSON.stringify(info.spi),
      info.usb ? info.usb.stage + (info.usb.packet && info.usb.packet.info ? info.usb.packet.info.kind : '') : '',
      Object.values(glow).map((g) => Math.round(g * 8)).join(''),
    ].join('|');
    // Text-heavy: redraw only on change, and at most ~20 times a second at full speed.
    if (state === lastKey || (!slow && now - lastDraw < 50)) return;
    lastKey = state;
    lastDraw = now;

    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#0b0a12';
    ctx.fillRect(0, 0, PX, PX);
    ctx.strokeStyle = '#3a2a55';
    ctx.lineWidth = 8;
    ctx.strokeRect(8, 8, PX - 16, PX - 16);
    const text = (s, x, y, size, col, align = 'left', font = 'Consolas, "Courier New", monospace') => {
      ctx.font = `bold ${size}px ${font}`;
      ctx.fillStyle = col;
      ctx.textAlign = align;
      ctx.textBaseline = 'middle';
      ctx.fillText(s, x, y);
    };
    text('CHIPSET', PX / 2, 80, 84, '#e6c8ff', 'center', '"Segoe UI", Arial, sans-serif');
    text('the CPU\'s helper for everything slow', PX / 2, 150, 44, '#9c88b8', 'center');

    const block = (k, lines) => {
      const b = B[k];
      const g = glow[k];
      ctx.fillStyle = `rgba(30, 24, 48, ${0.85})`;
      ctx.fillRect(b.x, b.y, b.w, b.h);
      if (g > 0.02) {
        ctx.fillStyle = b.color + Math.round(g * 70).toString(16).padStart(2, '0');
        ctx.fillRect(b.x, b.y, b.w, b.h);
      }
      ctx.strokeStyle = b.color;
      ctx.globalAlpha = 0.5 + 0.5 * g;
      ctx.lineWidth = 6;
      ctx.strokeRect(b.x, b.y, b.w, b.h);
      ctx.globalAlpha = 1;
      text(b.title, b.x + 30, b.y + 55, 50, b.color, 'left', '"Segoe UI", Arial, sans-serif');
      lines.forEach((l, i) => text(l, b.x + 30, b.y + 135 + i * 62, 42, '#e8e2f2'));
    };

    // DMI: the last request from the CPU, and who it was for.
    const DEV = { rom: 'the BIOS chip', kbd: 'the keyboard register', ssd: 'the SSD', none: 'nobody' };
    const q = info.dmi;
    block('dmi', q && powered
      ? [`last request: ${q.kind === 'read' ? 'READ' : 'WRITE'} ${hex(q.addr, 4)}`, `for ${DEV[q.dev] || q.dev}`, q.kind === 'read' ? `answer: ${hex(q.data, 2)}` : `data: ${hex(q.data, 2)}`, 'packets, 2 lanes each way']
      : [powered && m.cpu.sleeping ? 'the CPU is asleep: no requests' : 'waiting for the CPU']);

    // Keyboard controller.
    block('kbd', powered
      ? [keyWaiting ? `key waiting: code ${hex(m.keyQueue[0].usage, 2)}${m.keyQueue[0].mod ? ` + mods ${hex(m.keyQueue[0].mod, 2)}` : ''}` : 'no key waiting', `keyboard IRQ enabled ($F003): ${kbdEn ? 1 : 0}`, `${m.keyQueue.length} in the queue`]
      : ['off']);

    // SSD + DMA.
    const ssdLines = !powered
      ? ['off']
      : d.active
        ? d.dir === 'write' && d.erase > 0
          ? [`DMA: RAM → flash, blocks ${d.lba}-${d.lba + d.count - 1}`, `erasing the block (${12 - d.erase}/12)`, 'the CPU sleeps meanwhile']
          : [`DMA: ${d.dir === 'write' ? 'RAM → flash' : 'flash → RAM'}, block ${d.lba + Math.floor(d.ptr / 32)}`, `byte ${d.ptr} of ${d.len}, RAM ${hex(d.addr + d.ptr, 4)}`, 'the CPU sleeps meanwhile']
        : [`last command: block ${m.ssdLba}, ${m.ssdCount} blocks`, dmaDone ? 'DMA finished: telling the CPU (IRQ)' : 'DMA idle', 'NVMe link to the SSD: 2 lanes'];
    block('ssd', ssdLines);

    // USB host controller.
    const us = info.usb;
    const USB_SAY = { token: 'IN: "anything new?"', nak: 'NAK: "nothing new"', data: 'DATA: a key report', ack: 'ACK: "got it"', enum: 'setting up the keyboard' };
    block('usb', powered
      ? [
          u.enumStep < 20 ? `enumerating: step ${u.enumStep}` : `keyboard at USB address ${u.address}`,
          u.phase === null ? `next poll in ${u.timer} tick${u.timer === 1 ? '' : 's'}` : `mid-conversation (${u.phase})`,
          us ? `last: ${USB_SAY[us.stage] || us.stage}` : 'last: nothing yet',
          `DATA toggle: ${u.toggle}`,
        ]
      : ['off']);

    // SPI.
    const s = info.spi;
    block('spi', powered && s ? [`last READ ${hex(s.addr, 6)} → ${hex(s.data, 2)}`, '40 SPI clocks per byte', 'the slowest path in the machine'] : [powered ? 'idle' : 'off']);

    // The interrupt controller: one row per request, most urgent first, then the IRQ wire.
    const b = B.irq;
    block('irq', []);
    const on = '#ffe14d';
    const off = '#8a8460';
    text('request', b.x + 30, b.y + 130, 32, '#d8d0a8');
    text('asking', b.x + 400, b.y + 130, 32, '#d8d0a8', 'center');
    text('masked', b.x + 580, b.y + 130, 32, '#d8d0a8', 'center');
    text('in service', b.x + 780, b.y + 130, 32, '#d8d0a8', 'center');
    const names = ['0 timer', '1 keyboard', '2 SSD'];
    const next = powered ? m.picNext() : -1;
    names.forEach((nm, n) => {
      const y = b.y + 210 + n * 95;
      const asking = !!(reqs & (1 << n));
      const masked = powered && !!(m.pic.mask & (1 << n));
      const serving = powered && !!(m.pic.inService & (1 << n));
      text(nm, b.x + 30, y, 40, asking ? on : off);
      text(asking ? '●' : '○', b.x + 400, y, 44, asking ? on : off, 'center');
      text(masked ? '1' : '0', b.x + 580, y, 40, masked ? '#ff8a6b' : off, 'center');
      text(serving ? '1' : '0', b.x + 780, y, 40, serving ? on : off, 'center');
      if (n === next) wire(ctx, [[b.x + 450, y + 30], [b.x + b.w - 40, y + 30]], true);
    });
    const vec = m.cpu.lastVector;
    text(`IRQ → CPU: ${irq ? 1 : 0}${next >= 0 ? `  (next: vector ${16 + next})` : ''}`, b.x + b.w - 40, b.y + 520, 44, irq ? on : off, 'right');
    text(vec !== undefined && powered ? `last acknowledged: vector ${vec}` : 'the CPU asks "which one?" when it takes an interrupt', b.x + b.w - 40, b.y + 590, 32, '#d8d0a8', 'right');

    tex.needsUpdate = true;
  }

  return { group, setReveal, update };
}
