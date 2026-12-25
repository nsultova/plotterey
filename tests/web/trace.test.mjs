// Turning a picture into lines: node --test tests/web
import assert from 'node:assert/strict';
import test from 'node:test';

import { distance } from '../../plotterey/web/geometry.js';
import { trace } from '../../plotterey/web/trace.js';

/** A picture from a function that says how much ink (0 to 1) lies at a point; each pixel is sampled 4 × 4. */
function picture(width, height, ink, { on = [0, 0, 0, 255], off = [255, 255, 255, 255] } = {}) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let share = 0;
      for (let k = 0; k < 16; k++) share += ink(x + (k % 4 + 0.5) / 4, y + ((k >> 2) + 0.5) / 4) / 16;
      for (let c = 0; c < 4; c++) data[(y * width + x) * 4 + c] = on[c] * share + off[c] * (1 - share);
    }
  }
  return { width, height, data };
}

const from = (x, y, a, b) => Math.hypot(x - a, y - b);
const ring = (radius, thickness, a = 100, b = 100) => (x, y) => +(Math.abs(from(x, y, a, b) - radius) < thickness / 2);
const bar = (x0, y0, x1, y1) => (x, y) => +(x >= x0 && x < x1 && y >= y0 && y < y1);
const either = (...parts) => (x, y) => Math.max(...parts.map(p => p(x, y)));
const length = line => line.slice(1).reduce((sum, p, i) => sum + distance(p, line[i]), 0);
const closed = line => distance(line[0], line.at(-1)) < 1e-6;

test('a thin ring is drawn once, closed, along its middle', () => {
  const found = trace(picture(200, 200, ring(70, 2)));
  assert.equal(found.thin, true);
  assert.equal(found.middle.length, 1);
  assert.ok(closed(found.middle[0]));
  for (const [x, y] of found.middle[0]) assert.ok(Math.abs(from(x, y, 100, 100) - 70) < 0.6, `${x},${y}`);
  assert.ok(Math.abs(length(found.middle[0]) - 2 * Math.PI * 70) < 6);
});

test('a thick ring is an outline with a hole', () => {
  const found = trace(picture(200, 200, ring(60, 30)));
  assert.equal(found.thin, false);
  assert.equal(found.rings.length, 2);
  const radii = found.rings.map(r => from(...r[0], 100, 100)).sort((a, b) => a - b);
  assert.ok(Math.abs(radii[0] - 45) < 0.6 && Math.abs(radii[1] - 75) < 0.6, `${radii}`);
});

test('corners stay corners and straight sides need few points', () => {
  const [line] = trace(picture(200, 200, bar(40, 50, 160, 150))).rings;
  for (const corner of [[40, 50], [160, 50], [160, 150], [40, 150]]) {
    assert.ok(Math.min(...line.map(p => distance(p, corner))) < 1, `${corner}`);
  }
  assert.ok(line.length <= 16, `${line.length} points`);
});

test('a thin cross stays joined, as two long strokes', () => {
  const { middle } = trace(picture(200, 200, either(bar(20, 99, 180, 101), bar(99, 20, 101, 180))));
  assert.equal(middle.length, 2);
  for (const line of middle) assert.ok(length(line) > 150, `${length(line)}`);
});

test('grey hairlines survive, also beside something black', () => {
  const grey = (x, y) => bar(20, 50, 180, 52)(x, y) * 0.45 + bar(20, 100, 180, 103)(x, y);
  assert.equal(trace(picture(200, 200, grey)).middle.length, 2);
});

test('white on black, and transparent, give the same lines as black on white', () => {
  const plain = trace(picture(200, 200, ring(60, 30)));
  const inverted = trace(picture(200, 200, ring(60, 30), { on: [255, 255, 255, 255], off: [0, 0, 0, 255] }));
  const clear = trace(picture(200, 200, ring(60, 30), { on: [0, 0, 0, 255], off: [0, 0, 0, 0] }));
  const white = trace(picture(200, 200, ring(60, 30), { on: [255, 255, 255, 255], off: [255, 255, 255, 0] }));
  for (const other of [inverted, clear, white]) {
    assert.equal(other.rings.length, 2);
    assert.equal(other.color, '#000000');
    other.rings.forEach((r, i) => assert.ok(Math.abs(length(r) - length(plain.rings[i])) < 2));
  }
});

test('the colour is the drawing’s own', () => {
  assert.equal(trace(picture(200, 200, ring(60, 30), { on: [118, 208, 214, 255], off: [0, 0, 0, 0] })).color, '#76d0d6');
});

test('a blank picture has nothing to draw', () => {
  assert.equal(trace(picture(50, 50, () => 0)), null);
  assert.equal(trace(picture(50, 50, () => 0, { off: [0, 0, 0, 0] })), null);
});

test('specks go, dots stay', () => {
  const { middle } = trace(picture(400, 400, either(ring(70, 3), bar(300, 300, 301, 301), ring(0, 6, 300, 100))));
  assert.equal(middle.length, 2);
});

test('a drawing cut off by the edge still has closed outlines', () => {
  const { rings } = trace(picture(200, 200, bar(0, 60, 90, 140)));
  assert.equal(rings.length, 1);
  assert.ok(Math.min(...rings[0].map(p => p[0])) >= -0.01 && Math.min(...rings[0].map(p => p[0])) < 1);
});

test('a grainy photo is refused, quickly', () => {
  const width = 1200, height = 900, data = new Uint8ClampedArray(width * height * 4).fill(255);
  let seed = 1;
  for (let i = 0; i < width * height; i++) {
    seed = seed * 16807 % 2147483647;
    data.fill(60 + 150 * (seed / 2147483647), i * 4, i * 4 + 3);
  }
  assert.throws(() => trace({ width, height, data }), /detailed/);
});

test('a line that fades for a while does not break, and close lines do not merge', () => {
  const fading = (x, y) => ring(70, 2)(x, y) * (y < 100 && x > 100 && x < 140 ? 0.3 : 1);
  const { middle } = trace(picture(200, 200, fading));
  assert.equal(middle.length, 1);
  assert.ok(closed(middle[0]));
  const comb = either(...Array.from({ length: 10 }, (_, i) => bar(20, 50.5 + i * 4, 180, 52.5 + i * 4)));
  assert.equal(trace(picture(200, 200, comb)).middle.length, 10);
});

test('a letter drawn as a hairline is one stroke, without hooks at its corners', () => {
  const outer = bar(40.3, 40.3, 120.3, 140.3), inner = bar(42.1, 42.1, 118.5, 138.5);
  const { middle } = trace(picture(200, 200, (x, y) => outer(x, y) - inner(x, y)));
  assert.equal(middle.length, 1);
  assert.ok(closed(middle[0]));
});

test('a very large solid picture is reduced, and stays in place', () => {
  const width = 3000, height = 2400, data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 100; y < 2300; y++) for (let x = 200; x < 2800; x++) data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
  const [line] = trace({ width, height, data }).rings, xs = line.map(p => p[0]), ys = line.map(p => p[1]);
  for (const [found, right] of [[Math.min(...xs), 200], [Math.max(...xs), 2800], [Math.min(...ys), 100], [Math.max(...ys), 2300]]) {
    assert.ok(Math.abs(found - right) < 2, `${found} is not ${right}`);
  }
});
