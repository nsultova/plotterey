// The pen window (colour, tip width, heights, a test touch) and the small Up/Down panel.
// Opening either never moves the pen. What the owner does in them moves the real pen, slowly.

import { clamp, radians } from './geometry.js';
import { PRESETS, layerById, remember, state } from './layers.js';
import { send, server } from './link.js';
import { scene } from './scene.js';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const LIFT_TRAVEL = 17; // mm; shown as 0 to 100 %
const GAP = 5; // %; up is at least this much above down
const percent = mm => Math.round(mm / LIFT_TRAVEL * 100);
const millimetres = value => Math.round(value * LIFT_TRAVEL) / 100;

const C = { layer: null, h: 0, s: 0, v: 1, shown: null, dragging: null, moved: false };
let hooks = { changed() {}, kept() {} };

function hsv(hex) {
  const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  const h = d ? ((max === r ? (g - b) / d : max === g ? 2 + (b - r) / d : 4 + (r - g) / d) * 60 + 360) % 360 : C.h;
  return { h, s: max ? d / max : 0, v: max };
}

const hexOf = ({ h, s, v }) => '#' + [5, 3, 1].map(n => {
  const k = (n + h / 60) % 6;
  return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1)))).toString(16).padStart(2, '0');
}).join('');

/** The pen may move now: connected, and nothing else is moving it. */
export function penMayMove() {
  const job = server.job;
  const jobBusy = job && ['plotting'].includes(job.state);
  return server.connected && !server.busy && !jobBusy && state.run?.mode !== 'dry';
}

// Heights are sent one at a time, only as the answer to what the owner does right now:
// a wish that cannot be carried out at once is dropped, never kept for later.
const WISH_LASTS = 2500; // ms; long enough to follow the pen's own slow movement
let wanted = null, wantedAt = 0, sent = null, sentAt = 0, situation = '';

export function setHeight(mm) {
  if (!penMayMove() && !heightUnderWay()) { wanted = null; return false; }
  wanted = clamp(Math.round(mm * 100) / 100, 0, LIFT_TRAVEL);
  wantedAt = performance.now();
  sendHeight();
  return true;
}

function sendHeight() {
  if (wanted === null) return;
  if (performance.now() - wantedAt > WISH_LASTS) { wanted = null; return; }
  if (heightUnderWay()) return; // the newest wish follows when this one is done
  if (!penMayMove()) { wanted = null; return; }
  if (wanted === server.height) { wanted = null; return; }
  sent = wanted;
  sentAt = performance.now();
  wanted = null;
  if (penWindowOpen() || setupOpen()) C.moved = true;
  send('height', { mm: sent });
}

/** A height is still on its way: the plotter is not free yet. */
export const heightUnderWay = () => sent !== null && performance.now() - sentAt < 2000;

/** Call with every state from the server. */
export function onServerState() {
  const now = JSON.stringify([server.connected, server.home, server.job?.id, server.job?.state]);
  if (now !== situation) { situation = now; wanted = sent = null; } // a new situation cancels every wish
  if (sent !== null && !server.busy && server.height === sent) sent = null;
  sendHeight();
  if (penWindowOpen() && !C.dragging) drawLift();
  if (setupOpen()) drawSetup();
}

export const penWindowOpen = () => !$('#wheel').hidden;
/** Close both. If the pen was moved from one of them, it goes back to its Up height, unless lift is false. */
export function closePen(lift = true) {
  if (!penWindowOpen() && !setupOpen()) return;
  const pen = setupOpen() ? setup.pen : C.layer.pen;
  $('#wheel').hidden = $('#setup').hidden = true;
  $('#setupbutton').setAttribute('aria-expanded', false);
  wanted = null;
  if (C.moved && lift) setHeight(pen.up);
  C.moved = false;
}

function paint(withText = true) {
  const colour = hexOf(C), angle = radians(C.h);
  C.layer.pen.color = colour;
  $('#shade').style.opacity = 1 - C.v;
  $('#knob').style.left = 83 + 83 * C.s * Math.cos(angle) + 'px';
  $('#knob').style.top = 83 + 83 * C.s * Math.sin(angle) + 'px';
  $('#knob').style.background = colour;
  $('#val').value = C.v * 100;
  if (withText) $('#hex').value = colour;
  for (const l of state.layers) if (l.pen === C.layer.pen) $$(`.sw[data-pick="${l.id}"]`).forEach(b => { b.style.background = colour; });
  drawLift();
  scene();
  hooks.changed();
}

const heightY = v => 140 - v * 7.4;

/** The height the drawing shows: the real pen when there is one, otherwise the last test. */
function shownHeight(pen) {
  if (C.dragging) return C.shown;
  if (server.connected && server.height != null) return server.height;
  return C.shown ?? pen.down;
}

function drawLift() {
  const pen = C.layer.pen, y = heightY(shownHeight(pen));
  const handle = (kind, v, label) => `<g class="g" data-g="${kind}"><rect x="0" y="${heightY(v) - 11}" width="170" height="22" fill="transparent"/><path d="M4 ${heightY(v)}H98" stroke="var(--${kind === 'up' ? 'soft' : 'accent'})" stroke-width="1.3" ${kind === 'up' ? 'stroke-dasharray="3 3"' : ''}/><circle cx="98" cy="${heightY(v)}" r="5.500" fill="var(--panel)" stroke="var(--${kind === 'up' ? 'soft' : 'accent'})" stroke-width="2"/><text x="109" y="${heightY(v) + 4}">${label}</text></g>`;
  const width = clamp(pen.tip * 2.2, 1.5, 10);
  $('#lift').innerHTML = `<path d="M0 150H184" stroke="var(--ink)" stroke-width="1.5"/><g transform="translate(46,${y})"><path d="M${-width / 2} 0H${width / 2}L8 -20H-8Z" fill="${pen.color}"/><path d="M-8-20H8V-200H-8Z" fill="var(--line)"/></g>${handle('up', pen.up, `Lift ${percent(pen.up)}%`)}${handle('down', pen.down, `Draw ${percent(pen.down)}%`)}`;
  $('#pre').innerHTML = Object.keys(PRESETS).map(k => `<button type="button" data-pre="${k}" aria-pressed="${pen.kind === k}">${k}</button>`).join('');
  $('#tip').value = pen.tip;
  $('#tipo').textContent = pen.tip.toFixed(1) + ' mm';
}

/** Heights and tip are remembered per type of pen. */
function keep(pen = C.layer.pen) {
  Object.assign(PRESETS[pen.kind], { tip: pen.tip, up: pen.up, down: pen.down });
  hooks.kept();
}

/** Open the window for the layer of this swatch, or close it if it is open for it. */
export function openPen(button) {
  const wheel = $('#wheel'), layer = layerById(button.dataset.pick);
  if (!layer) return;
  if (setupOpen()) closePen();
  if (!wheel.hidden && C.layer === layer) { closePen(); return; }
  remember();
  C.layer = layer;
  C.shown = null;
  Object.assign(C, hsv(layer.pen.color.slice(1)));
  wheel.hidden = false;
  paint(); // first, so that its size is known
  const r = button.getBoundingClientRect();
  wheel.style.left = '272px';
  wheel.style.top = clamp(r.top - 60, 10, Math.max(10, innerHeight - wheel.offsetHeight - 10)) + 'px';
}

/** Lower and lift once, right where the pen is. */
async function test() {
  const pen = C.layer.pen;
  if (penMayMove()) {
    C.moved = true;
    send('test_pen', { pen: { tip: pen.tip, up: pen.up, down: pen.down } });
    return;
  }
  const frame = () => new Promise(requestAnimationFrame), pause = () => new Promise(r => setTimeout(r, 350));
  const go = async (a, b) => { for (let i = 1; i <= 12; i++) { C.shown = a + (b - a) * i / 12; drawLift(); await frame(); } };
  await go(C.shown ?? pen.down, pen.up);
  await pause();
  await go(pen.up, pen.down);
  await pause();
  await go(pen.down, pen.up);
  C.shown = pen.up;
}

/** Set a height in percent. Up always stays above down. */
function setPercent(pen, kind, value) {
  const [low, high] = kind === 'up' ? [percent(pen.down) + GAP, 100] : [0, percent(pen.up) - GAP];
  pen[kind] = millimetres(clamp(value, low, high));
}

// The small panel beside the plotter icon: Up, Down, and how high each is.

const setup = { pen: null, kind: null };

export const setupOpen = () => !$('#setup').hidden;

function drawSetup() {
  $$('[data-pen]').forEach(b => b.setAttribute('aria-pressed', b.dataset.pen === setup.kind));
  $$('[data-step], #height').forEach(e => { e.disabled = !setup.kind; });
  const value = percent(setup.kind ? setup.pen[setup.kind] : server.height ?? setup.pen.up);
  $('#height').value = value;
  $('#percent').textContent = `${value} %`;
  $('#free').disabled = !(server.homed && penMayMove());
}

export function toggleSetup(pen) {
  if (setupOpen()) return closePen();
  closePen();
  Object.assign(setup, { pen, kind: null });
  $('#setup').hidden = false;
  $('#setupbutton').setAttribute('aria-expanded', true);
  drawSetup();
}

function adjust(value) {
  setPercent(setup.pen, setup.kind, value);
  setHeight(setup.pen[setup.kind]);
  keep(setup.pen);
  hooks.changed();
  drawSetup();
}

export function initPens(on) {
  hooks = { ...hooks, ...on };
  const disc = $('#disc');
  const spin = event => {
    const r = disc.getBoundingClientRect(), x = event.clientX - r.x - r.width / 2, y = event.clientY - r.y - r.height / 2;
    C.h = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    C.s = Math.min(1, Math.hypot(x, y) / (r.width / 2));
    paint();
  };
  disc.addEventListener('pointerdown', event => {
    if (C.v < 0.15) C.v = 0.6;
    disc.setPointerCapture(event.pointerId);
    spin(event);
  });
  disc.addEventListener('pointermove', event => { if (event.buttons) spin(event); });
  disc.addEventListener('keydown', event => {
    const d = { ArrowLeft: [-4, 0], ArrowRight: [4, 0], ArrowUp: [0, 0.04], ArrowDown: [0, -0.04] }[event.key];
    if (!d) return;
    event.preventDefault();
    event.stopPropagation();
    C.h = (C.h + d[0] + 360) % 360;
    C.s = clamp(C.s + d[1], 0, 1);
    paint();
  });

  const lift = $('#lift');
  lift.addEventListener('pointerdown', event => {
    const handle = event.target.closest('[data-g]');
    if (!handle) return;
    C.dragging = handle.dataset.g;
    lift.setPointerCapture(event.pointerId);
  });
  lift.addEventListener('pointermove', event => {
    if (!C.dragging) return;
    const q = new DOMPoint(event.clientX, event.clientY).matrixTransform(lift.getScreenCTM().inverse());
    const pen = C.layer.pen;
    setPercent(pen, C.dragging, percent((140 - q.y) / 7.4));
    C.shown = pen[C.dragging];
    setHeight(C.shown);
    drawLift();
  });
  lift.addEventListener('pointerup', () => {
    if (C.dragging) { keep(); hooks.changed(); }
    C.dragging = null;
  });

  $('#wheel').addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.pre) {
      Object.assign(C.layer.pen, { kind: button.dataset.pre }, PRESETS[button.dataset.pre]);
      C.shown = null;
      drawLift();
      scene();
      hooks.changed();
    } else if (button.id === 'dip') {
      test();
    }
  });
  $('#setup').addEventListener('click', event => {
    const { pen, step } = event.target.closest('button')?.dataset || {};
    if (pen) {
      setup.kind = pen;
      setHeight(setup.pen[pen]);
      drawSetup();
    } else if (step && setup.kind) {
      adjust(percent(setup.pen[setup.kind]) + Number(step));
    }
  });
  $('#height').addEventListener('input', event => adjust(Number(event.target.value)));
  $('#wheel').addEventListener('input', event => {
    const t = event.target;
    if (t.id === 'val') { C.v = t.value / 100; paint(); }
    else if (t.id === 'hex') {
      if (/^#?[0-9a-f]{6}$/i.test(t.value)) { Object.assign(C, hsv(t.value.replace('#', ''))); paint(false); }
    } else if (t.id === 'tip') {
      C.layer.pen.tip = +t.value;
      drawLift();
      scene();
      keep();
      hooks.changed();
    }
  });
}
