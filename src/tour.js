// Guided tours. Each tour is a list of steps; the engine flies the camera, changes the clock
// speed, and narrates as the real machine runs. Nothing is faked: steps wait for the actual
// clock ticks they talk about.
//
// Each step can watch every clock tick (`tick`) and every rendered frame (`frame`). A step ends
// with `tour.after()` (move on once the current tick finishes playing) or `tour.next()` (move on
// now, for when the camera needs a head start).
//
// ctx: { machine, sim, view, setHz, fly(part), home(), pressKey(ch), typeText(text),
//        prepareApp(name), autopilot(on), power(on), phase(), holding(), finish(completed) }
// view.detail(text, { hold, at }) can freeze the clock part way through a tick (`at`, 0..1), so
// a tour can stop a single transfer in the middle of its trip.

import { STAGE } from './power.js';
import { autopilotKey } from './autopilot.js';
import { PAD_KEYS, keyForChar } from './usb.js';

const bin = (v) => v.toString(2).padStart(8, '0');
const hex = (v) => '$' + v.toString(16).toUpperCase().padStart(2, '0');

// Narration shared by both tours: the USB conversation, one packet per tick.
// `hold: true` freezes the clock at the end of that tick until the reader clicks Continue.
function usbDetail(ctx, ev, usage, s) {
  const u = ev.usb;
  if (!u) return;
  if (u.stage === 'token') {
    // Explain the first question in full; after that, just mention it.
    ctx.view.detail(
      s.askedOnce
        ? 'The chipset asks the keyboard again: "anything new?"'
        : `The chipset asks: "device 1, endpoint 1, anything new?" That is a USB IN token packet (${u.packet.bits} bits). Real USB controllers ask every 1 to 8 milliseconds, by themselves, without bothering the CPU. A key press lasts about 100 ms, so nothing is missed.`,
      { hold: !s.askedOnce },
    );
    s.askedOnce = true;
  }
  if (u.stage === 'nak') ctx.view.detail('The keyboard: "nothing new" (NAK). The chipset will ask again in a few ticks.');
  if (u.stage === 'data' && u.report.usage === usage) {
    ctx.view.detail(`The keyboard answers with an 8-byte report: [${[u.report.mod, 0, usage, 0, 0, 0, 0, 0].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')}]. Byte 0 is the modifier keys (Shift, Ctrl...), byte 2 is the key code ${hex(usage)}. Then a CRC16 checksum. On the wire it is NRZI: a 0 flips the line, a 1 leaves it alone.`, { hold: true });
  }
  if (u.stage === 'ack' && u.report.usage === usage) {
    ctx.view.detail('The chipset recomputes the CRC, it matches, so it replies ACK: "got it". The key code now waits in the keyboard controller, a little register inside the chipset.', { hold: true });
  }
}

function keyTour(tour, ctx) {
  const KEY = '7';
  const USAGE = PAD_KEYS[KEY];
  const sym = (name) => ctx.machine.asm.symbols.get(name);
  return [
    {
      title: 'The keyboard',
      text: `You press 7 on the number pad. The keyboard does not send "7": it sends a USB key code, ${hex(USAGE)} (${USAGE}), which means "the 7 key on the number pad". It waits until the PC asks for news.`,
      enter: () => {
        ctx.prepareApp('calc');
        ctx.setHz(3);
        ctx.fly('keyboard');
      },
      frame: (s) => {
        if (s.t > 1.6 && !s.pressed) {
          s.pressed = true;
          tour.startCycle = ctx.machine.cycle;
          ctx.pressKey(KEY);
        }
      },
      tick: (s, ev) => {
        if (!s.pressed) return;
        usbDetail(ctx, ev, USAGE, s);
        if (ev.usb && ev.usb.stage === 'ack' && ev.usb.report.usage === USAGE) tour.after();
      },
    },
    {
      title: 'An interrupt at the chipset',
      text: 'The key code sits in a little register inside the chipset. The CPU has no idea: it is asleep (WAI), using almost no power. So the chipset raises the IRQ wire, the yellow trace to the CPU, to wake it up.',
      enter: () => {
        ctx.setHz(3);
        ctx.fly('chipset');
      },
      tick: (s, ev) => {
        if (ev.irq && !s.irqSeen) {
          s.irqSeen = true;
          ctx.view.detail('IRQ! The wire goes up. The CPU wakes, saves its place and flags on the stack, and jumps to the kernel\'s interrupt handler, which saves the rest of the registers too.', { hold: true });
        }
        if (ev.kind !== 'read') return;
        if (ev.addr === 0xf000 && ev.data) {
          ctx.view.detail('The handler asks the chipset "is it a key?" … Yes! That was a Memory Read packet to the keyboard register, and the Completion came back carrying a 1.', { hold: true });
        }
        if (ev.addr === 0xf002) ctx.view.detail(`Next: "Was Shift held?" The modifier byte is ${bin(ev.data)}: no.`, { hold: true });
        if (ev.addr === 0xf001) {
          ctx.view.detail(`Then the key code itself, ${hex(ev.data)}, comes back in a Completion packet. The handler drops it in a mailbox in RAM, sees that task 0 was waiting for a key, and switches back to it.`, { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'Inside the CPU',
      text: `Back in the calculator's task, getkey asks the kernel again (a GETKEY syscall), and this time the kernel finds the raw code ${hex(USAGE)} in the mailbox. A code is not a character, so the kernel looks it up in its key table, stored in the BIOS chip: table start + code = the address of the answer. Then the calculator works out what kind of key it is.`,
      enter: () => {
        ctx.setHz(4);
        ctx.fly('cpu');
      },
      tick: (s, ev) => {
        if (ev.kind === 'read' && ev.route && ev.route.dev === 'rom' && ev.phase === 'data' && ev.addr >= 0x400 && ev.addr < 0x600) {
          ctx.view.detail(`Key table: the byte at table start + ${hex(ev.addr & 0xff)} is ${ev.data}, the character code for "${String.fromCharCode(ev.data)}". (On a real PC the BIOS only does this until the operating system loads its own keyboard driver and layout.)`, { hold: true });
        }
        const al = ev.flow && ev.flow.alu;
        if (al && al.op === 'cmp') {
          const ch = al.inB === 27 ? 'MENU' : al.inB === 13 ? 'Enter' : String.fromCharCode(al.inB);
          ctx.view.detail(`Is it "${ch === '*' ? '×' : ch}"? The ALU compares ${al.inA} with ${al.inB} by subtracting and keeping only the flags: ${al.inA === al.inB ? 'zero, so yes!' : 'not zero, so no.'}`, { hold: !s.compared });
          s.compared = true;
        }
        if (ev.phase === 'fetch' && ev.addr === sym('digit')) tour.next();
      },
    },
    {
      title: 'Off to the graphics card',
      text: 'It is a digit, so it goes on screen. The CPU writes it into the graphics card\'s memory as one PCIe Memory Write packet: framing, sequence number, header, the byte, and a checksum, dealt across four lanes. The GPU answers on the return lanes with an ACK.',
      enter: () => {
        ctx.setHz(0.7);
        ctx.fly('gpu');
      },
      tick: (s, ev) => {
        if (ev.kind === 'write' && ev.route && ev.route.dev === 'vram') {
          tour.endCycle = ctx.machine.cycle;
          ctx.view.detail('That was the Memory Write packet out on the four TX lanes, and the GPU\'s ACK back on the RX lanes. The GPU stored the byte in VRAM. Its decoded fields are in the right-hand panel.', { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'Down to the logic gates',
      text: `The screen got the character "7", which is code 55. To do math with it, the program turns it into the number 7 by subtracting 48 (the code for "0"). We are inside the ALU now: eight columns of logic gates, one per bit, bit 0 on the right.`,
      enter: () => {
        ctx.setHz(2);
        ctx.fly('alu');
      },
      tick: (s, ev) => {
        if (ev.phase === 'fetch' && ev.addr === sym('digit') + 2) {
          ctx.setHz(0.22);
          ctx.view.detail('Here comes SUB #\'0\'. Watch the SUBTRACT line light up.');
        }
        const al = ev.flow && ev.flow.alu;
        if (al && al.op === '-' && al.inB === 48) {
          ctx.view.detail(`${al.inA} − 48: SUBTRACT flips B's bits and feeds a 1 into bit 0's carry. Each column waits for the carry from its right, so the answer ripples leftward. Result: ${al.result}.`, { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'On screen',
      text: '',
      enter: (s) => {
        ctx.setHz(8);
        ctx.fly('monitor');
        const n = tour.endCycle - tour.startCycle;
        s.text = `The GPU draws the 7 on its next refresh, and there it is. From key press to screen took ${n} clock ticks. At 3 GHz that would be about ${Math.max(1, Math.round(n / 3))} nanoseconds: billionths of a second.`;
      },
      frame: (s) => {
        if (s.t > 9) tour.stop(true);
      },
    },
  ];
}

function snakeTour(tour, ctx) {
  const sym = (name) => ctx.machine.asm.symbols.get(name);
  const DIR_NAME = { 6: 'right', 4: 'left', 2: 'down', 8: 'up' };
  return [
    {
      title: 'Snake, at full speed',
      text: 'Snake running at 10,000 ticks a second, with an autopilot pressing the keys. Every move of the snake takes about 1,800 clock ticks, and every key press is a USB conversation. Now let\'s slow time way down and follow one move.',
      enter: () => {
        ctx.prepareApp('snake');
        ctx.autopilot(true);
        ctx.setHz(10000);
        ctx.home();
      },
      frame: (s) => {
        // Stop the autopilot, then wait until its last key has been used up and the snake has
        // moved in that direction, so the turn chosen next is measured from where it really goes.
        if (s.t > 8 && !s.stopping) {
          s.stopping = true;
          ctx.autopilot(false);
        }
        const m = ctx.machine;
        const peek = (n) => m.peekRam(sym(n) - 0x8000);
        if (s.stopping && m.keysIdle() && peek('k_ready') === 0 && peek('s_delta') === peek('s_mdelta')) tour.next();
      },
    },
    {
      title: 'Freeze! A key press',
      text: '',
      enter: (s) => {
        ctx.autopilot(false);
        ctx.setHz(3);
        ctx.fly('keyboard');
        const key = autopilotKey(ctx.machine, { mustTurn: true }) || '8';
        tour.turnKey = key;
        tour.usage = PAD_KEYS[key];
        s.text = `Clock slowed to 3 ticks a second. The player presses ${key} to turn ${DIR_NAME[key]}. The keyboard turns that into key code ${hex(tour.usage)} and waits for the PC to ask for it. USB keyboards never just blurt things out: the PC asks, the keyboard answers.`;
        s.pressAt = 1.4;
      },
      frame: (s) => {
        if (s.t > s.pressAt && !s.pressed) {
          s.pressed = true;
          ctx.pressKey(tour.turnKey);
        }
      },
      tick: (s, ev) => {
        if (!s.pressed) return;
        usbDetail(ctx, ev, tour.usage, s);
        if (ev.usb && ev.usb.stage === 'ack' && ev.usb.report.usage === tour.usage) tour.after();
      },
    },
    {
      title: 'Interrupt! Then the game notices',
      text: 'Between moves, Snake spins in a wait loop. When the key arrives, the chipset raises the IRQ wire and the CPU pauses the game mid-loop to run the interrupt handler, which drops the key in a mailbox. Back in the game, its loop finds the key, looks it up in the key table, and compares it against 6, 4, 8, and 2.',
      enter: () => {
        ctx.setHz(14);
        ctx.fly('cpu');
      },
      tick: (s, ev) => {
        if (ev.flow && ev.flow.irq) {
          ctx.setHz(2.5);
          ctx.view.detail('IRQ! The game is paused mid-instruction-stream. The CPU saves its place and jumps to the interrupt handler. Slowing down.', { hold: true });
        }
        if (ev.kind === 'read' && ev.addr === 0xf000 && ev.data) {
          ctx.view.detail('The handler asks "is it a key?" … Yes. That answer came back from the chipset in a Completion packet; see the right-hand panel.', { hold: true });
        }
        if (ev.kind === 'read' && ev.addr === 0xf001) ctx.view.detail(`Raw key code ${hex(ev.data)} arrives from the chipset over DMI. Still just a number.`, { hold: true });
        if (ev.kind === 'read' && ev.route && ev.route.dev === 'rom' && ev.phase === 'data' && ev.addr >= 0x400 && ev.addr < 0x600) {
          ctx.view.detail(`Key table lookup in the BIOS chip: code ${hex(ev.addr & 0xff)} means "${String.fromCharCode(ev.data)}". Now it is a character.`, { hold: true });
        }
        const al = ev.flow && ev.flow.alu;
        if (al && al.op === 'cmp' && al.inB >= 48 && al.inB <= 57) {
          ctx.view.detail(`Is it "${String.fromCharCode(al.inB)}"? ${al.inA === al.inB ? 'Yes!' : 'No.'}`, { hold: al.inA === al.inB });
        }
        if (ev.kind === 'write' && ev.addr === sym('s_delta')) {
          tour.delta = ev.data;
          ctx.view.detail(`Direction stored in RAM: the head will now move ${DIR_NAME[tour.turnKey]} (add ${ev.data} to its cell number each move; adding 240 is the same as subtracting 16, because 8-bit math wraps around).`, { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'Fast-forward to the next move',
      text: 'The snake only moves every ~1,800 ticks, so we skip ahead at 4,000 ticks a second until the move code starts.',
      enter: () => {
        ctx.setHz(4000);
      },
      tick: (s, ev) => {
        if (ev.phase === 'fetch' && ev.addr === sym('s_move')) tour.next();
      },
    },
    {
      title: 'Where does the head go?',
      text: 'Inside the ALU. The head\'s cell number plus the direction gives the new cell. Then a few more ALU steps check the walls: AND with 15 gives the column, and anything 128 or more is off the bottom.',
      enter: () => {
        ctx.setHz(3.5);
        ctx.fly('alu');
      },
      tick: (s, ev) => {
        const al = ev.flow && ev.flow.alu;
        // The ADD of the direction (other adds here index the body ring).
        if (al && al.op === '+' && al.inB === tour.delta && !s.added) {
          s.added = true;
          const row = (v) => `row ${v >> 4}, column ${v & 15}`;
          ctx.view.detail(`Head at cell ${al.inA} (${row(al.inA)}) + ${al.inB} = cell ${al.result} (${row(al.result)}). Watch the carries ripple through the gates.`, { hold: true });
        }
        if (al && al.op === '&') {
          ctx.view.detail(`${al.inA} AND 15 = ${al.result}: that is the column. Keeping only the low 4 bits is how the CPU gets "the remainder after dividing by 16" for free.`, { hold: true });
        }
        if (ev.phase === 'fetch' && ev.addr === sym('s_peek')) tour.next();
      },
    },
    {
      title: 'Asking the GPU',
      text: 'Is the new cell empty, food, or snake? The game asks the screen itself. That is a PCIe Memory Read: a request packet goes out on the TX lanes, and the GPU answers with a Completion packet on the RX lanes carrying the character stored there.',
      enter: () => {
        ctx.setHz(1.5);
        ctx.fly('gpu');
      },
      tick: (s, ev) => {
        if (ev.kind === 'read' && ev.route && ev.route.dev === 'vram') {
          const c = ev.data === 32 ? 'a space: empty, safe to move' : ev.data === 42 ? 'food!' : 'the snake itself: game over';
          ctx.view.detail(`The Completion comes back carrying ${ev.data}, ${c}.`, { hold: true });
          ctx.setHz(5);
        }
        if (ev.kind === 'write' && ev.route && ev.route.dev === 'vram') {
          const what = { 32: 'erase the old tail (a space)', 111: 'turn the old head into body ("o")', 64: 'draw the new head ("@")' }[ev.data] || `write ${ev.data}`;
          ctx.view.detail(`PCIe Memory Write: ${what}. No answer needed, just an ACK that the packet arrived intact.`, { hold: true });
          ctx.setHz(1.5);
          if (ev.data === 64) {
            tour.moveEnd = ctx.machine.cycle;
            tour.after();
          }
        }
      },
    },
    {
      title: 'One move, done',
      text: '',
      enter: (s) => {
        ctx.fly('monitor');
        ctx.setHz(10000);
        ctx.autopilot(true);
        s.text = 'That was one step of one snake: a USB conversation, a table lookup, compares, adds, a PCIe read, and three PCIe writes. About 1,800 ticks, which a 3 GHz CPU does in under a microsecond. A modern game does billions of these steps every second, across many cores and thousands of GPU cores at once.';
      },
      frame: (s) => {
        if (s.t > 12) tour.stop(true);
      },
    },
  ];
}

// Saving the typewriter's text to the SSD's flash: the screen is read back over PCIe, the SSD
// is told what to do through its registers, and then it works alone (DMA): it erases a flash
// block, fetches each byte from RAM, programs it into the cells, and raises an interrupt.
function saveTour(tour, ctx) {
  const sym = (name) => ctx.machine.asm.symbols.get(name);
  const F2 = keyForChar('\x82').usage;
  const charName = (v) => (v >= 33 && v < 127 ? `"${String.fromCharCode(v)}"` : v === 32 ? 'a space' : `${v}`);
  return [
    {
      title: 'Something worth keeping',
      text: 'The typewriter\'s text lives in the graphics card\'s video memory, and that forgets everything when the power goes off. To keep it, it has to go to the SSD, whose flash memory holds its charge for years with no power. You press F2.',
      enter: () => {
        ctx.prepareApp('type');
        ctx.typeText('HELLO\rFROM PRETTY PC');
        ctx.setHz(3);
        ctx.fly('keyboard');
      },
      frame: (s) => {
        if (s.t > 2 && !s.pressed) {
          s.pressed = true;
          ctx.pressKey('\x82');
        }
      },
      tick: (s, ev) => {
        if (!s.pressed) return;
        usbDetail(ctx, ev, F2, s);
        if (ev.usb && ev.usb.stage === 'ack' && ev.usb.report.usage === F2) {
          ctx.view.detail('F2 is key code $3B. The interrupt handler picks it up, the key table says it is the save key, and the typewriter starts saving.');
          tour.after();
        }
      },
    },
    {
      title: 'Reading the screen back',
      text: 'The text is on the graphics card, not in RAM. So the CPU reads it back one character at a time: each one is a PCIe Memory Read packet out to the GPU and a Completion packet back. It copies them into RAM at $8200, where the SSD will be able to reach them.',
      enter: () => {
        ctx.setHz(6);
        ctx.fly('gpu');
      },
      tick: (s, ev) => {
        if (ev.kind === 'read' && ev.route && ev.route.dev === 'vram' && !s.first) {
          s.first = true;
          ctx.view.detail(`The first Completion comes back from the GPU carrying ${charName(ev.data)}. 111 more to go, so let's speed up.`, { hold: true });
        }
        if (s.first && !s.fast && ev.kind === 'write' && ev.route && ev.route.dev === 'ram') {
          s.fast = true;
          ctx.view.detail(`...and into RAM at $${ev.addr.toString(16).toUpperCase()}. Speeding up to copy the rest.`, { hold: true });
          ctx.setHz(600);
        }
        if (ev.phase === 'fetch' && ev.addr === sym('t_sdma')) tour.next();
      },
    },
    {
      title: 'Telling the SSD what to do',
      text: 'The Typewriter asked the kernel to OPEN the file called NOTE and WRITE it. The kernel\'s file system looked NOTE up in its directory: its blocks start at block 39. Now the kernel\'s disk driver writes a few registers in the SSD (each one a DMI Memory Write packet through the chipset): which block, where in RAM, how many blocks, and then "go". The SSD itself knows nothing about files.',
      enter: () => {
        ctx.setHz(3);
        ctx.fly('chipset');
      },
      tick: (s, ev) => {
        if (ev.kind !== 'write') return;
        if (ev.addr === 0xf011 && !s.lba) {
          s.lba = true;
          ctx.view.detail(`Block ${ev.data}: where the note starts on the disk, from the directory.`, { hold: true });
        }
        if (ev.addr === 0xf017) ctx.view.detail('Where the bytes are: RAM address $8200 (written as a low byte, then a high byte).', { hold: true });
        if (ev.addr === 0xf018 && !s.count) {
          s.count = true;
          ctx.view.detail(`How many: ${ev.data} blocks of 32 bytes for the 113-byte note (one for the cursor position and 112 characters). The kernel has already written the new length into its copy of the directory.`, { hold: true });
        }
        if (ev.addr === 0xf014 && !s.go) {
          s.go = true;
          ctx.view.detail('And "go": 2 means WRITE. From here the SSD works alone. The CPU sleeps until the SSD says it is done; then the kernel writes the directory too, so the disk records the note\'s new length.', { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'Where does it go?',
      text: 'Flash cannot overwrite a page in place: programming can only add charge, and erasing works only on a whole block and is slow. So the SSD\'s controller never overwrites. It keeps a map of where every logical block lives, writes the new version of a block onto a fresh, already erased page, and points the map there. The old copy just goes stale.',
      enter: () => {
        ctx.setHz(2);
        ctx.fly('ssdCtrl');
      },
      tick: (s, ev) => {
        const d = ev.ssd;
        if (!d) return;
        if ((d.op === 'copy' || d.op === 'erase') && !s.gc) {
          s.gc = true;
          ctx.view.detail('Fresh pages are running low, so first the controller collects garbage: it takes the block with the most stale pages, copies any still-valid pages out, and erases the block.', { hold: true });
          ctx.setHz(12);
        }
        if (d.op === 'program' && !s.done) {
          s.done = true;
          const block = Math.floor(d.ppage / 4);
          ctx.view.detail(`Block ${d.lba}, the note's first, goes to erase block ${block}, page ${d.ppage % 4}: a fresh page. When the write is complete, the map will say "block ${d.lba}: ${block}.${d.ppage % 4}", and any older copy becomes stale.`, { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'Programming, byte by byte',
      text: 'Now the SSD fetches each byte from RAM by itself: a Memory Read packet goes up through the chipset to the CPU\'s memory controller, RAM is read, and a Completion brings the byte back down. Then the SSD pushes electrons into exactly the cells whose bits are 0.',
      enter: () => {
        ctx.setHz(1.5);
        ctx.fly('nand');
      },
      tick: (s, ev) => {
        if (!ev.dma || ev.dma.dir !== 'write') return;
        const i = ctx.machine.dma.len - ev.dma.left - 1; // which byte of the note this is
        const v = ev.dma.data;
        const bits = bin(v);
        if (i === 1) ctx.view.detail(`Byte 0 (the cursor position) is in. Byte 1 is ${charName(v)}, code ${v} = ${bits}. Each 0 bit gets a charged cell; each 1 stays empty: count the tall tanks.`, { hold: true });
        if (i === 2) {
          ctx.view.detail(`Byte 2, ${charName(v)} = ${bits}. Speeding up for the other ${ev.dma.left} bytes.`, { hold: true });
          ctx.setHz(40);
        }
        if (ev.dma.left === 0) tour.after();
      },
    },
    {
      title: 'Done! The SSD interrupts',
      text: 'The last byte is programmed. The SSD tells the chipset, the chipset raises the IRQ wire, and the CPU wakes up to print the good news.',
      enter: () => {
        ctx.setHz(3);
        ctx.fly('cpu');
      },
      tick: (s, ev) => {
        if (ev.flow && ev.flow.irq && !s.irq) {
          s.irq = true;
          ctx.view.detail('IRQ! The CPU wakes, and the interrupt handler finds out it was the SSD, not a key.', { hold: true });
          ctx.setHz(400);
        }
        if (ctx.machine.screenText().startsWith('SAVED IN FLASH!')) tour.after();
      },
    },
    {
      title: 'Saved for good',
      text: 'The note is in flash now. Switch the power off and on, open the typewriter, and press F3: it comes back from the SSD the same way, by DMA. (The page also keeps a copy in your browser, so it even survives a reload.)',
      enter: () => {
        ctx.setHz(40);
        ctx.fly('monitor');
      },
      frame: (s) => {
        if (s.t > 10) tour.stop(true);
      },
    },
  ];
}

// Power on, from the button to the menu. The very first question the CPU asks (where is the
// BIOS?) is followed hop by hop, stopping part way through its tick at each handoff: CPU to
// chipset over DMI, chipset to BIOS chip over SPI, the bits out of the flash cells, and the
// answer back into the CPU. After that, the repetitive parts speed up.
function bootTour(tour, ctx) {
  const sym = (name) => ctx.machine.asm.symbols.get(name);
  const spaced = (v) => bin(v).split('').join(' ');
  const bits5 = (v) => v.toString(2).padStart(5, '0').split('').join(' ');
  const hex2 = (v) => v.toString(16).toUpperCase().padStart(2, '0');
  const hex16 = (v) => '$' + v.toString(16).toUpperCase().padStart(4, '0');
  // Has the followed transfer's tick reached phase x (or already ended)? Frames and ticks can
  // interleave either way, so never rely on seeing an exact phase.
  const past = (s, x) => ctx.sim.executed - 1 > s.tick || ctx.phase() >= x;
  const addrBits = (a) => a.toString(2).padStart(24, '0').replace(/(.{4})(?=.)/g, '$1 ');
  return [
    {
      title: 'Power!',
      text: 'The computer is off, but not dead: the PSU\'s 5 V standby rail (the red wire, 5VSB) keeps a corner of the chipset awake, watching the power switch up in the board\'s corner. Let\'s press it and watch each stage come up.',
      enter: () => {
        ctx.power(false);
        ctx.setHz(0.7);
        ctx.fly('powerSwitch');
      },
      frame: (s) => {
        if (s.t > 2.5 && !s.pressed) {
          s.pressed = true;
          ctx.power(true);
          ctx.setHz(0.7);
        }
      },
      tick: (s, ev) => {
        if (ev.kind !== 'power') return;
        if (ev.stage === STAGE.button) ctx.view.detail('Click! The switch pulls PWRBTN# low for a moment. It switches no power itself: it only tells the chipset, which answers by pulling PS_ON# low, all the way back to the 24-pin connector: "PSU, switch on."', { hold: true });
        if (ev.stage === STAGE.rails) {
          ctx.fly('psu');
          ctx.view.detail('The PSU switches on its main outputs: 12 V, 5 V, and 3.3 V, down the 24-pin and 8-pin cables.', { hold: true });
        }
        if (ev.stage === STAGE.vrm) {
          ctx.fly('vrm');
          ctx.view.detail('12 V reaches the VRM next to the CPU. Its MOSFETs start switching, taking turns, and Vcore ramps up to 1 V.', { hold: true });
        }
        if (ev.stage === STAGE.pwrok) ctx.view.detail('The PSU raises PWR_OK: every rail is up and steady. The chipset sees it, and only now may the CPU start.');
        if (ev.stage === STAGE.clock) {
          ctx.fly('clock');
          ctx.view.detail('The crystal starts vibrating: the clock\'s first ticks.', { hold: true });
        }
        if (ev.stage === STAGE.pll) ctx.view.detail('The clock on the board is only 100 MHz. Inside the CPU, a PLL multiplies it by 30, to 3 GHz, and locks onto it. Fast clocks stay inside chips.', { hold: true });
        if (ev.stage === STAGE.detect) {
          ctx.fly('pcieLanes');
          ctx.view.detail('Before the CPU may start, its links must come up. The PCIe devices leave reset (PERST#), and every link trains on its own, with no software involved. First, Detect: each transmitter nudges its lane and times the settle. A receiver at the other end slows it down: someone is there.', { hold: true });
        }
        if (ev.stage === STAGE.polling) ctx.view.detail('Polling: TS1 training sets in both directions, at 2.5 GT/s, the speed every PCIe device ever made understands. Look how long the bits are now: 6.4 times longer than they will be at full speed. Each byte goes out as 10 bits (8b/10b) so the receiver can lock onto the transitions; there is no clock wire.', { hold: true });
        if (ev.stage === STAGE.pollconfig) ctx.view.detail('TS2: "I hear you, and I know you hear me." Both directions work.', { hold: true });
        if (ev.stage === STAGE.config) ctx.view.detail('Configuration: the CPU end numbers the link and each lane (0, 1, 2, 3); the card echoes them back. Now both agree the link is 4 lanes wide. It is up, but slow.', { hold: true });
        if (ev.stage === STAGE.recovery) ctx.view.detail('Recovery: both ends said they can do 16 GT/s, so they set the speed-change bit, go quiet for a moment, and come back fast.', { hold: true });
        if (ev.stage === STAGE.equalize) ctx.view.detail('Equalization at 16 GT/s: a bit is now under a centimeter long, and the trace smears its edges. Each end tunes the other\'s transmitter (presets that sharpen each bit) until the errors stop. Blocks are 130 bits now: a 2-bit header and 16 bytes.', { hold: true });
        if (ev.stage === STAGE.l0) ctx.view.detail('L0: up at full speed. From here on every byte is scrambled with a pseudo-random pattern both ends run in step, so the wire never sits still for long. DMI to the chipset trained the same way, at 8 GT/s, and so did the SSD\'s link.', { hold: true });
        if (ev.stage === STAGE.reset) {
          ctx.view.detail('The chipset releases RESET#, the wire beside the IRQ line, and the CPU wakes up knowing nothing at all, except one address.');
          tour.after();
        }
      },
    },
    {
      title: 'The first question',
      text: 'A CPU wakes up with empty registers. It knows exactly one thing: the BIOS keeps the starting address in its last bytes, at $0FFC (the reset vector). So its very first act is to ask for the byte stored there. Let\'s follow that one question all the way, stopping at each handoff.',
      enter: () => {
        ctx.setHz(0.12);
        ctx.fly('chipset');
      },
      tick: (s, ev) => {
        if (s.addr === undefined && ev.phase === 'vector') {
          s.addr = ev.addr;
          s.tick = ctx.sim.executed - 1;
          s.data = ev.data;
          ctx.view.detail(`Hop 1, CPU → chipset: the CPU wraps "send me the byte at $FFFF${ev.addr.toString(16).toUpperCase().padStart(4, '0')}" in a DMI Memory Read packet and sends it down the purple lanes. The chipset decodes the address: that is the BIOS chip.`, { hold: true, at: 0.29 });
          s.stage = 1;
        }
      },
      frame: (s) => {
        if (!s.stage || ctx.holding()) return;
        if (s.stage === 1 && past(s, 0.28)) {
          s.stage = 2;
          ctx.fly('biosChip');
          ctx.view.detail(`Hop 2, chipset → BIOS chip over SPI. Watch the MOSI row fill in, one bit per SPI clock, most significant first: the command 0 0 0 0 0 0 1 1 ($03, READ), then the 24-bit address ${addrBits(s.addr)} ($${s.addr.toString(16).toUpperCase().padStart(6, '0')}).`, { hold: true, at: 0.605 });
        } else if (s.stage === 2 && past(s, 0.6)) {
          s.stage = 3;
          ctx.view.detail(`Hop 3, inside the chip: the cells of row $${s.addr.toString(16).toUpperCase().padStart(4, '0')} are read. Tall (charged) tanks are 0s, empty ones are 1s, so the byte is ${spaced(s.data)} = $${s.data.toString(16).toUpperCase().padStart(2, '0')}. It shifts out on MISO, in the same order, left to right.`, { hold: true, at: 0.69 });
        } else if (s.stage === 3 && past(s, 0.685)) {
          s.stage = 4;
          ctx.fly('cpu');
          ctx.view.detail(`Hop 4, back home: the chipset wraps $${s.data.toString(16).toUpperCase().padStart(2, '0')} in a DMI Completion packet with the same tag as the question, and inside the CPU it lands in the low half of PC, the program counter.`, { hold: true });
        } else if (s.stage === 4 && past(s, 0.99)) {
          s.stage = 5;
          tour.after();
        }
      },
    },
    {
      title: 'Meanwhile, in the chipset',
      text: 'The high byte of the reset vector makes the same trip. While it does, the chipset is busy on its own: its USB host is introducing itself to the keyboard (enumeration), one packet per tick, without the CPU\'s help.',
      enter: () => {
        ctx.setHz(1);
        ctx.fly('chipsetDie');
      },
      tick: (s, ev) => {
        if ((ev.phase === 'vector' || ev.phase === 'fetch') && !s.done) {
          s.done = true;
          const rom = ctx.machine.rom;
          const start = rom[0x0ffc] | (rom[0x0ffd] << 8);
          ctx.view.detail(`The high byte came back too: $${hex2(rom[0x0ffd])}. So the reset vector says $${start.toString(16).toUpperCase().padStart(4, '0')}: the BIOS starts at its very first byte. Watch the SPI block show each read, and the USB block count through the setup steps.`, { hold: true });
        }
        if (ev.usb && ev.usb.stage === 'enum' && ev.usb.say && !s.usb && s.done) {
          s.usb = true;
          ctx.view.detail(`USB, chipset ⇄ keyboard: ${ev.usb.say} The keyboard starts at address 0 and is handed a real one in a moment.`, { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'Running the BIOS',
      text: 'The CPU now fetches the BIOS one byte at a time, and every byte makes the whole trip: DMI to the chipset, SPI to the BIOS chip, and back. That is why real PCs copy ("shadow") their BIOS into RAM early on. From here it gets repetitive, so we speed up; the "What it is doing" card keeps narrating.',
      enter: () => {
        ctx.setHz(3);
        ctx.fly('cpu');
      },
      tick: (s, ev) => {
        if (ev.phase === 'fetch' && !s.first) {
          s.first = true;
          ctx.view.detail('The first instruction: LDS, "set the stack pointer", so CALL and RETURN have somewhere to keep return addresses.', { hold: true });
          ctx.setHz(40);
        }
        if (ev.cfg && !s.cfg) {
          s.cfg = true;
          ctx.view.detail('Next the BIOS looks for PCIe devices, because none of them answers any address yet: not even the graphics card, so the screen cannot be cleared. It sends Configuration Read packets to each slot: "who made you, and what are you?" An empty slot answers all 1s. For the graphics card and the SSD it asks how big a window of addresses each needs (write all 1s to BAR0, read back), gives each a window, and switches it on. Then it clears the screen and prints its banner.', { hold: true });
          ctx.setHz(250);
        }
        if (ev.phase === 'fetch' && ev.addr === sym('post')) tour.next();
      },
    },
    {
      title: 'POST: writing a byte over DDR',
      text: 'The Power-On Self-Test. Before trusting RAM with anything, the BIOS writes $55 (01010101) and then $AA (10101010) into the first byte of every DRAM row and reads each one back. Let\'s follow the very first write hop by hop: from the CPU\'s memory controller, over the DDR wires, into the cells.',
      enter: () => {
        ctx.setHz(4);
        ctx.fly('cpu');
      },
      // One hop per tick: the CPU hands the write to its memory controller and carries on; the
      // controller sends PRECHARGE (if another row is open in that bank), ACTIVATE, WRITE, and
      // the data follows a tick later.
      tick: (s, ev) => {
        if (ev.phase === 'fetch' && ev.addr === sym('p_row') && !s.near) {
          s.near = true;
          ctx.setHz(0.5);
        }
        if (s.off === undefined && s.near && ev.kind === 'write' && ev.addr >= 0x8000 && ev.addr < 0x8400 && ev.data === 0x55) {
          s.off = ev.addr - 0x8000;
          s.data = ev.data;
          s.row = s.off >> 5;
          s.bank = s.row >> 3;
          s.col = s.off & 31;
          ctx.setHz(0.15);
          ctx.view.detail(`Hop 1, inside the CPU: STA [X] stores $${hex2(ev.data)} at ${hex16(ev.addr)}. The memory controller splits the address: bits 8-9 pick the bank (${s.bank}), bits 5-7 the row inside it (${s.row & 7}), bits 0-4 the column (${s.col}). The CPU hands the write over and carries on (a "posted" write). Watch the controller's pins on the right edge of the die.`, { hold: true });
        }
        if (s.off === undefined) return;
        const d = ev.dram;
        if (!d) return;
        if (d.cmd && d.offset === s.off && d.op === 'write') {
          if (d.cmd === 'PRE') {
            ctx.fly('ddrBus');
            ctx.view.detail(`Hop 2, on the DDR wires: bank ${d.bank} still has row ${d.prev} open from the BIOS's last RAM access, so first PRECHARGE closes it: CS#, RAS#, and WE# go low, and BA0-BA1 say bank ${d.bank}.`, { hold: true });
          }
          if (d.cmd === 'ACT') {
            ctx.fly('ddrBus');
            ctx.view.detail(`On the DDR wires: ACTIVATE. CS# and RAS# go low (CAS# and WE# stay high), BA0-BA1 carry the bank (${d.bank}) and A0-A4 the row inside it (${d.row & 7}). Every chip on the RAM stick hears it at the same moment, and that row of cells dumps into bank ${d.bank}'s sense amps.`, { hold: true });
          }
          if (d.cmd === 'WR') {
            ctx.fly('dram');
            ctx.view.detail(`Inside RAM chip 0: row ${d.row} sits in bank ${d.bank}'s sense amps (the strip under the bank). Now WRITE: CS#, CAS#, and WE# go low, and A0-A4 switch to the column, ${bits5(d.col)}. Column ${d.col}'s bit line lights. The data comes next tick.`, { hold: true });
          }
        }
        const b = d.beats;
        if (b && b.dir === 'write' && b.index === 0 && b.offset === s.off) {
          ctx.view.detail(`The data: the controller drives $${hex2(s.data)} = ${spaced(s.data)} onto DQ7 to DQ0, and DQS toggles: "sample now". This chip takes DQ0, a ${s.data & 1}, into column ${s.col}: its tank ${s.data & 1 ? 'fills' : 'empties'}. The other seven chips take the other seven bits. The burst's other beats are masked, so nothing else changes. The row stays open in case the next access wants it.`, { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'POST: reading it back',
      text: 'Now LDA [X] reads the same byte back. If any cell, wire, or sense amp were broken, a bit would come back wrong.',
      enter: () => {
        ctx.setHz(1);
      },
      tick: (s, ev) => {
        if (s.off === undefined) {
          const d = ev.dram;
          if (!(d && d.cmd && d.op === 'read' && d.who === 'cpu' && d.offset < 0x400 && (d.offset & 31) === 0)) return;
          s.off = d.offset;
          ctx.setHz(0.15);
        }
        const d = ev.dram;
        if (d && d.cmd && d.offset === s.off && d.op === 'read') {
          ctx.fly('ddrBus');
          if (d.cmd === 'RD') {
            ctx.view.detail(d.hit
              ? `On the DDR wires: row ${d.row} is still open in bank ${d.bank}'s sense amps from the write, so no PRECHARGE and no ACTIVATE: just READ, a row hit, the fast case. CS# and CAS# go low, WE# stays high, and the column, ${bits5(d.col)}, goes out on A0-A4. Meanwhile the CPU waits.`
              : `On the DDR wires: READ, CS# and CAS# low, WE# high, and the column, ${bits5(d.col)}, on A0-A4. Meanwhile the CPU waits.`, { hold: true });
          } else if (d.cmd === 'ACT') {
            ctx.view.detail(`On the DDR wires: row ${d.row} is not open any more (a refresh closes every bank, or another row took its bank), so ACTIVATE it again first. The CPU is stalled the whole time.`, { hold: true });
          } else if (d.cmd === 'PRE') {
            ctx.view.detail(`On the DDR wires: bank ${d.bank} has another row open now, so PRECHARGE closes it first. The CPU is stalled the whole time.`, { hold: true });
          }
        }
        const b = d && d.beats;
        if (b && b.dir === 'read' && b.index === 0 && b.offset === s.off) {
          s.data = b.bytes[0];
          ctx.fly('dram');
          ctx.view.detail(`The data comes back: bank ${b.bank}'s sense amps hold row ${b.row}, and the chips send a burst of 4 bytes, the one asked for first, two per tick: one as DQS rises, one as it falls (double data rate). This chip drives DQ0 = ${s.data & 1} for our byte.`, { hold: true });
        }
        if (ev.kind === 'read' && ev.addr === 0x8000 + s.off && s.data !== undefined) {
          ctx.fly('cpu');
          ctx.view.detail(`Back in the CPU: the memory controller samples DQ7 to DQ0, ${spaced(ev.data)} = $${hex2(ev.data)}, and the byte lands in register A. Next, CMP #$55 compares it: equal, so this row works. That one read took ${d && d.hit ? 'two' : 'a few'} ticks; a real CPU would have waited around 100 cycles.`, { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'POST: the other 31 rows',
      text: 'The same trip again for $AA, and then for every other row: 128 DDR accesses in all. This is the repetitive part, so we speed up. Watch each row of tanks open in turn; the "What it is doing" card keeps narrating.',
      enter: () => {
        ctx.setHz(120);
        ctx.fly('dram');
      },
      tick: (s, ev) => {
        if (ev.kind === 'write' && ev.addr === sym('bootmsg')) tour.after();
      },
    },
    {
      title: 'Ready',
      text: '',
      enter: (s) => {
        ctx.setHz(400);
        ctx.fly('monitor');
        s.text = 'POST passed. The BIOS draws the menu, turns on keyboard interrupts, and goes to sleep until you press a key.';
      },
      frame: (s) => {
        const m = ctx.machine;
        if (!s.ready && m.screenText().startsWith('PRETTY-OS') && m.idleForKey()) {
          s.ready = true;
          s.at = s.t;
          ctx.setHz(20);
          ctx.view.detail(`Booted in ${m.cycle.toLocaleString('en-US')} ticks, from the power button to "PRESS 1, 2, OR 3". A real PC also trains its RAM, finds its drives, and loads an operating system, which is why it takes seconds instead of a blink.`);
        }
        if (s.ready && s.t - s.at > 10) tour.stop(true);
      },
    },
  ];
}

const SCRIPTS = { key: keyTour, snake: snakeTour, save: saveTour, boot: bootTour };

export class Tour {
  constructor(ctx) {
    this.ctx = ctx;
    this.active = false;
    this.name = null;
  }

  start(name) {
    this.name = name;
    this.steps = SCRIPTS[name](this, this.ctx);
    this.active = true;
    this.go(0);
  }

  stop(finished = false) {
    if (!this.active) return;
    this.active = false;
    this.ctx.view.hide();
    this.ctx.finish(finished, this.name);
  }

  go(i) {
    this.index = i;
    this.waitUntil = null;
    const step = this.steps[i];
    this.state = { t: 0, text: step.text };
    step.enter(this.state);
    this.ctx.view.show(i + 1, this.steps.length, step.title, this.state.text);
  }

  // Move to the next step once the tick that just ran has finished playing on screen.
  after() {
    if (this.waitUntil === null) this.waitUntil = this.ctx.sim.executed;
  }

  next() {
    if (this.index + 1 < this.steps.length) this.go(this.index + 1);
    else this.stop(true);
  }

  onTick(ev) {
    if (!this.active) return;
    // A new tick means the one we were waiting on has finished, so the next step starts now and
    // gets to see this tick. (Waiting for a frame instead could miss it.)
    if (this.waitUntil !== null) this.next();
    if (!this.active) return;
    const step = this.steps[this.index];
    if (step.tick) step.tick(this.state, ev);
  }

  onFrame(dt) {
    if (!this.active) return;
    this.state.t += dt;
    const step = this.steps[this.index];
    if (step.frame) step.frame(this.state);
    if (this.active && this.waitUntil !== null && this.ctx.sim.t >= this.waitUntil) this.next();
  }
}
