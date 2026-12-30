// Guided tours. Each tour is a list of steps; the engine flies the camera, changes the clock
// speed, and narrates as the real machine runs. Nothing is faked: steps wait for the actual
// clock ticks they talk about.
//
// Each step can watch every clock tick (`tick`) and every rendered frame (`frame`). A step ends
// with `tour.after()` (move on once the current tick finishes playing) or `tour.next()` (move on
// now, for when the camera needs a head start).
//
// ctx.fly('cpu') goes in close on one part. ctx.fly(['cpu', 'gpu']) finds a shot that holds them all,
// with name tags: use it whenever parts are talking to each other, so both ends stay in view.
//
// A step with `read: seconds` waits for the reader instead of for the machine: it moves on when
// they click Continue, with everything still running, or after that many seconds if they turned
// pauses off. Such a step can set `state.ready = false` until it has shown what it came to show.
//
// ctx: { machine, sim, view, setHz, fly(part or parts), home(), plug(in), supply(), pausing(), pressKey(ch), typeText(text),
//        prepareApp(name), autopilot(on), power(on), phase(), holding(), finish(completed) }
// view.detail(text, { hold, at }) can freeze the clock part way through a tick (`at`, 0..1), so
// a tour can stop a single transfer in the middle of its trip.
//
// Every text comes twice, as [plain words, every detail]: the simple view shows the first and
// "Show everything" the second. `minor: true` marks a side note that the simple view leaves out,
// so nothing a step waits for may depend on a minor hold. Each step also has a `stop` (its name on
// the "you are here" trail), a `did` (what just happened there, recapped on the next step), and
// maybe a `story`: groups of wires that are not housekeeping during this step (see story.js).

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
        ? ['The chipset asks again: "anything new?"', 'The chipset asks the keyboard again: "anything new?"']
        : ['The chipset asks the keyboard: "Anything new?" It asks like this all day long, many times a second, all by itself. A keyboard never speaks until it is asked.', `The chipset asks: "device 1, endpoint 1, anything new?" That is a USB IN token packet (${u.packet.bits} bits). Real USB controllers ask every 1 to 8 milliseconds, by themselves, without bothering the CPU. A key press lasts about 100 ms, so nothing is missed.`],
      { hold: !s.askedOnce },
    );
    s.askedOnce = true;
  }
  if (u.stage === 'nak') ctx.view.detail('The keyboard: "nothing new" (NAK). The chipset will ask again in a few ticks.', { minor: true });
  if (u.stage === 'data' && u.report.usage === usage) {
    ctx.view.detail([`This time there is news: "Key number ${usage} is down." That is all a keyboard ever sends: the number of a key, not a letter.`, `The keyboard answers with an 8-byte report: [${[u.report.mod, 0, usage, 0, 0, 0, 0, 0].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')}]. Byte 0 is the modifier keys (Shift, Ctrl...), byte 2 is the key code ${hex(usage)}. Then a CRC16 checksum. On the wire it is NRZI: a 0 flips the line, a 1 leaves it alone.`], { hold: true });
  }
  if (u.stage === 'ack' && u.report.usage === usage) {
    ctx.view.detail('The chipset recomputes the CRC, it matches, so it replies ACK: "got it". The key code now waits in the keyboard controller, a little register inside the chipset.', { hold: true, minor: true });
  }
}

function keyTour(tour, ctx) {
  const KEY = '7';
  const USAGE = PAD_KEYS[KEY];
  const sym = (name) => ctx.machine.asm.symbols.get(name);
  return [
    {
      title: 'The keyboard',
      stop: 'Keyboard',
      did: "the keyboard told the chipset which key went down.",
      story: ['usb', 'kbdm'],
      text: [`You press 7. The keyboard does not send a "7", only the number of the key you pressed: ${USAGE}. Watch the USB cable.`, `You press 7 on the number pad. The keyboard does not send "7": it sends a USB key code, ${hex(USAGE)} (${USAGE}), which means "the 7 key on the number pad". It waits until the PC asks for news.`],
      enter: () => {
        ctx.prepareApp('calc');
        ctx.setHz(3);
        ctx.fly(['keyboard', 'chipset']);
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
      stop: 'Chipset',
      did: "the chipset woke the CPU, and the CPU collected the key number.",
      text: ['The key number is now in the chipset, the board\'s mail room. The CPU is asleep and has no idea. So the chipset taps it on the shoulder, using the yellow wire.', 'The key code sits in a little register inside the chipset. The CPU has no idea: it is asleep (WAI), using almost no power. So the chipset raises the IRQ wire, the yellow trace to the CPU, to wake it up.'],
      enter: () => {
        ctx.setHz(3);
        ctx.fly(['chipset', 'cpu']);
      },
      tick: (s, ev) => {
        if (ev.irq && !s.irqSeen) {
          s.irqSeen = true;
          ctx.view.detail(['The yellow wire lights: "Wake up!" The CPU wakes, makes a note of where it was, and goes to see what happened.', 'IRQ! The wire goes up. The CPU wakes, saves its place and flags on the stack, and jumps to the kernel\'s interrupt handler, which saves the rest of the registers too.'], { hold: true });
        }
        if (ev.kind !== 'read') return;
        if (ev.addr === 0xf000 && ev.data) {
          ctx.view.detail(['The CPU asks the chipset: "Was it a key?" The answer comes back: yes.', 'The handler asks the chipset "is it a key?" … Yes! That was a Memory Read packet to the keyboard register, and the Completion came back carrying a 1.'], { hold: true });
        }
        if (ev.addr === 0xf002) ctx.view.detail(`Next: "Was Shift held?" The modifier byte is ${bin(ev.data)}: no.`, { hold: true, minor: true });
        if (ev.addr === 0xf001) {
          ctx.view.detail([`"Which key?" The answer: ${ev.data}. The CPU puts it in memory for the calculator to find.`, `Then the key code itself, ${hex(ev.data)}, comes back in a Completion packet. The handler drops it in a mailbox in RAM, sees that task 0 was waiting for a key, and switches back to it.`], { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'Inside the CPU',
      stop: 'CPU',
      did: "the CPU looked up the key number and found out it means \"7\".",
      text: [`We are inside the CPU now. It has a number, ${USAGE}, but what does that mean? It looks it up in a table, the way you would look up a word in a dictionary.`, `Back in the calculator's task, getkey asks the kernel again (a GETKEY syscall), and this time the kernel finds the raw code ${hex(USAGE)} in the mailbox. A code is not a character, so the kernel looks it up in its key table, stored in the BIOS chip: table start + code = the address of the answer. Then the calculator works out what kind of key it is.`],
      enter: () => {
        ctx.setHz(4);
        ctx.fly('cpu');
      },
      tick: (s, ev) => {
        if (ev.kind === 'read' && ev.route && ev.route.dev === 'rom' && ev.phase === 'data' && ev.addr >= 0x400 && ev.addr < 0x600) {
          ctx.view.detail([`Found it: key ${ev.addr & 0xff} means "${String.fromCharCode(ev.data)}".`, `Key table: the byte at table start + ${hex(ev.addr & 0xff)} is ${ev.data}, the character code for "${String.fromCharCode(ev.data)}". (On a real PC the BIOS only does this until the operating system loads its own keyboard driver and layout.)`], { hold: true });
        }
        const al = ev.flow && ev.flow.alu;
        if (al && al.op === 'cmp') {
          const ch = al.inB === 27 ? 'MENU' : al.inB === 13 ? 'Enter' : String.fromCharCode(al.inB);
          ctx.view.detail([`The calculator checks what kind of key it is, one guess at a time. Is it "${ch === '*' ? '×' : ch}"? ${al.inA === al.inB ? 'Yes!' : 'No. Next guess.'}`, `Is it "${ch === '*' ? '×' : ch}"? The ALU compares ${al.inA} with ${al.inB} by subtracting and keeping only the flags: ${al.inA === al.inB ? 'zero, so yes!' : 'not zero, so no.'}`], { hold: !s.compared });
          s.compared = true;
        }
        if (ev.phase === 'fetch' && ev.addr === sym('digit')) tour.next();
      },
    },
    {
      title: 'Off to the graphics card',
      stop: 'Graphics card',
      did: "the \"7\" went to the graphics card.",
      text: ['It is a digit, so it belongs on the screen. The CPU sends the "7" to the graphics card in one small packet, split across four lanes. Watch it cross.', 'It is a digit, so it goes on screen. The CPU writes it into the graphics card\'s memory as one PCIe Memory Write packet: framing, sequence number, header, the byte, and a checksum, dealt across four lanes. The GPU answers on the return lanes with an ACK.'],
      enter: () => {
        ctx.setHz(0.7);
        ctx.fly(['cpu', 'gpu']);
      },
      tick: (s, ev) => {
        if (ev.kind === 'write' && ev.route && ev.route.dev === 'vram') {
          tour.endCycle = ctx.machine.cycle;
          ctx.view.detail(['Delivered. The graphics card has the "7" and keeps it in its own memory, where it will draw from.', 'That was the Memory Write packet out on the four TX lanes, and the GPU\'s ACK back on the RX lanes. The GPU stored the byte in VRAM. Its decoded fields are in the right-hand panel.'], { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'Down to the logic gates',
      stop: 'Math',
      did: "the CPU turned the character \"7\" into the number 7.",
      text: [`The screen got the character "7", but you cannot do math with a character. Computers store it as code 55, so the program subtracts 48 to get the real number 7. These are the gates that do it: one column for each bit.`, `The screen got the character "7", which is code 55. To do math with it, the program turns it into the number 7 by subtracting 48 (the code for "0"). We are inside the ALU now: eight columns of logic gates, one per bit, bit 0 on the right.`],
      enter: () => {
        ctx.setHz(2);
        ctx.fly('alu');
      },
      tick: (s, ev) => {
        if (ev.phase === 'fetch' && ev.addr === sym('digit') + 2) {
          ctx.setHz(0.22);
          ctx.view.detail(['Here comes 55 - 48. Watch it ripple from right to left, like carrying the 1 on paper.', 'Here comes SUB #\'0\'. Watch the SUBTRACT line light up.']);
        }
        const al = ev.flow && ev.flow.alu;
        if (al && al.op === '-' && al.inB === 48) {
          ctx.view.detail([`${al.inA} - 48 = ${al.result}. Each column waits for the one on its right, exactly like borrowing and carrying by hand.`, `${al.inA} − 48: SUBTRACT flips B's bits and feeds a 1 into bit 0's carry. Each column waits for the carry from its right, so the answer ripples leftward. Result: ${al.result}.`], { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'On screen',
      stop: 'Screen',
      text: '',
      enter: (s) => {
        ctx.setHz(8);
        ctx.fly(['gpu', 'monitor']);
        const n = tour.endCycle - tour.startCycle;
        s.text = [`And there is your 7. All of that took ${n} ticks of the clock. At a real computer's speed that is about ${Math.max(1, Math.round(n / 3))} billionths of a second.`, `The GPU draws the 7 on its next refresh, and there it is. From key press to screen took ${n} clock ticks. At 3 GHz that would be about ${Math.max(1, Math.round(n / 3))} nanoseconds: billionths of a second.`];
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
      stop: 'Full speed',
      did: "you saw Snake at full speed. Now it is almost frozen.",
      text: ['This is Snake at 10,000 ticks a second, with the computer pressing the keys. In a moment we slow time way down and follow one single move of the snake.', 'Snake running at 10,000 ticks a second, with an autopilot pressing the keys. Every move of the snake takes about 1,800 clock ticks, and every key press is a USB conversation. Now let\'s slow time way down and follow one move.'],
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
      stop: 'Keyboard',
      did: "the keyboard told the chipset which key went down.",
      story: ['usb', 'kbdm'],
      text: '',
      enter: (s) => {
        ctx.autopilot(false);
        ctx.setHz(3);
        ctx.fly(['keyboard', 'chipset']);
        const key = autopilotKey(ctx.machine, { mustTurn: true }) || '8';
        tour.turnKey = key;
        tour.usage = PAD_KEYS[key];
        s.text = [`Time is now crawling. The player presses ${key} to turn ${DIR_NAME[key]}. The keyboard waits to be asked, then says which key it was.`, `Clock slowed to 3 ticks a second. The player presses ${key} to turn ${DIR_NAME[key]}. The keyboard turns that into key code ${hex(tour.usage)} and waits for the PC to ask for it. USB keyboards never just blurt things out: the PC asks, the keyboard answers.`];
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
      stop: 'CPU',
      did: "the CPU found out which way to turn, and wrote it down.",
      text: ['The game was busy waiting for its next move. The key interrupts it: the CPU drops what it is doing, collects the key, and hands it to the game.', 'Between moves, Snake spins in a wait loop. When the key arrives, the chipset raises the IRQ wire and the CPU pauses the game mid-loop to run the interrupt handler, which drops the key in a mailbox. Back in the game, its loop finds the key, looks it up in the key table, and compares it against 6, 4, 8, and 2.'],
      enter: () => {
        ctx.setHz(14);
        ctx.fly('cpu');
      },
      tick: (s, ev) => {
        if (ev.flow && ev.flow.irq) {
          ctx.setHz(2.5);
          ctx.view.detail(['"Excuse me!" The chipset interrupts. The CPU makes a note of where it was in the game and goes to see what happened.', 'IRQ! The game is paused mid-instruction-stream. The CPU saves its place and jumps to the interrupt handler. Slowing down.'], { hold: true });
        }
        if (ev.kind === 'read' && ev.addr === 0xf000 && ev.data) {
          ctx.view.detail(['"Was it a key?" Yes.', 'The handler asks "is it a key?" … Yes. That answer came back from the chipset in a Completion packet; see the right-hand panel.'], { hold: true });
        }
        if (ev.kind === 'read' && ev.addr === 0xf001) ctx.view.detail(`Raw key code ${hex(ev.data)} arrives from the chipset over DMI. Still just a number.`, { hold: true, minor: true });
        if (ev.kind === 'read' && ev.route && ev.route.dev === 'rom' && ev.phase === 'data' && ev.addr >= 0x400 && ev.addr < 0x600) {
          ctx.view.detail([`The CPU looks the key number up in its table: it means "${String.fromCharCode(ev.data)}".`, `Key table lookup in the BIOS chip: code ${hex(ev.addr & 0xff)} means "${String.fromCharCode(ev.data)}". Now it is a character.`], { hold: true });
        }
        const al = ev.flow && ev.flow.alu;
        if (al && al.op === 'cmp' && al.inB >= 48 && al.inB <= 57) {
          ctx.view.detail(`Is it "${String.fromCharCode(al.inB)}"? ${al.inA === al.inB ? 'Yes!' : 'No.'}`, { hold: al.inA === al.inB });
        }
        if (ev.kind === 'write' && ev.addr === sym('s_delta')) {
          tour.delta = ev.data;
          ctx.view.detail([`Now the game knows: the next move goes ${DIR_NAME[tour.turnKey]}. It writes that down in memory for later.`, `Direction stored in RAM: the head will now move ${DIR_NAME[tour.turnKey]} (add ${ev.data} to its cell number each move; adding 240 is the same as subtracting 16, because 8-bit math wraps around).`], { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'Fast-forward to the next move',
      stop: 'Skip ahead',
      did: "we skipped ahead to the moment the snake moves.",
      text: ['The snake only moves every 1,800 ticks or so. Skipping ahead...', 'The snake only moves every ~1,800 ticks, so we skip ahead at 4,000 ticks a second until the move code starts.'],
      enter: () => {
        ctx.setHz(4000);
      },
      tick: (s, ev) => {
        if (ev.phase === 'fetch' && ev.addr === sym('s_move')) tour.next();
      },
    },
    {
      title: 'Where does the head go?',
      stop: 'Math',
      did: "the CPU worked out which square the head moves to.",
      text: ['The squares of the board are numbered. To move the head, the CPU adds the direction to the number of the square it is on. These gates do the adding.', 'Inside the ALU. The head\'s cell number plus the direction gives the new cell. Then a few more ALU steps check the walls: AND with 15 gives the column, and anything 128 or more is off the bottom.'],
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
          ctx.view.detail([`The head goes from ${row(al.inA)} to ${row(al.result)}. That is one addition: ${al.inA} + ${al.inB}.`, `Head at cell ${al.inA} (${row(al.inA)}) + ${al.inB} = cell ${al.result} (${row(al.result)}). Watch the carries ripple through the gates.`], { hold: true });
        }
        if (al && al.op === '&') {
          ctx.view.detail([`Did it hit a side wall? The CPU works out the column, ${al.result}, to check.`, `${al.inA} AND 15 = ${al.result}: that is the column. Keeping only the low 4 bits is how the CPU gets "the remainder after dividing by 16" for free.`], { hold: true });
        }
        if (ev.phase === 'fetch' && ev.addr === sym('s_peek')) tour.next();
      },
    },
    {
      title: 'Asking the GPU',
      stop: 'Graphics card',
      did: "the game checked the new square and redrew the snake.",
      text: ['What is on that square: nothing, food, or the snake itself? The game asks the graphics card, which remembers everything on the screen.', 'Is the new cell empty, food, or snake? The game asks the screen itself. That is a PCIe Memory Read: a request packet goes out on the TX lanes, and the GPU answers with a Completion packet on the RX lanes carrying the character stored there.'],
      enter: () => {
        ctx.setHz(1.5);
        ctx.fly(['cpu', 'gpu']);
      },
      tick: (s, ev) => {
        if (ev.kind === 'read' && ev.route && ev.route.dev === 'vram') {
          const c = ev.data === 32 ? 'a space: empty, safe to move' : ev.data === 42 ? 'food!' : 'the snake itself: game over';
          ctx.view.detail([`The answer: ${c}.`, `The Completion comes back carrying ${ev.data}, ${c}.`], { hold: true });
          ctx.setHz(5);
        }
        if (ev.kind === 'write' && ev.route && ev.route.dev === 'vram') {
          const what = { 32: 'erase the old tail (a space)', 111: 'turn the old head into body ("o")', 64: 'draw the new head ("@")' }[ev.data] || `write ${ev.data}`;
          ctx.view.detail([`Now to redraw: ${what}.`, `PCIe Memory Write: ${what}. No answer needed, just an ACK that the packet arrived intact.`], { hold: true });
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
      stop: 'Done',
      text: '',
      enter: (s) => {
        ctx.fly('monitor');
        ctx.setHz(10000);
        ctx.autopilot(true);
        s.text = ['That was one move of one snake. At a real computer\'s speed it takes less than a millionth of a second. A modern game does billions of steps like these every second.', 'That was one step of one snake: a USB conversation, a table lookup, compares, adds, a PCIe read, and three PCIe writes. About 1,800 ticks, which a 3 GHz CPU does in under a microsecond. A modern game does billions of these steps every second, across many cores and thousands of GPU cores at once.'];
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
      stop: 'Keyboard',
      did: "you pressed F2, the save key.",
      story: ['usb', 'kbdm'],
      text: ['The text you typed is only in memory that forgets everything when the power goes off. To keep it, it has to go to the SSD, the computer\'s long-term storage. You press F2 to save.', 'The typewriter\'s text lives in the graphics card\'s video memory, and that forgets everything when the power goes off. To keep it, it has to go to the SSD, whose flash memory holds its charge for years with no power. You press F2.'],
      enter: () => {
        ctx.prepareApp('type');
        ctx.typeText('HELLO\rFROM PRETTY PC');
        ctx.setHz(3);
        ctx.fly(['keyboard', 'chipset']);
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
          ctx.view.detail(['F2 means "save". Off we go.', 'F2 is key code $3B. The interrupt handler picks it up, the key table says it is the save key, and the typewriter starts saving.']);
          tour.after();
        }
      },
    },
    {
      title: 'Reading the screen back',
      stop: 'Collect the text',
      did: "the CPU copied the text from the screen into memory.",
      text: ['First the CPU collects the text. It asks the graphics card for one letter at a time and copies each into main memory (RAM).', 'The text is on the graphics card, not in RAM. So the CPU reads it back one character at a time: each one is a PCIe Memory Read packet out to the GPU and a Completion packet back. It copies them into RAM at $8200, where the SSD will be able to reach them.'],
      enter: () => {
        ctx.setHz(6);
        ctx.fly(['gpu', 'cpu', 'ram']);
      },
      tick: (s, ev) => {
        if (ev.kind === 'read' && ev.route && ev.route.dev === 'vram' && !s.first) {
          s.first = true;
          ctx.view.detail([`The first one arrives: ${charName(ev.data)}. 111 more to go, so we speed up.`, `The first Completion comes back from the GPU carrying ${charName(ev.data)}. 111 more to go, so let's speed up.`], { hold: true });
        }
        if (s.first && !s.fast && ev.kind === 'write' && ev.route && ev.route.dev === 'ram') {
          s.fast = true;
          ctx.view.detail(['And into memory it goes. Speeding up for the rest.', `...and into RAM at $${ev.addr.toString(16).toUpperCase()}. Speeding up to copy the rest.`], { hold: true });
          ctx.setHz(600);
        }
        if (ev.phase === 'fetch' && ev.addr === sym('t_sdma')) tour.next();
      },
    },
    {
      title: 'Telling the SSD what to do',
      stop: 'Give the order',
      did: "the CPU told the SSD what to save, and went to sleep.",
      text: ['The CPU does not do the saving itself. It leaves the SSD a short note: where the text is, how much there is, and where to put it. Then it says "go".', 'The Typewriter asked the kernel to OPEN the file called NOTE and WRITE it. The kernel\'s file system looked NOTE up in its directory: its blocks start at block 39. Now the kernel\'s disk driver writes a few registers in the SSD (each one a DMI Memory Write packet through the chipset): which block, where in RAM, how many blocks, and then "go". The SSD itself knows nothing about files.'],
      enter: () => {
        ctx.setHz(3);
        ctx.fly(['cpu', 'chipset', 'ssd']);
      },
      tick: (s, ev) => {
        if (ev.kind !== 'write') return;
        if (ev.addr === 0xf011 && !s.lba) {
          s.lba = true;
          ctx.view.detail([`"Put it in slot number ${ev.data} on the disk."`, `Block ${ev.data}: where the note starts on the disk, from the directory.`], { hold: true });
        }
        if (ev.addr === 0xf017) ctx.view.detail(['"You will find the text in memory, here."', 'Where the bytes are: RAM address $8200 (written as a low byte, then a high byte).'], { hold: true });
        if (ev.addr === 0xf018 && !s.count) {
          s.count = true;
          ctx.view.detail([`"There are ${ev.data} chunks of it."`, `How many: ${ev.data} blocks of 32 bytes for the 113-byte note (one for the cursor position and 112 characters). The kernel has already written the new length into its copy of the directory.`], { hold: true });
        }
        if (ev.addr === 0xf014 && !s.go) {
          s.go = true;
          ctx.view.detail(['"Go!" From here the SSD works alone, and the CPU takes a nap until it is done.', 'And "go": 2 means WRITE. From here the SSD works alone. The CPU sleeps until the SSD says it is done; then the kernel writes the directory too, so the disk records the note\'s new length.'], { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'Where does it go?',
      stop: 'Find a spot',
      did: "the SSD picked a fresh, empty page for the text.",
      text: ['This kind of storage cannot write over something old. So the SSD always writes to a fresh, empty page, and keeps a map of where everything went. The old copy is cleaned up later.', 'Flash cannot overwrite a page in place: programming can only add charge, and erasing works only on a whole block and is slow. So the SSD\'s controller never overwrites. It keeps a map of where every logical block lives, writes the new version of a block onto a fresh, already erased page, and points the map there. The old copy just goes stale.'],
      enter: () => {
        ctx.setHz(2);
        ctx.fly('ssdCtrl');
      },
      tick: (s, ev) => {
        const d = ev.ssd;
        if (!d) return;
        if ((d.op === 'copy' || d.op === 'erase') && !s.gc) {
          s.gc = true;
          ctx.view.detail(['Empty pages are running low, so the SSD takes out the trash first: it moves the pages worth keeping and erases a whole block.', 'Fresh pages are running low, so first the controller collects garbage: it takes the block with the most stale pages, copies any still-valid pages out, and erases the block.'], { hold: true });
          ctx.setHz(12);
        }
        if (d.op === 'program' && !s.done) {
          s.done = true;
          const block = Math.floor(d.ppage / 4);
          ctx.view.detail([`It picks a fresh page: number ${d.ppage}. Its map now says "the note is here".`, `Block ${d.lba}, the note's first, goes to erase block ${block}, page ${d.ppage % 4}: a fresh page. When the write is complete, the map will say "block ${d.lba}: ${block}.${d.ppage % 4}", and any older copy becomes stale.`], { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'Programming, byte by byte',
      stop: 'Store it',
      did: "the SSD trapped every letter as electric charge.",
      text: ['Now the SSD fetches the text one letter at a time and stores it as electric charge, trapped in tiny cells. A full cell means 0, an empty one means 1. They stay that way with no power at all.', 'Now the SSD fetches each byte from RAM by itself: a Memory Read packet goes up through the chipset to the CPU\'s memory controller, RAM is read, and a Completion brings the byte back down. Then the SSD pushes electrons into exactly the cells whose bits are 0.'],
      enter: () => {
        ctx.setHz(1.5);
        ctx.fly('nand');
      },
      tick: (s, ev) => {
        if (!ev.dma || ev.dma.dir !== 'write') return;
        const i = ctx.machine.dma.len - ev.dma.left - 1; // which byte of the note this is
        const v = ev.dma.data;
        const bits = bin(v);
        if (i === 1) ctx.view.detail([`This is ${charName(v)}, which in bits is ${bits}. Count the cells: every 0 is a full one.`, `Byte 0 (the cursor position) is in. Byte 1 is ${charName(v)}, code ${v} = ${bits}. Each 0 bit gets a charged cell; each 1 stays empty: count the tall tanks.`], { hold: true });
        if (i === 2) {
          ctx.view.detail([`Next, ${charName(v)}: ${bits}. Speeding up for the rest.`, `Byte 2, ${charName(v)} = ${bits}. Speeding up for the other ${ev.dma.left} bytes.`], { hold: true });
          ctx.setHz(40);
        }
        if (ev.dma.left === 0) tour.after();
      },
    },
    {
      title: 'Done! The SSD interrupts',
      stop: 'Wake the CPU',
      did: "the SSD woke the CPU to say it was done.",
      text: ['That was the last letter. The SSD tells the chipset, and the chipset wakes the CPU with the yellow wire.', 'The last byte is programmed. The SSD tells the chipset, the chipset raises the IRQ wire, and the CPU wakes up to print the good news.'],
      enter: () => {
        ctx.setHz(3);
        ctx.fly(['ssd', 'chipset', 'cpu']);
      },
      tick: (s, ev) => {
        if (ev.flow && ev.flow.irq && !s.irq) {
          s.irq = true;
          ctx.view.detail(['The CPU wakes and asks who called. It was the SSD: "All saved."', 'IRQ! The CPU wakes, and the interrupt handler finds out it was the SSD, not a key.'], { hold: true });
          ctx.setHz(400);
        }
        if (ctx.machine.screenText().startsWith('SAVED IN FLASH!')) tour.after();
      },
    },
    {
      title: 'Saved for good',
      stop: 'Saved',
      text: ['Your text is safe. Turn the power off and on, open the typewriter, press F3, and it comes right back.', 'The note is in flash now. Switch the power off and on, open the typewriter, and press F3: it comes back from the SSD the same way, by DMA. (The page also keeps a copy in your browser, so it even survives a reload.)'],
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
      stop: 'Power',
      did: "every part got power, a clock, and a working connection.",
      text: ['The computer is off, but not completely: a trickle of power (the red wire) keeps one corner awake, watching the power button. Let\'s press it.', 'The computer is off, but not dead: the PSU\'s 5 V standby rail (the red wire, 5VSB) keeps a corner of the chipset awake, watching the power switch up in the board\'s corner. Let\'s press it and watch each stage come up.'],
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
        if (ev.stage === STAGE.button) {
          ctx.fly(['powerSwitch', 'psu', 'chipset']);
          ctx.view.detail(['Click! The button does not switch the power itself. It asks the chipset, and the chipset tells the power supply: "Turn on."', 'Click! The switch pulls PWRBTN# low for a moment. It switches no power itself: it only tells the chipset, which answers by pulling PS_ON# low, all the way back to the 24-pin connector: "PSU, switch on."'], { hold: true });
        }
        if (ev.stage === STAGE.rails) {
          ctx.fly(['psu', 'cpu']);
          ctx.view.detail(['The power supply wakes up and sends power down its cables to the board.', 'The PSU switches on its main outputs: 12 V, 5 V, and 3.3 V, down the 24-pin and 8-pin cables.'], { hold: true });
        }
        if (ev.stage === STAGE.vrm) {
          ctx.fly(['vrm', 'cpu']);
          ctx.view.detail(['12 volts would destroy the CPU, which wants about 1. These parts next to it turn 12 volts into 1.', '12 V reaches the VRM next to the CPU. Its MOSFETs start switching, taking turns, and Vcore ramps up to 1 V.'], { hold: true });
        }
        if (ev.stage === STAGE.pwrok) ctx.view.detail('The PSU raises PWR_OK: every rail is up and steady. The chipset sees it, and only now may the CPU start.', { minor: true });
        if (ev.stage === STAGE.clock) {
          ctx.fly(['clock', 'cpu']);
          ctx.view.detail(['A tiny crystal starts to vibrate. This is the heartbeat the whole computer keeps time by.', 'The crystal starts vibrating: the clock\'s first ticks.'], { hold: true });
        }
        if (ev.stage === STAGE.pll) ctx.view.detail('The clock on the board is only 100 MHz. Inside the CPU, a PLL multiplies it by 30, to 3 GHz, and locks onto it. Fast clocks stay inside chips.', { hold: true, minor: true });
        if (ev.stage === STAGE.detect) {
          ctx.fly(['cpu', 'gpu']);
          ctx.view.detail(['Before anything can talk, the chips have to find each other. Each one sends a little nudge down its wires: "Is anyone there?" Someone is.', 'Before the CPU may start, its links must come up. The PCIe devices leave reset (PERST#), and every link trains on its own, with no software involved. First, Detect: each transmitter nudges its lane and times the settle. A receiver at the other end slows it down: someone is there.'], { hold: true });
        }
        if (ev.stage === STAGE.polling) ctx.view.detail(['They start by talking slowly, at a speed every device understands. See how long each bit is on the wire?', 'Polling: TS1 training sets in both directions, at 2.5 GT/s, the speed every PCIe device ever made understands. Look how long the bits are now: 6.4 times longer than they will be at full speed. Each byte goes out as 10 bits (8b/10b) so the receiver can lock onto the transitions; there is no clock wire.'], { hold: true });
        if (ev.stage === STAGE.pollconfig) ctx.view.detail('TS2: "I hear you, and I know you hear me." Both directions work.', { hold: true, minor: true });
        if (ev.stage === STAGE.config) ctx.view.detail('Configuration: the CPU end numbers the link and each lane (0, 1, 2, 3); the card echoes them back. Now both agree the link is 4 lanes wide. It is up, but slow.', { hold: true, minor: true });
        if (ev.stage === STAGE.recovery) ctx.view.detail(['Both sides say they can go faster, so they pause for a moment and come back at full speed.', 'Recovery: both ends said they can do 16 GT/s, so they set the speed-change bit, go quiet for a moment, and come back fast.'], { hold: true });
        if (ev.stage === STAGE.equalize) ctx.view.detail('Equalization at 16 GT/s: a bit is now under a centimeter long, and the trace smears its edges. Each end tunes the other\'s transmitter (presets that sharpen each bit) until the errors stop. Blocks are 130 bits now: a 2-bit header and 16 bytes.', { hold: true, minor: true });
        if (ev.stage === STAGE.l0) ctx.view.detail(['Connected, at full speed. Now the bits are so short that many fit on the wire at once.', 'L0: up at full speed. From here on every byte is scrambled with a pseudo-random pattern both ends run in step, so the wire never sits still for long. DMI to the chipset trained the same way, at 8 GT/s, and so did the SSD\'s link.'], { hold: true });
        if (ev.stage === STAGE.reset) {
          ctx.view.detail(['Everything is ready, so the chipset lets the CPU go. It wakes up knowing nothing at all, except one address.', 'The chipset releases RESET#, the wire beside the IRQ line, and the CPU wakes up knowing nothing at all, except one address.']);
          tour.after();
        }
      },
    },
    {
      title: 'The first question',
      stop: 'First question',
      did: "the CPU asked its first question and got an answer.",
      text: ['A CPU wakes up blank. It knows one thing: where to look for its instructions, in a small chip called the BIOS. Let\'s follow that first question all the way there and back.', 'A CPU wakes up with empty registers. It knows exactly one thing: the BIOS keeps the starting address in its last bytes, at $0FFC (the reset vector). So its very first act is to ask for the byte stored there. Let\'s follow that one question all the way, stopping at each handoff.'],
      enter: () => {
        ctx.setHz(0.12);
        ctx.fly(['cpu', 'chipset']);
      },
      tick: (s, ev) => {
        if (s.addr === undefined && ev.phase === 'vector') {
          s.addr = ev.addr;
          s.tick = ctx.sim.executed - 1;
          s.data = ev.data;
          ctx.view.detail(['Hop 1: the CPU asks the chipset, "What is stored at this address?" The chipset knows who has the answer: the BIOS chip.', `Hop 1, CPU → chipset: the CPU wraps "send me the byte at $FFFF${ev.addr.toString(16).toUpperCase().padStart(4, '0')}" in a DMI Memory Read packet and sends it down the purple lanes. The chipset decodes the address: that is the BIOS chip.`], { hold: true, at: 0.29 });
          s.stage = 1;
        }
      },
      frame: (s) => {
        if (!s.stage || ctx.holding()) return;
        if (s.stage === 1 && past(s, 0.28)) {
          s.stage = 2;
          ctx.fly(['chipset', 'bios']);
          ctx.view.detail(['Hop 2: the chipset passes the question to the BIOS chip, one bit at a time, over a single wire: "Please read", and then the address.', `Hop 2, chipset → BIOS chip over SPI. The question crosses on MOSI, one bit per SPI clock, most significant first: the command 0 0 0 0 0 0 1 1 ($03, READ), then the 24-bit address ${addrBits(s.addr)} ($${s.addr.toString(16).toUpperCase().padStart(6, '0')}).`], { hold: true, at: 0.605 });
        } else if (s.stage === 2 && past(s, 0.6)) {
          s.stage = 3;
          ctx.fly('biosChip');
          ctx.view.detail([`Hop 3: inside the BIOS chip. Every little tank is one bit: full means 0, empty means 1. The answer reads ${spaced(s.data)}, and it goes back one bit at a time.`, `Hop 3, inside the chip: the cells of row $${s.addr.toString(16).toUpperCase().padStart(4, '0')} are read. Tall (charged) tanks are 0s, empty ones are 1s, so the byte is ${spaced(s.data)} = $${s.data.toString(16).toUpperCase().padStart(2, '0')}. It shifts out on MISO, in the same order, left to right.`], { hold: true, at: 0.69 });
        } else if (s.stage === 3 && past(s, 0.685)) {
          s.stage = 4;
          ctx.fly(['cpu', 'chipset']);
          ctx.view.detail(['Hop 4: the answer arrives in the CPU. It is half of an address: where to find the first instruction.', `Hop 4, back home: the chipset wraps $${s.data.toString(16).toUpperCase().padStart(2, '0')} in a DMI Completion packet with the same tag as the question, and sends it up the DMI lanes. Inside the CPU it lands in the low half of PC, the program counter.`], { hold: true });
        } else if (s.stage === 4 && past(s, 0.99)) {
          s.stage = 5;
          tour.after();
        }
      },
    },
    {
      title: 'Meanwhile, in the chipset',
      stop: 'Chipset',
      did: "the CPU learned where its program starts, and the chipset said hello to the keyboard.",
      text: ['The other half of the address makes the same trip. Meanwhile the chipset is introducing itself to the keyboard, without bothering the CPU.', 'The high byte of the reset vector makes the same trip. While it does, the chipset is busy on its own: its USB host is introducing itself to the keyboard (enumeration), one packet per tick, without the CPU\'s help.'],
      enter: () => {
        ctx.setHz(1);
        ctx.fly('chipsetDie');
      },
      tick: (s, ev) => {
        if ((ev.phase === 'vector' || ev.phase === 'fetch') && !s.done) {
          s.done = true;
          const rom = ctx.machine.rom;
          const start = rom[0x0ffc] | (rom[0x0ffd] << 8);
          ctx.view.detail(['Both halves are here. Now the CPU knows where to start: at the very beginning of the BIOS.', `The high byte came back too: $${hex2(rom[0x0ffd])}. So the reset vector says $${start.toString(16).toUpperCase().padStart(4, '0')}: the BIOS starts at its very first byte. Watch the SPI block show each read, and the USB block count through the setup steps.`], { hold: true });
        }
        if (ev.usb && ev.usb.stage === 'enum' && ev.usb.say && !s.usb && s.done) {
          s.usb = true;
          ctx.view.detail(['The chipset to the keyboard: "Hello, who are you?" The keyboard introduces itself and is given a number to answer to.', `USB, chipset ⇄ keyboard: ${ev.usb.say} The keyboard starts at address 0 and is handed a real one in a moment.`], { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'Running the BIOS',
      stop: 'Run the BIOS',
      did: "the CPU found the graphics card and the SSD, and switched the screen on.",
      text: ['Now the CPU reads its instructions one by one, and each one makes that whole trip. It repeats a lot, so we speed up.', 'The CPU now fetches the BIOS one byte at a time, and every byte makes the whole trip: DMI to the chipset, SPI to the BIOS chip, and back. That is why real PCs copy ("shadow") their BIOS into RAM early on. From here it gets repetitive, so we speed up; the "What it is doing" card keeps narrating.'],
      enter: () => {
        ctx.setHz(3);
        ctx.fly('cpu');
      },
      tick: (s, ev) => {
        if (ev.phase === 'fetch' && !s.first) {
          s.first = true;
          ctx.view.detail(['The very first instruction. It sets aside a bit of memory for the CPU to keep its place in.', 'The first instruction: LDS, "set the stack pointer", so CALL and RETURN have somewhere to keep return addresses.'], { hold: true });
          ctx.setHz(40);
        }
        if (ev.cfg && !s.cfg) {
          s.cfg = true;
          ctx.view.detail(['Next it takes attendance: "Who is plugged in here?" The graphics card and the SSD answer, and each is given its own range of addresses. Then the screen comes on.', 'Next the BIOS looks for PCIe devices, because none of them answers any address yet: not even the graphics card, so the screen cannot be cleared. It sends Configuration Read packets to each slot: "who made you, and what are you?" An empty slot answers all 1s. For the graphics card and the SSD it asks how big a window of addresses each needs (write all 1s to BAR0, read back), gives each a window, and switches it on. Then it clears the screen and prints its banner.'], { hold: true });
          ctx.setHz(250);
        }
        if (ev.phase === 'fetch' && ev.addr === sym('post')) tour.next();
      },
    },
    {
      title: 'POST: writing a byte over DDR',
      stop: 'Write to RAM',
      did: "the CPU stored a test pattern in memory.",
      text: ['Before trusting the memory (RAM), the BIOS tests it: write something down, read it back, and see if it matches. We follow the very first write.', 'The Power-On Self-Test. Before trusting RAM with anything, the BIOS writes $55 (01010101) and then $AA (10101010) into the first byte of every DRAM row and reads each one back. Let\'s follow the very first write hop by hop: from the CPU\'s memory controller, over the DDR wires, into the cells.'],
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
          ctx.view.detail(['The CPU wants to store the pattern 0 1 0 1 0 1 0 1. It hands it to its memory controller, which works out which row and column of the memory it belongs in.', `Hop 1, inside the CPU: STA [X] stores $${hex2(ev.data)} at ${hex16(ev.addr)}. The memory controller splits the address: bits 8-9 pick the bank (${s.bank}), bits 5-7 the row inside it (${s.row & 7}), bits 0-4 the column (${s.col}). The CPU hands the write over and carries on (a "posted" write). Watch the controller's pins on the right edge of the die.`], { hold: true });
        }
        if (s.off === undefined) return;
        const d = ev.dram;
        if (!d) return;
        if (d.cmd && d.offset === s.off && d.op === 'write') {
          if (d.cmd === 'PRE') {
            ctx.fly(['cpu', 'ram']);
            ctx.view.detail(`Hop 2, on the DDR wires: bank ${d.bank} still has row ${d.prev} open from the BIOS's last RAM access, so first PRECHARGE closes it: CS#, RAS#, and WE# go low, and BA0-BA1 say bank ${d.bank}.`, { hold: true, minor: true });
          }
          if (d.cmd === 'ACT') {
            ctx.fly(['cpu', 'ram']);
            ctx.view.detail([`First: "Open row ${d.row}." All the memory chips hear it at once, and each one opens that row, like pulling out a drawer.`, `On the DDR wires: ACTIVATE. CS# and RAS# go low (CAS# and WE# stay high), BA0-BA1 carry the bank (${d.bank}) and A0-A4 the row inside it (${d.row & 7}). Every chip on the RAM stick hears it at the same moment, and that row of cells dumps into bank ${d.bank}'s sense amps.`], { hold: true });
          }
          if (d.cmd === 'WR') {
            ctx.fly('dram');
            ctx.view.detail([`We are inside a memory chip now. The row is open. Next: "Column ${d.col}, please."`, `Inside RAM chip 0: row ${d.row} sits in bank ${d.bank}'s sense amps (the strip under the bank). Now WRITE: CS#, CAS#, and WE# go low, and A0-A4 switch to the column, ${bits5(d.col)}. Column ${d.col}'s bit line lights. The data comes next tick.`], { hold: true });
          }
        }
        const b = d.beats;
        if (b && b.dir === 'write' && b.index === 0 && b.offset === s.off) {
          ctx.view.detail([`Here comes the pattern, one bit to each of the eight chips. This chip gets a ${s.data & 1}, so its tiny tank ${s.data & 1 ? 'fills up' : 'is emptied'}.`, `The data: the controller drives $${hex2(s.data)} = ${spaced(s.data)} onto DQ7 to DQ0, and DQS toggles: "sample now". This chip takes DQ0, a ${s.data & 1}, into column ${s.col}: its tank ${s.data & 1 ? 'fills' : 'empties'}. The other seven chips take the other seven bits. The burst's other beats are masked, so nothing else changes. The row stays open in case the next access wants it.`], { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'POST: reading it back',
      stop: 'Read it back',
      did: "the memory gave the same pattern back.",
      text: ['Now the CPU asks for it back. If any part were broken, a bit would come back wrong.', 'Now LDA [X] reads the same byte back. If any cell, wire, or sense amp were broken, a bit would come back wrong.'],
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
          ctx.fly(['cpu', 'ram']);
          if (d.cmd === 'RD') {
            ctx.view.detail([`"Column ${d.col}, please." The row is${d.hit ? ' still' : ''} open, so this is quick. The CPU waits.`, d.hit
              ? `On the DDR wires: row ${d.row} is still open in bank ${d.bank}'s sense amps from the write, so no PRECHARGE and no ACTIVATE: just READ, a row hit, the fast case. CS# and CAS# go low, WE# stays high, and the column, ${bits5(d.col)}, goes out on A0-A4. Meanwhile the CPU waits.`
              : `On the DDR wires: READ, CS# and CAS# low, WE# high, and the column, ${bits5(d.col)}, on A0-A4. Meanwhile the CPU waits.`], { hold: true });
          } else if (d.cmd === 'ACT') {
            ctx.view.detail([`"Open row ${d.row} again, please." The CPU has to wait.`, `On the DDR wires: row ${d.row} is not open any more (a refresh closes every bank, or another row took its bank), so ACTIVATE it again first. The CPU is stalled the whole time.`], { hold: true });
          } else if (d.cmd === 'PRE') {
            ctx.view.detail(`On the DDR wires: bank ${d.bank} has another row open now, so PRECHARGE closes it first. The CPU is stalled the whole time.`, { hold: true, minor: true });
          }
        }
        const b = d && d.beats;
        if (b && b.dir === 'read' && b.index === 0 && b.offset === s.off) {
          s.data = b.bytes[0];
          ctx.fly('dram');
          ctx.view.detail([`The answer comes back, one bit from each chip. This one says ${s.data & 1}.`, `The data comes back: bank ${b.bank}'s sense amps hold row ${b.row}, and the chips send a burst of 4 bytes, the one asked for first, two per tick: one as DQS rises, one as it falls (double data rate). This chip drives DQ0 = ${s.data & 1} for our byte.`], { hold: true });
        }
        if (ev.kind === 'read' && ev.addr === 0x8000 + s.off && s.data !== undefined) {
          ctx.fly('cpu');
          ctx.view.detail([`${spaced(ev.data)}: exactly what was written. This row of memory works. All that waiting is why real CPUs keep copies of what they use most inside the chip.`, `Back in the CPU: the memory controller samples DQ7 to DQ0, ${spaced(ev.data)} = $${hex2(ev.data)}, and the byte lands in register A. Next, CMP #$55 compares it: equal, so this row works. That one read took ${d && d.hit ? 'two' : 'a few'} ticks; a real CPU would have waited around 100 cycles.`], { hold: true });
          tour.after();
        }
      },
    },
    {
      title: 'POST: the other 31 rows',
      stop: 'Test the rest',
      did: "every row of memory passed.",
      text: ['The same test for every other row of memory. Sped up, because it is the same thing 128 times. Watch each row open in turn.', 'The same trip again for $AA, and then for every other row: 128 DDR accesses in all. This is the repetitive part, so we speed up. Watch each row of tanks open in turn; the "What it is doing" card keeps narrating.'],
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
      stop: 'Ready',
      text: '',
      enter: (s) => {
        ctx.setHz(400);
        ctx.fly('monitor');
        s.text = ['The memory passed. The menu appears, and the computer goes to sleep until you press a key.', 'POST passed. The BIOS draws the menu, turns on keyboard interrupts, and goes to sleep until you press a key.'];
      },
      frame: (s) => {
        const m = ctx.machine;
        if (!s.ready && m.screenText().startsWith('PRETTY-OS') && m.idleForKey()) {
          s.ready = true;
          s.at = s.t;
          ctx.setHz(20);
          ctx.view.detail([`Ready! From the power button to here took ${m.cycle.toLocaleString('en-US')} ticks.`, `Booted in ${m.cycle.toLocaleString('en-US')} ticks, from the power button to "PRESS 1, 2, OR 3". A real PC also trains its RAM, finds its drives, and loads an operating system, which is why it takes seconds instead of a blink.`]);
        }
        if (s.ready && s.t - s.at > 10) tour.stop(true);
      },
    },
  ];
}

// Where the power comes from: from the wall, through the power supply and the regulator, down to
// one transistor, and into the CPU. Then somebody trips over the cord.
function powerTour(tour, ctx) {
  return [
    {
      title: 'It starts at the wall',
      stop: 'Wall',
      did: 'the wall sent power in, swinging back and forth 60 times a second.',
      text: ['Everything in this computer runs on what comes out of the wall. But the wall does not push electricity one way. It pushes and pulls, back and forth, 60 times a second. A computer needs a smooth, steady push instead.', 'Wall power is alternating current: 120 V on average, swinging between +170 V and -170 V 60 times a second. It crosses zero 120 times a second, and at each crossing no power comes in at all. The chips need steady direct current, so the power supply has work to do.'],
      read: 12,
      enter: () => {
        ctx.prepareApp('snake'); // keep the CPU busy, so there is power to follow
        ctx.autopilot(true);
        ctx.setHz(10000);
        ctx.fly(['plug', 'psu']);
      },
    },
    {
      title: 'Inside the power supply',
      stop: 'Power supply',
      did: 'the power supply turned those swings into a steady 12 volts.',
      text: ['The lid is off. The power supply straightens out the swings and stores some power in the big can, to cover the gaps between them. Then it chops the power up very fast, so that a small transformer can bring it down to 12 volts. The panel in front shows each stage.', 'The bridge rectifier flips the negative half of each wave, and the PFC stage charges the bulk capacitor to about 390 V. Two MOSFETs chop that into a 100 kHz square wave, the transformer steps it down 8 to 1 with no wire joining its two sides, and the output stage smooths it into 12 V. At 60 Hz the same transformer would weigh as much as a brick.'],
      read: 16,
      enter: () => ctx.fly('psuIn'),
    },
    {
      title: 'Across to the board',
      stop: 'Cable',
      did: 'the 12 volts crossed to the CPU\'s corner of the board.',
      text: '',
      read: 12,
      enter: (s) => {
        ctx.fly(['psu', 'vrm', 'cpu']);
        const w = Math.round(ctx.supply().watts);
        s.text = [`The 12 volts cross to the board on these cables. Right now the whole PC is using about ${w} watts.`, `The PC is drawing about ${w} W. The CPU's share crosses at 12 V, not 1 V, on purpose: for the same power, 1 V would need 12 times the current, and the heat lost in a cable grows with the square of the current. That would be 144 times the loss.`];
      },
    },
    {
      title: 'Twelve volts into one',
      stop: 'Regulator',
      did: 'a little converter turned 12 volts into 1.',
      text: ['12 volts would destroy the CPU, which wants about 1. Nine of these little converters share the job, and here is one opened up. A switch flicks the 12 volts on and off very fast, and a coil of wire smooths those bursts into a steady 1 volt.', 'One of the nine phases, a buck converter. Its MOSFETs connect the coil to 12 V for about a twelfth of each cycle and to ground for the rest. A coil resists any sudden change in current, so what comes out is the average, about 1 V with a little ripple. The phases switch in turn, so their ripples mostly cancel.'],
      read: 14,
      enter: () => ctx.fly('vrmPhase'),
    },
    {
      title: 'The switch itself',
      stop: 'Switch',
      did: 'a transistor did the switching.',
      text: ['This is that switch, sliced open. It is a transistor. Put charge on its gate, and electrons rush through. Take the charge away, and they stop. A CPU is billions of switches built on the same idea, only far smaller.', 'A slice through the two MOSFETs. Charge on the gate pulls electrons into the silicon beside it, which forms a channel, and current flows. Drain the gate and the channel is gone. The logic gates in the CPU are made of the same kind of device, millions of times smaller in area.'],
      read: 14,
      enter: () => ctx.fly('fet'),
    },
    {
      title: 'Into the CPU',
      stop: 'CPU',
      did: 'the CPU used the power, and turned it into heat.',
      text: ['And here is where it goes. This CPU can pull 60 amps at just 1 volt: about as many amps as six toasters. Every wire inside that flips between 0 and 1 takes a tiny sip. Nearly all of it ends up as heat, which is why computers have fans.', 'Each flip charges or drains a tiny capacitance, so power grows with the clock speed and with the square of the voltage. In this model the CPU draws from 0.3 A in deep sleep to 62 A doing math, and it can jump from one to the other in a single tick. The capacitors around the socket cover the gap until the regulator catches up.'],
      read: 14,
      enter: () => ctx.fly(['vrm', 'cpu']),
    },
    {
      title: 'Somebody trips over the cord',
      stop: 'Unplugged',
      did: 'the PC ran on stored charge for a moment, then stopped.',
      text: ['Now for the fun part. What happens if the plug comes out while the PC is running?', 'The bulk capacitor still holds a few joules. That is all the PC has once the wall is gone.'],
      read: 12,
      enter: (s) => {
        s.ready = false;
        ctx.fly(['plug', 'psu']);
      },
      frame: (s) => {
        if (s.t > 3 && !s.pulled) {
          s.pulled = true;
          ctx.plug(false);
          ctx.view.detail(['Yank! Watch the level on the panel: that is the charge in the big can, draining. It is running the whole PC by itself. We have slowed this down a lot.', 'Unplugged. The capacitor alone carries the load, and its voltage falls faster as it empties. Watch for POWER GOOD to drop before the 12 V does.']);
        }
        if (s.t > 4 && !s.closer) {
          s.closer = true;
          ctx.fly('psuIn');
        }
        if (s.pulled && !s.ready) {
          if (ctx.machine.powered) s.lasted = ctx.supply().ms;
          else {
            s.ready = true;
            s.t = 0; // the reading time starts now
            const ms = s.lasted.toFixed(0);
            ctx.view.detail([`It lasted about ${ms} thousandths of a second. Then the power supply warned the board, and everything stopped cleanly. If the lights only blink, the PC never notices.`, `The capacitor carried the PC for about ${ms} ms. At 320 V the PSU dropped POWER GOOD, and the chipset reset the CPU while the 12 V was still clean, so nothing ran on failing power. Any outage shorter than that goes unnoticed.`]);
          }
        }
      },
    },
    {
      title: 'Plugged back in',
      stop: 'Back on',
      did: '',
      text: ['Plug it in, press the button, and the PC starts over from nothing. Its memory forgot everything the moment the power went. Only what was saved on the SSD is still there.', 'Power is back, and the PC boots from the reset vector again. DRAM lost its charge, so the game is gone. The SSD\'s flash cells hold theirs with no power at all.'],
      read: 14,
      enter: () => {
        ctx.power(true);
        ctx.setHz(2000);
        ctx.home();
      },
    },
  ];
}

// What each tour follows, shown above its trail the whole time.
const GOALS = {
  key: 'Following one key press to the screen',
  snake: 'Following one move of the snake',
  save: 'Following your text onto the disk',
  boot: 'Following the computer as it wakes up',
  power: 'From the wall to the CPU',
};

const SCRIPTS = { key: keyTour, snake: snakeTour, save: saveTour, boot: bootTour, power: powerTour };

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
    this.ctx.view.show(i + 1, this.steps.length, step.title, this.state.text, {
      goal: GOALS[this.name],
      stops: this.steps.map((s) => s.stop),
      did: i > 0 ? this.steps[i - 1].did : '',
      story: step.story,
    });
  }

  // A `read` step that has shown everything and is waiting for the reader.
  get waiting() {
    if (!this.active) return false;
    return this.steps[this.index].read !== undefined && this.state.ready !== false && this.ctx.pausing();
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
    if (this.active && step === this.steps[this.index] && step.read !== undefined && this.state.ready !== false && !this.ctx.pausing() && this.state.t > step.read) this.next();
    if (this.active && this.waitUntil !== null && this.ctx.sim.t >= this.waitUntil) this.next();
  }
}
