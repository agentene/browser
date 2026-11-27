// Shared harness for the smoke-test scripts in .github/tests/*.mjs. Like them
// it is test-only, never shipped in the image: the verify job mounts this
// directory read-only at /tests and runs the scripts on the container's own
// Node (`node /tests/<script>.mjs`), so they import it as './lib/lib.mjs'.
import { createRequire } from 'node:module';

import { consoleSnapshot } from './cdp.mjs';

// listing(<timeout ms>)
//   The console's live state snapshot. Its `browsers` array is what both
//   consoles list: one card per browser, contexts have `main` false.
//   Needs CONSOLE_ENDPOINT (the console's public origin inside the container).
export function listing(timeout = 10000) {
  if (!process.env.CONSOLE_ENDPOINT) throw new Error('CONSOLE_ENDPOINT is required');
  return consoleSnapshot(process.env.CONSOLE_ENDPOINT, timeout);
}

// endpoints()
//   The public nginx origin inside the container plus the configured path
//   prefixes: the revocation scripts talk to the desktop and the auth API.
//   The origin is spelled the way browsers spell it (`new URL(...).origin`:
//   no ":80" for the default port) — what page.url() and Origin headers hold,
//   so that comparisons against either match. The servers normalise anyway
//   (`new URL(origin).host` against the Host header).
export function endpoints() {
  const origin = new URL('http://127.0.0.1:' + (process.env.HTTP_PORT || 80)).origin;
  const consolePath = process.env.CONSOLE_SUBPATH ?? '/console';
  const desktopPath = process.env.BROWSER_SUBPATH ?? '/browser';
  return {
    origin,
    consolePath,
    desktopPath,
    desktop: origin + desktopPath + '/',
    auth: origin + consolePath + '/__auth/api/',
  };
}

// playwright()
//   The Playwright library of the test-only CLI the verify job installed
//   (PLAYWRIGHT_CLI_JS is its playwright-cli.js inside the container). The
//   CLI is not shipped in the image either: CI mounts it for the smoke tests.
export function playwright() {
  if (!process.env.PLAYWRIGHT_CLI_JS) throw new Error('PLAYWRIGHT_CLI_JS is required (the verify job mounts the test-only Playwright CLI)');
  return createRequire(process.env.PLAYWRIGHT_CLI_JS)('playwright');
}
