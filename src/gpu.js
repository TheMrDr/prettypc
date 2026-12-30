// The graphics card's scanout: how characters in video memory become pixels on the monitor.
//
// The screen is 16 x 8 character cells of 8 x 8 pixels: 128 x 64 pixels. The GPU never stores
// that picture. Instead it redraws it from scratch, over and over, the way a TV beam sweeps:
// scanline by scanline, top to bottom, and along each scanline cell by cell. For each cell on
// the current scanline it:
//   1. reads the character code from video memory      (VRAM address = row * 16 + column)
//   2. looks up that scanline of the character's shape  (font ROM address = code * 8 + line)
//   3. shifts the 8 pixels out to the monitor, one at a time
// One cell-scanline (8 pixels) is called a slice here. A full frame is 64 lines x 16 slices.
//
// Display timing: after each scanline's 16 slices comes horizontal blanking (HBLANK slots with no
// pixels, where a CRT's beam flew back to the left edge), and after the last scanline comes
// vertical blanking (VBLANK lines, where it flew back to the top). Flat panels have no beam,
// but every video timing standard still has blanking: the monitor uses it to get ready for the
// next line, and DisplayPort and HDMI fill it with audio and other data. The sync pulses
// (HSYNC, VSYNC) sit inside the blanking and tell the monitor where a line and a frame start.
// While the GPU is blanking it does not read video memory, so the CPU's writes never compete
// with the scanout then; old computers did their screen updates during vertical blanking.
//
// Real GPUs run their pixel clock separately from the CPU. Here the GPU moves SLICES_PER_TICK
// slots (a slice of pixels, or a slot of blanking) every CPU clock tick, so one whole frame,
// blanking included, takes FRAME_TICKS ticks. Because the monitor
// only shows what the beam has drawn, a character the CPU just wrote appears when the beam next
// reaches it: real display latency.

import { FONT } from './font.js';

export const COLS = 16;
export const ROWS = 8;
export const WIDTH = COLS * 8;
export const HEIGHT = ROWS * 8;
export const SLICES_PER_FRAME = HEIGHT * COLS; // 1024 slices of pixels
export const HBLANK = 4; // slots of horizontal blanking after each scanline
export const VBLANK = 8; // lines of vertical blanking after the last scanline
export const LINE_SLOTS = COLS + HBLANK; // 20
export const FRAME_LINES = HEIGHT + VBLANK; // 72
export const SLOTS_PER_FRAME = LINE_SLOTS * FRAME_LINES; // 1440
export const SLICES_PER_TICK = 32;
export const FRAME_TICKS = SLOTS_PER_FRAME / SLICES_PER_TICK; // 45

// Everything about one slot: where the beam is, which code it read, which pixels it sends. A
// blanking slot has `blank` set and no pixels; `hsync`/`vsync` mark the sync pulses.
export function sliceInfo(vram, slot) {
  const s = ((slot % SLOTS_PER_FRAME) + SLOTS_PER_FRAME) % SLOTS_PER_FRAME;
  const y = Math.floor(s / LINE_SLOTS); // line 0-71 (64 and up: vertical blanking)
  const col = s % LINE_SLOTS; // 0-19 (16 and up: horizontal blanking)
  const frame = Math.floor(slot / SLOTS_PER_FRAME);
  if (y >= HEIGHT || col >= COLS) {
    return { slice: s, y, col, blank: true, vblank: y >= HEIGHT, hsync: col === COLS + 1 || col === COLS + 2, vsync: y === HEIGHT + 2 || y === HEIGHT + 3, bits: 0, code: 32, row: -1, line: 0, cell: -1, frame };
  }
  const row = y >> 3;
  const line = y & 7;
  const cell = row * COLS + col;
  const code = vram[cell];
  return { slice: s, y, row, col, line, cell, code, bits: FONT[code * 8 + line], frame };
}

// What the monitor shows: the pixels the beam has drawn so far.
export class Scanout {
  constructor() {
    this.pixels = new Uint8Array(WIDTH * HEIGHT);
    this.done = 0; // slices drawn since power-on
    this.changed = true;
  }

  reset() {
    this.pixels.fill(0);
    this.done = 0;
    this.changed = true;
  }

  // Draw every slot up to (not including) global slot number `target`. If more than a whole
  // frame went by, only the last frame matters. Blanking slots draw nothing.
  drawTo(vram, target) {
    if (target <= this.done) return;
    const from = Math.max(this.done, target - SLOTS_PER_FRAME);
    for (let s = from; s < target; s++) {
      const { y, col, bits, blank } = sliceInfo(vram, s);
      if (blank) continue;
      const base = y * WIDTH + col * 8;
      for (let x = 0; x < 8; x++) {
        const v = (bits >> (7 - x)) & 1;
        if (this.pixels[base + x] !== v) {
          this.pixels[base + x] = v;
          this.changed = true;
        }
      }
    }
    this.done = target;
  }
}
