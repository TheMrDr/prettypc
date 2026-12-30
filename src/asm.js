// A small two-pass assembler for the GLOW-8 CPU.
//
// Syntax, one statement per line:
//   label:  MNEMONIC operand   ; comment
//   NAME = expression          ; constant
//   .org expression            ; set the address for what follows
//   .db 1, $FF, 'A', "TEXT"    ; raw bytes and strings
//   .dw label, $1234           ; 16-bit words, low byte first
//   .disk name                 ; what follows is a file on the SSD, not the BIOS ROM
//
// Operands:  #expr (immediate)   expr (address)   [X]   [Y]   B
// Numbers:   123   $7F   0x7F   %1010   'A'
// Expressions may add and subtract: VRAM+16, end-start

import { ISA } from './cpu.js';

const OPCODES = new Map(ISA.map((i) => [`${i.mn} ${i.mode}`, i]));
const MNEMONICS = new Set(ISA.map((i) => i.mn));

class AsmError extends Error {
  constructor(lineNo, msg) {
    super(`Line ${lineNo}: ${msg}`);
  }
}

// Strip a ";" comment, ignoring semicolons inside quotes.
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ';') {
      return { code: line.slice(0, i), comment: line.slice(i + 1).trim() };
    }
  }
  return { code: line, comment: '' };
}

// Split ".db" arguments on commas that are not inside quotes.
function splitArgs(text) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of text) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function evaluate(expr, symbols, lineNo, allowUnknown) {
  const re = /'[^']'|\$[0-9a-fA-F]+|0x[0-9a-fA-F]+|%[01]+|\d+|[A-Za-z_][\w]*|[+-]/g;
  const tokens = expr.match(re);
  if (!tokens || expr.replace(re, '').trim() !== '') {
    throw new AsmError(lineNo, `Cannot read expression "${expr}"`);
  }
  let total = 0;
  let sign = 1;
  let expectValue = true;
  for (const t of tokens) {
    if (t === '+' || t === '-') {
      if (expectValue && t === '-') sign = -sign;
      else if (!expectValue) sign = t === '-' ? -1 : 1;
      expectValue = true;
      continue;
    }
    let v;
    if (t[0] === "'") v = t.charCodeAt(1);
    else if (t[0] === '$') v = parseInt(t.slice(1), 16);
    else if (t.startsWith('0x')) v = parseInt(t.slice(2), 16);
    else if (t[0] === '%') v = parseInt(t.slice(1), 2);
    else if (/^\d/.test(t)) v = parseInt(t, 10);
    else if (symbols.has(t)) v = symbols.get(t);
    else if (allowUnknown) v = 0;
    else throw new AsmError(lineNo, `Unknown name "${t}"`);
    total += sign * v;
    sign = 1;
    expectValue = false;
  }
  return total;
}

function parseOperand(text) {
  const t = text.trim();
  if (!t) return { mode: 'imp' };
  if (t[0] === '#') return { mode: 'imm', expr: t.slice(1).trim() };
  if (/^\[\s*X\s*\]$/i.test(t)) return { mode: 'indX' };
  if (/^\[\s*Y\s*\]$/i.test(t)) return { mode: 'indY' };
  if (/^B$/i.test(t)) return { mode: 'B' };
  return { mode: 'abs', expr: t };
}

// Returns { bytes, images, symbols, listing }. `images` maps each output ("rom", plus one per
// `.disk` file) to a Map(addr -> byte); `bytes` is the ROM. Each listing row is
// { image, addr, bytes, label, code, comment } so the UI can show the source with the line the
// CPU is currently running highlighted.
export function assemble(source) {
  const lines = source.split(/\r?\n/);
  const symbols = new Map();
  const statements = [];

  // Pass 1: work out every label's address.
  let pc = 0;
  let image = 'rom'; // which output the bytes go to; `.disk name` starts a file for the SSD
  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const { code, comment } = stripComment(raw);
    let rest = code.trim();
    const stmt = { lineNo, label: '', code: '', comment, addr: pc, kind: 'blank', image };

    const labelMatch = rest.match(/^([A-Za-z_]\w*):/);
    if (labelMatch) {
      stmt.label = labelMatch[1];
      if (symbols.has(stmt.label)) throw new AsmError(lineNo, `"${stmt.label}" is defined twice`);
      symbols.set(stmt.label, pc);
      rest = rest.slice(labelMatch[0].length).trim();
    }
    stmt.code = rest;

    const constMatch = rest.match(/^([A-Za-z_]\w*)\s*=\s*(.+)$/);
    if (constMatch) {
      symbols.set(constMatch[1], evaluate(constMatch[2], symbols, lineNo, false));
      stmt.kind = 'const';
    } else if (/^\.disk\b/i.test(rest)) {
      image = rest.slice(5).trim();
      if (!/^\w+$/.test(image)) throw new AsmError(lineNo, 'A .disk file needs a simple name');
      stmt.image = image;
      stmt.kind = 'org';
    } else if (/^\.org\b/i.test(rest)) {
      pc = evaluate(rest.slice(4).trim(), symbols, lineNo, false);
      stmt.addr = pc;
      stmt.kind = 'org';
    } else if (/^\.dw\b/i.test(rest)) {
      stmt.kind = 'dw';
      stmt.args = splitArgs(rest.slice(3));
      stmt.size = stmt.args.length * 2;
      pc += stmt.size;
    } else if (/^\.db\b/i.test(rest)) {
      stmt.kind = 'db';
      stmt.args = splitArgs(rest.slice(3));
      let size = 0;
      for (const a of stmt.args) size += a[0] === '"' ? a.length - 2 : 1;
      stmt.size = size;
      pc += size;
    } else if (rest) {
      const m = rest.match(/^([A-Za-z]+)\s*(.*)$/);
      const mn = m && m[1].toUpperCase();
      if (!m || !MNEMONICS.has(mn)) throw new AsmError(lineNo, `Unknown instruction "${rest}"`);
      const operand = parseOperand(m[2]);
      const ins = OPCODES.get(`${mn} ${operand.mode}`);
      if (!ins) throw new AsmError(lineNo, `${mn} cannot be used with operand "${m[2]}"`);
      stmt.kind = 'ins';
      stmt.ins = ins;
      stmt.operand = operand;
      stmt.size = 1 + ins.size;
      pc += stmt.size;
    }
    statements.push(stmt);
  });

  // Pass 2: emit bytes now that every name is known.
  const images = new Map([['rom', new Map()]]);
  const listing = [];
  for (const s of statements) {
    const out = [];
    if (s.kind === 'db') {
      for (const a of s.args) {
        if (a[0] === '"') {
          for (const ch of a.slice(1, -1)) out.push(ch.charCodeAt(0));
        } else {
          out.push(evaluate(a, symbols, s.lineNo, false) & 0xff);
        }
      }
    } else if (s.kind === 'dw') {
      for (const a of s.args) {
        const v = evaluate(a, symbols, s.lineNo, false);
        out.push(v & 0xff, (v >> 8) & 0xff); // low byte first
      }
    } else if (s.kind === 'ins') {
      out.push(s.ins.op);
      if (s.ins.size > 0) {
        const v = evaluate(s.operand.expr, symbols, s.lineNo, false);
        out.push(v & 0xff);
        if (s.ins.size === 2) out.push((v >> 8) & 0xff);
      }
    }
    if (!images.has(s.image)) images.set(s.image, new Map());
    const bytes = images.get(s.image);
    out.forEach((b, i) => bytes.set((s.addr + i) & 0xffff, b));
    listing.push({
      image: s.image,
      addr: s.kind === 'ins' || s.kind === 'db' || s.kind === 'dw' || s.label ? s.addr : null,
      bytes: out,
      label: s.label,
      code: s.code,
      comment: s.comment,
      isCode: s.kind === 'ins',
    });
  }

  return { bytes: images.get('rom'), images, symbols, listing };
}

// Copy assembled bytes in [start, end) into a new Uint8Array.
export function extract(bytes, start, end, fill = 0xff) {
  const out = new Uint8Array(end - start).fill(fill);
  for (const [addr, b] of bytes) {
    if (addr >= start && addr < end) out[addr - start] = b;
  }
  return out;
}
