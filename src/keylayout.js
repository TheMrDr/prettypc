// The keyboard's layout (US ANSI: 95 keys, no Insert/Home block) and its key matrix. Shared by
// the 3D keyboard (keyboard3d.js) and the keyboard's own controller (kbdmcu.js), so it has no 3D
// code in it.
//
// The key matrix: a keyboard does not have a wire per key. Its keys sit where row wires cross
// column wires, and each key is a switch joining its row to its column. Here the rows are the six
// physical rows, and each key's column is its place along its row, so the column wires zigzag
// between rows, as they often do on real keyboard circuit boards. 6 rows and 18 columns reach
// all 95 keys with 24 wires.

export const U = 0.92; // scene units per key unit
export const WIDTH = 22.5; // key units
export const DEPTH = 6.5;

// [code, label, width in key units]. A number alone is a gap.
export const MAIN_ROWS = [
  { z: 0, keys: [['Escape', 'Esc'], 1, ['F1', 'F1'], ['F2', 'F2'], ['F3', 'F3'], ['F4', 'F4'], 0.5, ['F5', 'F5'], ['F6', 'F6'], ['F7', 'F7'], ['F8', 'F8'], 0.5, ['F9', 'F9'], ['F10', 'F10'], ['F11', 'F11'], ['F12', 'F12']] },
  { z: 1.5, keys: [['Backquote', '`'], ...'1234567890'.split('').map((d) => [`Digit${d}`, d]), ['Minus', '-'], ['Equal', '='], ['Backspace', 'Bksp', 2]] },
  { z: 2.5, keys: [['Tab', 'Tab', 1.5], ...'QWERTYUIOP'.split('').map((c) => [`Key${c}`, c]), ['BracketLeft', '['], ['BracketRight', ']'], ['Backslash', '\\', 1.5]] },
  { z: 3.5, keys: [['CapsLock', 'Caps', 1.75], ...'ASDFGHJKL'.split('').map((c) => [`Key${c}`, c]), ['Semicolon', ';'], ['Quote', "'"], ['Enter', 'Enter', 2.25]] },
  { z: 4.5, keys: [['ShiftLeft', 'Shift', 2.25], ...'ZXCVBNM'.split('').map((c) => [`Key${c}`, c]), ['Comma', ','], ['Period', '.'], ['Slash', '/'], ['ShiftRight', 'Shift', 2.75]] },
  { z: 5.5, keys: [['ControlLeft', 'Ctrl', 1.25], ['MetaLeft', 'Win', 1.25], ['AltLeft', 'Alt', 1.25], ['Space', '', 6.25], ['AltRight', 'Alt', 1.25], ['MetaRight', 'Win', 1.25], ['ContextMenu', 'Menu', 1.25], ['ControlRight', 'Ctrl', 1.25]] },
];
// Keys placed by hand: [code, label, x, z, width, depth].
export const PLACED = [
  ['ArrowUp', '↑', 16.25, 4.5], ['ArrowLeft', '←', 15.25, 5.5], ['ArrowDown', '↓', 16.25, 5.5], ['ArrowRight', '→', 17.25, 5.5],
  ['NumLock', 'Num', 18.5, 1.5], ['NumpadDivide', '/', 19.5, 1.5], ['NumpadMultiply', '*', 20.5, 1.5], ['NumpadSubtract', '-', 21.5, 1.5],
  ['Numpad7', '7', 18.5, 2.5], ['Numpad8', '8', 19.5, 2.5], ['Numpad9', '9', 20.5, 2.5], ['NumpadAdd', '+', 21.5, 2.5, 1, 2],
  ['Numpad4', '4', 18.5, 3.5], ['Numpad5', '5', 19.5, 3.5], ['Numpad6', '6', 20.5, 3.5],
  ['Numpad1', '1', 18.5, 4.5], ['Numpad2', '2', 19.5, 4.5], ['Numpad3', '3', 20.5, 4.5], ['NumpadEnter', 'Ent', 21.5, 4.5, 1, 2],
  ['Numpad0', '0', 18.5, 5.5, 2], ['NumpadDecimal', '.', 20.5, 5.5],
];

const ROW_Z = [0, 1.5, 2.5, 3.5, 4.5, 5.5];
export const MATRIX_ROWS = ROW_Z.length;

// Every key: { code, text, x, z, w, d } in key units (x, z = the top-left corner), plus its place
// in the matrix, { row, col }.
export const KEYS = (() => {
  const keys = [];
  for (const row of MAIN_ROWS) {
    let x = 0;
    for (const k of row.keys) {
      if (typeof k === 'number') {
        x += k;
        continue;
      }
      const [code, text, w = 1] = k;
      keys.push({ code, text, x, z: row.z, w, d: 1 });
      x += w;
    }
  }
  for (const [code, text, x, z, w = 1, d = 1] of PLACED) keys.push({ code, text, x, z, w, d });
  for (let r = 0; r < MATRIX_ROWS; r++) {
    keys
      .filter((k) => k.z === ROW_Z[r])
      .sort((a, b) => a.x - b.x)
      .forEach((k, c) => {
        k.row = r;
        k.col = c;
      });
  }
  return keys;
})();
export const MATRIX_COLS = Math.max(...KEYS.map((k) => k.col)) + 1;
export const KEY_BY_CODE = new Map(KEYS.map((k) => [k.code, k]));

// A key's center in the keyboard's own scene units (x right, z toward you).
export function keyCenter(k) {
  return { x: (k.x + k.w / 2 - WIDTH / 2) * U, z: (k.z + k.d / 2 - DEPTH / 2) * U };
}
// The height of a matrix row's wire (the middle of the row's single-height keys).
export function rowZ(r) {
  return (ROW_Z[r] + 0.5 - DEPTH / 2) * U;
}
