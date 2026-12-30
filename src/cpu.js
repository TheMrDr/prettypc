// GLOW-8: a made-up 8-bit CPU with a 16-bit address bus.
//
// Registers: A and B (8-bit), X and Y (16-bit pointers), SP (stack pointer), PC (program counter).
// Flags: Z (result was zero) and C (carry out of an add, or borrow out of a subtract/compare),
// IE (interrupts allowed), and U (user mode).
//
// User mode: the operating system runs programs with U set. Then the CPU checks every address
// against the bus's userOk() (the memory protection) and refuses privileged instructions (HLT,
// DI, EI, WAI, RTI). A refused access does nothing (a read gives 0); when the instruction ends,
// the CPU raises a protection fault: like an interrupt, it saves the faulting instruction's
// address, the flags, and a fault code (1 memory, 2 a device, 3 an instruction), switches to
// kernel mode, and jumps to the handler at the fault vector. Interrupts and INT also switch to
// kernel mode; RTI goes back to whatever mode the saved flags say.
//
// The CPU is written as a JavaScript generator. Every `yield` is one clock cycle, and the object
// it yields describes what happened on the bus during that cycle. That lets the renderer step the
// machine one clock tick at a time and see exactly which bytes moved where.


// The instruction set. The assembler builds its opcode table from this list, so this is the one
// place to add or change an instruction. `mode` is how the operand is written in assembly:
//   imp  no operand          imm  #value         abs  address
//   indX [X]                 indY [Y]            B    the B register
export const ISA = [
  { op: 0x00, mn: 'NOP', mode: 'imp', desc: 'Do nothing for one cycle' },
  { op: 0x01, mn: 'HLT', mode: 'imp', desc: 'Stop the CPU' },
  { op: 0x02, mn: 'CLC', mode: 'imp', desc: 'Clear the carry flag' },
  { op: 0x03, mn: 'LDS', mode: 'imm', size: 2, desc: 'SP = value (reset the stack)' },
  { op: 0x04, mn: 'EI', mode: 'imp', desc: 'Enable interrupts' },
  { op: 0x05, mn: 'DI', mode: 'imp', desc: 'Disable interrupts' },
  { op: 0x06, mn: 'WAI', mode: 'imp', desc: 'Sleep until an interrupt arrives' },
  { op: 0x07, mn: 'INT', mode: 'imm', size: 1, desc: 'Software interrupt n: call the operating system (a syscall)' },
  { op: 0x10, mn: 'LDA', mode: 'imm', size: 1, desc: 'A = value' },
  { op: 0x11, mn: 'LDA', mode: 'abs', desc: 'A = memory[address]' },
  { op: 0x12, mn: 'LDA', mode: 'indX', desc: 'A = memory[X]' },
  { op: 0x13, mn: 'LDA', mode: 'indY', desc: 'A = memory[Y]' },
  { op: 0x14, mn: 'STA', mode: 'abs', desc: 'memory[address] = A' },
  { op: 0x15, mn: 'STA', mode: 'indX', desc: 'memory[X] = A' },
  { op: 0x16, mn: 'STA', mode: 'indY', desc: 'memory[Y] = A' },
  { op: 0x18, mn: 'LDB', mode: 'imm', size: 1, desc: 'B = value' },
  { op: 0x19, mn: 'LDB', mode: 'abs', desc: 'B = memory[address]' },
  { op: 0x1a, mn: 'STB', mode: 'abs', desc: 'memory[address] = B' },
  { op: 0x1b, mn: 'TAB', mode: 'imp', desc: 'B = A' },
  { op: 0x1c, mn: 'TBA', mode: 'imp', desc: 'A = B' },
  { op: 0x1d, mn: 'INB', mode: 'imp', desc: 'B = B + 1' },
  { op: 0x1e, mn: 'DEB', mode: 'imp', desc: 'B = B - 1' },
  { op: 0x20, mn: 'LDX', mode: 'imm', size: 2, desc: 'X = value' },
  { op: 0x21, mn: 'INX', mode: 'imp', desc: 'X = X + 1' },
  { op: 0x22, mn: 'CPX', mode: 'imm', size: 2, desc: 'Compare X with value' },
  { op: 0x23, mn: 'TAXL', mode: 'imp', desc: 'Low byte of X = A (index into a table)' },
  { op: 0x24, mn: 'LDY', mode: 'imm', size: 2, desc: 'Y = value' },
  { op: 0x25, mn: 'INY', mode: 'imp', desc: 'Y = Y + 1' },
  { op: 0x26, mn: 'TAYL', mode: 'imp', desc: 'Low byte of Y = A (pick a spot on screen)' },
  { op: 0x27, mn: 'TYAL', mode: 'imp', desc: 'A = low byte of Y' },
  { op: 0x28, mn: 'TSX', mode: 'imp', desc: 'X = SP (where the stack is)' },
  { op: 0x29, mn: 'TXS', mode: 'imp', desc: 'SP = X (switch to another stack)' },
  { op: 0x2a, mn: 'STX', mode: 'abs', desc: 'memory[address] = X (low byte, then high byte)' },
  { op: 0x2b, mn: 'LDX', mode: 'abs', desc: 'X = memory[address] (low byte, then high byte)' },
  { op: 0x30, mn: 'ADD', mode: 'imm', size: 1, desc: 'A = A + value' },
  { op: 0x31, mn: 'ADD', mode: 'abs', desc: 'A = A + memory[address]' },
  { op: 0x32, mn: 'ADD', mode: 'B', desc: 'A = A + B' },
  { op: 0x33, mn: 'SUB', mode: 'imm', size: 1, desc: 'A = A - value' },
  { op: 0x34, mn: 'SUB', mode: 'abs', desc: 'A = A - memory[address]' },
  { op: 0x35, mn: 'SUB', mode: 'B', desc: 'A = A - B' },
  { op: 0x36, mn: 'CMP', mode: 'imm', size: 1, desc: 'Compare A with value' },
  { op: 0x37, mn: 'CMP', mode: 'abs', desc: 'Compare A with memory[address]' },
  { op: 0x38, mn: 'CMP', mode: 'B', desc: 'Compare A with B' },
  { op: 0x39, mn: 'AND', mode: 'imm', size: 1, desc: 'A = A AND value (keep only some bits)' },
  { op: 0x40, mn: 'JMP', mode: 'abs', desc: 'Jump' },
  { op: 0x41, mn: 'JZ', mode: 'abs', desc: 'Jump if zero' },
  { op: 0x42, mn: 'JNZ', mode: 'abs', desc: 'Jump if not zero' },
  { op: 0x43, mn: 'JC', mode: 'abs', desc: 'Jump if carry' },
  { op: 0x44, mn: 'JNC', mode: 'abs', desc: 'Jump if no carry' },
  { op: 0x45, mn: 'CALL', mode: 'abs', desc: 'Call a subroutine' },
  { op: 0x46, mn: 'RET', mode: 'imp', desc: 'Return from a subroutine' },
  { op: 0x47, mn: 'PUSH', mode: 'imp', desc: 'Push A onto the stack' },
  { op: 0x48, mn: 'POP', mode: 'imp', desc: 'Pop A off the stack' },
  { op: 0x49, mn: 'RTI', mode: 'imp', desc: 'Return from an interrupt handler' },
  { op: 0x4a, mn: 'PHX', mode: 'imp', desc: 'Push X onto the stack' },
  { op: 0x4b, mn: 'PLX', mode: 'imp', desc: 'Pop X off the stack' },
  { op: 0x4c, mn: 'PHY', mode: 'imp', desc: 'Push Y onto the stack' },
  { op: 0x4d, mn: 'PLY', mode: 'imp', desc: 'Pop Y off the stack' },
  { op: 0x4e, mn: 'PHB', mode: 'imp', desc: 'Push B onto the stack' },
  { op: 0x4f, mn: 'PLB', mode: 'imp', desc: 'Pop B off the stack' },
];

// Operand size in bytes for each instruction.
for (const ins of ISA) {
  if (ins.size === undefined) ins.size = ins.mode === 'abs' ? 2 : 0;
}

export const BY_OPCODE = new Map(ISA.map((i) => [i.op, i]));

// Instructions a program in user mode may not run.
export const PRIVILEGED = new Set(['HLT', 'DI', 'EI', 'WAI', 'RTI']);
export const FAULT = { memory: 1, device: 2, instruction: 3 };

// Sleep states. WAI stops the core's clock at once (C1: "clock gating"): nothing switches, so it
// draws little power, and it can wake on the very next tick. If it stays asleep long enough, it
// goes deeper (C6: "power gating"): it switches the core's power off and stops its PLL, which
// saves almost everything, but waking takes several ticks to power up and relock the PLL.
export const C6_AFTER = 300; // ticks in C1 before the core goes down to C6
export const C6_WAKE = 6; // ticks to come back from C6

const hex2 = (v) => '$' + v.toString(16).toUpperCase().padStart(2, '0');
const hex4 = (v) => '$' + v.toString(16).toUpperCase().padStart(4, '0');

// Turn the instruction at `addr` back into text, using `peek` (a side-effect-free memory read).
export function disassemble(peek, addr, symbols) {
  const ins = BY_OPCODE.get(peek(addr));
  if (!ins) return { text: `.db ${hex2(peek(addr))}`, len: 1 };
  const lo = peek((addr + 1) & 0xffff);
  const hi = peek((addr + 2) & 0xffff);
  const word = lo | (hi << 8);
  const name = (v) => (symbols && symbols.get(v)) || hex4(v);
  let operand = '';
  switch (ins.mode) {
    case 'imm':
      operand = ins.size === 1 ? '#' + hex2(lo) : '#' + name(word);
      break;
    case 'abs':
      operand = name(word);
      break;
    case 'indX':
      operand = '[X]';
      break;
    case 'indY':
      operand = '[Y]';
      break;
    case 'B':
      operand = 'B';
      break;
  }
  return { text: operand ? `${ins.mn} ${operand}` : ins.mn, len: 1 + ins.size, ins };
}

export class CPU {
  // `bus` must provide read(addr) and write(addr, value).
  // At power-on the CPU reads its start address from `resetVector` (2 bytes, low first), and
  // when interrupted it jumps to the address stored at `irqVector`, like a 6502. `INT #n` jumps to
  // the address stored in entry n of the table at `intVectors` (2 bytes per entry).
  // `cache`, if given, is the on-chip cache (see cache.js); it is used while cache.enabled.
  constructor(bus, { resetVector = 0x0ffc, irqVector = 0x0ffe, faultVector = 0x0ffa, intVectors = 0x0fc0, intAck = 0xf042, resetSP = 0x01ff, cache = null } = {}) {
    this.intAck = intAck;
    this.faultVector = faultVector;
    this.intVectors = intVectors;
    this.bus = bus;
    this.cache = cache;
    this.resetVector = resetVector;
    this.irqVector = irqVector;
    this.resetSP = resetSP;
    this.irqLine = false; // the IRQ wire from the chipset; the machine sets this every tick
    this.reset();
  }

  // Stopped from outside (a machine check): the instruction under way finishes, then nothing.
  stop(why) {
    this.halted = true;
    this.haltWhy = why;
  }

  reset() {
    this.a = 0;
    this.b = 0;
    this.x = 0;
    this.y = 0;
    this.ir = 0; // instruction register: the opcode being executed
    this.tmp = 0; // temporary register: operands and addresses fetched from memory
    this.sp = this.resetSP;
    this.pc = 0;
    this.z = false;
    this.c = false;
    this.ie = false; // interrupts enabled? (off at power-on until the BIOS is ready)
    this.sleeping = false;
    this.cstate = 0; // 0 running, 1 clock gated, 6 power gated
    this.halted = false;
    this.user = false; // user mode (U): starts in kernel mode
    this.fault = null; // a protection fault waiting to be raised at the end of the instruction
    this.faults = 0;
    this.haltWhy = null; // set when something outside the program stopped the CPU
    this.instrAddr = this.resetVector; // address of the instruction being executed
    this.instrCount = 0;
    this.interrupts = 0;
    this.syscalls = 0;
    this.executing = false; // inside an instruction's execute steps (not fetching, not an IRQ)
    this.prefetched = null; // { op, at }: the next opcode, already fetched by pipelining
    if (this.pipeline === undefined) this.pipeline = false; // a setting; it survives a reset
    if (this.cache) this.cache.reset();
    this.cycles = this.run();
  }

  flagsByte() {
    return (this.z ? 1 : 0) | (this.c ? 2 : 0) | (this.ie ? 4 : 0) | (this.user ? 8 : 0);
  }

  // Advance exactly one clock cycle and return what happened on the bus.
  tick() {
    return this.cycles.next().value;
  }

  snapshot() {
    return { a: this.a, b: this.b, x: this.x, y: this.y, pc: this.pc, sp: this.sp, ir: this.ir, tmp: this.tmp, z: this.z, c: this.c, ie: this.ie };
  }

  // Load a byte into a register, or into one half of a 16-bit register ("xLo", "pcHi", ...).
  setReg(name, v) {
    switch (name) {
      case 'a': this.a = v; break;
      case 'b': this.b = v; break;
      case 'ir': this.ir = v; break;
      case 'tmp': this.tmp = v; break;
      case 'tmpHi': this.tmp = (this.tmp & 0xff) | (v << 8); break;
      case 'xLo': this.x = (this.x & 0xff00) | v; break;
      case 'xHi': this.x = (this.x & 0xff) | (v << 8); break;
      case 'yLo': this.y = (this.y & 0xff00) | v; break;
      case 'yHi': this.y = (this.y & 0xff) | (v << 8); break;
      case 'pcLo': this.pc = (this.pc & 0xff00) | v; break;
      case 'pcHi': this.pc = (this.pc & 0xff) | (v << 8); break;
      default: break;
    }
  }

  // --- one-cycle building blocks ---------------------------------------------------------
  // Each event also carries `flow`: what happened inside the chip that cycle. `addrFrom` is the
  // register that drove the address, `dataTo`/`dataFrom` the register the byte went into or came
  // out of. Register changes happen before the yield so they belong to the cycle that made them;
  // `then` runs just before the yield for the same reason.

  // In user mode, may this address be touched? If not, remember the fault (raised when the
  // instruction ends) and report it.
  blocked(addr) {
    if (!this.user || this.bus.userOk(addr)) return false;
    if (!this.fault) this.fault = { addr, code: addr >= 0xf000 ? FAULT.device : FAULT.memory };
    return true;
  }

  *refused(addr, phase, note, addrFrom) {
    const at = '$' + addr.toString(16).toUpperCase().padStart(4, '0');
    yield { kind: 'internal', phase, note: `${note}: REFUSED. In user mode a program may not touch ${at}`, flow: { addrFrom, fault: true }, refused: addr };
  }

  *read(addr, phase, note, addrFrom, dataTo, then) {
    if (this.blocked(addr)) {
      if (dataTo) this.setReg(dataTo, 0);
      if (then) then(0);
      yield* this.refused(addr, phase, note, addrFrom);
      return 0; // (an opcode of 0 is NOP)
    }
    const c = this.cache;
    if (c && c.enabled && c.cacheable(addr)) return yield* this.cachedRead(addr, phase, note, addrFrom, dataTo, then);
    const data = this.bus.slow(addr) ? (yield* this.fromMemory(addr, phase, note, addrFrom)).data : this.bus.read(addr);
    if (dataTo) this.setReg(dataTo, data);
    if (then) then(data);
    yield { kind: 'read', addr, data, phase, note, flow: { addrFrom, dataTo } };
    return data;
  }

  // RAM is slow: hand the address to the memory controller and wait, a tick at a time, until
  // its data comes back over the DDR bus. Returns the request (with .data and the .burst).
  *fromMemory(addr, phase, note, addrFrom) {
    const req = this.bus.request('read', addr);
    while (!req.ready) yield { kind: 'wait', addr, phase, note: `${note}: waiting for RAM`, flow: { addrFrom, wait: true } };
    return req;
  }

  // A read through the cache. A hit is answered inside the chip (no bus). A miss goes out to
  // memory as usual and keeps a copy on the way back: from RAM, the whole burst of 4 bytes,
  // which is exactly one cache line.
  *cachedRead(addr, phase, note, addrFrom, dataTo, then) {
    const c = this.cache;
    const line = c.index(addr);
    const hit = c.lookup(addr);
    if (hit !== null) {
      if (dataTo) this.setReg(dataTo, hit);
      if (then) then(hit);
      yield { kind: 'read', addr, data: hit, phase, note, flow: { addrFrom, dataTo, cache: 'hit' }, cache: { hit: true, line } };
      return hit;
    }
    let data;
    let evicted;
    if (this.bus.slow(addr)) {
      const req = yield* this.fromMemory(addr, phase, note, addrFrom);
      data = req.data;
      evicted = c.fill(addr, data);
      for (const b of req.burst.slice(1)) c.fill(b.offset + (addr - (addr & 0x3ff)), b.value);
    } else {
      data = this.bus.read(addr);
      evicted = c.fill(addr, data);
    }
    if (dataTo) this.setReg(dataTo, data);
    if (then) then(data);
    yield { kind: 'read', addr, data, phase, note, flow: { addrFrom, dataTo, cache: 'miss' }, cache: { hit: false, line, evicted } };
    return data;
  }

  *write(addr, data, phase, note, addrFrom, dataFrom, then) {
    if (this.blocked(addr)) {
      if (then) then();
      yield* this.refused(addr, phase, note, addrFrom);
      return;
    }
    if (this.bus.slow(addr)) {
      // Writes to RAM are posted: the memory controller takes them and the CPU carries on,
      // unless its write queue is full.
      while (!this.bus.writeRoom()) yield { kind: 'wait', addr, phase, note: `${note}: the memory controller's write queue is full, waiting`, flow: { addrFrom, wait: true } };
      this.bus.request('write', addr, data);
    } else this.bus.write(addr, data);
    const c = this.cache;
    let cache;
    // Write-through: memory always gets the byte; a cached copy is updated to match.
    if (c && c.enabled && c.cacheable(addr) === 'rw') cache = { write: true, line: c.index(addr), updated: c.writeThrough(addr, data) };
    if (then) then();
    yield { kind: 'write', addr, data, phase, note, flow: { addrFrom, dataFrom }, cache };
  }

  // A tick that never touches the bus. Every one of these ends its instruction (except sleeping
  // and the start of an interrupt), so with pipelining on, the CPU fetches the next opcode during
  // the same tick, like a 6502: the bus is idle anyway, and the next instruction starts a tick
  // sooner.
  *internal(note, flow = null) {
    const at = this.pc;
    if (this.canOverlap(flow, at)) {
      const c = this.cache;
      let op;
      let cache;
      if (c.enabled) {
        const hit = c.lookup(at);
        op = hit !== null ? hit : this.bus.read(at);
        cache = hit !== null ? { hit: true, line: c.index(at) } : { hit: false, line: c.index(at), evicted: c.fill(at, op) };
      } else op = this.bus.read(at);
      const viaCache = !!(cache && cache.hit);
      this.pc = (this.pc + 1) & 0xffff;
      this.ir = op;
      this.prefetched = { op, at };
      yield {
        kind: 'read',
        addr: at,
        data: op,
        phase: 'fetch',
        note: 'Fetch the next instruction, overlapped with the last step of this one',
        flow: { ...(flow || {}), addrFrom: 'pc', dataTo: 'ir', overlap: true, cache: cache ? (viaCache ? 'hit' : 'miss') : undefined },
        overlap: { note, flow },
        cache,
      };
      return;
    }
    yield { kind: 'internal', phase: 'execute', note, flow };
  }

  // May the next opcode be fetched during this internal tick? Only at the end of an instruction,
  // when no interrupt is about to be taken, and only from plain memory (the BIOS chip or RAM),
  // where reading early has no side effects. (The cache's list of cacheable addresses is exactly
  // that list.)
  canOverlap(flow, at) {
    if (!this.pipeline || !this.cache || !this.executing || this.halted) return false;
    if (flow && (flow.sleep || flow.irq)) return false;
    if (this.irqLine && this.ie) return false;
    if (this.user && !this.bus.userOk(at)) return false;
    // RAM takes several ticks to answer, so an opcode in RAM can only be fetched early from the cache.
    if (this.bus.slow(at) && !(this.cache.enabled && this.cache.has(at))) return false;
    return !!this.cache.cacheable(at);
  }

  *fetchByte(to = 'tmp', then) {
    const at = this.pc;
    this.pc = (this.pc + 1) & 0xffff;
    return yield* this.read(at, 'operand', 'Fetch operand byte', 'pc', to, then);
  }

  // Fetch a 16-bit operand, low byte first. `then(word)` runs inside the last cycle.
  *fetchWord(toLo = 'tmp', toHi = 'tmpHi', then) {
    const lo = yield* this.fetchByte(toLo);
    const hi = yield* this.fetchByte(toHi, then ? (h) => then(lo | (h << 8)) : undefined);
    return lo | (hi << 8);
  }

  *alu(note, op, inA, inB, bFrom, out, result) {
    yield* this.internal(note, { alu: { op, inA, inB, bFrom, out, result } });
  }

  // --- flag helpers ----------------------------------------------------------------------
  add(a, b) {
    const r = a + b;
    this.c = r > 0xff;
    this.z = (r & 0xff) === 0;
    return r & 0xff;
  }

  sub(a, b) {
    const r = a - b;
    this.c = r < 0; // borrow
    this.z = (r & 0xff) === 0;
    return r & 0xff;
  }

  // The fetch / decode / execute loop, one yield per clock cycle.
  *run() {
    // Power-on: before anything else, find out where the BIOS wants us to start.
    this.instrAddr = this.resetVector;
    yield* this.read(this.resetVector, 'vector', 'Power-on: read the reset vector (where to start), low byte', null, 'pcLo');
    yield* this.read(this.resetVector + 1, 'vector', 'Power-on: read the reset vector, high byte', null, 'pcHi');
    for (;;) {
      if (this.halted) {
        yield* this.internal(this.haltWhy || 'Halted. The clock still ticks, but nothing happens.');
        continue;
      }
      let op;
      if (this.prefetched) {
        // Already fetched during the last tick of the previous instruction (pipelining).
        op = this.prefetched.op;
        this.instrAddr = this.prefetched.at;
        this.prefetched = null;
      } else {
        // Between instructions, check the IRQ wire.
        if (this.irqLine && this.ie) {
          yield* this.interrupt();
          continue;
        }
        this.instrAddr = this.pc;
        const at = this.pc;
        this.pc = (this.pc + 1) & 0xffff;
        op = yield* this.read(at, 'fetch', 'Fetch the next instruction', 'pc', 'ir');
      }
      this.instrCount++;
      const ins = BY_OPCODE.get(op);
      if (!ins) {
        this.halted = true;
        yield* this.internal(`Unknown opcode ${hex2(op)}. CPU halted.`);
        continue;
      }
      if (this.user && PRIVILEGED.has(ins.mn)) {
        if (!this.fault) this.fault = { addr: this.instrAddr, code: FAULT.instruction };
        yield* this.internal(`${ins.mn} is a privileged instruction: REFUSED in user mode`, { fault: true });
      } else {
        this.executing = true;
        yield* this.execute(ins);
        this.executing = false;
      }
      if (this.fault) yield* this.exception();
    }
  }

  // A protection fault: into kernel mode, save the faulting instruction's address, the flags,
  // and the fault code, then jump to the kernel's fault handler.
  *exception() {
    const f = this.fault;
    this.fault = null;
    this.faults++;
    this.prefetched = null; // whatever was fetched early is not going to run
    const ret = this.instrAddr;
    const flags = this.flagsByte();
    this.user = false;
    this.ie = false;
    this.instrAddr = this.faultVector;
    yield* this.internal(`Protection fault! The program broke the rules (code ${f.code}). Switch to kernel mode and save its place`, { irq: true, fault: true });
    yield* this.push(ret >> 8, 'Fault: save the faulting instruction\'s address (high byte)', 'pcHi');
    yield* this.push(ret & 0xff, 'Fault: save the faulting instruction\'s address (low byte)', 'pcLo');
    yield* this.push(flags, 'Fault: save the flags (U says it came from user mode)', null);
    yield* this.push(f.code, `Fault: save the fault code (${f.code}: ${['', 'memory', 'a device', 'a privileged instruction'][f.code]})`, null);
    yield* this.read(this.faultVector, 'vector', 'Fault: read where the kernel\'s fault handler is (low byte)', null, 'pcLo');
    yield* this.read(this.faultVector + 1, 'vector', 'Fault: read where the handler is (high byte)', null, 'pcHi');
  }

  *execute(ins) {
    const key = ins.mn + ' ' + ins.mode;
    let addr;
    let v;
    let a0;
    switch (key) {
      case 'NOP imp':
        yield* this.internal('NOP: rest for a cycle');
        break;
      case 'HLT imp':
        this.halted = true;
        this.pc = this.instrAddr;
        yield* this.internal('HLT: stop');
        break;
      case 'CLC imp':
        this.c = false;
        yield* this.internal('Clear the carry flag');
        break;
      case 'EI imp':
        this.ie = true;
        yield* this.internal('Interrupts allowed');
        break;
      case 'DI imp':
        this.ie = false;
        yield* this.internal('Interrupts blocked for now');
        break;
      case 'WAI imp': {
        // Sleep. The clock keeps ticking but the core does nothing until the IRQ wire goes up.
        // (It wakes even with interrupts blocked; the handler runs once they are allowed.)
        this.sleeping = true;
        this.cstate = 1;
        let asleep = 0;
        while (!this.irqLine) {
          if (++asleep === C6_AFTER) this.cstate = 6;
          const note = this.cstate === 6 ? 'Deep sleep (C6): the core\'s power is off and its PLL stopped' : 'Asleep (C1): the core\'s clock is stopped, waiting for an interrupt';
          yield* this.internal(note, { sleep: true, cstate: this.cstate });
        }
        this.sleeping = false;
        if (this.cstate === 6) {
          for (let i = 1; i <= C6_WAKE; i++) {
            yield* this.internal(`Waking from C6 (${i}/${C6_WAKE}): power back on, the PLL relocks, saved state comes back`, { sleep: true, waking: true, cstate: 6 });
          }
        }
        this.cstate = 0;
        yield* this.internal('Woken up by the IRQ wire');
        break;
      }
      case 'RTI imp': {
        const f = yield* this.pop('Return from interrupt: restore the flags', null);
        this.z = !!(f & 1);
        this.c = !!(f & 2);
        this.ie = !!(f & 4);
        this.user = !!(f & 8); // back to the mode the interrupted code ran in
        yield* this.pop('Return from interrupt: the return address (low byte)', 'pcLo');
        yield* this.pop('Return from interrupt: the return address (high byte)', 'pcHi');
        break;
      }
      case 'LDS imm':
        v = yield* this.fetchWord();
        this.sp = v;
        yield* this.internal('Reset the stack pointer', { move: { from: 'tmp', to: 'sp', value: v & 0xff } });
        break;
      case 'TAXL imp':
        this.x = (this.x & 0xff00) | this.a;
        yield* this.internal('Copy A into the low byte of X', { move: { from: 'a', to: 'x', value: this.a } });
        break;
      case 'TAYL imp':
        this.y = (this.y & 0xff00) | this.a;
        yield* this.internal('Copy A into the low byte of Y', { move: { from: 'a', to: 'y', value: this.a } });
        break;
      case 'TYAL imp':
        this.a = this.y & 0xff;
        yield* this.internal('Copy the low byte of Y into A', { move: { from: 'y', to: 'a', value: this.a } });
        break;
      case 'AND imm':
        v = yield* this.fetchByte('tmp');
        a0 = this.a;
        this.a &= v;
        this.z = this.a === 0;
        yield* this.alu('ALU: AND (keep only the bits set in both)', '&', a0, v, 'tmp', 'a', this.a);
        break;

      case 'LDA imm':
        yield* this.fetchByte('a');
        break;
      case 'LDA abs':
        addr = yield* this.fetchWord();
        yield* this.read(addr, 'data', 'Load A from memory', 'tmp', 'a');
        break;
      case 'LDA indX':
        yield* this.read(this.x, 'data', 'Load A from the address in X', 'x', 'a');
        break;
      case 'LDA indY':
        yield* this.read(this.y, 'data', 'Load A from the address in Y', 'y', 'a');
        break;
      case 'STA abs':
        addr = yield* this.fetchWord();
        yield* this.write(addr, this.a, 'data', 'Store A to memory', 'tmp', 'a');
        break;
      case 'STA indX':
        yield* this.write(this.x, this.a, 'data', 'Store A at the address in X', 'x', 'a');
        break;
      case 'STA indY':
        yield* this.write(this.y, this.a, 'data', 'Store A at the address in Y', 'y', 'a');
        break;

      case 'LDB imm':
        yield* this.fetchByte('b');
        break;
      case 'LDB abs':
        addr = yield* this.fetchWord();
        yield* this.read(addr, 'data', 'Load B from memory', 'tmp', 'b');
        break;
      case 'STB abs':
        addr = yield* this.fetchWord();
        yield* this.write(addr, this.b, 'data', 'Store B to memory', 'tmp', 'b');
        break;
      case 'TAB imp':
        this.b = this.a;
        yield* this.internal('Copy A into B', { move: { from: 'a', to: 'b', value: this.a } });
        break;
      case 'TBA imp':
        this.a = this.b;
        yield* this.internal('Copy B into A', { move: { from: 'b', to: 'a', value: this.b } });
        break;
      case 'INB imp':
        a0 = this.b;
        this.b = (this.b + 1) & 0xff;
        this.z = this.b === 0;
        yield* this.alu('ALU: B = B + 1', '+', a0, 1, null, 'b', this.b);
        break;
      case 'DEB imp':
        a0 = this.b;
        this.b = (this.b - 1) & 0xff;
        this.z = this.b === 0;
        yield* this.alu('ALU: B = B - 1', '-', a0, 1, null, 'b', this.b);
        break;

      case 'LDX imm':
        yield* this.fetchWord('xLo', 'xHi');
        break;
      case 'INX imp':
        a0 = this.x;
        this.x = (this.x + 1) & 0xffff;
        yield* this.alu('ALU: X = X + 1', '+', a0 & 0xff, 1, null, 'x', this.x & 0xff);
        break;
      case 'CPX imm':
        v = yield* this.fetchWord();
        this.z = this.x === v;
        this.c = this.x < v;
        yield* this.alu('ALU: compare X', 'cmp', this.x & 0xff, v & 0xff, 'tmp', null, (this.x - v) & 0xff);
        break;
      case 'LDY imm':
        yield* this.fetchWord('yLo', 'yHi');
        break;
      case 'INY imp':
        a0 = this.y;
        this.y = (this.y + 1) & 0xffff;
        yield* this.alu('ALU: Y = Y + 1', '+', a0 & 0xff, 1, null, 'y', this.y & 0xff);
        break;

      case 'ADD imm':
      case 'ADD abs':
      case 'ADD B':
      case 'SUB imm':
      case 'SUB abs':
      case 'SUB B':
      case 'CMP imm':
      case 'CMP abs':
      case 'CMP B': {
        let from = 'tmp';
        if (ins.mode === 'imm') v = yield* this.fetchByte('tmp');
        else if (ins.mode === 'abs') {
          addr = yield* this.fetchWord();
          v = yield* this.read(addr, 'data', `Read the number to ${ins.mn === 'ADD' ? 'add' : ins.mn === 'SUB' ? 'subtract' : 'compare'}`, 'tmp', 'tmp');
        } else {
          v = this.b;
          from = 'b';
        }
        a0 = this.a;
        if (ins.mn === 'ADD') {
          this.a = this.add(this.a, v);
          yield* this.alu('ALU: add', '+', a0, v, from, 'a', this.a);
        } else if (ins.mn === 'SUB') {
          this.a = this.sub(this.a, v);
          yield* this.alu('ALU: subtract', '-', a0, v, from, 'a', this.a);
        } else {
          const r = this.sub(this.a, v);
          yield* this.alu('ALU: compare (subtract, keep only the flags)', 'cmp', a0, v, from, null, r);
        }
        break;
      }

      case 'JMP abs':
        yield* this.fetchWord('tmp', 'tmpHi', (w) => (this.pc = w));
        break;
      case 'JZ abs':
        yield* this.fetchWord('tmp', 'tmpHi', (w) => this.z && (this.pc = w));
        break;
      case 'JNZ abs':
        yield* this.fetchWord('tmp', 'tmpHi', (w) => !this.z && (this.pc = w));
        break;
      case 'JC abs':
        yield* this.fetchWord('tmp', 'tmpHi', (w) => this.c && (this.pc = w));
        break;
      case 'JNC abs':
        yield* this.fetchWord('tmp', 'tmpHi', (w) => !this.c && (this.pc = w));
        break;
      case 'CALL abs': {
        addr = yield* this.fetchWord();
        const ret = this.pc;
        yield* this.push(ret >> 8, 'Save the return address (high byte) on the stack', 'pcHi');
        yield* this.push(ret & 0xff, 'Save the return address (low byte) on the stack', 'pcLo', () => (this.pc = addr));
        break;
      }
      case 'RET imp':
        yield* this.pop('Read the return address (low byte) off the stack', 'pcLo');
        yield* this.pop('Read the return address (high byte) off the stack', 'pcHi');
        break;
      case 'PUSH imp':
        yield* this.push(this.a, 'Push A onto the stack', 'a');
        break;
      case 'PHB imp':
        yield* this.push(this.b, 'Push B onto the stack', 'b');
        break;
      case 'PLB imp':
        yield* this.pop('Pop B off the stack', 'b');
        break;
      // 16-bit registers go on the stack high byte first, like a return address.
      case 'PHX imp':
        yield* this.push(this.x >> 8, 'Push X (high byte)', 'x');
        yield* this.push(this.x & 0xff, 'Push X (low byte)', 'x');
        break;
      case 'PLX imp':
        yield* this.pop('Pop X (low byte)', 'xLo');
        yield* this.pop('Pop X (high byte)', 'xHi');
        break;
      case 'PHY imp':
        yield* this.push(this.y >> 8, 'Push Y (high byte)', 'y');
        yield* this.push(this.y & 0xff, 'Push Y (low byte)', 'y');
        break;
      case 'PLY imp':
        yield* this.pop('Pop Y (low byte)', 'yLo');
        yield* this.pop('Pop Y (high byte)', 'yHi');
        break;
      case 'TSX imp':
        this.x = this.sp;
        yield* this.internal('Copy SP into X: where this stack is', { move: { from: 'sp', to: 'x', value: this.sp & 0xff } });
        break;
      case 'TXS imp':
        this.sp = this.x;
        yield* this.internal('Copy X into SP: from now on the CPU uses that stack', { move: { from: 'x', to: 'sp', value: this.x & 0xff } });
        break;
      case 'STX abs':
        addr = yield* this.fetchWord();
        yield* this.write(addr, this.x & 0xff, 'data', 'Store X to memory (low byte)', 'tmp', 'x');
        yield* this.write((addr + 1) & 0xffff, this.x >> 8, 'data', 'Store X to memory (high byte)', 'tmp', 'x');
        break;
      case 'LDX abs':
        addr = yield* this.fetchWord();
        yield* this.read(addr, 'data', 'Load X from memory (low byte)', 'tmp', 'xLo');
        yield* this.read((addr + 1) & 0xffff, 'data', 'Load X from memory (high byte)', 'tmp', 'xHi');
        break;
      // A software interrupt: like an IRQ, but asked for by the program. It saves our place and
      // the flags, blocks interrupts, and jumps to the operating system's handler number n.
      case 'INT imm': {
        const n = yield* this.fetchByte();
        const ret = this.pc;
        const vec = (this.intVectors + 2 * n) & 0xffff;
        this.syscalls++;
        yield* this.push(ret >> 8, `INT ${n}: save the return address (high byte)`, 'pcHi');
        yield* this.push(ret & 0xff, `INT ${n}: save the return address (low byte)`, 'pcLo');
        yield* this.push(this.flagsByte(), `INT ${n}: save the flags, block interrupts, enter kernel mode`, null, () => {
          this.ie = false;
          this.user = false;
        });
        yield* this.read(vec, 'vector', `INT ${n}: read where the operating system's handler is (low byte)`, null, 'pcLo');
        yield* this.read(vec + 1, 'vector', `INT ${n}: read where the handler is (high byte)`, null, 'pcHi');
        break;
      }
      case 'POP imp':
        yield* this.pop('Pop A off the stack', 'a');
        break;

      default:
        this.halted = true;
        yield* this.internal(`No handler for ${key}. CPU halted.`);
    }
  }

  // Answer an interrupt: save our place and the flags on the stack, block further interrupts,
  // ask the interrupt controller which device it is (the acknowledge read gives a vector number),
  // and jump to the handler stored in that entry of the vector table (the same table INT uses).
  *interrupt() {
    this.interrupts++;
    const ret = this.pc;
    this.instrAddr = this.irqVector;
    yield* this.internal('IRQ! The chipset is asking for attention. Save our place first', { irq: true });
    yield* this.push(ret >> 8, 'Interrupt: save the return address (high byte)', 'pcHi');
    yield* this.push(ret & 0xff, 'Interrupt: save the return address (low byte)', 'pcLo');
    const flags = this.flagsByte();
    this.user = false; // the kernel handles every interrupt
    yield* this.push(flags, 'Interrupt: save the flags', null);
    this.ie = false;
    const n = yield* this.read(this.intAck, 'vector', 'Interrupt acknowledge: ask the interrupt controller which device it is', null, 'tmp');
    const vec = (this.intVectors + 2 * n) & 0xffff;
    this.lastVector = n;
    yield* this.read(vec, 'vector', `Interrupt: vector ${n}, read where its handler is (low byte)`, null, 'pcLo');
    yield* this.read(vec + 1, 'vector', `Interrupt: vector ${n}, read where its handler is (high byte)`, null, 'pcHi');
  }

  *push(value, note, from, then) {
    const at = this.sp;
    this.sp = (this.sp - 1) & 0xffff;
    yield* this.write(at, value, 'stack', note, 'sp', from, then);
  }

  *pop(note, to) {
    this.sp = (this.sp + 1) & 0xffff;
    return yield* this.read(this.sp, 'stack', note, 'sp', to);
  }
}
