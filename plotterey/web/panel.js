// The side panel, the bar at the bottom, short messages, and what the plotter is doing.

import { escapeHtml } from './geometry.js';
import {
  hasBorder, isPainting, layerById, outOfReach, overTheEdge, printable, scope, selectedLayer, size, state, useOf,
} from './layers.js';
import { server } from './link.js';
import { shortNumber } from './photo.js';
import { needsHome } from './scene.js';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];

const icon = (d, extra = '') => `<svg class="i" viewBox="0 0 20 20" ${extra}><path d="${d}"/></svg>`;
export const CHEVRONS = { '0,-1': 'M5 12l5-5 5 5', '0,1': 'M5 8l5 5 5-5', '-1,0': 'M12 5l-5 5 5 5', '1,0': 'M8 5l5 5-5 5' };
export { icon };
const eye = hidden => `<svg class="i" viewBox="0 0 20 20"><path d="M2.5 10S5.500 5 10 5s7.500 5 7.500 5-3 5-7.500 5-7.500-5-7.500-5z"/>${hidden ? '<path d="M4 16L16 4"/>' : '<circle cx="10" cy="10" r="2"/>'}</svg>`;
/** A pen is still to plot, a check is on the paper, a dot is being drawn. */
function mark(layer) {
  const job = activeJob(), drawing = job?.state === 'plotting' && state.run?.groups?.[job.pass]?.includes(layer.id);
  if (!drawing && !layer.plotted) return USES.print[1];
  const inner = drawing ? '<circle cx="10" cy="10" r="2.5" fill="currentColor"/>' : '<path d="M6.800 10.200l2.300 2.300 4.200-4.700"/>';
  return `<svg class="i" viewBox="0 0 20 20"><circle cx="10" cy="10" r="6.5"/>${inner}</svg>`;
}
const COPY = icon('M7 7h9v9H7zM4 13V4h9');
const SAVE = icon('M10 3v9M6.500 8.500L10 12l3.500-3.500M4 16h12');
const BIN = icon('M4 6h12M8 6V4h4v2M5.500 6l.8 10h7.400l.8-10');
const BORDER = icon('M2.500 5h15v10h-15zM5.500 11.500c1.500-4 3-4 3 0s2 2 3-1.500 1.500 1.500 3 .5');
const PEN = 'M12.500 4l3.500 3.500L8 15.500l-4.500 1 1-4.500z';
export const USES = {
  print: ['Print', icon(PEN)],
  skip: ['Don’t print', icon(PEN + 'M3.500 3.500l13 13')],
  background: ['Background', icon('M3 4.500h14v11H3zM3 13l4-4 3.500 3.500 2-2L17 14.500M12.500 7.500v.1')],
};
/** Plotted or not; or, for a layer that is not printed, why. That one is clicked to print it again. */
function stateButton(layer, name) {
  const use = useOf(layer);
  return use === 'print'
    ? `<button class="ib mark" data-mark="${layer.id}" aria-pressed="${!!layer.plotted}" aria-label="${name} is plotted">${mark(layer)}</button>`
    : `<button class="ib mark" data-use="print" data-for="${layer.id}" aria-pressed="true" aria-label="${name}: ${USES[use][0]}">${USES[use][1]}</button>`;
}
const PLAY = '<path d="M6.500 4l9 6-9 6z" fill="currentColor"/>';
const HOLD = '<path d="M7 4.500v11M13 4.500v11"/>';
export const HOME_HINT = 'Slide the arm to the back-left corner, then click Home';

export const minutes = t => {
  t = Math.max(0, Math.round(t));
  return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
};

// Messages

let toastTimer;
export function toast(text, withUndo = false) {
  const e = $('#toast');
  e.innerHTML = `<span>${escapeHtml(text)}</span>${withUndo ? '<button id="undo">Undo</button>' : ''}`;
  e.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { e.hidden = true; }, 7000);
}
export const hideToast = () => { $('#toast').hidden = true; };

/** Small quiet words in the corner of the table: simulated plotter, no plotter, not saved. */
export function status() {
  const words = [];
  if (!server.online) words.push('<span class="bad">Plotterey is not running</span>');
  else if (server.simulated) words.push('<span>Simulated</span>');
  else if (!server.connected) words.push(`<span${server.problem ? ' class="bad"' : ''}>${escapeHtml(server.problem || 'No plotter')}</span>`);
  if (state.conflict) words.push('<span>Changed in another tab</span><button id="loadnewer" type="button">Load it</button>');
  const problem = state.saveProblem || state.photoProblem; // a photo that could not be kept stays shown
  if (problem) words.push(`<span class="bad" title="${escapeHtml(problem)}">Not saved</span>`);
  const html = words.join('');
  const e = $('#status');
  if (e.html !== html) { e.html = html; e.innerHTML = html; }
  $('#lifthand').hidden = !(server.lift_by_hand && !state.liftedByHand);
}

// Side panel

function row(layer) {
  const chosen = state.selected == layer.id, width = layer.geo.w * layer.at.scale, name = escapeHtml(layer.name);
  const header = `<div class="lh" data-layer="${layer.id}"><button class="sw" data-pick="${layer.id}" aria-label="Pen for ${name}" style="background:${layer.pen.color}"></button><button class="name" data-sel="${layer.id}" title="${name}">${name}</button>${stateButton(layer, name)}<button class="ib" data-hide="${layer.id}" aria-label="${layer.hide ? 'Show' : 'Hide'} ${name}">${eye(layer.hide)}</button></div>`;
  if (!chosen) return `<div class="layer ${layer.hide ? 'off' : ''}">${header}</div>`;
  const traced = layer.geo.middle;
  const fill = layer.geo.shapes.length
    ? `${traced ? `<button data-fill="line" aria-pressed="${!!layer.middle}">Line</button>` : ''}<button data-fill="" aria-pressed="${!layer.middle && !layer.fill}">Hollow</button><button data-fill="1" aria-pressed="${!layer.middle && layer.fill}">Filled</button>` : '';
  const border = layer.sign && hasBorder() ? `<button class="ib" data-border aria-pressed="${!!layer.border}" aria-label="Border" style="margin-left:auto">${BORDER}</button>` : '';
  const remove = layer.sign ? '' : `<button class="ib" data-del aria-label="Delete layer" style="margin-left:0">${BIN}</button>`;
  return `<div class="layer ${layer.hide ? 'off' : ''}">${header}<div class="ctl">`
    + `<label title="Width">${icon('M3 10h14M6 7l-3 3 3 3M14 7l3 3-3 3')}<input type="range" data-w min="5" max="${Math.ceil(Math.max(size()[0], width))}" value="${width}" aria-label="Width"><input class="num" type="number" data-w min="1" step="1" value="${Math.round(width)}" aria-label="Width in mm">mm</label>`
    + `<label title="Tilt">${icon('M3 16h14M3 16L14 5M11 16a8 8 0 0 0-2.300-5.700')}<input type="range" data-r min="-180" max="180" value="${layer.at.angle}" aria-label="Tilt"><input class="num" type="number" data-r value="${Math.round(layer.at.angle)}" aria-label="Tilt in degrees">°</label>`
    + `<div class="fill${traced ? ' traced' : ''}">${fill}${traced ? `<i></i><button class="ib" data-save aria-label="Save as SVG" style="margin-left:auto">${SAVE}</button>` : ''}${border}<button class="ib" data-copy aria-label="Copy layer" style="margin-left:${traced || border ? 0 : 'auto'}">${COPY}</button>${remove}</div></div></div>`;
}

function photoRow(p) {
  return `<div class="layer ${p.hide ? 'off' : ''}"><div class="lh" data-photo style="grid-template-columns:20px 1fr 18px 30px 36px;column-gap:8px"><span class="sw" style="background:url(${escapeHtml(p.url)}) center/cover"></span><button class="name" id="photo" title="Adjust size and corners">${escapeHtml(p.name)}</button><span class="kept" role="img" aria-label="Background">${USES.background[1]}</span><button class="ib" id="phdel" style="width:30px" aria-label="Remove photo">${BIN}</button><button class="ib" id="pheye" aria-label="${p.hide ? 'Show' : 'Hide'} photo">${eye(p.hide)}</button></div></div>`;
}

export function panel() {
  const [w, h] = size();
  const root = document.documentElement;
  root.style.colorScheme = root.dataset.theme === 'dark' ? 'dark' : 'light';
  $$('#canvas button').forEach(e => e.setAttribute('aria-pressed', e.dataset.c === state.canvas));
  $$('[data-o]').forEach(e => {
    e.setAttribute('aria-pressed', e.dataset.o === state.orientation);
    e.style.display = isPainting() ? 'none' : '';
  });
  $('#eye').setAttribute('aria-pressed', state.showPlotter);
  $('#dim').textContent = `${shortNumber(w / 10)} × ${shortNumber(h / 10)} cm`;
  const p = isPainting() && state.painting?.url ? state.painting : null;
  $('#layers').innerHTML = state.layers.filter(l => !l.sign).map(row).join('') + (p ? photoRow(p) : '');
  $('#sigslot').innerHTML = state.layers.filter(l => l.sign).map(row).join('');
  bar();
}

// The bar

/** What can be done with a layer, or with the painting's photo when there is no layer. */
export function openMenu(layer, x, y) {
  const item = (data, [text, sign], on) => `<button type="button" role="menuitem${on == null ? '' : 'radio'}" ${on == null ? '' : `aria-checked="${on}"`} ${data}>${sign}<span>${text}</span></button>`;
  const uses = layer?.sign ? ['print', 'skip'] : ['print', 'skip', 'background'];
  const menu = $('#menu');
  menu.innerHTML = layer
    ? uses.map(use => item(`data-use="${use}" data-for="${layer.id}"`, USES[use], useOf(layer) === use)).join('')
    : item('data-keep', USES.background, true) + item('data-convert', ['Convert to SVG', icon(PEN)]);
  menu.hidden = false;
  menu.style.left = Math.min(x, innerWidth - menu.offsetWidth - 8) + 'px';
  menu.style.top = Math.min(y, innerHeight - menu.offsetHeight - 8) + 'px';
  (menu.querySelector('[aria-checked=true]') || menu.firstChild).focus({ focusVisible: false });
}
export const closeMenu = () => { $('#menu').hidden = true; };

/** The job the server is working on, if any. */
export function activeJob() {
  const job = server.job;
  return job && ['plotting', 'paused', 'swapping', 'error'].includes(job.state) ? job : null;
}

/** Why the plotter cannot move now, or '' when it can. */
export function cannotMove() {
  if (!server.online) return 'Plotterey is not running';
  if (!server.connected) return 'Connect the plotter';
  if (!server.homed) return 'Set Home first';
  if (server.busy) return 'The plotter is moving';
  return '';
}

/** The swatch and names of the pen the job is on now. */
function jobPen(job) {
  const run = state.run, plan = run?.plan, pass = plan?.passes[job.pass];
  const ids = run?.groups?.[job.pass] || [], layer = ids.map(layerById).find(Boolean);
  const color = pass?.color || job.color || 'var(--soft)', name = escapeHtml(pass?.name || job.name || '');
  const swatch = layer
    ? `<button class="sw" data-pick="${layer.id}" aria-label="Adjust this pen" style="background:${color}"></button>`
    : `<span class="sw" style="background:${color}"></span>`;
  return `${swatch}<span id="say">${name}</span>`;
}

export function bar() {
  const chosen = scope(), wrong = outOfReach().filter(l => chosen.includes(l)), count = chosen.length;
  const go = $('#go'), alt = $('#alt'), left = $('#pens'), run = state.run, job = activeJob();
  const ready = !wrong.length && count > 0;
  const say = (text, kind = '') => { left.innerHTML = `<span id="say" class="${kind}">${escapeHtml(text)}</span>`; };
  const clock = '<span id="clock"></span>';
  const reason = cannotMove();
  for (const e of ['#layers', '#sigslot', '#canvas', '.orient', '#add']) $(e).inert = !!(run || state.step);
  const set = (altText, goText, altOn = true, goOn = true, altAction = '', goAction = '') => {
    alt.textContent = altText;
    alt.style.visibility = altText ? 'visible' : 'hidden';
    alt.disabled = !altOn;
    alt.dataset.act = altAction;
    go.textContent = goText;
    go.disabled = !goOn;
    go.dataset.act = goAction;
    alt.title = '';
    go.title = '';
  };
  left.style.gap = '12px';

  if (state.step) {
    set('', 'Cancel', false, true, '', 'cancel');
    say(state.step === 1 ? 'Hover over the corner' : 'Hover over the edge');
  } else if (run?.mode === 'preview') {
    set('Dry run', 'Done', !reason, true, 'dry', 'done');
    alt.title = reason || 'The real pen travels around the drawing without touching it';
    left.innerHTML = `<button class="ib" id="play" aria-label="Play or pause"><svg class="i" viewBox="0 0 20 20"></svg></button><input type="range" id="seek" min="0" max="1000" aria-label="Preview position">${clock}`;
  } else if (run?.mode === 'dry') {
    set('', 'Stop', false, true, '', 'stop');
    say('Pen lifted, nothing is drawn');
  } else if (run?.mode === 'plot') {
    plotBar(job, set, say, clock);
  } else if (state.offer) {
    set('Dry run', 'Plot anyway', !reason, !reason, 'dry', 'plot-anyway');
    say('Not aligned yet');
  } else {
    set('Preview', 'Plot', count > 0, ready && !reason, 'preview', 'plot');
    go.title = reason;
    const out = overTheEdge(chosen), layers = printable();
    const tabs = layers.length > 1
      ? `<div class="scope">${chosen.length === 1 && chosen[0] === selectedLayer()
        ? `<button data-sc="1" aria-pressed="true">${escapeHtml(chosen[0].name)}</button><button data-sc="" aria-pressed="false">All</button>`
        : '<button data-sc="" aria-pressed="true">All</button>'}</div>` : '';
    if (!count) say(needsHome() ? HOME_HINT : '');
    else if (wrong.length) left.innerHTML = tabs + `<span id="say" class="bad">${escapeHtml(wrong[0].name)} is out of reach</span>`;
    else if (state.planProblem) left.innerHTML = tabs + `<span id="say" class="bad">${escapeHtml(state.planProblem)}</span>`;
    else if (needsHome()) left.innerHTML = tabs + `<span id="say">${HOME_HINT}</span>`;
    else if (out) left.innerHTML = tabs + `<span id="say">${escapeHtml(out.name)} runs over the edge</span>`;
    else left.innerHTML = tabs + `<span id="est" style="color:var(--soft)">${escapeHtml(state.estimate || '')}</span>`;
  }
  time();
}

function plotBar(job, set, say, clock) {
  const left = $('#pens');
  if (!job) {
    // Sent, not started yet.
    set('Abort', 'Pause', true, false, 'abort', 'pause');
    left.innerHTML = clock;
    return;
  }
  if (job.state === 'plotting') {
    set('Abort', 'Pause', true, true, 'abort', 'pause');
    left.innerHTML = jobPen(job) + clock;
    return;
  }
  // Resting: paused, swapping or after an error. The buttons follow the server's state only.
  const reason = !server.connected ? 'Connect the plotter' : !server.homed ? 'Set Home first' : '';
  const sure = state.aligned && !!server.home && state.alignedHome === server.home;
  const mustAlign = !reason && job.needs_placement && isPainting() && !sure;
  const swapping = job.state === 'swapping';
  set(job.state === 'error' ? 'End' : swapping ? 'Done' : 'Abort', mustAlign ? 'Align' : swapping ? 'Next layer' : 'Continue', true, !reason, 'abort', mustAlign ? 'align' : 'resume');
  $('#go').title = reason;
  if (!server.connected) say(job.error || 'Connect the plotter', 'bad');
  else if (!server.homed) say(HOME_HINT);
  else if (mustAlign) say('Align the corners again');
  else if (job.state === 'error') say('Ready to continue');
  else if (swapping) left.innerHTML = '<span id="say">Swap the pen</span>' + jobPen(job);
  else left.innerHTML = '<span id="say">Paused</span>' + clock;
}

/** The clock and the preview's slider. */
export function time() {
  const run = state.run, clock = $('#clock');
  if (!run || !clock) return;
  if (run.mode === 'preview') {
    const total = run.plan.total;
    clock.textContent = minutes(run.time) + ' / ' + minutes(total);
    if (document.activeElement !== $('#seek') || run.playing) $('#seek').value = total ? run.time / total * 1000 : 0;
    $('#play svg').innerHTML = run.playing ? HOLD : PLAY;
  } else if (run.mode === 'plot') {
    const job = server.job, total = job?.total ?? run.plan?.total ?? 0, t = job?.t ?? run.time;
    clock.textContent = minutes(total - t) + ' left';
  }
}
