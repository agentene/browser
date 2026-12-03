// Small helpers without gateway state.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function log(...args) {
  console.log(new Date().toISOString(), '[cdp-gateway]', ...args);
}

// A page that reads slower than the gateway sends (a stalled tab, a bad
// link) would grow the gateway's send buffer without bound; skipping ops would
// leave it with a wrong picture, so it is dropped instead — the console pages
// and the overlay reconnect and start over from a snapshot.
export const MAX_BUFFERED = 8 * 1024 * 1024;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// How long a helper may take before it is killed (run / output). A hung
// wlrctl or Python helper would otherwise hold up the console's tick chain
// — and with it every setting — for good.
export const HELPER_TIMEOUT_MS = 5000;

// Run a helper to completion; resolves with its exit code (an Error when it
// could not be started at all, or did not exit within `timeout` ms and was
// killed for it, so callers only test for 0).
export function run(cmd, args, { timeout = HELPER_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'ignore' });
    const timer = setTimeout(() => {
      log(`${cmd}: no exit after ${timeout}ms: killed`);
      child.kill('SIGKILL');
      resolve(new Error(`${cmd}: timed out after ${timeout}ms`));
    }, timeout);
    child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
    child.on('error', (err) => { clearTimeout(timer); resolve(err); });
  });
}

// Run a helper to completion; resolves with its stdout ('' when it failed,
// could not be started, or did not exit within `timeout` ms; killed then).
export function output(cmd, args, { timeout = HELPER_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.setEncoding('utf8');
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    const timer = setTimeout(() => {
      log(`${cmd}: no exit after ${timeout}ms: killed`);
      child.kill('SIGKILL');
      resolve('');
    }, timeout);
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? out : ''); });
    child.on('error', () => { clearTimeout(timer); resolve(''); });
  });
}

// Signal a process group, ignoring one that is already gone.
export function killGroup(pid, signal) {
  try { process.kill(-pid, signal); } catch { /* already gone */ }
}

// Connected streams on a unix socket: the connections its server accepted
// are listed under its path too, in state 03 (connected); the listening
// socket itself is 01. nginx keeps no idle upstream connections, so outside
// a request only a viewer's stream WebSocket is open.
export function connectionsTo(socketPath, table = '/proc/net/unix') {
  let text = '';
  try {
    text = readFileSync(table, 'utf8');
  } catch {
    return 0;
  }
  let n = 0;
  for (const line of text.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields[5] === '03' && fields[7] === socketPath) n++;
  }
  return n;
}
