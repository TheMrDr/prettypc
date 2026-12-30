// What is the story this tick, and what is housekeeping?
//
// A computer never stops confirming, asking, and refreshing: every packet gets an ACK, the
// chipset asks the keyboard "anything new?" all day long, RAM is topped up before it leaks away,
// the clock ticks, and the monitor is redrawn whether or not anything changed. All of it is real
// and all of it is needed, but it is the same every time, and it buries the one byte you are
// trying to follow. The simple view fades it. Nothing stops happening; it just steps back.
//
// Routine traffic is only routine while it is uneventful: a NAK and the replay after it, or a key
// that is down, are the story again.

const LINK_NAME = { dmi: 'DMI', pcie: 'PCIe', nvme: 'NVMe' };
const LINK_GROUP = { DMI: 'dmi', PCIe: 'pcie', NVMe: 'nvme', USB: 'usb', DDR: 'ram', SPI: 'spi' };
const USB_ROUTINE = new Set(['token', 'nak', 'ack']);

// One entry of the tick's packet list (see signals.js). `packets` is the whole list. `story` is a
// set of line groups a tour is talking about right now, which are never routine.
export function routinePacket(p, packets, ev, story = null) {
  if (story && story.has(LINK_GROUP[p.link])) return false;
  if (p.proto === 'pcie') return p.kind === 'ACK' && !packets.some((q) => q.link === p.link && (q.kind === 'NAK' || q.bad));
  if (p.proto === 'usb') return USB_ROUTINE.has(ev.usb.stage);
  if (p.proto === 'ddr') return p.who === 'refresh' && !p.beats;
  return false;
}

// Is what this wire is doing this tick housekeeping?
export function routineLine(line, ev, packets, story = null) {
  const g = line.group;
  if (story && story.has(g)) return false;
  if (g === 'clk' || line.id === 'ram.ck' || g === 'video') return true;
  if (g === 'pwr') return ev.kind !== 'power';
  if (g === 'vbus') return !(ev.kind === 'write' && ev.route && ev.route.dev === 'vram');
  if (g === 'kbdm') return !(ev.kbd && ev.kbd.closed.length);
  if (g === 'usb') return !ev.usb || USB_ROUTINE.has(ev.usb.stage);
  if (g === 'ram') return !ev.dram || (ev.dram.who === 'refresh' && !ev.dram.beats);
  if (LINK_NAME[g] && ev.kind !== 'power') {
    // Each direction of a serial link has its own lanes: a write goes out on one set, and only
    // its ACK comes back on the other.
    const dir = line.id.includes('.tx') ? 'TX' : 'RX';
    return !packets.some((p) => p.link === LINK_NAME[g] && p.dir === dir && !routinePacket(p, packets, ev, story));
  }
  return false;
}
