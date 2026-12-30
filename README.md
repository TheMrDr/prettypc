# Pretty PC

A toy computer you can watch think, in your browser: https://themrdr.github.io/prettypc/

A made-up 8-bit CPU boots a tiny multitasking OS with four apps, and every trace on a 3D
motherboard lights up with the real bits crossing it. Slow the clock down far enough to watch
single bits travel, then zoom into the CPU and on into its logic gates.

- Press **Power on**, then type on your keyboard to use the toy PC.
- Try the guided tours, and click any chip to look inside.
- Works best on a computer with a decent graphics card. Notes you save stay in your own browser.

## Credits

The 6502 netlist and die layout come from the Visual 6502 project (www.visual6502.org). The
layout is by Greg James and is licensed CC BY-NC-SA 3.0, so Pretty PC is non-commercial while it
includes it, and the rendered die map carries the same license. The simulation method follows
Visual6502's chipsim.js by Brian Silverman and Barry Silverman (MIT). Details are in
`vendor/visual6502/NOTICE.md`.

The 3D graphics use Three.js (MIT), loaded from the jsDelivr CDN.
