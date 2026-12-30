// "How bits share a wire": a short, hands-on explainer in a dialog over the machine. Five steps,
// each setting up the wire simulated in wire.js, with sliders to play with it. Link straight to it
// by adding #wire to the page's address.

import { Wire, DT, CM_PER_NS, bitCm, bitsOnWire, ticketPlan, TICKET_LENGTH } from './wire.js';

const NS_PER_SECOND = 0.3; // how slowly it plays
const MAX_CM = 30;
const TRIP_SECONDS = 2.6; // one trip along the wire on the ticket page
const BIT_COLORS = ['#35d6ff', '#ffb347', '#b98cff', '#7dff9e'];
const TICKET_COLORS = ['#35d6ff', '#ffb347', '#b98cff', '#7dff9e', '#ff7d9c', '#ffe14d'];
const DIM = '#8aa0ad';
const BAD = '#ff5a7a';
const FONT = '"Segoe UI", system-ui, sans-serif';

const STEPS = [
  {
    title: 'Start slow: one bit fills the whole wire',
    text: 'Once per clock tick, the sender sets the wire high for a 1 or low for a 0. That change races down the wire at about half the speed of light. At half a gigahertz a tick lasts so long that one bit stretches over the entire wire. This is how most people picture it.',
    set: { ghz: 0.5, cm: 20, resistor: true }, empty: true,
  },
  {
    title: 'Now tick faster than the trip takes',
    text: 'At 4 GHz the signal travels no faster. What changes is that the sender launches its next bit while the last one is still on its way. Each bit is now under 4 cm long, so several clock ticks, each with its own bit, are on the wire at the same time.',
    set: { ghz: 4, cm: 20, resistor: true },
  },
  {
    title: 'So why don\'t they cancel each other out?',
    text: 'Waves only interfere when they meet in the same place at the same time. These all move the same way at the same speed, like the cars of a train, so no bit ever catches the one ahead. Pick any one spot on the wire and it is simply high or low, just like always.',
    set: { ghz: 8, cm: 20, resistor: true },
  },
  {
    title: 'What really does interfere: echoes',
    text: 'If nothing absorbs a bit at the end of the wire, it bounces back, like a shout off a canyon wall, and runs into the bits behind it. Watch the receiver misread. Then turn the end resistor on: matched to the wire, it soaks up each bit as it lands. Fast wires in a PC end in one.',
    set: { ghz: 4, cm: 23, resistor: false },
  },
  {
    title: 'With so much in flight, whose answer is this?',
    text: 'Every question carries a ticket number, and the answer brings the same number back. So answers can even return out of order, and each still finds its question. PCIe works this way. RAM uses timing instead: the data shows up an agreed number of ticks after the command.',
    tickets: true,
  },
];

export function buildWireView() {
  const dlg = document.createElement('dialog');
  dlg.id = 'wire';
  dlg.setAttribute('aria-labelledby', 'wire-title');
  dlg.innerHTML = `
    <div class="ph"><span id="wire-step"></span><button class="mini" id="wire-close" title="Close (Esc)" aria-label="Close">×</button></div>
    <h2 id="wire-title"></h2>
    <p id="wire-text"></p>
    <canvas id="wire-canvas" role="img" aria-label="Bits traveling along a wire from a sender to a receiver"></canvas>
    <div id="wire-say" aria-live="off"></div>
    <div id="wire-controls">
      <label>Clock speed <b id="wire-ghz-v"></b><input id="wire-ghz" type="range" min="-1" max="4" step="0.25"></label>
      <label>Wire length <b id="wire-cm-v"></b><input id="wire-cm" type="range" min="2" max="${MAX_CM}" step="1"></label>
      <button id="wire-r" aria-pressed="true"></button>
    </div>
    <div class="row" id="wire-nav">
      <button id="wire-back">Back</button>
      <button id="wire-pause">Pause</button>
      <button id="wire-next" class="hero"></button>
    </div>`;
  document.body.append(dlg);
  const $ = (id) => dlg.querySelector(`#wire-${id}`);
  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');

  const wire = new Wire();
  const plan = ticketPlan();
  let step = 0;
  let paused = false;
  let budget = 0;
  let trip = 0; // the ticket page's clock, in trips along the wire
  let last = 0;
  let raf = 0;

  function readouts() {
    $('ghz').value = Math.log2(wire.ghz);
    $('cm').value = wire.cm;
    $('ghz-v').textContent = `${+wire.ghz.toFixed(1)} GHz`;
    $('cm-v').textContent = `${wire.cm} cm`;
    $('r').textContent = `End resistor: ${wire.resistor ? 'on' : 'off'}`;
    $('r').classList.toggle('on', wire.resistor);
    $('r').classList.toggle('warn', !wire.resistor);
    $('r').setAttribute('aria-pressed', String(wire.resistor));
    $('pause').textContent = paused ? 'Play' : 'Pause';
  }

  function show(i) {
    step = i;
    const s = STEPS[i];
    paused = false;
    trip = 0;
    if (s.set) {
      wire.ghz = s.set.ghz;
      wire.resistor = s.set.resistor;
      wire.setLength(s.set.cm);
      if (!s.empty) wire.fill();
    }
    $('step').textContent = `How bits share a wire · ${i + 1} of ${STEPS.length}`;
    $('title').textContent = s.title;
    $('text').textContent = s.text;
    dlg.classList.toggle('tickets', !!s.tickets);
    $('back').disabled = i === 0;
    $('next').textContent = i === STEPS.length - 1 ? 'Done' : 'Next';
    readouts();
  }

  // --- drawing ------------------------------------------------------------------------------------
  let W = 0;
  let H = 0;
  function fit() {
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    W = canvas.clientWidth;
    H = canvas.clientHeight;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
  }
  const text = (s, x, y, size, color, align = 'center', weight = 600) => {
    ctx.font = `${weight} ${size}px ${FONT}`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.fillText(s, x, y);
  };
  const block = (x, y, w, h, color, alpha = 1) => {
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 4);
    ctx.fill();
    ctx.globalAlpha = 1;
  };
  const chip = (x, y, w, h, name, sub, color) => {
    block(x, y, w, h, '#0d2530');
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    text(name, x + w / 2, y + h / 2 - 11, W < 520 ? 11 : 13, '#fff');
    text(sub, x + w / 2, y + h / 2 + 9, W < 520 ? 11 : 13, color);
  };

  function drawWire() {
    const box = W < 520 ? 58 : 82;
    const x0 = box + 6;
    const px = (W - 2 * x0) / MAX_CM; // pixels per cm
    const x1 = x0 + wire.cm * px;
    const mid = 118;
    const amp = 32;

    // Each bit on its way, as a block labeled with the tick it left on.
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, 0, x1 - x0, H);
    ctx.clip();
    for (const b of wire.sent) {
      const front = (wire.t - b.t0) * CM_PER_NS;
      const back = front - b.dur * CM_PER_NS;
      const color = BIT_COLORS[b.tick % BIT_COLORS.length];
      const a = Math.max(0, back);
      const z = Math.min(wire.cm, front);
      if (z > a) {
        const w = (z - a) * px;
        block(x0 + a * px + 1, 14, Math.max(1, w - 2), 32, color, 0.9);
        block(x0 + a * px, 52, w, mid + 2 * amp - 40, color, 0.07);
        const full = b.dur * CM_PER_NS * px;
        if (Math.min(full, w + 4) > 12) text(String(b.value), x0 + ((a + z) / 2) * px, 24, 14, '#06121a');
        if (w > 26) text(w > 46 ? `tick ${b.tick}` : `${b.tick}`, x0 + ((a + z) / 2) * px, 38, 10, '#06121a');
      }
      // Its echo, on the way back.
      if (!wire.resistor && front > wire.cm) {
        const near = Math.max(0, 2 * wire.cm - front);
        const far = Math.min(wire.cm, 2 * wire.cm - back);
        if (far > near) {
          block(x0 + near * px + 1, 192, Math.max(1, (far - near) * px - 2), 16, BAD, 0.45);
          if (b.dur * CM_PER_NS * px > 46) text(`echo ${b.tick}`, x0 + ((near + far) / 2) * px, 200, 10, '#fff');
        }
      }
    }
    ctx.restore();

    // The voltage along the wire right now.
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x0, mid);
    ctx.lineTo(x1, mid);
    ctx.stroke();
    const line = (f, color, width) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      for (let i = 0; i < wire.cells; i += 2) ctx[i ? 'lineTo' : 'moveTo'](x0 + (i / wire.cells) * (x1 - x0), mid - Math.max(-2, Math.min(2, f(i))) * amp);
      ctx.stroke();
    };
    if (!wire.resistor) line((i) => wire.right[i], 'rgba(255, 255, 255, 0.25)', 1.5);
    line((i) => wire.right[i] + wire.left[i], '#eafcff', 2.5);

    const now = wire.arriving;
    chip(4, mid - 34, box - 2, 68, 'Sender', `tick ${wire.tick}`, BIT_COLORS[wire.tick % 4]);
    chip(x1 + 4, mid - 34, box - 2, 68, 'Receiver', now ? `tick ${now.tick}` : 'waiting', now ? BIT_COLORS[now.tick % 4] : DIM);
    if (wire.resistor) text('resistor', x1 + 4 + box / 2, mid + 46, 11, DIM);
    else text('no resistor', x1 + 4 + box / 2, mid + 46, 11, BAD);

    // What was sent and what was read, lined up by tick.
    const cell = 20;
    const n = Math.min(wire.reads.length, Math.floor((W - 70) / cell));
    const list = wire.reads.slice(wire.reads.length - n);
    text('Sent', 8, 232, 12, DIM, 'left');
    text('Read', 8, 254, 12, DIM, 'left');
    list.forEach((r, i) => {
      const x = 60 + i * cell;
      const ok = r.got === r.value;
      text(String(r.value), x, 232, 14, '#dcebf2');
      if (!ok) block(x - 8, 244, 16, 20, BAD, 0.9);
      text(String(r.got), x, 254, 14, ok ? '#7dff9e' : '#fff');
    });
    if (!n) text('nothing has arrived yet', 60, 254, 12, DIM, 'left');

    const count = bitsOnWire(wire.cm, wire.ghz);
    const errors = list.filter((r) => r.got !== r.value).length;
    const ns = (wire.cm / CM_PER_NS).toFixed(1);
    const lead = count < 1 ? 'Less than one bit fits on this wire.' : `${count < 10 ? count.toFixed(1).replace('.0', '') : Math.round(count)} bits on this wire at once.`;
    const len = bitCm(wire.ghz);
    say(lead, `Each is ${len < 10 ? len.toFixed(1) : Math.round(len)} cm long. Crossing takes ${ns} billionths of a second at any clock speed.`, errors ? `Misread ${errors} of the last ${n}.` : '');
  }

  function drawTickets() {
    const box = W < 520 ? 58 : 82;
    const x0 = box + 6;
    const x1 = W - x0;
    const yOut = 78;
    const yBack = 172;
    const t = trip % plan.length;
    for (const [y, name] of [[yOut, 'questions'], [yBack, 'answers']]) {
      block(x0, y - 2, x1 - x0, 4, '#1b3a48');
      text(name, (x0 + x1) / 2, y - 32, 12, DIM);
    }
    const packet = (p, i, front, y, rightward) => {
      const a = Math.max(0, front - TICKET_LENGTH);
      const z = Math.min(1, front);
      if (z <= a) return;
      const w = (z - a) * (x1 - x0);
      const x = rightward ? x0 + a * (x1 - x0) : x1 - z * (x1 - x0);
      block(x, y - 16, w, 32, TICKET_COLORS[i]);
      if (w > 26) text(`#${p.id}`, x + w / 2, y, 14, '#06121a');
    };
    let waiting = 0;
    plan.list.forEach((p, i) => {
      if (t >= p.sent) packet(p, i, t - p.sent, yOut, true);
      if (t >= p.reply) packet(p, i, t - p.reply, yBack, false);
      const done = t >= p.reply + 1 + TICKET_LENGTH;
      if (t >= p.sent && !done) waiting++;
      // The CPU's list of open tickets.
      const w = Math.min(76, (W - 84) / plan.list.length);
      const x = 76 + i * w;
      block(x, 238, w - 6, 24, TICKET_COLORS[i], t < p.sent ? 0.1 : done ? 0.3 : 0.95);
      text(done ? '✓' : `#${p.id}`, x + (w - 6) / 2, 250, 12, t < p.sent || done ? '#dcebf2' : '#06121a');
    });
    text('Tickets', 8, 250, 12, DIM, 'left');
    chip(4, 74, box - 2, 104, 'CPU', `${waiting} open`, '#35d6ff');
    chip(x1 + 4, 74, box - 2, 104, 'SSD', 'working', '#ffb347');
    say('Six questions, answered out of order.', 'The device takes longer over some than others. The numbers sort it all out.', '');
  }

  let said = '';
  function say(lead, rest, bad) {
    const key = lead + rest + bad;
    if (key === said) return;
    said = key;
    const b = document.createElement('b');
    b.textContent = lead;
    const e = document.createElement('span');
    e.className = 'bad';
    e.textContent = bad;
    $('say').replaceChildren(b, ` ${rest} `, e);
  }

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (!paused) {
      budget += dt * NS_PER_SECOND;
      if (STEPS[step].tickets) {
        trip += dt / TRIP_SECONDS;
        budget = 0;
      }
      for (; budget >= DT; budget -= DT) wire.step();
    }
    fit();
    if (STEPS[step].tickets) drawTickets();
    else drawWire();
  }

  // --- controls -------------------------------------------------------------------------------------
  $('ghz').addEventListener('input', (e) => {
    wire.ghz = 2 ** Number(e.target.value);
    wire.setLength(wire.cm);
    wire.fill();
    readouts();
  });
  $('cm').addEventListener('input', (e) => {
    wire.setLength(Number(e.target.value));
    wire.fill();
    readouts();
  });
  $('r').addEventListener('click', () => {
    wire.resistor = !wire.resistor;
    readouts();
  });
  $('pause').addEventListener('click', () => {
    paused = !paused;
    readouts();
  });
  $('back').addEventListener('click', () => show(Math.max(0, step - 1)));
  $('next').addEventListener('click', () => (step === STEPS.length - 1 ? dlg.close() : show(step + 1)));
  $('close').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) dlg.close(); // the dimmed page around it
  });
  const setHash = (h) => history.replaceState(null, '', location.pathname + location.search + h);
  dlg.addEventListener('close', () => {
    cancelAnimationFrame(raf);
    raf = 0;
    if (location.hash === '#wire') setHash('');
  });

  return {
    open() {
      if (dlg.open) return;
      show(0);
      dlg.showModal();
      $('next').focus();
      setHash('#wire');
      last = performance.now();
      raf = requestAnimationFrame(frame);
    },
    isOpen: () => dlg.open,
  };
}
