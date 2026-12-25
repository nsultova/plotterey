// A painting's photo: its real size from the file name or the dialog, crop, and straightening.

import { clamp, distance } from './geometry.js';
import { newCanvas, size, state, isPainting } from './layers.js';
import { uploadPhoto } from './link.js';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
export const shortNumber = v => String(Math.round(v * 100) / 100);

/** `60x80cm` in a file name means 600 × 800 mm, width × height. Metric only. */
export function sizeInName(name) {
  const found = [...name.matchAll(/(\d+(?:[.,]\d+)?)\s*(mm|cm|m)?\s*[x×]\s*(\d+(?:[.,]\d+)?)\s*(mm|cm|m)(?![a-z])/gi)].at(-1);
  if (!found) return null;
  const number = v => +v.replace(',', '.'), units = { mm: 1, cm: 10, m: 1000 };
  const second = units[found[4].toLowerCase()], first = found[2] ? units[found[2].toLowerCase()] : second;
  const result = [number(found[1]) * first, number(found[3]) * second];
  return result.every(v => v >= 10 && v <= 5000) ? result : null;
}

const FULL = () => [0, 0, 1, 1];
const square = ([a, b, c, d]) => [[a, b], [c, b], [c, d], [a, d]];
const differs = (ratio, w, h) => Math.abs(Math.log(ratio / (w / h))) > 0.02;

// The dialog's state. crop is [left, top, right, bottom] as shares of the photo; corners are shares too.
const D = {};
let hooks = { changed() {}, trace() {}, failed() {}, chooseFile() {} };

/** Add a photo file: straight in if its name gives a size that matches it, otherwise the dialog. */
export async function addPhoto(file) {
  const source = URL.createObjectURL(file), image = new Image();
  image.src = source;
  try {
    await image.decode();
  } catch {
    URL.revokeObjectURL(source);
    throw Error('This photo can’t be opened. Use JPG, PNG or WebP');
  }
  const name = file.name.replace(/\.[^.]+$/, ''), found = sizeInName(name);
  const start = { image, source, file, name, crop: FULL(), free: false, corners: square(FULL()) };
  if (found && !differs(image.naturalWidth / image.naturalHeight, ...found)) {
    Object.assign(D, start, { w: found[0], h: found[1] });
    await usePhoto();
  } else {
    openDialog({ ...start, w: found?.[0], h: found?.[1] });
  }
}

/** The size dialog: for the painting itself (with its photo) or a canvas without one. */
export async function openPaintingDialog(blank = false) {
  if (blank) return openDialog({});
  const p = state.painting;
  if (isPainting() && p && p.source) {
    let image = p.image;
    if (!image) {
      image = new Image();
      image.src = p.source;
      try { await image.decode(); } catch { image = null; }
      p.image = image;
    }
    if (image) {
      return openDialog({
        image, source: p.source, photo: p.photo, name: p.name, crop: [...p.crop], free: p.free,
        corners: p.corners.map(c => [...c]), w: p.w, h: p.h,
      });
    }
  }
  openDialog({ w: size()[0], h: size()[1] });
}

function openDialog(values) {
  Object.assign(D, {
    image: null, source: null, file: null, photo: null, name: '', crop: FULL(), free: false,
    corners: square(FULL()), w: 0, h: 0,
  }, values);
  D.base = [...D.crop];
  D.typed = new Set([D.w && 'w', D.h && 'h'].filter(Boolean));
  $('#dw').value = D.w ? shortNumber(D.w / 10) : '';
  $('#dh').value = D.h ? shortNumber(D.h / 10) : '';
  $('#dt').textContent = D.name || 'Canvas size';
  $('#ph').hidden = $('#fr').hidden = $('#tr').hidden = !D.image;
  $('#cp').hidden = !!D.image;
  if (D.image) {
    const scale = Math.min(420 / D.image.naturalWidth, Math.min(380, innerHeight - 150) / D.image.naturalHeight);
    const canvas = $('#pc');
    D.width = canvas.width = Math.round(D.image.naturalWidth * scale);
    D.height = canvas.height = Math.round(D.image.naturalHeight * scale);
    canvas.getContext('2d').drawImage(D.image, 0, 0, D.width, D.height);
    $('#ps').setAttribute('viewBox', `0 0 ${D.width} ${D.height}`);
  }
  if (D.typed.size === 2) fit();
  render();
  if (!$('#dlg').open) $('#dlg').showModal();
  $('#dw').select();
}

/* The crop always has the proportions of the real size. Both sides given: the frame follows the size.
   One side given: the frame is free and the other side follows it. */
const locked = () => D.typed.size === 2 && !D.free && D.w >= 10 && D.h >= 10;

function fit() {
  if (!D.image || !locked()) return;
  const [a, b, c, d] = D.base, w = (c - a) * D.width, h = (d - b) * D.height, ratio = D.w / D.h;
  const W = Math.min(w, h * ratio) / D.width, H = Math.min(h, w / ratio) / D.height;
  const x = (a + c - W) / 2, y = (b + d - H) / 2;
  D.crop = [x, y, x + W, y + H];
}

/** Drag a side ('n', 'e', 's', 'w'), a corner ('nw', …) or the whole frame ('m'). */
function dragCrop(handle, x, y) {
  let [a, b, c, d] = D.grab.crop.map((v, i) => v * (i % 2 ? D.height : D.width));
  const W = D.width, H = D.height, smallest = 24, dx = x - D.grab.x, dy = y - D.grab.y;
  if (handle === 'm') {
    const X = clamp(dx, -a, W - c), Y = clamp(dy, -b, H - d);
    a += X; c += X; b += Y; d += Y;
  } else {
    const west = handle.includes('w'), east = handle.includes('e'), north = handle.includes('n'), south = handle.includes('s');
    if (west) a = clamp(a + dx, 0, c - smallest);
    if (east) c = clamp(c + dx, a + smallest, W);
    if (north) b = clamp(b + dy, 0, d - smallest);
    if (south) d = clamp(d + dy, b + smallest, H);
    if (locked()) {
      const ratio = D.w / D.h;
      let w = c - a, h = d - b;
      if (handle.length === 2) {
        w = Math.min(Math.max(w, h * ratio), west ? c : W - a, (north ? d : H - b) * ratio);
        h = w / ratio;
        if (west) a = c - w; else c = a + w;
        if (north) b = d - h; else d = b + h;
      } else if (west || east) {
        w = Math.min(w, H * ratio);
        h = w / ratio;
        if (west) a = c - w; else c = a + w;
        b = clamp((b + d - h) / 2, 0, H - h);
        d = b + h;
      } else {
        h = Math.min(h, W / ratio);
        w = h * ratio;
        if (north) b = d - h; else d = b + h;
        a = clamp((a + c - w) / 2, 0, W - w);
        c = a + w;
      }
    }
  }
  D.crop = [a / W, b / H, c / W, d / H];
  D.base = [...D.crop];
}

const cornersMoved = () => D.corners.some(([x, y], i) => distance([x, y], [[0, 0], [1, 0], [1, 1], [0, 1]][i]) > 0.002);

function render() {
  const before = D.corners.map(([x, y]) => [x * (D.width || 1), y * (D.height || 1)]);
  if (D.image && !D.free) D.corners = square(D.crop);
  const ratio = !D.image ? 0 : D.free
    ? (distance(before[0], before[1]) + distance(before[3], before[2])) / (distance(before[0], before[3]) + distance(before[1], before[2]))
    : (D.crop[2] - D.crop[0]) * D.width / ((D.crop[3] - D.crop[1]) * D.height);
  if (D.typed.has('w')) D.w = $('#dw').value * 10;
  if (D.typed.has('h')) D.h = $('#dh').value * 10;
  if (ratio && D.typed.size === 1) {
    if (D.typed.has('w')) { D.h = D.w / ratio; $('#dh').value = D.h ? Math.round(D.h) / 10 : ''; }
    else { D.w = D.h * ratio; $('#dw').value = D.w ? Math.round(D.w) / 10 : ''; }
  }
  const ok = D.w >= 10 && D.h >= 10;
  const sides = [Math.min(D.w, D.h), Math.max(D.w, D.h)].map(Math.round).join();
  const standard = ['210,297', '297,420'].includes(sides) && D.typed.size === 2;
  $$('#chips button').forEach(b => b.setAttribute('aria-pressed', b.dataset.z ? standard && b.dataset.z === sides : !standard));
  $('#dok').disabled = !ok;
  $('#fr').setAttribute('aria-pressed', D.free);
  if (D.image) $('#ps').innerHTML = D.free ? freeCorners() : frame();
  $('#dn').textContent = !D.image ? '' : !ok ? 'How wide is it in real life?'
    : D.free ? 'Put the dots on the four corners. The photo is straightened to fit.' : '';
}

function shade(points) {
  return `<path class="sh" fill-rule="evenodd" d="M0 0H${D.width}V${D.height}H0ZM${points.join('L')}Z"/>`;
}

function freeCorners() {
  const points = D.corners.map(([x, y]) => [x * D.width, y * D.height]);
  return shade(points) + `<polygon points="${points.join(' ')}"/>`
    + points.map((p, i) => `<circle data-i="${i}" cx="${p[0]}" cy="${p[1]}" r="9"/>`).join('');
}

function frame() {
  const points = D.corners.map(([x, y]) => [x * D.width, y * D.height]);
  const [[a, b], , [c, d]] = points, w = c - a, h = d - b, L = 16;
  const line = (x, y, X, Y, handle, kind = '') =>
    `<line class="${kind}" ${handle ? `data-k="${handle}"` : ''} x1="${x}" y1="${y}" x2="${X}" y2="${Y}"/>`;
  const thirds = [1, 2].map(i => line(a + w * i / 3, b, a + w * i / 3, d, '', 'th') + line(a, b + h * i / 3, c, b + h * i / 3, '', 'th')).join('');
  const marks = `M${a} ${b + L}V${b}H${a + L}M${c - L} ${b}H${c}V${b + L}M${c} ${d - L}V${d}H${c - L}M${a + L} ${d}H${a}V${d - L}`
    + `M${a + w / 2 - 9} ${b}h18M${a + w / 2 - 9} ${d}h18M${a} ${b + h / 2 - 9}v18M${c} ${b + h / 2 - 9}v18`;
  const handles = [['nw', a, b, 'nwse'], ['ne', c, b, 'nesw'], ['se', c, d, 'nwse'], ['sw', a, d, 'nesw']]
    .map(([k, x, y, cursor]) => `<g style="cursor:${cursor}-resize"><circle class="ch" data-k="${k}" cx="${x}" cy="${y}" r="15"/></g>`).join('');
  return shade(points) + `<rect class="fr" data-k="m" x="${a}" y="${b}" width="${w}" height="${h}"/>` + thirds
    + `<g style="cursor:ns-resize">${line(a, b, c, b, 'n', 'ed')}${line(a, d, c, d, 's', 'ed')}</g>`
    + `<g style="cursor:ew-resize">${line(a, b, a, d, 'w', 'ed')}${line(c, b, c, d, 'e', 'ed')}</g>`
    + `<path class="co" d="${marks}"/>` + handles;
}

/** The chosen part of the photo, straightened, as a JPEG of the real proportions. */
function warp() {
  const shrink = Math.min(1, 2400 / Math.max(D.image.naturalWidth, D.image.naturalHeight));
  const W = Math.round(D.image.naturalWidth * shrink), H = Math.round(D.image.naturalHeight * shrink);
  const source = document.createElement('canvas');
  source.width = W;
  source.height = H;
  const input = source.getContext('2d', { willReadFrequently: true });
  input.drawImage(D.image, 0, 0, W, H);
  const I = input.getImageData(0, 0, W, H).data;
  const scale = 1500 / Math.max(D.w, D.h), w = Math.round(D.w * scale), h = Math.round(D.h * scale);
  const target = document.createElement('canvas');
  target.width = w;
  target.height = h;
  const output = target.getContext('2d'), out = output.createImageData(w, h);
  const [p0, p1, p2, p3] = D.corners.map(([x, y]) => [x * (W - 1), y * (H - 1)]);
  // The projective map from the unit square to the four corners.
  const dx1 = p1[0] - p2[0], dx2 = p3[0] - p2[0], sx = p0[0] - p1[0] + p2[0] - p3[0];
  const dy1 = p1[1] - p2[1], dy2 = p3[1] - p2[1], sy = p0[1] - p1[1] + p2[1] - p3[1];
  const q = dx1 * dy2 - dx2 * dy1, G = (sx * dy2 - dx2 * sy) / q, K = (dx1 * sy - sx * dy1) / q;
  const A = p1[0] - p0[0] + G * p1[0], B = p3[0] - p0[0] + K * p3[0];
  const C = p1[1] - p0[1] + G * p1[1], E = p3[1] - p0[1] + K * p3[1];
  for (let j = 0, o = 0; j < h; j++) {
    for (let i = 0; i < w; i++, o += 4) {
      const u = i / (w - 1), v = j / (h - 1), z = G * u + K * v + 1;
      const x = clamp((A * u + B * v + p0[0]) / z, 0, W - 1.001), y = clamp((C * u + E * v + p0[1]) / z, 0, H - 1.001);
      const X = x | 0, Y = y | 0, fx = x - X, fy = y - Y, n = (Y * W + X) * 4;
      for (let c = 0; c < 3; c++) {
        out.data[o + c] = (I[n + c] * (1 - fx) + I[n + 4 + c] * fx) * (1 - fy) + (I[n + W * 4 + c] * (1 - fx) + I[n + W * 4 + 4 + c] * fx) * fy;
      }
      out.data[o + 3] = 255;
    }
  }
  output.putImageData(out, 0, 0);
  return new Promise(resolve => target.toBlob(resolve, 'image/jpeg', 0.92));
}

async function usePhoto() {
  const shownBlob = D.image && cornersMoved() ? await warp() : null;
  const painting = {
    w: D.w, h: D.h, name: D.name || 'Canvas', image: D.image, source: D.source, crop: [...D.crop], free: D.free,
    corners: D.corners.map(p => [...p]), hide: false, photo: D.photo || null, shown: null,
    url: shownBlob ? URL.createObjectURL(shownBlob) : D.image ? D.source : null,
  };
  if (!D.image) painting.shown = null;
  else if (!shownBlob) painting.shown = painting.photo;
  state.painting = painting;
  state.canvas = 'painting';
  newCanvas();
  hooks.changed();
  if (!D.image) return;
  const file = D.file;
  try {
    if (file) painting.photo = await uploadPhoto(file);
    painting.shown = shownBlob ? await uploadPhoto(shownBlob) : painting.photo;
    state.photoProblem = null;
    hooks.changed();
  } catch (error) {
    hooks.failed(error.message);
  }
}

export function initPhoto(on) {
  hooks = { ...hooks, ...on };
  $('#dlg').addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.z != null) {
      if (button.dataset.z) {
        let [a, b] = button.dataset.z.split(',');
        const r = D.base;
        const wide = D.image ? (r[2] - r[0]) * D.width > (r[3] - r[1]) * D.height : +$('#dw').value > +$('#dh').value;
        if (wide) [a, b] = [b, a];
        $('#dw').value = a / 10;
        $('#dh').value = b / 10;
        D.typed = new Set(['w', 'h']);
        D.w = +a;
        D.h = +b;
        fit();
      } else {
        D.typed = new Set(D.image ? ['w'] : ['w', 'h']);
        $('#dw').select();
      }
      render();
    } else if (button.id === 'swap') {
      [$('#dw').value, $('#dh').value] = [$('#dh').value, $('#dw').value];
      D.typed = new Set(['w', 'h']);
      D.w = $('#dw').value * 10;
      D.h = $('#dh').value * 10;
      fit();
      render();
    } else if (button.id === 'fr') {
      D.free = !D.free;
      if (D.free) D.corners = square(D.crop); else fit();
      render();
    } else if (button.id === 'tr') {
      $('#dlg').close();
      hooks.trace(D.image, D.name);
    } else if (button.id === 'cp') {
      $('#dlg').close();
      hooks.chooseFile();
    } else if (button.id === 'dx') {
      $('#dlg').close();
    } else if (button.id === 'dok') {
      $('#dlg').close();
      usePhoto();
    }
  });
  $('#dlg').addEventListener('input', event => {
    const side = event.target.id === 'dw' ? 'w' : 'h';
    if (event.target.value === '') D.typed.delete(side); else D.typed.add(side);
    D[side] = event.target.value * 10;
    fit();
    render();
  });
  $('#dlg').addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!$('#dok').disabled) $('#dok').click();
    }
  });
  let handle = null;
  const where = event => {
    const r = $('#ps').getBoundingClientRect();
    return [(event.clientX - r.x) / r.width * D.width, (event.clientY - r.y) / r.height * D.height];
  };
  $('#ps').addEventListener('pointerdown', event => {
    const data = event.target.dataset;
    handle = data.i ?? data.k ?? null;
    if (handle == null) return;
    const [x, y] = where(event);
    D.grab = { crop: [...D.crop], x, y };
    $('#ps').setPointerCapture(event.pointerId);
  });
  $('#ps').addEventListener('pointermove', event => {
    if (handle == null) return;
    const [x, y] = where(event);
    if (D.free) D.corners[handle] = [clamp(x / D.width, 0, 1), clamp(y / D.height, 0, 1)];
    else dragCrop(handle, x, y);
    render();
  });
  $('#ps').addEventListener('pointerup', () => { handle = null; });
}
