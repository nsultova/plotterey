// The work on the table: canvas, layers, their pens, and undo.

import {
  REACH, canvasSize, chooseTurn, clamp, footprint, pathText, radians, rotate, toWorld,
} from './geometry.js';
import { parseSvg } from './svg.js';

export const SIGNATURE_COLOUR = '#7a1420';

export const state = {
  canvas: 'a4', // a4, a3 or painting
  orientation: 'l', // l or p, for paper
  turn: 0,
  painting: null, // { w, h, name, url, hide, photo, shown, crop, free, corners, image, source }
  layers: [],
  selected: null,
  showPlotter: true,
  offset: [0, 0], // alignment
  tilt: 0,
  aligned: false,
  step: 0, // 1: over the corner, 2: over the back edge
  target: null, // where the pen was last sent while aligning
  run: null, // { mode: preview | dry | plot, plan, time, playing }
  ghost: [0, 0], // the preview's pen
  trail: null, // the dry run's path so far
  offer: false, // Plot was pressed for a painting that is not aligned
  alignedHome: null, // the server's name for the Home the alignment was made on
  savedAlignment: undefined, // from the saved work, until the server says which Home holds
  jobInfo: null, // { id, groups, pens, alignment } of the plot this tab started
};

let lastId = 0;

// Pens

export const PRESETS = {
  // Heights in mm of the lift's 17 mm: 60 % up and 30 % down, a little higher for thick pens.
  Fineliner: { tip: 0.3, up: 10.2, down: 5.1 },
  Gel: { tip: 0.5, up: 10.2, down: 5.1 },
  Marker: { tip: 1, up: 11.05, down: 5.1 },
  Brush: { tip: 2, up: 12.75, down: 5.95 },
};

export const newPen = (color, kind = 'Fineliner') => ({ color, kind, ...PRESETS[kind] });
const penFor = color => state.layers.map(l => l.pen).find(p => p.color === color) || newPen(color);

// Canvas

export const isPainting = () => state.canvas === 'painting';
export const size = () => canvasSize({ kind: state.canvas, orientation: state.orientation, painting: state.painting });
export const placement = () => ({ size: size(), turn: state.turn, tilt: state.tilt, offset: state.offset });
export const toMachine = p => toWorld(p, placement());
export const tableFootprint = (turn = state.turn) => footprint(size(), turn);

export const layerById = id => state.layers.find(l => l.id == id);
const ordered = () => [...state.layers.filter(l => !l.sign), ...state.layers.filter(l => l.sign)];
export const visibleLayers = () => ordered().filter(l => !l.hide);
/** What a layer is for: 'print', 'skip' (not printed) or 'background' (shown under the others, not printed). */
export const useOf = layer => layer.use || 'print';
export const printable = () => visibleLayers().filter(l => useOf(l) === 'print');
export const selectedLayer = () => layerById(state.selected);

/** What Preview and Plot use: the selected layer, or every visible one still to plot. Only layers to print. */
export function scope() {
  const layer = selectedLayer();
  if (layer && !layer.hide && useOf(layer) === 'print') return [layer];
  const visible = printable(), left = visible.filter(l => !l.plotted);
  return left.length ? left : visible; // all plotted: a new sheet starts from the beginning
}

/** Mark layers as plotted, or as still to plot. A plotted layer is no longer the chosen one. */
export function markPlotted(ids, plotted) {
  for (const layer of ids.map(layerById).filter(Boolean)) {
    layer.plotted = plotted;
    if (plotted && state.selected === layer.id) state.selected = null;
  }
}

/** Layers with the same colour, tip and heights share one pass. */
export function groupPasses(layers) {
  const passes = new Map();
  for (const layer of layers) {
    const pen = layer.pen, key = [pen.color, pen.tip, pen.up, pen.down].join();
    if (!passes.has(key)) passes.set(key, { pen, layers: [] });
    passes.get(key).layers.push(layer);
  }
  return [...passes.values()];
}

/** The four corners of a layer's frame, in canvas mm. */
export function corners(layer) {
  const { x, y, scale, angle } = layer.at;
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => {
    const q = rotate([a * layer.geo.w * scale / 2, b * layer.geo.h * scale / 2], angle);
    return [q[0] + x, q[1] + y];
  });
}

const inside = ([x, y], [w, h]) => x >= -0.5 && y >= -0.5 && x <= w + 0.5 && y <= h + 0.5;
export const outOfReach = () => printable().filter(l => !corners(l).map(toMachine).every(p => inside(p, REACH)));
export const overTheEdge = layers => layers.find(l => corners(l).some(p => !inside(p, size())));

// Lines

/** Fill shapes with lines `gap` apart. */
export function hatch(shapes, gap) {
  const out = [];
  for (const shape of shapes) {
    const rows = new Map();
    for (const ring of shape.rings) {
      for (let i = 0; i < ring.length; i++) {
        let a = ring[i], b = ring[(i + 1) % ring.length], winding = 1;
        if (a[1] > b[1]) { [a, b] = [b, a]; winding = -1; }
        for (let j = Math.ceil(a[1] / gap - 0.5); (j + 0.5) * gap < b[1]; j++) {
          const y = (j + 0.5) * gap;
          if (y < a[1]) continue;
          if (!rows.has(j)) rows.set(j, []);
          rows.get(j).push([a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]), winding]);
        }
      }
    }
    for (const [j, crossings] of rows) {
      crossings.sort((a, b) => a[0] - b[0]);
      let winding = 0;
      const y = (j + 0.5) * gap;
      for (let i = 0; i + 1 < crossings.length; i++) {
        winding += shape.nz ? crossings[i][1] : 1;
        const filled = shape.nz ? winding : winding % 2;
        if (filled && crossings[i + 1][0] - crossings[i][0] > gap * 0.25) out.push([[crossings[i][0], y], [crossings[i + 1][0], y]]);
      }
    }
  }
  return out;
}

/** A layer's lines in its own mm, before scale: outlines, and fill if it is filled; or a traced picture's middle lines. */
export function localStrokes(layer) {
  const g = layer.geo;
  const key = layer.middle ? 'm' : layer.fill && g.shapes.length ? `f${layer.at.scale}|${layer.pen.tip}` : 'o';
  if (layer.key !== key || !layer.lines) {
    layer.key = key;
    if (layer.middle) return layer.lines = g.middle;
    layer.lines = [...g.lines];
    for (const shape of g.shapes) {
      if (shape.o || !layer.fill) for (const ring of shape.rings) if (shape.o) layer.lines.push([...ring, ring[0]]);
    }
    if (layer.fill) layer.lines.push(...hatch(g.shapes, Math.max(0.2, layer.pen.tip * 0.9) / layer.at.scale));
  }
  return layer.lines;
}

/** A layer's lines in canvas mm. */
export function strokes(layer) {
  const { x, y, scale, angle } = layer.at;
  const c = Math.cos(radians(angle)) * scale, s = Math.sin(radians(angle)) * scale;
  return localStrokes(layer).map(line => line.map(p => [p[0] * c - p[1] * s + x, p[0] * s + p[1] * c + y]));
}

// Undo

let past = [];

export function remember() {
  const places = new Map(), pens = new Map();
  const copy = (seen, object) => { if (!seen.has(object)) seen.set(object, { ...object }); return seen.get(object); };
  past.push({
    selected: state.selected,
    layers: state.layers.map(l => ({ ...l, at: copy(places, l.at), pen: copy(pens, l.pen) })),
  });
  if (past.length > 60) past.shift();
}

export function undo() {
  const before = past.pop();
  if (!before || state.run || state.step) return false;
  // What is on the paper cannot be undone.
  state.layers = before.layers.map(l => ({ ...l, key: null, plotted: (layerById(l.id) || l).plotted }));
  state.selected = before.selected;
  return true;
}

// Adding and removing

/** Add an SVG. Returns its warnings. */
export function addSvg(text, name, signature = false) {
  const found = parseSvg(text);
  if (!signature && !isPainting() && !state.layers.some(l => !l.sign)) {
    // The first drawing on paper picks the paper it was made for.
    const near = (a, b) => Math.abs(a - b) < 2.5;
    for (const [kind, w, h] of [['a4', 297, 210], ['a3', 420, 297]]) {
      for (const [orientation, a, b] of [['l', w, h], ['p', h, w]]) {
        if (near(found.W, a) && near(found.H, b) && (state.canvas !== kind || state.orientation !== orientation)) {
          state.canvas = kind;
          state.orientation = orientation;
          newCanvas();
        }
      }
    }
  }
  const [w, h] = size(), first = found.L[0];
  const same = Math.abs(found.W - w) < 2.5 && Math.abs(found.H - h) < 2.5;
  const scale = first.w > w || first.h > h ? 0.9 * Math.min(w / first.w, h / first.h) : 1;
  const at = { x: same && scale === 1 ? found.c[0] : w / 2, y: same && scale === 1 ? found.c[1] : h / 2, scale, angle: 0 };
  if (scale < 1) found.warn.unshift('Made smaller to fit');
  if (!signature) remember();
  for (const [index, geo] of found.L.entries()) {
    state.layers.push({
      id: ++lastId,
      name: found.L.length > 1 ? `${name} ${index + 1}` : name,
      geo,
      at,
      pen: signature ? newPen(SIGNATURE_COLOUR) : penFor(geo.color),
      fill: !signature && geo.shapes.length > 0,
      hide: false,
      plotted: false,
      sign: signature,
    });
  }
  state.selected = lastId;
  if (signature) placeSignature();
  return found.warn;
}

/** Add a traced picture: all of it fitted to the canvas, the drawing in its place. */
export function addTrace(found, width, height, name) {
  remember();
  if (!isPainting() && width !== height && !state.layers.some(l => !l.sign)) {
    // The first drawing on paper turns the paper its way.
    const orientation = width > height ? 'l' : 'p';
    if (state.orientation !== orientation) { state.orientation = orientation; newCanvas(); }
  }
  const [w, h] = size(), k = Math.min(w / width, h / height), all = found.rings.flat();
  const low = [Infinity, Infinity], high = [-Infinity, -Infinity];
  for (const p of all) for (const i of [0, 1]) { low[i] = Math.min(low[i], p[i]); high[i] = Math.max(high[i], p[i]); }
  const c = [(low[0] + high[0]) / 2, (low[1] + high[1]) / 2];
  const own = line => line.map(p => [0, 1].map(i => Math.round((p[i] - c[i]) * k * 1000) / 1000));
  state.layers.push({
    id: ++lastId,
    name,
    geo: {
      color: found.color,
      lines: [],
      shapes: [{ rings: found.rings.map(own), nz: false, o: true }],
      middle: found.middle.map(own),
      w: Math.max((high[0] - low[0]) * k, 0.1),
      h: Math.max((high[1] - low[1]) * k, 0.1),
    },
    at: { x: w / 2 + (c[0] - width / 2) * k, y: h / 2 + (c[1] - height / 2) * k, scale: 1, angle: 0 },
    pen: penFor(found.color),
    middle: found.thin,
    fill: !found.thin,
    hide: false,
    plotted: false,
    sign: false,
  });
  state.selected = lastId;
}

/** A layer as an SVG file: the canvas at its real size, with the lines as they are drawn. */
export function svgFile(layer) {
  const [w, h] = size(), { color, tip } = layer.pen;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">`
    + `<path d="${strokes(layer).map(pathText).join('')}" fill="none" stroke="${color}" stroke-width="${tip}" `
    + 'stroke-linecap="round" stroke-linejoin="round"/></svg>\n';
}

/** The signature sits at the bottom right, its size following the canvas. */
export function placeSignature() {
  const layer = state.layers.find(l => l.sign);
  if (!layer) return;
  const { geo } = layer;
  const [w, h] = size(), width = clamp(w * 0.21, 20, 120), margin = clamp(Math.min(w, h) * 0.06, 6, 34);
  layer.at.scale = width / (geo.letters?.w ?? geo.w); // a border goes around it, the letters keep their size
  layer.at.angle = 0;
  layer.at.x = w - geo.w * layer.at.scale / 2 - margin;
  layer.at.y = h - geo.h * layer.at.scale / 2 - margin;
}

export function copyLayer(layer) {
  remember();
  const copy = {
    ...layer, id: ++lastId, at: { ...layer.at, x: layer.at.x + 8, y: layer.at.y + 8 }, key: null, sign: false, plotted: false,
    name: layer.name.replace(/( copy)?$/, ' copy'),
  };
  state.layers.splice(state.layers.indexOf(layer) + 1, 0, copy);
  state.selected = copy.id;
}

export function deleteLayer(layer) {
  remember();
  state.layers = state.layers.filter(l => l !== layer);
  state.selected = null;
}

/** Forget the alignment: the canvas corner lies under the pen at Home again. */
export function forgetAlignment() {
  state.aligned = false;
  state.alignedHome = null;
  state.tilt = 0;
  state.step = 0;
  state.target = null;
  state.offset = [0, 0];
}

/** After the canvas changed: turn it to fit, and bring lost layers back onto it. */
export function newCanvas() {
  state.turn = chooseTurn(size());
  forgetAlignment();
  placeSignature();
  const [w, h] = size();
  for (const l of state.layers) {
    l.plotted = false;
    if (!l.sign && (l.at.x > w || l.at.y > h || l.at.x < 0 || l.at.y < 0)) { l.at.x = w / 2; l.at.y = h / 2; }
  }
}

// Saving

/** Everything worth keeping, as plain data. The signature's lines are never stored. */
export function saveable() {
  // Layers may share a pen, and the layers of one file share a place: keep that.
  const pens = [], places = [], indexes = new Map();
  const indexIn = (list, object) => {
    if (!indexes.has(object)) { indexes.set(object, list.length); list.push({ ...object }); }
    return indexes.get(object);
  };
  const layers = state.layers.map(l => ({
    id: l.id, name: l.name, geo: l.sign ? null : l.geo, at: indexIn(places, l.at), pen: indexIn(pens, l.pen),
    fill: l.fill, middle: !!l.middle, hide: l.hide, sign: l.sign, border: !!l.border, plotted: !!l.plotted, use: useOf(l),
  }));
  const p = state.painting;
  return {
    canvas: state.canvas,
    orientation: state.orientation,
    turn: state.turn,
    showPlotter: state.showPlotter,
    selected: state.selected,
    painting: p && {
      w: p.w, h: p.h, name: p.name, hide: p.hide, photo: p.photo ?? null, shown: p.shown ?? null,
      crop: p.crop, free: p.free, corners: p.corners,
    },
    alignment: state.aligned ? { home: state.alignedHome, offset: state.offset, tilt: state.tilt } : null,
    layers,
    pens,
    places,
    presets: PRESETS,
  };
}

/** Put saved work back. Alignment waits: it only holds while the Home it was made on holds. */
export function restore(saved) {
  const pens = (saved.pens || []).map(p => ({ ...p })), places = (saved.places || []).map(p => ({ ...p }));
  for (const [kind, values] of Object.entries(saved.presets || {})) if (PRESETS[kind]) Object.assign(PRESETS[kind], values);
  state.canvas = saved.canvas === 'painting' && !saved.painting ? 'a4' : saved.canvas || 'a4';
  state.orientation = saved.orientation === 'p' ? 'p' : 'l';
  state.showPlotter = saved.showPlotter !== false;
  const p = saved.painting;
  state.painting = p && {
    ...p,
    url: p.shown ? `/api/photo/${p.shown}` : null,
    source: p.photo ? `/api/photo/${p.photo}` : null,
  };
  state.turn = [0, 90, 180, 270].includes(saved.turn) ? saved.turn : chooseTurn(size());
  state.layers = (saved.layers || []).filter(l => l.geo || l.sign).map(l => ({
    ...l, pen: pens[l.pen] || newPen('#000000'), at: places[l.at] || { x: 0, y: 0, scale: 1, angle: 0 },
  }));
  lastId = Math.max(0, ...state.layers.map(l => l.id));
  state.savedAlignment = saved.alignment || null; // checked against Home once the server answers
  state.selected = layerById(saved.selected) ? saved.selected : null;
  past = [];
}

let signatures = {}; // the signature's lines, without and with a border

/** The signature with a border, at the size where its letters are as wide as `width`. */
function bordered(text, width) {
  const geo = parseSvg(text).L[0], rings = [...geo.shapes.flatMap(s => s.rings), ...geo.lines];
  const boxes = rings.map(ring => {
    const xs = ring.map(p => p[0]), ys = ring.map(p => p[1]), most = (f, v) => v.reduce((a, b) => f(a, b));
    return [most(Math.min, xs), most(Math.min, ys), most(Math.max, xs), most(Math.max, ys)];
  });
  const around = b => b[2] - b[0] > geo.w * 0.99 && b[3] - b[1] > geo.h * 0.99, inner = boxes.filter(b => !around(b));
  const [x0, y0, x1, y1] = [Math.min, Math.min, Math.max, Math.max].map((f, i) => f(...(inner.length ? inner : boxes).map(b => b[i])));
  const k = width / (x1 - x0), sized = line => line.map(p => [p[0] * k, p[1] * k]);
  return {
    ...geo, w: geo.w * k, h: geo.h * k, lines: geo.lines.map(sized),
    shapes: geo.shapes.map(s => ({ ...s, rings: s.rings.map(sized) })),
    letters: { w: width, x: (x0 + x1) / 2 * k, y: (y0 + y1) / 2 * k },
  };
}

export const hasBorder = () => !!signatures.border;

/** Draw the signature with or without its border. The letters stay where they are. */
export function setBorder(layer, border) {
  const geo = border ? signatures.border : signatures.plain;
  if (!geo || geo === layer.geo) return;
  const from = layer.geo.letters || { x: 0, y: 0 }, to = geo.letters || { x: 0, y: 0 }, { at } = layer;
  const [x, y] = rotate([(from.x - to.x) * at.scale, (from.y - to.y) * at.scale], at.angle);
  Object.assign(layer, { geo, border, key: null, at: { ...at, x: at.x + x, y: at.y + y } });
}

/** The signature arrives after the saved work: give it back its saved place and pen. */
export function addSignature(text, borderText) {
  const saved = state.layers.find(l => l.sign && !l.geo);
  state.layers = state.layers.filter(l => !(l.sign && !l.geo));
  const selected = state.selected;
  addSvg(text, 'Signature', true);
  const layer = state.layers.find(l => l.sign);
  signatures = { plain: layer.geo, border: borderText && bordered(borderText, layer.geo.w) };
  if (saved?.border) setBorder(layer, true); // the saved place is the one with the border
  if (saved) Object.assign(layer, { at: saved.at, pen: saved.pen, fill: saved.fill, hide: saved.hide, plotted: saved.plotted, use: saved.use });
  state.selected = selected;
}

/** Without a signature, a saved signature row is dropped. */
export const dropMissingSignature = () => { state.layers = state.layers.filter(l => !(l.sign && !l.geo)); };
