// The connection to the Plotterey server: live plotter state, commands, plans and saved work.

/** The latest state from the server. `online` is whether the server itself can be reached. */
export const server = {
  online: false,
  connected: false,
  simulated: false,
  homed: false,
  home: null, // a new name each time Home is set
  position: null,
  height: null,
  busy: false,
  park: [0, 0],
  problem: null,
  job: null,
};

const listeners = { state: () => {}, error: () => {}, closed: () => {} };
const asked = new Map(); // answers still to come, by request number
let socket = null;
let lastRequest = 0;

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
    Object.assign(server, { online: false, connected: false, homed: false, home: null, busy: false, position: null });
    for (const waiting of asked.values()) waiting.reject(Error('Plotterey is not running'));
    asked.clear();
    if (was) listeners.closed();
    setTimeout(open, 1500);
  });
}

function receive(message) {
  const { type, re, ...rest } = message;
  if (type === 'state') {
    Object.assign(server, rest, { online: true });
    listeners.state(server);
    return;
  }
  const waiting = asked.get(re);
  if (waiting) {
    asked.delete(re);
    if (type === 'plan') waiting.resolve(rest);
    else waiting.reject(Error(rest.text));
  } else if (type === 'error') {
    listeners.error(rest.text);
  }
}

export function send(command, details = {}) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify({ do: command, ...details }));
  return true;
}

/** Send a request and wait for its answer: a plan, or an error that is thrown. */
function ask(command, details = {}) {
  return new Promise((resolve, reject) => {
    const re = ++lastRequest;
    if (!send(command, { ...details, re })) return reject(Error('Plotterey is not running'));
    asked.set(re, { resolve, reject });
  });
}

/** Ask the server to order and time pen passes (machine mm). */
export const requestPlan = passes => ask('plan', { passes });

/** The plan of the server's latest plot, as it is now. */
export const requestJobPlan = () => ask('job_plan');

// Saved work

let version = null; // the saved work this page has seen; a save only replaces that

/** Another tab saved in the meantime. */
export class Conflict extends Error {}

/** The saved work. With `adopt`, later saves build on this version. */
export async function loadProject({ adopt = false } = {}) {
  const reply = await fetch('/api/project', { cache: 'no-store' });
  if (!reply.ok) throw Error('Could not load the saved work');
  if (adopt) version = reply.headers.get('etag');
  return reply.json();
}

export async function saveProject(project, { leaving = false } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (version) headers['if-match'] = version;
  const reply = await fetch('/api/project', { method: 'PUT', headers, body: JSON.stringify(project), keepalive: leaving });
  if (reply.status === 409) throw new Conflict('Changed in another tab');
  if (!reply.ok) throw Error(`Not saved (${reply.status})`);
  version = reply.headers.get('etag') || version;
}

/** Keep a photo on this computer. Returns its name. */
export async function uploadPhoto(blob) {
  const reply = await fetch('/api/photo', { method: 'POST', body: blob });
  if (!reply.ok) throw Error('The photo could not be saved');
  return (await reply.json()).sha;
}

/** The owner's signature, or the one with a border; null when there is none. */
export async function loadSignature(border = false) {
  const reply = await fetch(border ? '/api/signature/border' : '/api/signature', { cache: 'no-store' });
  if (reply.status === 404) return null;
  if (!reply.ok) throw Error('The signature could not be loaded');
  return reply.text();
}
