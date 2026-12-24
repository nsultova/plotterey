// Where the canvas lies on the table. The only place that turns canvas millimetres into machine
// millimetres and back.
//
// Machine: origin at Home (back left), x to the right, y towards the owner.
// Canvas: origin at the artwork's top left.
// Canvas to machine: turn (0, 90, 180, 270), then tilt, then offset.
//
// A placement is { size: [w, h], turn, tilt, offset: [x, y] }, sizes in mm and angles in degrees.

export const REACH = [430, 297];
export const PX = 25.4 / 96; // mm per CSS pixel
export const PAPER = { a4: [297, 210], a3: [420, 297] }; // landscape
export const MAX_TILT = 8;

export const radians = degrees => degrees * Math.PI / 180;
export const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
export const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

export function rotate([x, y], degrees) {
  const t = radians(degrees), c = Math.cos(t), s = Math.sin(t);
  return [x * c - y * s, x * s + y * c];
}

export function canvasSize({ kind, orientation, painting }) {
  if (kind === 'painting') return [painting.w, painting.h];
  const [w, h] = PAPER[kind];
  return orientation === 'l' ? [w, h] : [h, w];
}

/** The size the canvas takes on the table once turned. */
export function footprint([w, h], turn) {
  return turn % 180 ? [h, w] : [w, h];
}

export const fitsReach = ([w, h]) => w <= REACH[0] + 0.5 && h <= REACH[1] + 0.5;

/** Turned 90° if that fits, otherwise 180° so the bottom right is at Home. */
export function chooseTurn(size) {
  return fitsReach(footprint(size, 0)) ? 0 : fitsReach(footprint(size, 90)) ? 90 : 180;
}

/** From the turned canvas to the machine: tilt, then offset. */
export function cornerToWorld(p, place) {
  const q = rotate(p, place.tilt);
  return [q[0] + place.offset[0], q[1] + place.offset[1]];
}

export function toWorld([x, y], place) {
  const [w, h] = place.size;
  const turned = { 0: [x, y], 90: [h - y, x], 180: [w - x, h - y], 270: [y, w - x] }[place.turn];
  return cornerToWorld(turned, place);
}

export function fromWorld(p, place) {
  const q = rotate([p[0] - place.offset[0], p[1] - place.offset[1]], -place.tilt);
  const [w, h] = place.size;
  return { 0: q, 90: [q[1], h - q[0]], 180: [w - q[0], h - q[1]], 270: [w - q[1], q[0]] }[place.turn];
}

/** The same transform as `toWorld`, for an SVG transform attribute. */
export function canvasTransform(place) {
  const [w, h] = place.size;
  const turned = {
    0: '',
    90: `translate(${h},0) rotate(90)`,
    180: `translate(${w},${h}) rotate(180)`,
    270: `translate(0,${w}) rotate(270)`,
  }[place.turn];
  return `translate(${place.offset}) rotate(${place.tilt}) ${turned}`;
}

/** Keep a point inside the pen's reach. */
export const intoReach = p => [clamp(p[0], 0, REACH[0]), clamp(p[1], 0, REACH[1])];

export const pathText = line => 'M' + line.map(p => p[0].toFixed(2) + ' ' + p[1].toFixed(2)).join('L');

export const escapeHtml = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** The SVG transform from machine mm back to canvas mm, for showing the canvas alone. */
export function machineToCanvasTransform(place) {
  const o = toWorld([0, 0], place), x = toWorld([1, 0], place), y = toWorld([0, 1], place);
  const a = x[0] - o[0], b = x[1] - o[1], c = y[0] - o[0], d = y[1] - o[1], det = a * d - b * c;
  const ia = d / det, ib = -b / det, ic = -c / det, id = a / det;
  return `matrix(${ia} ${ib} ${ic} ${id} ${-(ia * o[0] + ic * o[1])} ${-(ib * o[0] + id * o[1])})`;
}

/**
 * How work placed with one alignment moves when the canvas is aligned again:
 * new = rotate(old, angle) + (x, y), in machine mm. Turn and size stay the same.
 */
export function alignmentShift(from, to) {
  const angle = to.tilt - from.tilt, turned = rotate(from.offset, angle);
  const x = to.offset[0] - turned[0], y = to.offset[1] - turned[1];
  const tidy = v => (Math.abs(v) < 1e-9 ? 0 : v);
  return { angle: tidy(angle), x: tidy(x), y: tidy(y) };
}
