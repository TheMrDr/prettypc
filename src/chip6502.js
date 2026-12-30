// A real MOS 6502, simulated transistor by transistor from the Visual6502 netlist (see
// vendor/visual6502/NOTICE.md). This follows the switch-level method of the Visual6502 project's
// chipsim.js (MIT license, Brian Silverman and Barry Silverman), rewritten with typed arrays.
//
// The chip is 1,725 nodes (wires) and 3,510 transistors. Every transistor is a switch: when its
// gate node is high it connects its two other nodes. Nodes joined by "on" transistors form a
// group, and the whole group takes one value:
//   - connected to ground: 0; connected to power: 1
//   - otherwise the first node (in the order the group was found) that has a pull-up (1), a
//     pull-down (0), or still holds charge from before (1) decides; if none does, 0.
// When a node's value changes, every transistor it is the gate of switches, and the nodes on
// either side of those transistors are recalculated, until nothing changes any more.
//
// The outside world only sees the pins: two clock phases per cycle, the address bus, the data
// bus, and R/W. On the falling clock edge a read is answered (the data pins are pulled up or
// down to the byte), and on the rising edge a write is taken from the data pins.

export class Chip6502 {
  // net: from parseNetlist(). bus: { read(addr) -> byte, write(addr, byte) }.
  constructor(net, bus) {
    this.bus = bus;
    this.names = net.names;
    this.gnd = net.names.vss;
    this.pwr = net.names.vcc;
    let n = 0;
    for (const s of net.segs) n = Math.max(n, s.node);
    for (const t of net.trans) n = Math.max(n, t.gate, t.c1, t.c2);
    const N = (this.nodeCount = n + 1);
    this.pullup = new Uint8Array(N);
    this.pulldown = new Uint8Array(N);
    this.state = new Uint8Array(N);
    this.exists = new Uint8Array(N);
    // A node's pull-up comes from its first layout polygon.
    for (const s of net.segs) {
      if (this.exists[s.node]) continue;
      this.exists[s.node] = 1;
      this.pullup[s.node] = s.pullup ? 1 : 0;
    }

    const T = (this.transCount = net.trans.length);
    this.tGate = new Int32Array(T);
    this.tC1 = new Int32Array(T);
    this.tC2 = new Int32Array(T);
    this.tOn = new Uint8Array(T);
    net.trans.forEach((t, i) => {
      let { c1, c2 } = t;
      // Keep power and ground on the c2 side (they never need recalculating).
      if (c1 === this.gnd) [c1, c2] = [c2, this.gnd];
      if (c1 === this.pwr) [c1, c2] = [c2, this.pwr];
      this.tGate[i] = t.gate;
      this.tC1[i] = c1;
      this.tC2[i] = c2;
    });
    // Per node: the transistors it is the gate of, and the ones it is a side of (in netlist order).
    const csr = (key) => {
      const count = new Int32Array(N + 1);
      for (let i = 0; i < T; i++) for (const nd of key(i)) count[nd + 1]++;
      for (let i = 0; i < N; i++) count[i + 1] += count[i];
      const list = new Int32Array(count[N]);
      const fill = count.slice(0, N);
      for (let i = 0; i < T; i++) for (const nd of key(i)) list[fill[nd]++] = i;
      return { start: count, list };
    };
    this.gates = csr((i) => [this.tGate[i]]);
    this.sides = csr((i) => (this.tC1[i] === this.tC2[i] ? [this.tC1[i]] : [this.tC1[i], this.tC2[i]]));

    // Scratch space for finding groups and the recalculation lists.
    this.group = new Int32Array(N);
    this.inGroup = new Uint32Array(N);
    this.groupStamp = 0;
    this.stackNode = new Int32Array(N);
    this.stackIdx = new Int32Array(N);
    this.queued = new Uint32Array(N);
    this.queueStamp = 0;
    this.next = [];
    this.changed = new Uint8Array(N); // nodes whose value changed since the view last looked
    this.memory = new Uint8Array(65536);
    this.reset();
  }

  node(name) {
    const nn = this.names[name];
    if (nn === undefined) throw new Error(`no node named ${name}`);
    return nn;
  }

  // --- the switch-level core -----------------------------------------------------------------
  addRecalc(nn) {
    if (nn === this.gnd || nn === this.pwr) return;
    if (this.queued[nn] === this.queueStamp) return;
    this.queued[nn] = this.queueStamp;
    this.next.push(nn);
  }

  recalcList(list) {
    for (let j = 0; j < 100 && list.length; j++) {
      this.queueStamp++;
      this.next = [];
      for (let i = 0; i < list.length; i++) this.recalcNode(list[i]);
      list = this.next;
    }
  }

  // Find the group of nodes joined to `start` by "on" transistors, depth first, in the same
  // order as Visual6502's recursive version (the order decides which pull wins).
  findGroup(start) {
    const stamp = ++this.groupStamp;
    const { start: sStart, list: sList } = this.sides;
    let size = 0;
    let sp = 0;
    this.hasGnd = false;
    this.hasPwr = false;
    const visit = (nn) => {
      this.inGroup[nn] = stamp;
      this.group[size++] = nn;
      if (nn === this.gnd) {
        this.hasGnd = true;
        return;
      }
      if (nn === this.pwr) {
        this.hasPwr = true;
        return;
      }
      this.stackNode[sp] = nn;
      this.stackIdx[sp] = sStart[nn];
      sp++;
    };
    visit(start);
    while (sp > 0) {
      const nn = this.stackNode[sp - 1];
      const idx = this.stackIdx[sp - 1];
      if (idx >= sStart[nn + 1]) {
        sp--;
        continue;
      }
      this.stackIdx[sp - 1] = idx + 1;
      const t = sList[idx];
      if (!this.tOn[t]) continue;
      const c1 = this.tC1[t];
      const other = c1 === nn ? this.tC2[t] : c1;
      if (this.inGroup[other] !== stamp) visit(other);
    }
    this.groupSize = size;
  }

  groupValue() {
    if (this.hasGnd) return 0;
    if (this.hasPwr) return 1;
    for (let i = 0; i < this.groupSize; i++) {
      const nn = this.group[i];
      if (this.pullup[nn]) return 1;
      if (this.pulldown[nn]) return 0;
      if (this.state[nn]) return 1;
    }
    return 0;
  }

  recalcNode(nn) {
    if (nn === this.gnd || nn === this.pwr) return;
    this.findGroup(nn);
    const v = this.groupValue();
    const { start: gStart, list: gList } = this.gates;
    for (let i = 0; i < this.groupSize; i++) {
      const g = this.group[i];
      if (this.state[g] === v) continue;
      this.state[g] = v;
      this.changed[g] = 1;
      for (let k = gStart[g]; k < gStart[g + 1]; k++) {
        const t = gList[k];
        if (v) {
          if (this.tOn[t]) continue;
          this.tOn[t] = 1;
          this.addRecalc(this.tC1[t]);
        } else {
          if (!this.tOn[t]) continue;
          this.tOn[t] = 0;
          this.addRecalc(this.tC1[t]);
          this.addRecalc(this.tC2[t]);
        }
      }
    }
  }

  // --- pins ------------------------------------------------------------------------------------
  setPin(name, high) {
    const nn = this.node(name);
    this.pullup[nn] = high ? 1 : 0;
    this.pulldown[nn] = high ? 0 : 1;
    this.recalcList([nn]);
  }

  high(name) {
    return this.state[this.node(name)] === 1;
  }

  // A register or bus as a number. A bit with no node (P bit 5 is unused on a real 6502) reads 0.
  bits(prefix, n) {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const nn = this.names[prefix + i];
      if (nn !== undefined && this.state[nn]) v |= 1 << i;
    }
    return v;
  }

  // Power-on and reset, as in Visual6502's initChip: hold RESET low for a few clocks, release
  // it, and let the chip run its 6-7 cycle reset sequence (it reads the reset vector at $FFFC).
  reset() {
    this.state.fill(0);
    this.tOn.fill(0);
    this.state[this.pwr] = 1;
    this.setPin('res', false);
    this.setPin('clk0', false);
    this.setPin('rdy', true);
    this.setPin('so', false);
    this.setPin('irq', true);
    this.setPin('nmi', true);
    const all = [];
    for (let i = 0; i < this.nodeCount; i++) if (this.exists[i] && i !== this.gnd && i !== this.pwr) all.push(i);
    this.recalcList(all);
    for (let i = 0; i < 8; i++) {
      this.setPin('clk0', true);
      this.setPin('clk0', false);
    }
    this.setPin('res', true);
    for (let i = 0; i < 18; i++) this.halfStep();
    this.halfCycles = 0;
    this.changed.fill(1);
  }

  // One clock phase. Returns what happened on the pins: { addr, data, write } or null.
  halfStep() {
    this.halfCycles++;
    if (this.high('clk0')) {
      this.setPin('clk0', false);
      if (this.high('rw')) {
        const addr = this.bits('ab', 16);
        const data = this.bus.read ? this.bus.read(addr, this) : this.memory[addr];
        this.driveData(data);
        return { addr, data, write: false, sync: this.high('sync') };
      }
      return null;
    }
    this.setPin('clk0', true);
    if (!this.high('rw')) {
      const addr = this.bits('ab', 16);
      const data = this.bits('db', 8);
      if (this.bus.write) this.bus.write(addr, data, this);
      else this.memory[addr] = data;
      return { addr, data, write: true };
    }
    return null;
  }

  // The memory answers a read by pulling each data pin up or down.
  driveData(x) {
    const list = [];
    for (let i = 0; i < 8; i++) {
      const nn = this.node('db' + i);
      this.pullup[nn] = x & 1;
      this.pulldown[nn] = (x & 1) ^ 1;
      list.push(nn);
      x >>= 1;
    }
    this.recalcList(list);
  }

  // The registers, read straight off the nodes that store them.
  registers() {
    return {
      a: this.bits('a', 8),
      x: this.bits('x', 8),
      y: this.bits('y', 8),
      s: this.bits('s', 8),
      p: this.bits('p', 8),
      pc: this.bits('pcl', 8) | (this.bits('pch', 8) << 8),
      ab: this.bits('ab', 16),
      db: this.bits('db', 8),
      rw: this.high('rw') ? 1 : 0,
      sync: this.high('sync') ? 1 : 0,
    };
  }
}
