// Shared 3D building blocks: PCB-style trace routing, glowing trace ribbons and their shader,
// text labels, and simple boxes. Used by the motherboard (board.js) and the CPU die (die.js).

import * as THREE from 'three';

export const UP = new THREE.Vector3(0, 1, 0);
export const FRONT = new THREE.Vector3(0, 0, 1);

// A flat canvas panel lying on the board, for close-ups that come with a readout. Starts hidden.
// w, h, x, y, z in scene units; px: the canvas's width in pixels.
export function panelMesh(scene, w, h, px, y, x, z) {
  const canvas = document.createElement('canvas');
  canvas.width = px;
  canvas.height = Math.round((px * h) / w);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false }));
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.set(x, y, z);
  mesh.visible = false;
  mesh.renderOrder = 3;
  scene.add(mesh);
  const ctx = canvas.getContext('2d');
  const text = (s, tx, ty, size, color, align = 'left') => {
    ctx.font = `bold ${size}px Consolas, "Courier New", monospace`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.fillText(s, tx, ty);
  };
  const clear = (edge) => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'rgba(5, 9, 13, 0.95)';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = edge;
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, canvas.width - 4, canvas.height - 4);
  };
  return { mesh, tex, ctx, text, clear, W: canvas.width, H: canvas.height };
}

// --- 2D routing ---------------------------------------------------------------------------------

export function dedupe(pts) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = out[out.length - 1];
    const [bx, by] = pts[i];
    if (Math.hypot(bx - ax, by - ay) > 1e-5) out.push(pts[i]);
  }
  return out;
}

// Cut every corner at 45 degrees, the way PCB traces are drawn.
export function chamfer(raw, c) {
  const pts = dedupe(raw);
  if (pts.length < 3) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i - 1];
    const [bx, by] = pts[i];
    const [cx, cy] = pts[i + 1];
    const l1 = Math.hypot(bx - ax, by - ay);
    const l2 = Math.hypot(cx - bx, cy - by);
    const d = Math.min(c, l1 * 0.45, l2 * 0.45);
    out.push([bx - ((bx - ax) / l1) * d, by - ((by - ay) / l1) * d]);
    out.push([bx + ((cx - bx) / l2) * d, by + ((cy - by) / l2) * d]);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

// Route a bundle of wires that travel along one axis from `start` to `end`, each jogging sideways
// once from its source position to its destination position. Wires are ordered so they never
// cross. Coordinates come back as [first, second] = [x, z] on the board, or [x, y] on a card.
//
// With `match`, shorter wires get serpentine bumps after the last jog so every wire ends up the
// same length, the trick real boards use so all bits of a bus arrive at the same moment.
export function jogRoute({ axis, start, end, src, dst, turn0, pitch, match }) {
  const sgn = Math.sign(end - start);
  const n = src.length;
  const um = new Array(n).fill(null);
  const plus = [];
  const minus = [];
  for (let i = 0; i < n; i++) {
    const d = dst[i] - src[i];
    if (d > 1e-6) plus.push(i);
    else if (d < -1e-6) minus.push(i);
  }
  plus.sort((a, b) => src[b] - src[a]).forEach((i, r) => (um[i] = turn0 + sgn * r * pitch));
  minus.sort((a, b) => src[a] - src[b]).forEach((i, r) => (um[i] = turn0 + sgn * r * pitch));
  const lastTurn = turn0 + sgn * (Math.max(plus.length, minus.length) - 1) * pitch;

  const lengths = src.map((v, i) => Math.abs(end - start) + Math.abs(dst[i] - v));
  const longest = Math.max(...lengths);

  return src.map((v, i) => {
    const uv = [[start, v]];
    if (um[i] !== null) uv.push([um[i], v], [um[i], dst[i]]);
    const w = dst[i];
    if (match) {
      const extra = longest - lengths[i];
      const uFree = lastTurn + sgn * match.gap;
      const room = Math.abs(end - uFree) - match.gap;
      const maxBumps = Math.max(0, Math.floor(room / (2 * match.bw)));
      if (extra > 0.02 && maxBumps > 0) {
        const bumps = Math.min(maxBumps, Math.ceil(extra / (2 * match.h)));
        const h = Math.min(match.hMax, extra / (2 * bumps));
        uv.push([uFree, w]);
        for (let k = 0; k < bumps; k++) {
          const u0 = uFree + sgn * k * 2 * match.bw;
          const u1 = u0 + sgn * match.bw;
          uv.push([u0, w + match.side * h], [u1, w + match.side * h], [u1, w], [u1 + sgn * match.bw, w]);
        }
      }
    }
    uv.push([end, w]);
    const mapped = uv.map(([u, vv]) => (axis === 'x' ? [u, vv] : [vv, u]));
    return chamfer(mapped, match ? 0.035 : 0.12);
  });
}

// Route a bundle that leaves an edge along +z, then turns toward x = xEnd. The wire nearest the
// destination side turns first so none of them cross.
export function lRoute({ src, z0, zBase, pitch, xEnd }) {
  const dir = Math.sign(xEnd - src[0]);
  const order = src.map((x, i) => i).sort((a, b) => src[b] * dir - src[a] * dir);
  const zt = new Array(src.length);
  order.forEach((i, r) => (zt[i] = zBase + r * pitch));
  return src.map((x, i) => chamfer([[x, z0], [x, zt[i]], [xEnd, zt[i]]], 0.15));
}

export const spread = (n, a, b) => Array.from({ length: n }, (_, i) => (n === 1 ? (a + b) / 2 : a + ((b - a) * i) / (n - 1)));


// --- trace meshes -----------------------------------------------------------------------------

// A flat ribbon along a 3D path. Each point's `n` is the surface normal for the segment that
// starts there. The attribute aS runs 0..1 along the wire so the shader knows "how far along".
export function ribbonGeometry(path, width) {
  const segs = [];
  let total = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i].p;
    const b = path[i + 1].p;
    const len = a.distanceTo(b);
    if (len < 1e-6) continue;
    segs.push({ a, b, n: path[i].n, len, s0: total });
    total += len;
  }
  const pos = [];
  const sAttr = [];
  const idx = [];
  const dir = new THREE.Vector3();
  const side = new THREE.Vector3();
  const ext = new THREE.Vector3();
  for (const g of segs) {
    dir.subVectors(g.b, g.a).normalize();
    side.crossVectors(dir, g.n).normalize().multiplyScalar(width / 2);
    ext.copy(dir).multiplyScalar(width * 0.45);
    const a = g.a.clone().sub(ext);
    const b = g.b.clone().add(ext);
    const base = pos.length / 3;
    for (const p of [a.clone().sub(side), a.clone().add(side), b.clone().sub(side), b.clone().add(side)]) {
      pos.push(p.x, p.y, p.z);
    }
    const s0 = g.s0 / total;
    const s1 = (g.s0 + g.len) / total;
    sAttr.push(s0, s0, s1, s1);
    idx.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('aS', new THREE.Float32BufferAttribute(sAttr, 1));
  geo.setIndex(idx);
  return { geo, length: total };
}

const traceVertex = /* glsl */ `
  attribute float aS;
  varying float vS;
  void main() {
    vS = aS;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// Mirrors sampleLine() in signals.js, plus the wavefront spark, afterglow, and the blend into a
// time-averaged glow at high clock speeds.
const traceFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform int uType;
  uniform ivec4 uWords[3]; // up to 384 serial bits, first sent = bit 0 of uWords[0].x
  uniform int uN;
  uniform float uOld, uNew, uT0, uTT, uT1, uFrom, uInv, uWrap, uBL;
  uniform float uMid, uT2, uTT2, uFrom2;
  uniform float uPhase, uAvg, uK, uTail, uHover, uSpark, uHas, uStatic;
  uniform float uGain; // below 1 for housekeeping in the simple view
  varying float vS;

  void main() {
    float p = uFrom > 0.5 ? 1.0 - vS : vS;
    float v = uStatic;
    float spark = 0.0;
    if (uHas > 0.5) {
      if (uType == 0) {
        float front = (uPhase - uT0) / max(uTT, 1e-4);
        v = p <= front ? uNew : uOld;
        if (uNew != uOld && front > 0.0 && front < 1.05) {
          spark = 1.0 - smoothstep(0.0, uSpark, abs(p - front));
        }
      } else if (uType == 1) {
        float f = (uPhase - uT0) / max(uT1 - uT0, 1e-4) * (1.0 + float(uN) * uBL);
        float x = (f - p) / uBL;
        float idx = floor(x);
        v = 0.0;
        if (idx >= 0.0 && idx < float(uN)) {
          int i = int(idx);
          int w = i >> 5;
          ivec4 q = uWords[w >> 2];
          int c = w & 3;
          int word = c == 0 ? q.x : (c == 1 ? q.y : (c == 2 ? q.z : q.w));
          float b = float((word >> (i & 31)) & 1);
          if (uInv > 0.5) b = 1.0 - b;
          // NRZ: a run of 1s is one unbroken high level, as on a real wire. Where a bit is short
          // enough to see several, a faint dip marks each boundary, only as a reading aid.
          v = b * (uBL < 0.5 && fract(x) < 0.05 ? 0.8 : 1.0);
        }
      } else if (uType == 3) {
        float p2 = uFrom2 > 0.5 ? 1.0 - vS : vS;
        float front = (uPhase - uT0) / max(uTT, 1e-4);
        float front2 = (uPhase - uT2) / max(uTT2, 1e-4);
        v = p2 <= front2 ? uNew : (p <= front ? uMid : uOld);
        if (front > 0.0 && front < 1.05 && uMid != uOld) spark = 1.0 - smoothstep(0.0, uSpark, abs(p - front));
        if (front2 > 0.0 && front2 < 1.05 && uNew != uMid) spark = max(spark, 1.0 - smoothstep(0.0, uSpark, abs(p2 - front2)));
      } else {
        float t = uPhase - p * uTT;
        if (uWrap > 0.5) t = fract(t);
        v = (t >= uT0 && t < uT1) ? 1.0 : 0.0;
      }
    }
    float slow = max(v, uTail * 0.45);
    float b = mix(slow, uAvg, uK);
    vec3 col = uColor * (0.06 + 2.3 * b * uGain);
    col += vec3(1.0, 1.0, 1.0) * spark * 2.2 * (1.0 - uK) * uGain;
    col += uColor * uHover * 1.2;
    gl_FragColor = vec4(col, 1.0);
  }
`;

export function traceMaterial(color) {
  return new THREE.ShaderMaterial({
    vertexShader: traceVertex,
    fragmentShader: traceFragment,
    side: THREE.DoubleSide,
    uniforms: {
      uColor: { value: new THREE.Color(color) },
      uType: { value: 0 },
      uWords: { value: new Int32Array(12) },
      uN: { value: 0 },
      uOld: { value: 0 },
      uNew: { value: 0 },
      uT0: { value: 0 },
      uTT: { value: 0 },
      uT1: { value: 0 },
      uFrom: { value: 0 },
      uInv: { value: 0 },
      uWrap: { value: 0 },
      uBL: { value: 0.05 },
      uPhase: { value: 0 },
      uAvg: { value: 0 },
      uK: { value: 0 },
      uTail: { value: 0 },
      uHover: { value: 0 },
      uSpark: { value: 0.05 },
      uHas: { value: 0 },
      uGain: { value: 1 },
      uStatic: { value: 0 },
      uMid: { value: 0 },
      uT2: { value: 0 },
      uTT2: { value: 0 },
      uFrom2: { value: 0 },
    },
  });
}

// Copy a line's current activity (see signals.js) into one trace material's uniforms.
export function setActivityUniforms(u, line) {
  const a = line.act;
  u.uHas.value = a ? 1 : 0;
  u.uStatic.value = line.kind === 'level' ? line.level : 0;
  if (!a) return;
  u.uType.value = a.type;
  u.uFrom.value = a.from || 0;
  if (a.type === 0 || a.type === 3) {
    u.uOld.value = a.old;
    u.uNew.value = a.new;
    u.uT0.value = a.t0;
    u.uTT.value = a.tt;
    if (a.type === 3) {
      u.uMid.value = a.mid;
      u.uT2.value = a.t2;
      u.uTT2.value = a.tt2;
      u.uFrom2.value = a.from2 || 0;
    }
  } else if (a.type === 1) {
    u.uWords.value = a.words;
    // Bits sent slower than the link's full speed (link training) are that much longer.
    if (a.slow) u.uBL.value *= a.slow;
    u.uN.value = a.n;
    u.uT0.value = a.t0;
    u.uT1.value = a.t1;
    u.uInv.value = a.inv;
  } else {
    u.uT0.value = a.t0;
    u.uT1.value = a.t1;
    u.uTT.value = a.tt;
    u.uWrap.value = a.wrap;
  }
}

// --- simple helpers for solid parts -----------------------------------------------------------

export function textTexture(text, { w = 512, h = 128, font = 'bold 64px "Segoe UI", Arial, sans-serif', color = '#d8e6f0', bg = null, align = 'center' } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (bg) {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
  }
  ctx.fillStyle = color;
  ctx.font = font;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  const lines = String(text).split('\n');
  lines.forEach((ln, i) => {
    const y = (h * (i + 0.5)) / lines.length;
    ctx.fillText(ln, align === 'center' ? w / 2 : 12, y);
  });
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

// A flat label lying on a surface. `normal` picks the surface: UP for the board, FRONT for a card.
export function label(text, { width, height, opacity = 0.5, color = '#7f95a3', font, normal = UP } = {}) {
  const tex = textTexture(text, { color, font, w: 1024, h: Math.round((1024 * height) / width) });
  const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity, depthWrite: false });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), mat);
  if (normal === UP) mesh.rotation.x = -Math.PI / 2;
  return mesh;
}

export function box(w, h, d, color, opts = {}) {
  const mat = new THREE.MeshStandardMaterial({
    color,
    roughness: opts.roughness ?? 0.6,
    metalness: opts.metalness ?? 0.2,
    emissive: new THREE.Color(opts.emissive ?? 0x000000),
    emissiveIntensity: 0,
  });
  return new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
}
