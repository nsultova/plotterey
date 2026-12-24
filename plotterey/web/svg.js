// SVG import: real units, one layer per colour, scripts and outside links removed.

import { PX, clamp, distance, rotate } from './geometry.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

/** Path data to lines of points, through the matrix m ({a, b, c, d, e, f}). Curves become short lines. */
export function flatten(d, m) {
  const out = [];
  const scale = Math.sqrt(Math.abs(m.a * m.d - m.b * m.c));
  const NUMBER = /[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/iy;
  let i = 0, current = null, x = 0, y = 0, startX = 0, startY = 0, controlX, controlY, previous = '';

  const skipSpace = () => { while (i < d.length && /[\s,]/.test(d[i])) i++; };
  const more = () => { skipSpace(); return i < d.length && /[-+.\d]/.test(d[i]); };
  const number = () => {
    skipSpace();
    NUMBER.lastIndex = i;
    const found = NUMBER.exec(d);
    if (!found) throw Error('path');
    i = NUMBER.lastIndex;
    return +found[0];
  };
  const flag = () => { skipSpace(); return +d[i++]; };
  const put = (a, b) => { current.pts.push([m.a * a + m.c * b + m.e, m.b * a + m.d * b + m.f]); };
  const start = (a, b) => { current = { pts: [], closed: false }; out.push(current); put(a, b); };
  const need = () => { if (!current) start(x, y); };

  const curve = (points, at) => {
    need();
    let length = 0;
    for (let j = 1; j < points.length; j++) length += distance(points[j], points[j - 1]);
    const pieces = clamp(Math.ceil(2 + Math.sqrt(length * scale) * 2), 3, 90);
    for (let j = 1; j <= pieces; j++) put(...at(j / pieces));
  };
  const bezier = (...points) => curve(points, t => {
    let q = points;
    while (q.length > 1) q = q.slice(1).map((b, j) => [q[j][0] + (b[0] - q[j][0]) * t, q[j][1] + (b[1] - q[j][1]) * t]);
    return q[0];
  });
  const arc = (rx, ry, phi, large, sweep, X, Y) => {
    rx = Math.abs(rx);
    ry = Math.abs(ry);
    if (!rx || !ry) { need(); put(X, Y); return; }
    const [ux, uy] = rotate([(x - X) / 2, (y - Y) / 2], -phi);
    const lambda = ux * ux / rx / rx + uy * uy / ry / ry;
    if (lambda > 1) { rx *= Math.sqrt(lambda); ry *= Math.sqrt(lambda); }
    const q = rx * rx * uy * uy + ry * ry * ux * ux;
    const f = (large == sweep ? -1 : 1) * Math.sqrt(Math.max(0, (rx * rx * ry * ry - q) / (q || 1)));
    const kx = f * rx * uy / ry, ky = -f * ry * ux / rx;
    const [ox, oy] = rotate([kx, ky], phi);
    const centre = [ox + (x + X) / 2, oy + (y + Y) / 2];
    const a = Math.atan2((uy - ky) / ry, (ux - kx) / rx);
    let da = Math.atan2((-uy - ky) / ry, (-ux - kx) / rx) - a;
    if (sweep && da < 0) da += 2 * Math.PI;
    if (!sweep && da > 0) da -= 2 * Math.PI;
    const length = Math.max(rx, ry) * Math.abs(da);
    curve([[0, 0], [length, 0]], t => {
      const e = rotate([rx * Math.cos(a + da * t), ry * Math.sin(a + da * t)], phi);
      return [centre[0] + e[0], centre[1] + e[1]];
    });
  };

  let command = '';
  while ((skipSpace(), i < d.length)) {
    if (/[a-z]/i.test(d[i])) command = d[i++];
    else if (!command || /z/i.test(command)) break;
    const relative = command === command.toLowerCase(), C = command.toUpperCase();
    const bx = relative ? x : 0, by = relative ? y : 0, xy = () => [number() + bx, number() + by];
    if (C === 'Z') {
      if (current) { current.closed = true; current = null; }
      x = startX;
      y = startY;
      previous = 'Z';
      continue;
    }
    if (!more()) break;
    if (C === 'M') {
      [x, y] = xy();
      startX = x;
      startY = y;
      start(x, y);
      command = relative ? 'l' : 'L';
    } else if (C === 'L' || C === 'H' || C === 'V') {
      need();
      if (C === 'H') x = number() + bx;
      else if (C === 'V') y = number() + by;
      else [x, y] = xy();
      put(x, y);
    } else if (C === 'C' || C === 'S') {
      const a = C === 'C' ? xy() : /[CS]/.test(previous) ? [2 * x - controlX, 2 * y - controlY] : [x, y];
      const b = xy(), e = xy();
      bezier([x, y], a, b, e);
      [controlX, controlY] = b;
      [x, y] = e;
    } else if (C === 'Q' || C === 'T') {
      const a = C === 'Q' ? xy() : /[QT]/.test(previous) ? [2 * x - controlX, 2 * y - controlY] : [x, y];
      const e = xy();
      bezier([x, y], a, e);
      [controlX, controlY] = a;
      [x, y] = e;
    } else if (C === 'A') {
      const a = [number(), number(), number(), flag(), flag()], e = xy();
      arc(...a, ...e);
      [x, y] = e;
    } else break;
    previous = C;
  }
  return out.filter(s => s.pts.length > 1);
}

/** Any basic shape as path data. */
function toPath(e) {
  const value = k => e[k].baseVal.value;
  switch (e.localName) {
    case 'path':
      return e.getAttribute('d') || '';
    case 'line':
      return `M${value('x1')} ${value('y1')}L${value('x2')} ${value('y2')}`;
    case 'polyline':
    case 'polygon': {
      const points = [...e.points].map(q => q.x + ' ' + q.y);
      return points.length ? 'M' + points.join('L') + (e.localName === 'polygon' ? 'Z' : '') : '';
    }
    case 'rect': {
      const x = value('x'), y = value('y'), w = value('width'), h = value('height');
      let a = value('rx'), b = value('ry');
      if (!w || !h) return '';
      if (!e.hasAttribute('ry')) b = a;
      if (!e.hasAttribute('rx')) a = b;
      a = Math.min(a, w / 2);
      b = Math.min(b, h / 2);
      const corner = (X, Y) => `A${a} ${b} 0 0 1 ${X} ${Y}`;
      return a && b
        ? `M${x + a} ${y}H${x + w - a}${corner(x + w, y + b)}V${y + h - b}${corner(x + w - a, y + h)}H${x + a}${corner(x, y + h - b)}V${y + b}${corner(x + a, y)}Z`
        : `M${x} ${y}H${x + w}V${y + h}H${x}Z`;
    }
    default: {
      const circle = e.localName === 'circle';
      const a = value(circle ? 'r' : 'rx'), b = value(circle ? 'r' : 'ry'), x = value('cx'), y = value('cy');
      return a && b ? `M${x - a} ${y}A${a} ${b} 0 0 1 ${x + a} ${y}A${a} ${b} 0 0 1 ${x - a} ${y}Z` : '';
    }
  }
}

/** A computed colour as #rrggbb, or null when nothing is painted. */
function hexColour(c) {
  if (!c || c === 'none') return null;
  if (c.startsWith('url')) return '#000000';
  const parts = c.match(/[\d.]+/g);
  if (!parts || parts.length < 3 || (parts.length > 3 && +parts[3] === 0)) return null;
  return '#' + parts.slice(0, 3).map(v => Math.round(+v).toString(16).padStart(2, '0')).join('');
}

function clean(root) {
  root.querySelectorAll('script,foreignObject,iframe,animate,animateTransform,animateMotion,set,image,audio,video')
    .forEach(e => e.remove());
  root.querySelectorAll('style').forEach(e => {
    e.textContent = e.textContent.replace(/@import[^;]*;?/gi, '').replace(/url\(\s*["']?(?!#)[^)]*\)/gi, 'none');
  });
  for (const e of [root, ...root.querySelectorAll('*')]) {
    for (const a of [...e.attributes]) {
      const outside = /href$/i.test(a.name) && !a.value.startsWith('#');
      if (/^on/i.test(a.name) || outside || /url\(\s*["']?(?!["']?#)/i.test(a.value)) e.removeAttributeNode(a);
    }
  }
}

/** Replace each <use> by a copy of what it points to. */
function expandUses(doc, root) {
  for (let k = 0, use; k < 3000 && (use = root.querySelector('use')); k++) {
    const id = (use.getAttribute('href') || use.getAttributeNS(XLINK_NS, 'href') || '').slice(1);
    const target = id && root.querySelector('#' + CSS.escape(id));
    const group = doc.createElementNS(SVG_NS, 'g');
    for (const a of use.attributes) if (!/href$|^(x|y|width|height|id)$/.test(a.name)) group.setAttribute(a.name, a.value);
    const shift = `translate(${parseFloat(use.getAttribute('x')) || 0},${parseFloat(use.getAttribute('y')) || 0})`;
    group.setAttribute('transform', `${use.getAttribute('transform') || ''} ${shift}`);
    if (target && !target.contains(use)) {
      const copy = target.cloneNode(true);
      copy.removeAttribute('id');
      if (copy.localName === 'symbol') group.append(...copy.childNodes);
      else group.append(copy);
    }
    use.replaceWith(group);
  }
}

/**
 * Read an SVG. Returns { W, H, c, L, warn }: its real size in mm, the centre of its lines,
 * the layers (one per colour, lines centred on c) and warnings for the owner.
 */
export function parseSvg(text) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml'), root = doc.documentElement, warn = [];
  if (root.localName !== 'svg' || doc.querySelector('parsererror')) throw Error('This SVG can’t be read');
  if (root.querySelector('text')) warn.push('Text is skipped: convert it to paths first');
  if (root.querySelector('image')) warn.push('Embedded photos are skipped');
  if (root.querySelector('g[clip-path],path[clip-path],polyline[clip-path],line[clip-path]')) {
    warn.push('Clipping is ignored, so lines may run further than in your editor');
  }
  clean(root);
  expandUses(doc, root);

  const UNITS = { mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, pc: 25.4 / 6, q: 0.25, px: PX, '': PX };
  const length = name => {
    const m = (root.getAttribute(name) || '').trim().match(/^([\d.]+(?:e[-+]?\d+)?)\s*([a-z]*)$/i);
    return m && UNITS[m[2].toLowerCase()] ? m[1] * UNITS[m[2].toLowerCase()] : null;
  };
  const box = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  let W = length('width'), H = length('height');
  if (box.length === 4 && box[2] > 0 && box[3] > 0) {
    if (!W && !H) { W = box[2] * PX; H = box[3] * PX; } else if (!W) W = H * box[2] / box[3];
    else if (!H) H = W * box[3] / box[2];
  } else {
    W = W || 210;
    H = H || 297;
    root.setAttribute('viewBox', `0 0 ${W / PX} ${H / PX}`);
  }
  root.setAttribute('width', W);
  root.setAttribute('height', H);
  root.style.cssText += `;display:block;position:static;transform:none;margin:0;width:${W}px;height:${H}px;max-width:none`;

  // Lay it out unseen, so the browser works out styles and transforms.
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:0;top:0;opacity:0;pointer-events:none;width:0;height:0;overflow:hidden';
  const shadow = host.attachShadow({ mode: 'open' }), svg = document.importNode(root, true);
  shadow.append(svg);
  document.body.append(host);

  const byColour = new Map();
  const group = c => { if (!byColour.has(c)) byColour.set(c, { lines: [], shapes: [], n: 0 }); return byColour.get(c); };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  try {
    const origin = svg.getBoundingClientRect(), base = new DOMMatrix().translate(-origin.x, -origin.y);
    for (const e of svg.querySelectorAll('path,line,polyline,polygon,rect,circle,ellipse')) {
      if (e.closest('defs,clipPath,mask,pattern,marker,symbol')) continue;
      const style = getComputedStyle(e);
      if ((e.checkVisibility && !e.checkVisibility()) || style.visibility !== 'visible' || +style.opacity === 0) continue;
      const stroke = parseFloat(style.strokeWidth) > 0 && +style.strokeOpacity > 0 ? hexColour(style.stroke) : null;
      let fill = +style.fillOpacity > 0 && e.localName !== 'line' ? hexColour(style.fill) : null;
      if (fill && [1, 3, 5].every(k => parseInt(fill.slice(k, k + 2), 16) > 247)) fill = null; // white is the paper
      if (!stroke && !fill) continue;
      const lines = flatten(toPath(e), base.multiply(e.getScreenCTM()));
      if (!lines.length) continue;
      for (const s of lines) {
        for (const [a, b] of s.pts) { x0 = Math.min(x0, a); x1 = Math.max(x1, a); y0 = Math.min(y0, b); y1 = Math.max(y1, b); }
      }
      if (stroke) {
        const g = group(stroke);
        for (const s of lines) g.lines.push(s.closed ? [...s.pts, s.pts[0]] : s.pts);
        g.n += lines.length;
      }
      if (fill) {
        const g = group(fill);
        g.shapes.push({ rings: lines.map(s => s.pts), nz: style.fillRule !== 'evenodd', o: !stroke });
        g.n += lines.length;
      }
    }
  } finally {
    host.remove();
  }
  if (!byColour.size) throw Error('No lines found in this SVG');
  let L = [...byColour].map(([color, g]) => ({ color, ...g }));
  if (L.length > 8) {
    const most = L.reduce((a, b) => (b.n > a.n ? b : a)).color;
    warn.push(`${L.length} colours merged into one layer`);
    L = [{ color: most, lines: L.flatMap(g => g.lines), shapes: L.flatMap(g => g.shapes) }];
  }
  const c = [(x0 + x1) / 2, (y0 + y1) / 2], centred = line => line.map(p => [p[0] - c[0], p[1] - c[1]]);
  for (const g of L) {
    g.lines = g.lines.map(centred);
    g.shapes = g.shapes.map(s => ({ ...s, rings: s.rings.map(centred) }));
    g.w = Math.max(x1 - x0, 0.1);
    g.h = Math.max(y1 - y0, 0.1);
    delete g.n;
  }
  return { W, H, c, L, warn };
}
