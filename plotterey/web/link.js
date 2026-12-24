// The connection to the Plotterey server: live plotter state, commands, plans and saved work.

/** The latest state from the server. `online` is whether the server itself can be reached. */
export const server = {
  online: false,
  connected: false,
  simulated: false,
  homed: false,
  position: null,
  height: null,
  busy: false,
  park: [0, 0],
  problem: null,
  job: null,
};

const listeners = { state: () => {}, error: () => {}, closed: () => {} };
let socket = null;
let plans = []; // waiting for a plan, oldest first: { passes, resolve, reject }
let planning = null;

/** on: { state(server), error(text), closed() } */
export function connect(on) {
  Object.assign(listeners, on);
  open();
}

function open() {
  socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  socket.addEventListener('message', event => receive(JSON.parse(event.data)));
  socket.addEventListener('close', () => {
    const was = server.online;
    Object.assign(server, { online: false, connected: false, homed: false, busy: false, position: null });
    if (planning) planning.reject(Error('Plotterey is not running'));
    planning = null;
    for (const waiting of plans) waiting.reject(Error('Plotterey is not running'));
    plans = [];
    if (was) listeners.closed();
    setTimeout(open, 1500);
  });
}

function receive(message) {
  if (message.type === 'state') {
    const { type, ...rest } = message;
    Object.assign(server, rest, { online: true });
    listeners.state(server);
  } else if (message.type === 'plan') {
    const { type, ...plan } = message;
    finishPlan(waiting => waiting.resolve(plan));
  } else if (message.type === 'error') {
    // The server does not say which request failed; a plan waiting for an answer is the likely one.
    if (planning) finishPlan(waiting => waiting.reject(Error(message.text)));
    else listeners.error(message.text);
  }
}

export function send(command, details = {}) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify({ do: command, ...details }));
  return true;
}

/** Ask the server to order and time pen passes (machine mm). One request at a time. */
export function requestPlan(passes) {
  return new Promise((resolve, reject) => {
    plans.push({ passes, resolve, reject });
    nextPlan();
  });
}

function nextPlan() {
  if (planning || !plans.length) return;
  planning = plans.shift();
  if (!send('plan', { passes: planning.passes })) {
    const failed = planning;
    planning = null;
    failed.reject(Error('Plotterey is not running'));
    nextPlan();
  }
}

function finishPlan(settle) {
  const done = planning;
  planning = null;
  if (done) settle(done);
  nextPlan();
}

// Saved work

export async function loadProject() {
  const reply = await fetch('/api/project', { cache: 'no-store' });
  if (!reply.ok) throw Error('Could not load the saved work');
  return reply.json();
}

export async function saveProject(project, { leaving = false } = {}) {
  const reply = await fetch('/api/project', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(project),
    keepalive: leaving,
  });
  if (!reply.ok) throw Error(`Not saved (${reply.status})`);
}

/** Keep a photo on this computer. Returns its name. */
export async function uploadPhoto(blob) {
  const reply = await fetch('/api/photo', { method: 'POST', body: blob });
  if (!reply.ok) throw Error('The photo could not be saved');
  return (await reply.json()).sha;
}

/** The owner's signature, or null when there is none. */
export async function loadSignature() {
  const reply = await fetch('/api/signature', { cache: 'no-store' });
  if (reply.status === 404) return null;
  if (!reply.ok) throw Error('The signature could not be loaded');
  return reply.text();
}
