// Reads the Visual6502 netlist files (vendor/visual6502, see its NOTICE.md) as plain text. They
// are written as JavaScript, but they are never run: each line is matched against the exact
// shape of the data it holds, and anything else is skipped.
//
//   segdefs.js   [node, '+' or '-', layer, x0, y0, x1, y1, ...],   one layout polygon per line;
//                '+' on a node's first polygon means the node has a pull-up resistor
//   transdefs.js ['t123', gate, c1, c2, [bounding box], [...]],     one transistor per line
//   nodenames.js name: node,  or  "any name": node,                 one named node per line

const SEG = /^\[\s*(\d+)\s*,\s*'([+-])'\s*,\s*(\d+)\s*,([\d,\s]+)\]\s*,?\s*$/;
const TRANS = /^\[\s*'t(\d+)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*\[\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\]/;
const NAME = /^\s*(?:"([^"]+)"|([^\s":,/]+))\s*:\s*(\d+)\s*,?\s*(\/\/.*)?$/;

export function parseSegdefs(text) {
  const segs = [];
  for (const line of text.split('\n')) {
    const m = SEG.exec(line.trim());
    if (!m) continue;
    const coords = m[4].split(',').map((s) => s.trim()).filter(Boolean).map(Number);
    segs.push({ node: +m[1], pullup: m[2] === '+', layer: +m[3], coords });
  }
  return segs;
}

export function parseTransdefs(text) {
  const trans = [];
  for (const line of text.split('\n')) {
    const m = TRANS.exec(line.trim());
    if (!m) continue;
    trans.push({ name: +m[1], gate: +m[2], c1: +m[3], c2: +m[4], bbox: [+m[5], +m[6], +m[7], +m[8]] });
  }
  return trans;
}

export function parseNodenames(text) {
  const names = {};
  const start = text.indexOf('var nodenames');
  if (start < 0) return names;
  for (const line of text.slice(start).split('\n')) {
    const m = NAME.exec(line);
    if (m) names[m[1] ?? m[2]] = +m[3];
  }
  return names;
}

export function parseNetlist({ segdefs, transdefs, nodenames }) {
  return { segs: parseSegdefs(segdefs), trans: parseTransdefs(transdefs), names: parseNodenames(nodenames) };
}
