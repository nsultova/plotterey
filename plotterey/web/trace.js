// A picture as lines: outlines of its shapes, and the middle of its strokes. Pixel data in, points in pixels out.

import { distance } from './geometry.js';

const FAINT = 24; // of 255: less than this from the background is background
const SPECK = 6; // pixels: anything smaller is dirt
const THIN = 0.005; // strokes thinner than this share of the drawing's diagonal are lines, not shapes
const MOST = 8000; // more outlines than this is a photo, not a drawing
const PIXELS = 4e6; // drawings with more pixels than this are reduced, if their strokes allow it

/**
 * Trace { width, height, data (RGBA) }. Returns null for a blank picture, otherwise
 * { color, rings, middle, thin }: closed outlines (even-odd, first point not repeated), centre lines
 * (closed ones end where they start), and whether the picture is made of thin lines. Refuses shaded photos.
 */
export function trace(image) {
  const ink = findInk(image);
  if (!ink) return null;
  const { color, x, y } = ink;
  let factor = 1, field = dropSpecks(ink);
  if (!field) return null;
  let rings = outlines(field);
  if (rings.length > MOST) throw Error('detailed');
  let stroke = thickness(field, rings);
  const wanted = Math.ceil(Math.sqrt(field.w * field.h / PIXELS));
  if (wanted > 1 && stroke / wanted >= 3) {
    factor = wanted;
    field = reduce(field, factor);
    rings = outlines(field);
    stroke = thickness(field, rings);
  }
  const lead = factor > 1 ? factor : 0; // a reduced drawing starts one block later
  const back = p => [round(p[0] * factor - lead + x), round(p[1] * factor - lead + y)];
  const middle = middleLines(field, stroke);
  return {
    color,
    thin: stroke < Math.max(2.5, THIN * Math.hypot(field.w, field.h)),
    rings: rings.map(r => simplify(smooth(r, true), true)).filter(r => r.length > 2).map(r => r.map(back)),
    middle: middle.map(line => line.map(back)),
  };
}

const round = v => Math.round(v * 100) / 100;

// Ink: how strongly each pixel belongs to the drawing. `v` is centred on 128, the edge of the drawing.

/** The drawing, cut out of the picture with a clear border of one pixel. */
function findInk({ width, height, data }) {
  // The background is what most of the picture's edge shows: nothing, or a colour.
  const seen = new Map();
  let clear = 0, edge = 0;
  const look = i => {
    edge++;
    if (data[i * 4 + 3] < 128) { clear++; return; }
    const key = (data[i * 4] >> 4) << 8 | (data[i * 4 + 1] >> 4) << 4 | data[i * 4 + 2] >> 4;
    const s = seen.get(key) || [0, 0, 0, 0];
    s[0]++;
    for (let c = 0; c < 3; c++) s[c + 1] += data[i * 4 + c];
    seen.set(key, s);
  };
  for (let i = 0; i < width; i++) { look(i); look((height - 1) * width + i); }
  for (let j = 1; j < height - 1; j++) { look(j * width); look(j * width + width - 1); }
  const most = [...seen.values()].sort((a, b) => b[0] - a[0])[0];
  const paper = clear * 2 >= edge || !most ? null : most.slice(1).map(v => v / most[0]);

  const strength = new Uint8Array(width * height), counts = new Uint32Array(256);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let i = 0, o = 0; i < strength.length; i++, o += 4) {
    let s = data[o + 3];
    if (paper && s) {
      s *= Math.max(Math.abs(data[o] - paper[0]), Math.abs(data[o + 1] - paper[1]), Math.abs(data[o + 2] - paper[2])) / 255;
    }
    if (s < FAINT) continue;
    strength[i] = s;
    counts[strength[i]]++;
    const x = i % width, y = (i - x) / width;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (x1 < 0) return null;

  // The edge of the drawing lies at half of its full strength. A little lower, so that grey lines beside black ones stay.
  const total = counts.reduce((a, b) => a + b);
  let full = 255;
  for (let sum = 0; full > FAINT && (sum += counts[full]) < total * 0.1;) full--;
  const level = full * 0.4;

  const w = x1 - x0 + 3, h = y1 - y0 + 3, v = new Uint8Array(w * h), mean = [0, 0, 0];
  let n = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * width + x, s = strength[i];
      v[(y - y0 + 1) * w + x - x0 + 1] = Math.min(255, Math.floor(s * 128 / level));
      if (s >= full * 0.95) { n++; for (let c = 0; c < 3; c++) mean[c] += data[i * 4 + c]; }
    }
  }
  keepFaintLines(w, h, v);
  return { w, h, v, x: x0 - 1, y: y0 - 1, color: penColour(mean.map(m => m / n)) };
}

/** Where a thin line fades, its pixels still stand out from both sides. Count them as ink, so the line does not break. */
function keepFaintLines(w, h, v) {
  const faint = [];
  for (let i = w + 1; i < v.length - w - 1; i++) {
    if (v[i] < 48 || v[i] >= 128) continue;
    for (const d of [1, w, w + 1, w - 1]) {
      const [a, b, c, e] = [v[i - 2 * d] || 0, v[i - d], v[i + d], v[i + 2 * d] || 0], most = v[i] * 0.6;
      // One pixel wide, or shared by two.
      if (a < most && c < most && b < most || b < most && e < most && c < 128 && c <= v[i] || a < most && c < most && b < 128 && b < v[i]) {
        faint.push(i);
        break;
      }
    }
  }
  for (const i of faint) v[i] = 128;
  // A grey pixel enclosed by ink is no hole.
  for (let i = w; i < v.length - w; i++) {
    if (v[i] >= 48 && v[i] < 128 && [1, -1, w, -w].every(d => v[i + d] >= 128)) v[i] = 128;
  }
}

/** A pen cannot be white, and nearly black means black. */
function penColour(rgb) {
  if (rgb.every(c => c > 190) || rgb.every(c => c < 64)) return '#000000';
  return '#' + rgb.map(c => Math.round(c).toString(16).padStart(2, '0')).join('');
}

const around = w => [1, w + 1, w, w - 1, -1, -w - 1, -w, -w + 1]; // the eight neighbours, in order

/** Remove dirt. Returns null when nothing else is there. */
function dropSpecks({ w, h, v }) {
  const seen = new Uint8Array(w * h), beside = around(w);
  let any = false;
  for (let i = 0; i < v.length; i++) {
    if (v[i] < 128 || seen[i]) continue;
    const part = [i];
    seen[i] = 1;
    for (let k = 0; k < part.length; k++) {
      for (const d of beside) {
        const j = part[k] + d;
        if (v[j] >= 128 && !seen[j]) { seen[j] = 1; part.push(j); }
      }
    }
    if (part.length >= SPECK) any = true; else for (const j of part) v[j] = 0;
  }
  return any ? { w, h, v } : null;
}

function reduce({ w, h, v }, by) {
  const W = Math.ceil(w / by) + 2, H = Math.ceil(h / by) + 2, sums = new Float32Array(W * H);
  // One clear column and row in front: the first block starts `by` pixels before the drawing.
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) sums[(Math.floor(y / by) + 1) * W + Math.floor(x / by) + 1] += v[y * w + x];
  }
  return { w: W, h: H, v: Uint8Array.from(sums, s => s / (by * by)) };
}

// Outlines: marching squares. Points lie between pixel centres, where the ink crosses 128.

function outlines({ w, h, v }) {
  // An edge between two pixels has a number: 2i to the right of pixel i, 2i + 1 below it.
  const next = new Int32Array(2 * w * h).fill(-1);
  for (let y = 0; y + 1 < h; y++) {
    for (let x = 0; x + 1 < w; x++) {
      const i = y * w + x;
      const kind = (v[i] >= 128) | (v[i + 1] >= 128) << 1 | (v[i + w + 1] >= 128) << 2 | (v[i + w] >= 128) << 3;
      if (kind === 0 || kind === 15) continue;
      const top = 2 * i, right = 2 * (i + 1) + 1, bottom = 2 * (i + w), left = 2 * i + 1;
      // The ink stays on the same side all the way round. Pixels touching at a corner are joined.
      switch (kind) {
        case 1: next[left] = top; break;
        case 2: next[top] = right; break;
        case 3: next[left] = right; break;
        case 4: next[right] = bottom; break;
        case 5: next[left] = bottom; next[right] = top; break;
        case 6: next[top] = bottom; break;
        case 7: next[left] = bottom; break;
        case 8: next[bottom] = left; break;
        case 9: next[bottom] = top; break;
        case 10: next[top] = left; next[bottom] = right; break;
        case 11: next[bottom] = right; break;
        case 12: next[right] = left; break;
        case 13: next[right] = top; break;
        case 14: next[top] = left; break;
      }
    }
  }
  const rings = [];
  for (let start = 0; start < next.length; start++) {
    if (next[start] < 0) continue;
    const line = [];
    for (let e = start; next[e] >= 0;) {
      const i = e >> 1, j = e & 1 ? i + w : i + 1, x = i % w, y = (i - x) / w;
      const t = (128 - v[i]) / (v[j] - v[i]);
      line.push(e & 1 ? [x + 0.5, y + 0.5 + t] : [x + 0.5 + t, y + 0.5]);
      const after = next[e];
      next[e] = -1;
      e = after;
    }
    if (Math.abs(area(line)) >= SPECK / 2) rings.push(line);
  }
  return rings;
}

function area(ring) {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

/** The typical width of the marks: a long strip has twice its area divided by its outline. */
function thickness({ v }, rings) {
  let inked = 0;
  const around = rings.reduce((sum, r) => sum + length(r, true), 0);
  for (const value of v) if (value >= 128) inked++;
  return around ? 2 * inked / around : 1;
}

function length(line, closed) {
  let sum = closed ? distance(line[0], line.at(-1)) : 0;
  for (let i = 1; i < line.length; i++) sum += distance(line[i], line[i - 1]);
  return sum;
}

// Middle lines: thin to one pixel (Zhang and Suen), then join the pixels into strokes.

function thinned({ w, h, v }) {
  const on = new Uint8Array(w * h), beside = around(w), touched = new Int32Array(w * h).fill(-9);
  let front = [];
  for (let i = 0; i < v.length; i++) on[i] = +(v[i] >= 128);
  for (let i = 0; i < v.length; i++) if (on[i] && beside.some(d => !on[i + d])) { front.push(i); touched[i] = 0; }
  // Only pixels whose surroundings changed in the last two rounds can go.
  for (let turn = 0; front.length; turn++) {
    const gone = [];
    for (const i of front) {
      const [e, se, s, sw, west, nw, n, ne] = beside.map(d => on[i + d]);
      const count = e + se + s + sw + west + nw + n + ne;
      if (count < 2 || count > 6) continue;
      const changes = (!n & ne) + (!ne & e) + (!e & se) + (!se & s) + (!s & sw) + (!sw & west) + (!west & nw) + (!nw & n);
      if (changes !== 1) continue;
      const stays = turn % 2 ? (n & e & west) | (n & s & west) : (n & e & s) | (e & s & west);
      if (!stays) gone.push(i);
    }
    for (const i of gone) if (beside.some(d => on[i + d])) on[i] = 0; // the last pixel of a dot stays
    const later = front.filter(i => on[i] && turn - touched[i] < 1);
    const listed = new Set(later);
    for (const i of gone) {
      for (const d of beside) {
        const j = i + d;
        if (!on[j]) continue;
        touched[j] = turn + 1;
        if (!listed.has(j)) { listed.add(j); later.push(j); }
      }
    }
    front = later;
  }
  // Blocks of 2 × 2 are left at some corners: open them where nothing comes apart.
  for (let i = w + 1; i < on.length - w - 1; i++) {
    if (!on[i] || !beside.some((d, k) => k % 2 && on[i + d] && on[i + beside[k - 1]] && on[i + beside[(k + 1) % 8]])) continue;
    let parts = 0;
    for (const k of [0, 2, 4, 6]) if (!on[i + beside[k]] && (on[i + beside[k + 1]] || on[i + beside[(k + 2) % 8]])) parts++;
    if (parts === 1) on[i] = 0;
  }
  return on;
}

function middleLines(field, stroke) {
  const { w, h, v } = field, on = thinned(field), beside = around(w);
  // Diagonal steps count only where no straight step leads there too.
  const links = i => {
    const out = [];
    beside.forEach((d, k) => {
      if (on[i + d] && (k % 2 === 0 || !(on[i + beside[k - 1]] || on[i + beside[(k + 1) % 8]]))) out.push(i + d);
    });
    return out;
  };
  const at = i => refined(v, w, i);
  const nodes = new Map(), pieces = [], dots = [], used = new Uint8Array(w * h);
  const walk = (from, first) => {
    const path = [from, first];
    for (let i = first, before = from; !nodes.has(i);) {
      used[i] = 1;
      const step = links(i).find(j => j !== before);
      if (step === undefined) break;
      before = i;
      i = step;
      path.push(i);
      if (i === from) break;
    }
    return path;
  };
  for (let i = 0; i < on.length; i++) {
    if (!on[i]) continue;
    const n = links(i).length;
    if (n === 0) dots.push(i); else if (n !== 2) nodes.set(i, []);
  }
  const taken = new Set();
  for (const i of nodes.keys()) {
    for (const j of links(i)) {
      if (taken.has(i + ',' + j)) continue;
      const path = walk(i, j);
      taken.add(i + ',' + j).add(path.at(-1) + ',' + path.at(-2));
      pieces.push(path);
    }
  }
  const loops = [];
  for (let i = 0; i < on.length; i++) {
    if (on[i] && !used[i] && !nodes.has(i) && links(i).length === 2) { used[i] = 1; loops.push(walk(i, links(i)[0])); }
  }

  // Short side twigs come from the thinning, not from the drawing.
  const degree = i => nodes.get(i).length;
  for (const p of pieces) { nodes.get(p[0]).push({ p, end: 0 }); nodes.get(p.at(-1)).push({ p, end: 1 }); }
  const twig = p => {
    const [a, b] = [degree(p[0]), degree(p.at(-1))];
    return Math.min(a, b) === 1 && Math.max(a, b) > 2 && p.length <= Math.max(2, stroke);
  };
  for (const p of pieces.filter(twig)) {
    if (!twig(p)) continue; // its neighbour went first
    for (const i of [p[0], p.at(-1)]) nodes.set(i, nodes.get(i).filter(e => e.p !== p));
  }

  // At each crossing the straightest pairs run on as one stroke.
  const partner = new Map(), key = e => e.end ? e.p.ends[1] : e.p.ends[0];
  for (const p of pieces) p.ends = [{}, {}];
  const direction = ({ p, end }) => {
    const k = Math.min(6, p.length - 1), a = end ? p.at(-1) : p[0], b = end ? p.at(-1 - k) : p[k];
    const [dx, dy] = [b % w - a % w, Math.floor(b / w) - Math.floor(a / w)], l = Math.hypot(dx, dy) || 1;
    return [dx / l, dy / l];
  };
  for (const list of nodes.values()) {
    const pairs = [];
    for (let a = 0; a < list.length; a++) {
      for (let b = a + 1; b < list.length; b++) {
        const p = direction(list[a]), q = direction(list[b]);
        pairs.push([p[0] * q[0] + p[1] * q[1], list[a], list[b]]);
      }
    }
    pairs.sort((a, b) => a[0] - b[0]);
    for (const [, a, b] of pairs) {
      if (partner.has(key(a)) || partner.has(key(b))) continue;
      partner.set(key(a), b);
      partner.set(key(b), a);
    }
  }
  const done = new Set(), strokes = [];
  const kept = pieces.filter(p => nodes.get(p[0]).some(e => e.p === p));
  const follow = (p, end) => { // leave p by this end, and go on as far as it leads
    const line = [];
    for (let e = { p, end }; e && !done.has(e.p);) {
      done.add(e.p);
      const points = e.end ? e.p : [...e.p].reverse();
      line.push(...(line.length ? points.slice(1) : points));
      const on = partner.get(key(e));
      e = on && { p: on.p, end: 1 - on.end };
    }
    return line;
  };
  for (const p of kept) for (const end of [0, 1]) {
    if (!done.has(p) && !partner.has(p.ends[1 - end])) strokes.push(follow(p, end));
  }
  for (const p of kept) if (!done.has(p)) strokes.push(follow(p, 1)); // only round trips are left

  const lines = [...strokes, ...loops].map(path => {
    const line = path.map(at), meets = path.length > 3 && path[0] === path.at(-1);
    if (meets) line.pop();
    // Ends that nearly touch belong together.
    const gap = distance(line[0], line.at(-1));
    if (!meets && !(gap <= Math.max(4, stroke) && line.length > 10 * gap)) return simplify(smooth(line, false), false);
    const ring = simplify(smooth(line, true), true);
    return [...ring, ring[0]];
  });
  for (const i of dots) { const [x, y] = at(i); lines.push([[x - 0.5, y], [x + 0.5, y]]); }
  return lines;
}

/** The middle of the ink around a pixel, at most three quarters of a pixel away. */
function refined(v, w, i) {
  let sum = 0, dx = 0, dy = 0;
  for (let b = -1; b <= 1; b++) {
    for (let a = -1; a <= 1; a++) {
      const s = v[i + b * w + a] || 0;
      sum += s; dx += s * a; dy += s * b;
    }
  }
  const x = i % w;
  return [x + 0.5 + (dx / sum) * 0.75, (i - x) / w + 0.5 + (dy / sum) * 0.75];
}

// Shaping

/** Take out the pixel steps. No point moves more than half a pixel, so corners stay. */
function smooth(line, closed) {
  const n = line.length, reach = 3;
  if (n < 5) return line;
  return line.map((p, i) => {
    const r = closed ? Math.min(reach, (n - 1) >> 1) : Math.min(reach, i, n - 1 - i);
    if (!r) return p;
    let x = 0, y = 0, sum = 0;
    for (let k = -r; k <= r; k++) {
      const q = line[(i + k + n) % n], weight = r + 1 - Math.abs(k);
      x += q[0] * weight; y += q[1] * weight; sum += weight;
    }
    x = x / sum - p[0];
    y = y / sum - p[1];
    const part = Math.min(1, 0.5 / (Math.hypot(x, y) || 1));
    return [p[0] + x * part, p[1] + y * part];
  });
}

/** Leave out points that lie within a fraction of a pixel of the line (Douglas and Peucker). */
function simplify(line, closed, tolerance = 0.15) {
  if (line.length < 4) return line;
  const points = closed ? [...line, line[0]] : line, keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const parts = [];
  if (closed) { // two halves, divided at the point furthest from the first
    let far = 0;
    points.forEach((p, i) => { if (distance(p, points[0]) > distance(points[far], points[0])) far = i; });
    keep[far] = 1;
    parts.push([0, far], [far, points.length - 1]);
  } else {
    parts.push([0, points.length - 1]);
  }
  while (parts.length) {
    const [a, b] = parts.pop(), p = points[a], q = points[b];
    const dx = q[0] - p[0], dy = q[1] - p[1], l2 = dx * dx + dy * dy;
    let most = tolerance, at = -1;
    for (let i = a + 1; i < b; i++) {
      const r = points[i], t = l2 ? Math.max(0, Math.min(1, ((r[0] - p[0]) * dx + (r[1] - p[1]) * dy) / l2)) : 0;
      const off = Math.hypot(r[0] - p[0] - t * dx, r[1] - p[1] - t * dy);
      if (off > most) { most = off; at = i; }
    }
    if (at >= 0) { keep[at] = 1; parts.push([a, at], [at, b]); }
  }
  const out = points.filter((_, i) => keep[i]);
  if (closed) out.pop();
  return out;
}
