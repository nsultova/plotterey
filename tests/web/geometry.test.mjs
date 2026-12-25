// Pure logic of the interface: node --test tests/web
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  alignmentEdge, canvasSize, chooseTurn, footprint, fromWorld, toWorld, cornerToWorld, REACH, rotate, tiltBetween,
} from '../../plotterey/web/geometry.js';
import { sizeInName } from '../../plotterey/web/photo.js';
import { groupPasses, outOfReach, restore, saveable, scope, state } from '../../plotterey/web/layers.js';
import { eventIndexAt, positionAt } from '../../plotterey/web/scene.js';

const TURNS = [0, 90, 180, 270];
const close = (a, b, tolerance = 1e-9) =>
  assert.ok(Math.abs(a[0] - b[0]) <= tolerance && Math.abs(a[1] - b[1]) <= tolerance, `${a} is not ${b}`);

test('there and back for every turn and tilt', () => {
  for (const turn of TURNS) {
    for (let tilt = -8; tilt <= 8; tilt += 0.5) {
      const place = { size: [297, 210], turn, tilt, offset: [12.5, -3] };
      for (const p of [[0, 0], [297, 210], [100, 33.3], [-5, 400]]) {
        close(fromWorld(toWorld(p, place), place), p);
      }
    }
  }
});

test('without alignment the canvas lies inside the reach, its corner at Home', () => {
  const size = [400, 250];
  const expected = { 0: [0, 0], 90: [0, 250], 180: [400, 250], 270: [400, 0] }; // canvas corner at Home
  for (const turn of TURNS) {
    const place = { size, turn, tilt: 0, offset: [0, 0] };
    close(toWorld(expected[turn], place), [0, 0]);
    const [fw, fh] = footprint(size, turn);
    for (const corner of [[0, 0], [400, 0], [400, 250], [0, 250]]) {
      const [x, y] = toWorld(corner, place);
      assert.ok(x > -1e-9 && y > -1e-9 && x < fw + 1e-9 && y < fh + 1e-9, `${turn}: ${x},${y}`);
    }
  }
});

test('turns keep the picture upright for the owner', () => {
  const place = turn => ({ size: [300, 200], turn, tilt: 0, offset: [0, 0] });
  close(toWorld([0, 0], place(0)), [0, 0]); // top left at the back left
  close(toWorld([0, 0], place(90)), [200, 0]); // top left at the back right
  close(toWorld([300, 200], place(180)), [0, 0]); // bottom right at Home
  close(toWorld([300, 0], place(270)), [0, 0]); // top right at Home
});

test('alignment: offset moves the first corner, tilt turns the back edge', () => {
  const place = { size: [500, 400], turn: 0, tilt: 5, offset: [20, 30] };
  close(cornerToWorld([0, 0], place), [20, 30]);
  const t = 5 * Math.PI / 180;
  close(toWorld([400, 0], place), [20 + 400 * Math.cos(t), 30 + 400 * Math.sin(t)]);
});

test('a canvas too big for the reach is turned, or turned around', () => {
  assert.equal(chooseTurn([420, 297]), 0);
  assert.equal(chooseTurn([250, 400]), 90);
  assert.equal(chooseTurn([600, 800]), 180);
  assert.deepEqual(REACH, [430, 297]);
});

test('paper sizes follow the orientation', () => {
  assert.deepEqual(canvasSize({ kind: 'a4', orientation: 'l' }), [297, 210]);
  assert.deepEqual(canvasSize({ kind: 'a3', orientation: 'p' }), [297, 420]);
  assert.deepEqual(canvasSize({ kind: 'painting', orientation: 'l', painting: { w: 600, h: 800 } }), [600, 800]);
});

test('sizes in file names: width × height, metric only', () => {
  assert.deepEqual(sizeInName('Sea 60x80cm'), [600, 800]);
  assert.deepEqual(sizeInName('study_30 x 40 cm_final'), [300, 400]);
  assert.deepEqual(sizeInName('a 120×90mm b'), [120, 90]);
  assert.deepEqual(sizeInName('big 1,2x0,8m'), [1200, 800]);
  assert.deepEqual(sizeInName('two 10x10cm then 20x30cm'), [200, 300]);
  assert.equal(sizeInName('IMG_4032x3024'), null);
  assert.equal(sizeInName('tiny 0.5x0.5cm'), null);
  assert.equal(sizeInName('nothing here'), null);
});

test('layers with the same pen share one pass, in panel order', () => {
  const pen = (color, tip = 0.3, up = 10, down = 5) => ({ color, tip, up, down, kind: 'Fineliner' });
  const black = pen('#000000');
  const layers = [
    { id: 1, pen: black }, { id: 2, pen: pen('#ff0000') }, { id: 3, pen: { ...black } },
    { id: 4, pen: pen('#000000', 0.5) }, { id: 5, pen: pen('#000000', 0.3, 11) },
  ];
  const passes = groupPasses(layers);
  assert.deepEqual(passes.map(p => p.layers.map(l => l.id)), [[1, 3], [2], [4], [5]]);
});

test('the plan timeline gives the position at any moment', () => {
  const events = [
    { pen: 0, up: true, pts: [[0, 0], [10, 0]], t0: 0, t1: 1 },
    { pen: 0, up: false, pts: [[10, 0], [10, 10], [20, 10]], t0: 1, t1: 3 },
  ];
  assert.equal(eventIndexAt(events, 0.5), 0);
  assert.equal(eventIndexAt(events, 2), 1);
  close(positionAt(events, 0.5), [5, 0]);
  close(positionAt(events, 2), [10, 10]);
  close(positionAt(events, 2.5), [15, 10]);
  close(positionAt(events, 9), [20, 10]);
});

test('a wide painting is aligned along an edge within reach, and the tilt follows the confirmed point', () => {
  const tilt = 3, width = 600; // the real canvas is 600 mm wide and lies 3° crooked
  for (const x of [0, 60, 100]) {
    const corner = [x, 20], length = alignmentEdge(corner, width);
    assert.ok(corner[0] + length <= REACH[0] + 1e-9 && length > 0, `edge ${length} from ${x}`);
    // The owner moves the second point up or down until it is over the real edge.
    const confirmed = [corner[0] + length, corner[1] + length * Math.tan(tilt * Math.PI / 180)];
    const found = tiltBetween(corner, confirmed);
    const place = { size: [width, 400], turn: 0, tilt: found, offset: corner };
    // Where the canvas edge meets the far end of the reach, on screen and in real life.
    const along = (REACH[0] - x) / Math.cos(tilt * Math.PI / 180);
    const real = [x + along * Math.cos(tilt * Math.PI / 180), 20 + along * Math.sin(tilt * Math.PI / 180)];
    close(toWorld([along, 0], place), real, 0.1);
  }
  assert.equal(alignmentEdge([0, 0], 297), 297);
  assert.equal(alignmentEdge([10, 0], 600), 400);
});

test('only layers to print are ever plotted, also when another one is selected', () => {
  const pen = { color: '#000000', tip: 0.3, up: 10, down: 5 };
  const layer = (id, more = {}) => ({ id, geo: { w: 10, h: 10, lines: [], shapes: [] }, at: { x: 50, y: 50, scale: 1, angle: 0 }, pen, ...more });
  const far = { x: 5000, y: 0, scale: 1, angle: 0 };
  state.layers = [layer(1), layer(2, { use: 'skip', at: far }), layer(3, { use: 'background', at: far }), layer(4, { use: 'print' })];
  const ids = () => scope().map(l => l.id);
  assert.deepEqual(ids(), [1, 4]);
  for (const id of [2, 3]) { state.selected = id; assert.deepEqual(ids(), [1, 4]); }
  state.selected = 4;
  assert.deepEqual(ids(), [4]);
  assert.deepEqual(outOfReach(), []);
  state.selected = null;
  for (const id of [0, 3]) state.layers[id].plotted = true; // all plotted: from the beginning, still without the others
  assert.deepEqual(ids(), [1, 4]);
  restore(JSON.parse(JSON.stringify(saveable())));
  assert.deepEqual(ids(), [1, 4]);
  state.layers = state.layers.filter(l => l.use !== 'print');
  assert.deepEqual(ids(), []);
  state.layers = [];
});
