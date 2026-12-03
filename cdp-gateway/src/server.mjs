// One browser manager with dedicated Unix listeners for each public service.

import fs from 'node:fs/promises';
import http from 'node:http';
import {
  BROWSER_ENABLED, CDP_SOCKET_PATH, CHROME_BIN, CONSOLE_SOCKET_PATH, CONTEXTS_DIR, CONTEXTS_OVERFLOW, HIBERNATED_MAX, MAIN_FLAGS_FILE, MAX_CONTEXTS,
  DESKTOP_WS_SOCKET, VIEWER_SOCKET, WEB_SESSION_SOCKET, readFlags,
} from './config.mjs';
import { contexts } from './contexts.mjs';
import { createDesktopStreamServer } from './desktop-stream.mjs';
import { handleCdpHttp, handleConsoleHttp } from './http.mjs';
import { listenAll } from './listeners.mjs';
import { mainBrowser } from './main-browser.mjs';
import { probeReflink } from './profile.mjs';
import { handleCdpUpgrade, handleConsoleUpgrade } from './upgrade.mjs';
import { createShutdown } from './shutdown.mjs';
import { closeSettings } from './settings.mjs';
import { log, sleep } from './util.mjs';

// How long an orderly shutdown after an uncaught exception may take before
// the process is made to exit regardless (the browsers' own stop budgets
// add up to about 16 s).
const CRASH_EXIT_MS = 30_000;

export async function startGateway() {
  if (BROWSER_ENABLED && !CHROME_BIN) throw new Error('CHROME_BIN is not set');
  if (BROWSER_ENABLED) {
    // fail fast when the entrypoint did not write the flag files
    readFlags();
    readFlags(MAIN_FLAGS_FILE);
    await fs.mkdir(CONTEXTS_DIR, { recursive: true });
    log(`profile clones: ${await probeReflink()}`);
  }

  const sockets = new Set();
  let restartPending = false;
  const restart = () => {
    if (restartPending) return;
    restartPending = true;
    // Let nginx relay the completed 202 before closing its upstream socket.
    setTimeout(() => shutdown('console restart'), 100);
  };
  const consoleServer = http.createServer((req, res) => { handleConsoleHttp(req, res, restart); });
  consoleServer.on('upgrade', handleConsoleUpgrade);
  const listeners = [{ server: consoleServer, path: CONSOLE_SOCKET_PATH }];
  if (DESKTOP_WS_SOCKET) {
    listeners.push({ server: createDesktopStreamServer(VIEWER_SOCKET, WEB_SESSION_SOCKET), path: DESKTOP_WS_SOCKET });
  }
  if (BROWSER_ENABLED) {
    const cdpServer = http.createServer(handleCdpHttp);
    cdpServer.on('upgrade', handleCdpUpgrade);
    listeners.push({ server: cdpServer, path: CDP_SOCKET_PATH });
  }
  const servers = listeners.map(({ server }) => server);
  for (const server of servers) {
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
  }
  const shutdown = createShutdown({ servers, sockets, contexts, mainBrowser });
  await listenAll(listeners, sockets);
  for (const { server, path } of listeners) {
    server.on('error', (err) => log(`listener ${path}: ${err.message}`));
  }
  log(`listening on ${listeners.map(({ path }) => path).join(', ')} (main browser on demand, max ${MAX_CONTEXTS} running contexts, overflow=${CONTEXTS_OVERFLOW}, max ${HIBERNATED_MAX} sleepers, data in ${CONTEXTS_DIR}; the browsers speak CDP on their pipes only)`);

  const stop = (signal) => {
    contexts.close();
    Promise.race([closeSettings().catch(() => {}), sleep(1000)]).then(() => shutdown(signal));
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  // After an uncaught exception the process is in an unknown state: the
  // browsers are closed the orderly way, then it exits non-zero whatever the
  // cleanup achieved. Swallowed, it would keep running broken; exited
  // non-zero, PID 1 takes the container down and restart: always brings it
  // back. The watchdog makes the exit certain even if the shutdown hangs.
  const crash = (reason) => {
    process.exitCode = 1;
    contexts.close();
    closeSettings().catch(() => {});
    const watchdog = setTimeout(() => {
      log(`${reason}: the orderly shutdown did not finish within ${CRASH_EXIT_MS / 1000}s; exiting`);
      process.exit(1);
    }, CRASH_EXIT_MS);
    shutdown(reason, { crash: true }).then(
      () => clearTimeout(watchdog),
      (err) => {
        log(`${reason}: the orderly shutdown failed: ${err?.message ?? err}; exiting`);
        process.exit(1);
      },
    );
  };

  // Registered once startup succeeded: until then a rejection is a startup
  // failure, and the process exits on it at once.
  // A rejected promise nobody awaited is a bug to find in the log. Node's
  // default would exit on it — PID 1 with it, and every browser SIGKILLed
  // by the container's restart — for what need not cost more than a line.
  process.on('unhandledRejection', (err) => log(`unhandled rejection: ${err?.stack ?? err}`));
  process.on('uncaughtException', (err) => {
    log(`uncaught exception: ${err?.stack ?? err}`);
    crash('uncaught exception');
  });
}
