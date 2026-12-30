# Visual6502 data

These three files are the MOS 6502 (revision D) netlist and layout from the Visual 6502 project,
www.visual6502.org, unmodified. Downloaded from https://github.com/trebonian/visual6502 at commit
d8ecc129b34e0eaf320e0400fcf33329475bdb1e.

| File | What it is | License |
| --- | --- | --- |
| `segdefs.js` | The chip's layout: every polygon of metal, polysilicon, and diffusion, and which signal node it belongs to | Creative Commons Attribution-NonCommercial-ShareAlike 3.0 (CC BY-NC-SA 3.0), original author Greg James, source www.visual6502.org |
| `transdefs.js` | All 3,510 transistors: which node is the gate, and which two nodes it connects | No license header. Treated as CC BY-NC-SA 3.0, like `segdefs.js`, to be safe |
| `nodenames.js` | Names for the important nodes (pins, registers, buses) | MIT, copyright (c) 2010 Brian Silverman, Barry Silverman, Ed Spittles, Segher Boessenkool (full text in the file) |

What this means for Pretty PC:

- **Attribution:** the 6502 die view credits Greg James and visual6502.org.
- **NonCommercial:** while these files are part of it, Pretty PC must not be sold or used
  commercially. It is a personal, non-commercial toy today.
- **ShareAlike:** anything derived from the layout data (for example the rendered die map) carries
  the same CC BY-NC-SA 3.0 license.

Pretty PC never runs these files as code. `src/netlist.js` reads them as text and parses only the
array and object literals.
