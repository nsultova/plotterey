// Plotterey in the browser: brings the parts together and follows what the owner does.
//
// The browser owns the artwork; the server owns the plotter. For a preview or a plot the browser
// sends pen passes in machine mm. The server orders and times them, and that plan is what the
// preview shows and what the plot draws. During a plot the pen follows the server's position.

import {
  MAX_TILT, alignmentEdge, clamp, cornerToWorld, distance, intoReach, rotate, tiltBetween,
} from './geometry.js';
import {
  addSignature, addSvg, addTrace, copyLayer, corners, deleteLayer, dropMissingSignature, forgetAlignment, groupPasses,
  isPainting, layerById, markPlotted, newCanvas, newPen, placement, remember, restore, saveable, scope, selectedLayer,
  setBorder, state,
  strokes, svgFile, tableFootprint, toMachine, undo,
} from './layers.js';
import {
  Conflict, connect, loadProject, loadSignature, requestJobPlan, requestPlan, saveProject, send, server,
} from './link.js';
import {
  CHEVRONS, activeJob, bar, cannotMove, closeMenu, hideToast, icon, minutes, openMenu, panel, status, time, toast,
} from './panel.js';
import { closePen, heightUnderWay, initPens, onServerState, openPen, setHeight, toggleSetup } from './pens.js';
import { trace } from './trace.js';
import { addPhoto, initPhoto, openPaintingDialog } from './photo.js';
import {
  canGrab, forgetCachePath, headPosition, panBy, positionAt, preparePlan, scene, zoomBy, zoomedIn,
} from './scene.js';

const $ = selector => document.querySelector(selector);
const round = v => Math.round(v * 1000) / 1000;

function draw() {
  panel();
  scene();
  status();
  estimate();
}

// Saving: every change is kept on this computer, a moment later.

let saveTimer = null, loaded = false;

function changed() {
  draw();
  scheduleSave();
}

function scheduleSave() {
  if (!loaded || state.conflict) return; // never overwrite what another tab saved
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 400);
}

const project = () => ({
  version: 1,
  theme: document.documentElement.dataset.theme,
  ...saveable(),
  job: state.jobInfo || null,
});

async function save(leaving = false) {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (state.conflict) return;
  try {
    await saveProject(project(), { leaving });
    if (state.saveProblem) { state.saveProblem = null; status(); }
  } catch (error) {
    if (error instanceof Conflict) {
      state.conflict = true;
      status();
      return;
    }
    state.saveProblem = error.message === 'Failed to fetch' ? 'Not saved: Plotterey is not running' : error.message;
    status();
    saveTimer = setTimeout(save, 5000);
  }
}

addEventListener('pagehide', () => { if (saveTimer) save(true); });

// Plans

/** The pen passes of what Preview and Plot would draw, in machine mm. */
function planRequest() {
  const groups = groupPasses(scope());
  return {
    groups: groups.map(g => g.layers.map(l => l.id)),
    passes: groups.map(g => ({
      pen: { tip: g.pen.tip, up: g.pen.up, down: g.pen.down },
      color: g.pen.color,
      name: g.layers.map(l => l.name).join(', '),
      strokes: g.layers.flatMap(strokes).map(line => line.map(p => toMachine(p).map(round))),
    })),
  };
}

let estimateTimer = null, estimateKey = null;

/** How long it would take, from the server's plan. */
function estimate() {
  clearTimeout(estimateTimer);
  estimateTimer = setTimeout(async () => {
    if (state.run || state.step || !server.online || !scope().length) return;
    const request = planRequest(), key = JSON.stringify(request.passes);
    if (key === estimateKey) return;
    estimateKey = key;
    try {
      const plan = await requestPlan(request.passes);
      if (key !== estimateKey) return;
      const pens = plan.passes.length;
      state.estimate = `${pens} ${pens > 1 ? 'pens' : 'pen'} · about ${minutes(plan.total)}`;
      state.planProblem = null;
    } catch (error) {
      if (key !== estimateKey) return;
      estimateKey = null;
      if (/moving|not running/.test(error.message)) return; // asked again later
      state.estimate = '';
      state.planProblem = error.message === 'Nothing to plot' ? null : error.message;
    }
    if (!state.run && !state.step) bar();
  }, 250);
}

async function withPlan(use) {
  const request = planRequest();
  state.waiting = true;
  bar();
  try {
    const plan = await requestPlan(request.passes);
    use(plan, request.groups, request.passes);
  } catch (error) {
    toast(error.message);
  } finally {
    state.waiting = false;
    draw();
  }
}

// Preview

function preview() {
  withPlan((plan, groups) => {
    state.run = { mode: 'preview', plan: preparePlan(plan), groups, time: 0, playing: false };
    state.ghost = positionAt(plan.events, 0);
    play();
  });
}

let animation = 0;
const frame = () => new Promise(requestAnimationFrame);

async function play() {
  const run = state.run, id = ++animation, end = run.plan.total, speed = Math.max(1, end / 14);
  if (run.time >= end) run.time = 0;
  run.playing = true;
  let last = performance.now();
  while (run.time < end) {
    await frame();
    if (id !== animation || state.run !== run) return;
    const now = performance.now();
    run.time = Math.min(end, run.time + Math.min(0.05, (now - last) / 1000) * speed);
    last = now;
    state.ghost = positionAt(run.plan.events, run.time);
    scene();
    time();
  }
  run.playing = false;
  time();
  scene();
}

function stopPreview() {
  animation++;
  state.run = null;
}

// Dry run

const outlines = () => scope().map(l => {
  const c = corners(l).map(p => intoReach(toMachine(p)).map(round));
  return [...c, c[0]];
});

function dryRun() {
  const reason = cannotMove();
  if (reason) return toast(reason);
  if (state.run?.mode === 'preview') stopPreview();
  const shape = outlines();
  if (!send('dry_run', { outlines: shape })) return;
  state.offer = false;
  state.dryKey = JSON.stringify(shape);
  state.run = { mode: 'dry', since: performance.now(), seenBusy: false, stopped: false };
  state.trail = [];
  state.showPlotter = true;
  draw();
}

function stopDryRun() {
  state.run.stopped = true;
  send('pause');
}

function dryRunEnded() {
  const stopped = state.run.stopped;
  state.run = null;
  state.trail = null;
  if (stopped && server.homed) send('move', { x: server.park[0], y: server.park[1] });
  draw();
}

// Plot

/** How the work lies on the table now, as the server wants it. Paper is always at Home. */
const currentPlacement = () => ({ angle: round(state.tilt), x: round(state.offset[0]), y: round(state.offset[1]) });

/** Things that need the plotter free wait until a height from the pen window is done. */
let whenFreeAction = null;
function whenFree(action) {
  if (!heightUnderWay() && !server.busy) return action();
  whenFreeAction = action;
}

function plot(anyway = false) {
  if (!anyway && isPainting() && !state.aligned && state.dryKey !== JSON.stringify(outlines())) {
    state.offer = true;
    return draw();
  }
  state.offer = false;
  if (state.run?.mode === 'preview') stopPreview();
  withPlan((plan, groups, passes) => {
    if (!server.online) throw Error('Plotterey is not running');
    const placement = currentPlacement();
    whenFree(() => send('plot', { id: plan.id, placement }));
    // What the job was made with: needed to continue it with changed pens.
    state.jobInfo = { id: plan.id, groups, pens: passes.map(p => p.pen), marked: 0 };
    markPlotted(groups.flat(), false);
    state.run = { mode: 'plot', plan: preparePlan(plan), groups, time: 0, sentAt: performance.now(), started: false };
    closePen(false);
    scheduleSave();
  });
}

/** Layers whose pass is finished are on the paper now. */
function markFinished() {
  const info = state.jobInfo, job = server.job;
  if (!info || info.id !== job?.id || job.pass <= (info.marked || 0)) return;
  markPlotted(info.groups.slice(info.marked || 0, job.pass).flat(), true);
  info.marked = job.pass;
  panel();
  scheduleSave();
}

/** Follow the server's job: found after a reload or from another tab, progress, its end. */
function followJob() {
  const job = activeJob(), run = state.run;
  markFinished();
  if (job) {
    if (run?.mode !== 'plot') {
      if (run?.mode === 'preview') stopPreview();
      state.run = { mode: 'plot', plan: null, groups: null, time: job.t, started: true };
      state.step = 0;
      state.offer = false;
      closePen(false);
      fetchJobPlan();
      if (state.jobInfo?.id !== job.id) findJobInfo(job.id);
      panel();
    }
    if (state.jobInfo?.id === job.id) state.run.groups = state.jobInfo.groups;
    state.run.started = true;
    state.run.time = job.t;
    if (continuing && job.state === 'plotting') {
      // The server took the changes: remember them, and show the work where it is now.
      if (continuing.pens && state.jobInfo) state.jobInfo.pens = continuing.pens;
      const shifted = continuing.placed;
      continuing = null;
      scheduleSave();
      if (shifted) fetchJobPlan();
    }
  } else if (run?.mode === 'plot' && (run.started || performance.now() - run.sentAt > 5000)) {
    state.run = null;
    state.jobInfo = null;
    continuing = null;
    scheduleSave();
    draw();
  }
}

/** The running job's plan, from the server, for a tab that did not start it or after a shift. */
async function fetchJobPlan() {
  try {
    const plan = await requestJobPlan();
    if (state.run?.mode !== 'plot' || plan.id !== server.job?.id) return;
    state.run.plan = preparePlan(plan);
    draw();
  } catch {
    // The job is still shown, without its lines.
  }
}

/** The tab that started the job kept what it was made with in the saved work. */
async function findJobInfo(id) {
  try {
    const info = (await loadProject())?.job;
    if (info?.id === id && server.job?.id === id) {
      state.jobInfo = info;
      bar();
    }
  } catch {
    // Without it, pens and alignment cannot be changed before continuing.
  }
}

let continuing = null; // changes sent with `resume`, until the job runs again

/** Whether this tab is sure where the painting lies under the current Home. */
const alignedNow = () => state.aligned && !!server.home && state.alignedHome === server.home;

/**
 * Carry on. After a new Home the server needs to be told where the work lies: only sent when certain,
 * for paper (always at Home) or a painting aligned under this Home. Changed pens are used from now on.
 */
function resume() {
  const job = server.job, info = state.jobInfo, details = {};
  if (job?.needs_placement) {
    if (isPainting() && !alignedNow()) return startAlign();
    details.placement = currentPlacement();
  }
  let pens = null;
  if (info && info.id === job?.id) {
    pens = info.groups.map((ids, index) => {
      const pen = ids.map(layerById).find(Boolean)?.pen;
      return pen ? { tip: pen.tip, up: pen.up, down: pen.down } : info.pens[index];
    });
    if (JSON.stringify(pens) !== JSON.stringify(info.pens)) details.pens = pens;
  }
  continuing = { placed: !!details.placement, pens: details.pens || null };
  closePen(false);
  whenFree(() => send('resume', details));
}

// Moving the pen by hand, and alignment

const plainMove = ([x, y]) => whenFree(() => send('move', { x: round(x), y: round(y) }));

/** Travel somewhere: the server lifts the pen all the way first. */
function goTo(point) {
  state.target = intoReach(point);
  state.moving = !(server.position && distance(server.position, state.target) < 0.05);
  plainMove(state.target);
  draw();
}

/** A small move while aligning: a height set by eye is kept. */
function nudgeTo(point) {
  state.target = intoReach(point);
  send('move', { x: round(state.target[0]), y: round(state.target[1]), hover: true });
  scene();
}

function startAlign() {
  const reason = cannotMove();
  if (reason) return toast(reason);
  state.step = 1;
  state.aligned = false;
  state.tilt = 0;
  state.offer = false;
  state.showPlotter = true;
  closePen(false);
  pads();
  goTo(cornerToWorld([0, 0], placement()));
}

const tooTilted = () => toast(`More than ${MAX_TILT}°: straighten the canvas a little`);

function nudge(x, y, step = 1) {
  if (!state.step || state.moving) return;
  if (state.step === 1) {
    state.offset = intoReach([state.offset[0] + x * step, state.offset[1] + y * step]);
    nudgeTo(state.offset);
  } else {
    const point = intoReach([state.target[0], state.target[1] + y * step]), tilt = tiltBetween(state.offset, point);
    if (Math.abs(tilt) > MAX_TILT) return tooTilted();
    state.tilt = tilt;
    nudgeTo(point);
  }
}

function confirmCorner() {
  if (state.step === 1) {
    // Point at the back edge as far along as the canvas goes and the reach allows.
    state.step = 2;
    pads();
    goTo([state.offset[0] + alignmentEdge(state.offset, tableFootprint()[0]), state.offset[1]]);
  } else {
    state.step = 0;
    state.tilt = tiltBetween(state.offset, state.target); // from the point actually confirmed
    state.aligned = true;
    state.alignedHome = server.home; // the alignment holds while this Home holds
    state.target = null;
    plainMove(server.park);
    changed();
  }
}

function cancelAlign() {
  forgetAlignment();
  state.moving = false;
  if (server.homed) plainMove(server.park);
  draw();
}

const liftHeight = () => scope()[0]?.pen.up ?? 10;

/** Lower or raise while aligning: the first lower goes straight to the pen's own lift height. */
function hover(change) {
  const now = server.height ?? 17, lift = liftHeight();
  setHeight(change < 0 && now > lift ? lift : Math.round((now + change) * 2) / 2);
}

function pads() {
  const directions = state.step === 1 ? ['0,-1', '-1,0', '1,0', '0,1'] : ['0,-1', '0,1'];
  $('#pad').innerHTML = directions.map(d => {
    const [x, y] = d.split(',').map(Number);
    return `<button data-j="${d}" style="left:${x * 46}px;top:${y * 46}px" aria-label="Nudge">${icon(CHEVRONS[d])}</button>`;
  }).join('')
    + `<button class="hover" id="raise" style="top:-30px" aria-label="Raise the pen">${icon('M10 15V5M6 9l4-4 4 4')}</button>`
    + '<output id="hoverheight"></output>'
    + `<button class="hover" id="lower" style="top:30px" aria-label="Lower the pen">${icon('M10 5v10M6 11l4 4 4-4')}</button>`
    + `<button class="yes" id="yes" style="left:88px;top:56px" aria-label="The pen is over the ${state.step === 1 ? 'corner' : 'edge'}">${icon('M4 10.500l4 4 8-9')}</button>`;
  showHoverHeight();
}

function showHoverHeight() {
  const e = $('#hoverheight');
  if (e) e.textContent = server.height == null ? '' : `${server.height.toFixed(1)} mm`;
}

function clickHome() {
  if (!server.connected || server.busy || state.step) return;
  if (!server.homed) return whenFree(() => send('home'));
  if (!canGrab()) return;
  send('park', { x: 0, y: 0 });
  plainMove([0, 0]);
}

// What the server tells

/** A tab that knows no alignment under this Home takes the one the running plot lies by. */
function adoptPlacement() {
  const job = activeJob();
  if (!job || !isPainting() || alignedNow() || state.step || !server.home) return;
  if (job.needs_placement !== false || !job.placement) return;
  const { angle, x, y } = job.placement;
  Object.assign(state, { aligned: true, alignedHome: server.home, offset: [x, y], tilt: angle });
  panel();
}

let last = {}, barKey = '';

function onState() {
  if (state.savedAlignment !== undefined) {
    // Saved alignment comes back only while the Home it was made on still holds.
    const saved = state.savedAlignment;
    state.savedAlignment = undefined;
    if (saved && server.home && saved.home === server.home && !state.step) {
      Object.assign(state, { aligned: true, alignedHome: saved.home, offset: saved.offset, tilt: saved.tilt });
      panel();
    }
  }
  const lost = (last.homed && !server.homed && state.step) || (state.aligned && server.home !== state.alignedHome);
  if (lost) {
    forgetAlignment(); // the position was lost or Home set anew, and with it where the canvas lies
    state.moving = false;
    scheduleSave();
    panel();
  }
  if (state.moving && server.position && state.target && distance(server.position, state.target) < 0.05) {
    state.moving = false;
  }
  if (whenFreeAction && !heightUnderWay() && !server.busy) {
    const action = whenFreeAction;
    whenFreeAction = null;
    action();
  }
  if (!server.lift_by_hand) state.liftedByHand = false;
  adoptPlacement();
  const run = state.run;
  if (run?.mode === 'dry') {
    if (server.busy) run.seenBusy = true;
    if (server.position) state.trail.push([...server.position]);
    if (!server.busy && (run.seenBusy || performance.now() - run.since > 2000)) dryRunEnded();
  }
  followJob();
  if (server.job?.state === 'error' && last.job?.state !== 'error' && server.job.error) toast(server.job.error);
  onServerState();
  showHoverHeight();
  last = { ...server };
  const job = server.job;
  const key = JSON.stringify([
    server.online, server.connected, server.homed, server.busy, server.problem, job?.state, job?.pass, job?.error,
    job?.needs_placement, server.lift_by_hand, state.run?.mode, state.moving, state.step, server.home,
  ]);
  if (key !== barKey) {
    barKey = key;
    if (state.run?.mode === 'plot') panel(); // the marks follow the plot
    else bar();
    if (!state.run && !state.step) estimate();
  }
  scene();
  status();
  time();
}

function onError(text) {
  if (state.run?.mode === 'plot' && !state.run.started) state.run = null;
  continuing = null;
  whenFreeAction = null;
  state.moving = false;
  toast(text);
  draw();
}

function onClosed() {
  // The alignment is checked against Home when the connection is back.
  if (state.step) forgetAlignment();
  state.moving = false;
  whenFreeAction = null;
  estimateKey = null;
  draw();
}

// Files

async function take(files) {
  if (state.run || state.step) return; // the work stays as it is while a plot or alignment is under way
  for (const file of files) {
    try {
      if (/\.svg$/i.test(file.name) || file.type === 'image/svg+xml') {
        const warnings = addSvg(await file.text(), file.name.replace(/\.svg$/i, ''));
        if (warnings.length) toast(warnings.join('. '));
      } else {
        await addPhoto(file);
      }
      changed();
    } catch (error) {
      toast(error.message === 'path' ? 'This SVG has a damaged path' : error.message);
    }
  }
}

/** Make a layer of a picture's lines. */
async function traceImage(image, name) {
  await new Promise(done => setTimeout(done, 50)); // lets the window close first
  const canvas = document.createElement('canvas'), width = canvas.width = image.naturalWidth, height = canvas.height = image.naturalHeight;
  try {
    const pen = canvas.getContext('2d', { willReadFrequently: true });
    pen.drawImage(image, 0, 0);
    const found = trace(pen.getImageData(0, 0, width, height));
    if (!found) return toast('No drawing found in this picture');
    addTrace(found, width, height, name);
    changed();
  } catch (error) {
    toast(error.message === 'detailed' ? 'Too detailed to convert. Use a drawing, not a photo' : 'This picture can’t be converted');
  }
}

/** Lines from the painting's photo, as it lies on the canvas. The photo stays as the background. */
async function convertPhoto() {
  const { url, name } = state.painting, image = new Image();
  image.src = url;
  try {
    await image.decode();
  } catch {
    return toast('This picture can’t be converted');
  }
  await traceImage(image, name);
}

function download(layer) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([svgFile(layer)], { type: 'image/svg+xml' }));
  link.download = `${layer.name}.svg`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

// The two buttons at the bottom

function act(action) {
  const run = state.run;
  if (state.waiting) return;
  switch (action) {
    case 'preview': return preview();
    case 'plot': return plot();
    case 'plot-anyway': return plot(true);
    case 'dry': return dryRun();
    case 'done': stopPreview(); return draw();
    case 'stop': return stopDryRun();
    case 'cancel': return cancelAlign();
    case 'pause': return send('pause');
    case 'resume': return resume();
    case 'release':
      whenFree(() => send('release'));
      return draw();
    case 'align': return startAlign();
    case 'abort':
    case 'end':
      return send('abort'); // the buttons follow the server's state
  }
}

// Events

function onClick(event) {
  const target = event.target;
  if (target.closest('#ring')) return startAlign();
  if (target.closest('#hint')) return $('#file').click();
  if (target.closest('#home')) return clickHome();
  const button = target.closest('button');
  if (!button || button.closest('#dlg') || button.closest('#wheel')) return;
  const data = button.dataset;
  closeMenu();
  if ('keep' in data) return;
  if ('convert' in data) return convertPhoto();
  if (button.closest('footer') && (button.id === 'go' || button.id === 'alt')) return act(data.act);
  if (data.pick) return openPen(button);
  if ('sc' in data) {
    if (!data.sc) state.selected = null;
    return changed();
  }
  if (data.j) return nudge(...data.j.split(',').map(Number));
  switch (button.id) {
    case 'zoomin': return zoomBy(1.25);
    case 'zoomout': return zoomBy(0.8);
    case 'yes': return confirmCorner();
    case 'raise': return hover(0.5);
    case 'lower': return hover(-0.5);
    case 'lifted':
      state.liftedByHand = true;
      return status();
    case 'loadnewer': return location.reload(); // nothing is saved over it first
    case 'undo':
      if (undo()) { hideToast(); changed(); }
      return;
    case 'add': return $('#file').click();
    case 'photo':
    case 'dim': return openPaintingDialog();
    case 'phdel':
      Object.assign(state.painting, { url: null, image: null, source: null, photo: null, shown: null });
      break;
    case 'pheye':
      state.painting.hide = !state.painting.hide;
      break;
    case 'turn':
      state.turn = (state.turn + 90) % 360;
      forgetAlignment();
      break;
    case 'eye':
      if (state.step) cancelAlign();
      if (state.run?.mode === 'dry') return;
      state.showPlotter = !state.showPlotter;
      break;
    case 'setupbutton': {
      const layer = selectedLayer() || scope()[0] || state.layers.at(-1);
      return toggleSetup(layer ? layer.pen : setupPen);
    }
    case 'free':
      closePen();
      return act('release');
    case 'theme': {
      const root = document.documentElement;
      root.dataset.theme = root.dataset.theme === 'dark' ? 'sand' : 'dark';
      break;
    }
    case 'play': {
      const run = state.run;
      if (run.playing) { animation++; run.playing = false; } else play();
      time();
      scene();
      return;
    }
    default:
      if (data.c) {
        if (data.c === 'painting' && !state.painting) return openPaintingDialog(true);
        state.canvas = data.c;
        newCanvas();
      } else if (data.o) {
        state.orientation = data.o;
        newCanvas();
      } else if (data.hide) {
        const layer = layerById(data.hide);
        layer.hide = !layer.hide;
      } else if (data.use) {
        remember();
        layerById(data.for).use = data.use;
      } else if (data.mark) {
        const layer = layerById(data.mark);
        layer.plotted = !layer.plotted;
      } else if (data.sel) {
        state.selected = state.selected == data.sel ? null : +data.sel;
      } else if ('fill' in data) {
        remember();
        const layer = selectedLayer();
        layer.middle = data.fill === 'line';
        if (!layer.middle) layer.fill = !!data.fill;
      } else if ('border' in data) {
        remember();
        const layer = selectedLayer();
        setBorder(layer, !layer.border);
      } else if ('save' in data) {
        return download(selectedLayer());
      } else if ('copy' in data) {
        copyLayer(selectedLayer());
      } else if ('del' in data) {
        const layer = selectedLayer();
        deleteLayer(layer);
        forgetCachePath(layer.id);
        toast(`${layer.name} deleted`, true);
      } else return;
  }
  changed();
}

function onInput(event) {
  const t = event.target, layer = selectedLayer();
  if (t.closest('#wheel') || t.closest('#dlg')) return;
  if (t.id === 'seek') {
    const run = state.run;
    animation++;
    run.playing = false;
    run.time = t.value / 1000 * run.plan.total;
    state.ghost = positionAt(run.plan.events, run.time);
    scene();
    time();
    return;
  }
  if (!layer || !('w' in t.dataset || 'r' in t.dataset) || t.value === '') return;
  const kind = 'w' in t.dataset ? 'w' : 'r';
  if (kind === 'w') layer.at.scale = Math.max(1, +t.value) / layer.geo.w;
  else layer.at.angle = +t.value;
  t.closest('label').querySelectorAll(`[data-${kind}]`).forEach(o => { if (o !== t) o.value = Math.round(t.value); });
  scene();
  bar();
  estimate();
  scheduleSave();
}

/** Right click on a layer's row or on the table: what it is for. */
function onMenu(event) {
  if (state.run || state.step) return;
  const row = event.target.closest('[data-layer]'), drawn = event.target.closest('[data-l]');
  const layer = layerById(row?.dataset.layer ?? drawn?.dataset.l);
  if (!layer && !event.target.closest('[data-photo], #gC image')) return;
  event.preventDefault();
  const box = event.target.getBoundingClientRect(), keyboard = !event.clientX && !event.clientY;
  openMenu(layer, keyboard ? box.x : event.clientX, keyboard ? box.bottom : event.clientY);
}

function onKey(event) {
  if (!$('#menu').hidden) {
    const items = [...$('#menu').children], at = items.indexOf(document.activeElement);
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) { event.preventDefault(); items[(at + step + items.length) % items.length].focus(); }
    if (event.key === 'Escape' || event.key === 'Tab') closeMenu();
    return;
  }
  if (event.key === 'Escape') {
    closePen();
    if (state.offer) { state.offer = false; bar(); }
  }
  if ($('#dlg').open || event.target.matches?.('input')) return;
  const arrow = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[event.key];
  const step = event.shiftKey ? 10 : 1, command = event.ctrlKey || event.metaKey, layer = selectedLayer();
  if (state.step) {
    if (arrow) {
      event.preventDefault();
      if (state.step === 1 || arrow[1]) nudge(...arrow, event.shiftKey ? 0.2 : 1);
    }
    return;
  }
  if (state.run) return;
  if (command && event.key === 'z') {
    event.preventDefault();
    if (undo()) { hideToast(); changed(); }
    return;
  }
  if (!layer) return;
  if (arrow) {
    event.preventDefault();
    if (!event.repeat) remember();
    const v = state.showPlotter ? rotate(arrow, -state.turn) : arrow;
    layer.at.x += v[0] * step;
    layer.at.y += v[1] * step;
    changed();
  } else if ((event.key === 'Delete' || event.key === 'Backspace') && !layer.sign) {
    deleteLayer(layer);
    forgetCachePath(layer.id);
    toast(`${layer.name} deleted`, true);
    changed();
  } else if (command && (event.key === 'd' || event.key === 'v')) {
    event.preventDefault();
    copyLayer(layer);
    changed();
  }
}

// Dragging on the table: layers, their size, and the pen itself.

const pointIn = (event, selector = '#scene') => {
  const p = new DOMPoint(event.clientX, event.clientY).matrixTransform($(selector).getScreenCTM().inverse());
  return [p.x, p.y];
};
let grab = null, drag = null, resize = null, pan = null, lastMove = 0, warnedTilt = false;

function dragPen(event) {
  const p = pointIn(event);
  let point = intoReach([p[0] - grab[0], p[1] - grab[1]]);
  if (state.step === 1) state.offset = point;
  if (state.step === 2) {
    point = intoReach([state.target[0], point[1]]); // up or down only, over the back edge
    const tilt = tiltBetween(state.offset, point);
    if (Math.abs(tilt) > MAX_TILT) {
      if (!warnedTilt) { warnedTilt = true; tooTilted(); }
      return;
    }
    state.tilt = tilt;
  }
  state.dragging = point;
  if (state.step) state.target = point;
  const now = performance.now();
  if (now - lastMove > 80) {
    lastMove = now;
    send('move', { x: round(point[0]), y: round(point[1]), ...(state.step && { hover: true }) });
  }
  scene();
}

function deselect() {
  if (!state.selected || state.run || state.step) return;
  state.selected = null;
  draw();
}

function initTable() {
  const table = $('#scene');
  table.addEventListener('pointerdown', event => {
    if (event.button) return; // the right button opens the menu
    const g = event.target.closest('[data-l]');
    if (event.target.closest('#head') && canGrab()) {
      const p = pointIn(event), head = headPosition();
      grab = [p[0] - head[0], p[1] - head[1]];
      warnedTilt = false;
    } else if (g && !state.run && !state.step) {
      remember();
      const layer = layerById(g.dataset.l), p = pointIn(event, '#gA');
      if ('h' in event.target.dataset) resize = { layer, scale: layer.at.scale, from: distance(p, [layer.at.x, layer.at.y]) };
      else drag = { layer, from: [p[0] - layer.at.x, p[1] - layer.at.y] };
      if (state.selected != layer.id) { state.selected = layer.id; draw(); }
    } else {
      if (event.target.closest('#ring,#home,#hint')) return;
      if (!zoomedIn()) return deselect();
      pan = { x: event.clientX, y: event.clientY, moved: false };
    }
    table.setPointerCapture(event.pointerId);
  });
  table.addEventListener('pointermove', event => {
    if (grab) dragPen(event);
    else if (pan) {
      const dx = event.clientX - pan.x, dy = event.clientY - pan.y;
      if (!pan.moved && Math.hypot(dx, dy) < 4) return; // still a click
      pan = { x: event.clientX, y: event.clientY, moved: true };
      panBy(dx, dy);
    }
    else if (drag) {
      const p = pointIn(event, '#gA');
      drag.layer.at.x = p[0] - drag.from[0];
      drag.layer.at.y = p[1] - drag.from[1];
      scene();
    } else if (resize) {
      const p = pointIn(event, '#gA'), layer = resize.layer;
      layer.at.scale = clamp(resize.scale * distance(p, [layer.at.x, layer.at.y]) / resize.from, 1 / layer.geo.w, 50);
      scene();
    }
  });
  table.addEventListener('pointerup', () => {
    if (grab && state.dragging) {
      const [x, y] = state.dragging.map(round);
      send('move', { x, y, ...(state.step && { hover: true }) });
      if (!state.step) send('park', { x, y }); // where the pen was left is where it rests
      state.dragging = null;
    }
    if (drag || resize) changed();
    if (pan && !pan.moved) deselect();
    grab = drag = resize = pan = null;
  });
  table.addEventListener('pointercancel', () => { pan = null; });
  table.addEventListener('wheel', event => {
    event.preventDefault();
    if (grab || drag || resize || pan) return;
    const pixels = event.deltaY * (event.deltaMode ? 30 : 1);
    zoomBy(Math.exp(-clamp(pixels, -120, 120) * 0.0015), pointIn(event));
  }, { passive: false });
}

const setupPen = newPen('#7a1420'); // what the panel adjusts while there is nothing to draw

function init() {
  document.addEventListener('click', onClick);
  document.addEventListener('input', onInput);
  document.addEventListener('keydown', onKey);
  document.addEventListener('contextmenu', onMenu);
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('#menu')) closeMenu();
    if (event.target.matches?.('.ctl input')) remember();
    if (!event.target.closest('#wheel,#setup,#setupbutton,[data-pick]')) closePen();
  });
  $('#file').addEventListener('change', event => {
    const files = [...event.target.files];
    event.target.value = '';
    take(files);
  });
  document.addEventListener('dragover', event => { event.preventDefault(); $('main').classList.add('drop'); });
  document.addEventListener('dragleave', event => { if (!event.relatedTarget) $('main').classList.remove('drop'); });
  document.addEventListener('drop', event => {
    event.preventDefault();
    $('main').classList.remove('drop');
    if (!state.run && !state.step) take([...event.dataTransfer.files]);
  });
  addEventListener('resize', scene);
  initTable();
  initPens({ changed: scheduleSave, kept: scheduleSave });
  initPhoto({ changed, trace: traceImage, failed: text => { state.photoProblem = text; status(); }, chooseFile: () => $('#file').click() });
}

async function start() {
  init();
  try {
    const saved = await loadProject({ adopt: true });
    if (saved) {
      restore(saved);
      if (saved.theme === 'dark' || saved.theme === 'sand') document.documentElement.dataset.theme = saved.theme;
      state.jobInfo = saved.job?.groups ? saved.job : null;
    }
    loaded = true;
  } catch {
    // Never overwrite saved work that could not be read.
    state.saveProblem = 'The saved work could not be read, so nothing is saved';
  }
  try {
    const signature = await loadSignature();
    if (signature) addSignature(signature, await loadSignature(true).catch(() => null));
    else dropMissingSignature();
  } catch (error) {
    dropMissingSignature();
    toast(error.message);
  }
  draw();
  connect({ state: onState, error: onError, closed: onClosed });
}

start();
