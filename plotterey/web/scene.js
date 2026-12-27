// The table seen from above: canvas, layers, reach, plotter, and the plan's ink.

import {
  REACH, canvasTransform, clamp, cornerToWorld, distance, escapeHtml, fromWorld, machineToCanvasTransform, pathText, toWorld,
} from './geometry.js';
import {
  isPainting, localStrokes, outOfReach, placement, selectedLayer, size, state, tableFootprint, useOf, visibleLayers,
} from './layers.js';
import { server } from './link.js';
import { machineDrawing } from './machine-view.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const $ = selector => document.querySelector(selector);

/** mm per screen pixel, set by each `scene()`. */
export let unit = 1;

// Zoom. At 1 everything fits; closer than that, the table can be dragged.
const ZOOM = [0.8, 3];
const PAD_ROOM = 125; // screen pixels the alignment buttons need around the pen
const view = { zoom: 1, centre: null, plotter: null };
export const zoomedIn = () => view.zoom > 1;

/** Zoom, keeping the point (in the table view's own mm) where it is on the screen. */
export function zoomBy(factor, point = focus()) {
  let zoom = clamp(view.zoom * factor, ...ZOOM);
  if (Math.abs(zoom - 1) < 0.03 && Math.abs(factor - 1) > 0.03) zoom = 1; // the buttons come back to exactly 1
  const k = view.zoom / zoom;
  view.centre = view.centre.map((c, i) => point[i] + (c - point[i]) * k);
  view.zoom = zoom;
  scene();
}

/** Move the view by screen pixels. */
export function panBy(dx, dy) {
  view.centre = [view.centre[0] - dx * unit, view.centre[1] - dy * unit];
  scene();
}

/** What the buttons zoom towards: the chosen layer, or the middle of the canvas. */
function focus() {
  const layer = selectedLayer(), [w, h] = size(), p = layer ? [layer.at.x, layer.at.y] : [w / 2, h / 2];
  return state.showPlotter ? toWorld(p, placement()) : p;
}

// The plan's timeline. Events are { pen, up, pts, t0, t1 } in machine mm and seconds.

export function eventIndexAt(events, time) {
  let a = 0, b = events.length - 1;
  while (a < b) {
    const m = (a + b) >> 1;
    if (events[m].t1 >= time) b = m; else a = m + 1;
  }
  return a;
}

function lengths(event) {
  if (!event.cumulative) {
    const cumulative = [0];
    for (let i = 1; i < event.pts.length; i++) cumulative.push(cumulative[i - 1] + distance(event.pts[i], event.pts[i - 1]));
    event.cumulative = cumulative;
    event.length = cumulative.at(-1);
  }
  return event.cumulative;
}

/** The part of an event's line drawn by `time`. */
function partOf(event, time) {
  const cumulative = lengths(event), pts = event.pts;
  const reached = clamp((time - event.t0) / (event.t1 - event.t0 || 1), 0, 1) * event.length;
  let i = 1;
  while (i < pts.length - 1 && cumulative[i] < reached) i++;
  if (pts.length < 2) return [pts[0], pts[0]];
  const f = clamp((reached - cumulative[i - 1]) / (cumulative[i] - cumulative[i - 1] || 1), 0, 1), a = pts[i - 1], b = pts[i];
  return [...pts.slice(0, i), [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]];
}

export const positionAt = (events, time) => partOf(events[eventIndexAt(events, time)], time).at(-1);

/** Ready a plan from the server for drawing. */
export function preparePlan(plan) {
  for (const event of plan.events) {
    const pass = plan.passes[event.pen] || {};
    event.color = pass.color || '#000000';
    event.tip = pass.tip || 0.3;
    event.d = pathText(event.pts);
  }
  plan.drawn = 0;
  return plan;
}

// Drawing

/** Set innerHTML only when it changed. */
function put(selector, html) {
  const e = $(selector);
  if (e.html !== html) {
    e.html = html;
    e.innerHTML = html;
  }
  return e;
}

/** The ink of the plan up to the current time: finished lines are kept, only the last one grows. */
function ink() {
  const group = $('#gI'), run = state.run, plan = run?.plan;
  if (!plan) {
    if (group.firstChild) group.replaceChildren();
    group.plan = null;
    return;
  }
  const preview = run.mode === 'preview', events = plan.events, time = run.time, index = eventIndexAt(events, time);
  if (plan.drawn > index || !group.firstChild || group.plan !== plan || group.mode !== run.mode || group.unit !== unit) {
    group.innerHTML = '<g></g><path></path>';
    group.plan = plan;
    group.mode = run.mode;
    group.unit = unit;
    plan.drawn = 0;
  }
  const style = (e, line) => {
    e.setAttribute('d', line.d);
    e.setAttribute('stroke', line.up ? 'var(--accent)' : line.color);
    e.setAttribute('stroke-width', line.up ? 0.8 * unit : Math.max(line.tip, 0.9 * unit));
    e.setAttribute('stroke-dasharray', line.up ? `${2 * unit} ${3 * unit}` : 'none');
    e.setAttribute('opacity', line.up ? (preview ? 0.6 : 0) : 1);
  };
  const batches = new Map();
  while (plan.drawn < index) {
    const e = events[plan.drawn++], key = e.up ? 'up' : e.pen;
    if (e.up && !preview) continue;
    if (!batches.has(key)) batches.set(key, { up: e.up, color: e.color, tip: e.tip, d: [] });
    batches.get(key).d.push(e.d);
  }
  for (const batch of batches.values()) {
    const e = document.createElementNS(SVG_NS, 'path');
    batch.d = batch.d.join('');
    style(e, batch);
    group.firstChild.append(e);
  }
  const current = events[index];
  if (current) style(group.lastChild, { ...current, d: pathText(partOf(current, time)) });
}

/** Where the pen is drawn: where it is being dragged, else where the server says it is. */
export const headPosition = () => state.dragging || server.position || [0, 0];

/** Whether the pen may be dragged now. */
export function canGrab() {
  if (!server.connected || !server.homed || server.busy) return false;
  if (state.step) return !state.moving;
  const job = server.job;
  return !state.run || (state.run.mode === 'plot' && job && ['paused', 'swapping', 'error'].includes(job.state));
}

export const needsHome = () => server.connected && !server.homed;

export function scene() {
  const [w, h] = size(), [fw, fh] = tableFootprint(), el = $('#scene'), W = el.clientWidth || 900, H = el.clientHeight || 500;
  const box = state.showPlotter ? [-136, -172, Math.max(536, fw) + 136, Math.max(REACH[1] + 24, fh) + 172] : [0, 0, w, h];
  const margin = state.showPlotter ? 26 : 46;
  const fit = Math.max(box[2] / (W - 2 * margin), box[3] / (H - 2 * margin));
  if (view.plotter !== state.showPlotter) Object.assign(view, { zoom: 1, centre: null, plotter: state.showPlotter });
  unit = fit / view.zoom;
  view.centre = [W, H].map((length, i) => {
    const middle = box[i] + box[i + 2] / 2, slack = Math.max(0, length * (fit - unit) / 2);
    let c = view.centre?.[i] ?? middle;
    if (state.step && state.target && !state.dragging && zoomedIn()) { // the pen being aligned stays in sight
      const room = Math.max(0, length / 2 - PAD_ROOM) * unit;
      c = clamp(c, state.target[i] - room, state.target[i] + room);
    }
    return clamp(c, middle - slack, middle + slack);
  });
  el.setAttribute('viewBox', [view.centre[0] - W * unit / 2, view.centre[1] - H * unit / 2, W * unit, H * unit]);
  el.style.cursor = zoomedIn() ? 'grab' : '';
  $('#zoomout').disabled = view.zoom <= ZOOM[0];
  $('#zoomin').disabled = view.zoom >= ZOOM[1];

  const place = placement(), U = unit, run = state.run;
  const lay = state.showPlotter ? canvasTransform(place) : '';
  const busy = run || state.step, painting = isPainting() && state.painting;
  const mark = (x, y, a, b) => `M${x + a * 12 * U} ${y}H${x}V${y + b * 12 * U}`;

  const photo = painting && painting.url && !painting.hide
    ? `<image href="${escapeHtml(painting.url)}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice"/>` : '';
  put('#gC', `<rect width="${w}" height="${h}" x="${U}" y="${2.5 * U}" fill="#000" opacity="var(--shadow)" style="filter:blur(4px)"/><rect width="${w}" height="${h}" fill="var(--paper)"/>${photo}`)
    .setAttribute('transform', lay);
  $('#gC').setAttribute('opacity', state.step ? 0.6 : 1);
  put('#gR', state.showPlotter
    ? `<path d="${mark(0, 0, 1, 1) + mark(REACH[0], 0, -1, 1) + mark(REACH[0], REACH[1], -1, -1) + mark(0, REACH[1], 1, -1)}" fill="none" stroke="var(--accent)" stroke-width="${1.4 * U}"/><rect width="${REACH[0]}" height="${REACH[1]}" fill="none" stroke="var(--accent)" stroke-opacity=".28" stroke-width="${U}"/>`
    : '');

  const unreachable = new Set(outOfReach());
  $('#gA').setAttribute('transform', lay);
  $('#gA').setAttribute('opacity', state.step ? 0.35 : 1);
  $('#gI').setAttribute('transform', state.showPlotter ? '' : machineToCanvasTransform(place));
  const under = l => useOf(l) === 'background';
  const shown = visibleLayers();
  const layers = [...shown.filter(under), ...shown.filter(l => !under(l))].map(l => {
    cachePath(l);
    const { x, y, scale, angle } = l.at, a = l.geo.w * scale, b = l.geo.h * scale, pad = 2.5 * U;
    const chosen = state.selected == l.id && !busy, wrong = unreachable.has(l) && state.showPlotter;
    const handles = chosen ? [[-1, -1, 'nwse'], [1, -1, 'nesw'], [1, 1, 'nwse'], [-1, 1, 'nesw']].map(([i, j, cursor]) =>
      `<circle data-h cx="${i * (a / 2 + pad)}" cy="${j * (b / 2 + pad)}" r="${4 * U}" fill="var(--panel)" stroke="var(--accent)" stroke-width="${1.3 * U}" style="cursor:${cursor}-resize"/>`).join('') : '';
    return `<g data-l="${l.id}" transform="translate(${x},${y}) rotate(${angle})" style="cursor:${busy ? 'default' : 'grab'}" ${under(l) && !chosen ? 'pointer-events="none"' : ''}><rect x="${-a / 2 - pad}" y="${-b / 2 - pad}" width="${a + 2 * pad}" height="${b + 2 * pad}" fill="transparent" stroke="${wrong ? 'var(--bad)' : 'var(--accent)'}" stroke-width="${U}" stroke-opacity="${chosen || wrong ? 0.75 : 0}"/><use href="#G${l.id}" transform="scale(${scale})" fill="none" stroke="${l.pen.color}" stroke-width="${Math.max(l.pen.tip, 0.9 * U) / scale}" stroke-linejoin="round" stroke-linecap="round" opacity="${run?.plan ? 0.13 : useOf(l) === 'print' ? 1 : 0.35}"/>${handles}</g>`;
  }).join('');
  const empty = !busy && !state.layers.some(l => !l.sign) && !(painting && painting.url);
  const hint = empty
    ? `<text id="hint" transform="translate(${w / 2},${h / 2}) rotate(${state.showPlotter ? -state.turn : 0})" text-anchor="middle" font-size="${15 * U}" fill="#8b8274" style="cursor:pointer">Drop an SVG or a photo here</text>`
    : '';
  put('#gA', layers + hint);

  ink();

  // The arrow shows which way is up on the artwork.
  const top = toWorld([w / 2, 0], place), centre = toWorld([w / 2, h / 2], place), q = distance(top, centre);
  const dx = (top[0] - centre[0]) / q, dy = (top[1] - centre[1]) / q, tip = [top[0] + dx * 9 * U, top[1] + dy * 9 * U];
  const arrowAngle = Math.atan2(dy, dx) * 180 / Math.PI + 90;
  const arrow = state.showPlotter
    ? `<path d="M${tip}m${-5 * U} ${3 * U}l${5 * U} ${-6 * U}l${5 * U} ${6 * U}z" transform="rotate(${arrowAngle} ${tip})" fill="var(--soft)"/>` : '';
  const trail = state.trail && state.trail.length > 1
    ? `<polyline points="${state.trail.join(' ')}" fill="none" stroke="var(--accent)" stroke-width="${1.5 * U}" stroke-dasharray="${4 * U} ${4 * U}"/>` : '';

  const preview = run?.mode === 'preview', head = headPosition();
  const job = server.job, plan = run?.plan;
  const current = plan && run.mode === 'plot' && plan.events[eventIndexAt(plan.events, run.time)];
  const down = current && !current.up && job?.state === 'plotting';
  const plotter = state.showPlotter ? machineDrawing({
    head: preview ? state.ghost : head, ghost: preview, down, color: current?.color, unit: U, grab: canGrab(),
    home: server.connected && !server.busy && !state.step && (needsHome() || canGrab()), needed: needsHome() && !state.step,
  }) : '';
  const dot = run && !state.showPlotter && (preview || run.mode === 'plot') ? fromWorld(preview ? state.ghost : head, place) : null;
  const corner = cornerToWorld([0, 0], place);
  const ring = state.showPlotter && isPainting() && !state.aligned && !busy && server.homed && !server.busy
    ? `<g class="ring" id="ring"><title>Align the corners</title><circle cx="${corner[0]}" cy="${corner[1]}" r="${12 * U}" fill="transparent"/><circle class="pulse" cx="${corner[0]}" cy="${corner[1]}" r="${11 * U}" fill="none" stroke="var(--accent)" stroke-width="${2.5 * U}"/></g>` : '';
  const aim = state.step && state.target
    ? `<circle cx="${state.target[0]}" cy="${state.target[1]}" r="${9 * U}" fill="none" stroke="var(--accent)" stroke-width="${2 * U}" pointer-events="none"/>` : '';
  const dotMark = dot ? `<circle cx="${dot[0]}" cy="${dot[1]}" r="${5 * U}" fill="none" stroke="var(--accent)" stroke-width="${1.8 * U}"/>` : '';
  put('#gT', arrow + trail + plotter + dotMark + ring + aim);

  const pad = $('#pad');
  pad.style.display = state.step && !state.moving ? 'block' : 'none';
  if (state.step && state.target) {
    const o = new DOMPoint(...state.target).matrixTransform(el.getScreenCTM()), r = el.getBoundingClientRect();
    pad.style.left = o.x - r.x + 'px';
    pad.style.top = o.y - r.y + 'px';
  }
}

/** Each layer's lines live once in a hidden path, used by the table. */
function cachePath(layer) {
  const lines = localStrokes(layer);
  let e = document.getElementById('G' + layer.id);
  if (!e) {
    e = document.createElementNS(SVG_NS, 'path');
    e.id = 'G' + layer.id;
    $('#cache').append(e);
  }
  if (e.lines !== lines) {
    e.lines = lines;
    e.setAttribute('d', lines.map(pathText).join(''));
  }
}

export const forgetCachePath = id => document.getElementById('G' + id)?.remove();
