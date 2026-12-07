// Tab snapshots are independent of physical CDP target ids. A temporary
// sessionStorage marker distinguishes even otherwise identical tabs; only
// a verified match can inherit an existing logical Page.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { TabListing, pageInfos } from './targets.mjs';
import { log, sleep } from './util.mjs';

// Match the browser startup budget: discovering a target does not mean its
// restored document (and sessionStorage namespace) is ready to be read.
const RESTORE_TIMEOUT_MS = 15_000;

function remainingMs(deadline, cap) {
  if (!Number.isFinite(deadline)) return cap;
  return Math.max(1, Math.min(cap, deadline - Date.now()));
}

async function evaluate(pipe, targetId, expression, deadline = Infinity) {
  const { sessionId } = await pipe.call('Target.attachToTarget', { targetId, flatten: true }, { timeout: remainingMs(deadline, 15_000) });
  try {
    const r = await pipe.call('Runtime.evaluate', { expression, returnByValue: true }, { sessionId, timeout: remainingMs(deadline, 2000) });
    if (r.exceptionDetails) return null;
    return r.result?.value;
  } finally { await pipe.call('Target.detachFromTarget', { sessionId }).catch(() => {}); }
}

// deadline: the instant by which the tabs must all be read (makeRoom's
// capacity wait); nothing checks it otherwise.
export async function captureTabs(context, deadline = Infinity) {
  const { pipe, session } = context;
  const observer = new TabListing(pipe);
  const listing = await observer.read().finally(() => observer.close());
  const key = `__agentene_restore_${randomUUID()}`;
  const tabs = [];
  for (const tab of listing.tabs) {
    // A snapshot is all tabs or none: one that runs out of time is abandoned
    // here (the context stays running; the markers are never looked at again).
    if (Date.now() > deadline) throw new Error(`snapshot timed out (${tabs.length}/${listing.tabs.length} tabs read)`);
    const id = context.logicalTarget(tab.id);
    const window = await pipe.call('Browser.getWindowForTarget', { targetId: tab.id }, { timeout: remainingMs(deadline, 15_000) }).catch(() => null);
    const marked = await evaluate(pipe, tab.id, `(() => { try { sessionStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(id)}); return true; } catch { return false; } })()`, deadline).catch(() => false);
    tabs.push({ ...tab, id, window: window?.windowId ?? null, marked: marked === true });
  }
  const order = session ? [...session.targets.keys()] : [];
  tabs.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const selected = tabs.some((t) => t.id === context.selected) ? context.selected : null;
  return { key, tabs, current: listing.current ? context.logicalTarget(listing.current) : selected };
}

export function nativeRestore(context) {
  return context.snapshot?.tabs.length > 0 && context.snapshot.tabs.every((t) => t.marked)
    && !context.session?.controlledRestore;
}

// --no-startup-window alone is insufficient: the first createTarget can
// trigger deferred session restore. Quarantine session files for the URL
// path, while leaving restore_on_startup=1 (which retains session cookies).
export async function parkSessionFiles(context) {
  const directory = path.join(context.profile, 'Default');
  const backup = path.join(context.dir, 'saved-session');
  await fs.rm(backup, { recursive: true, force: true });
  await fs.mkdir(backup, { recursive: true });
  // Record the backup before moving files so a mid-loop rename failure still
  // lets finishSessionFiles(context, false) move already-parked files back.
  context.sessionBackup = backup;
  for (const name of await fs.readdir(directory)) {
    if (!name.startsWith('Sessions') && !/^(Current|Last) (Session|Tabs)$/.test(name)) continue;
    await fs.rename(path.join(directory, name), path.join(backup, name));
  }
}

export async function finishSessionFiles(context, success) {
  if (!context.sessionBackup) return;
  const backup = context.sessionBackup;
  if (!success) {
    for (const name of await fs.readdir(backup)) {
      const dest = path.join(context.profile, 'Default', name);
      await fs.rm(dest, { recursive: true, force: true });
      await fs.rename(path.join(backup, name), dest);
    }
  }
  await fs.rm(backup, { recursive: true, force: true });
  context.sessionBackup = null;
}

async function attachRestoredTabs(pipe, sessions) {
  // WebContentsDevToolsAgentHost::AttachSession loads a deferred tab without
  // selecting it, and leaves live renderers / pending navigations alone. A
  // page-target session does not load these background session-restore tabs.
  const { targetInfos } = await pipe.call('Target.getTargets', { filter: [{ type: 'tab' }] });
  for (const { targetId } of targetInfos) {
    if (sessions.has(targetId)) continue;
    try {
      const { sessionId } = await pipe.call('Target.attachToTarget', { targetId, flatten: true });
      sessions.set(targetId, sessionId);
    } catch { /* A startup target may disappear; retry discovery on the next pass. */ }
  }
}

export async function restoreTabs(context, native) {
  const { pipe, snapshot } = context;
  const found = new Map();
  if (native) {
    // launch() already requested native session restoration. Match only the
    // saved pages; there is no extra page to create and close during wake.
    const tabSessions = new Map();
    const deadline = Date.now() + RESTORE_TIMEOUT_MS;
    try {
      while (Date.now() < deadline && !context.destroyed) {
        await attachRestoredTabs(pipe, tabSessions);
        if (context.destroyed) break;
        for (const info of await pageInfos(pipe)) {
          if (context.destroyed) break;
          if ([...found.values()].includes(info.targetId)) continue;
          // Chrome restores the selected tab in every window. Probe without
          // activating: cycling candidates changes those selections and fires
          // focus/visibility events in pages. A slow document can be retried.
          const id = await evaluate(pipe, info.targetId, `(() => { try { return sessionStorage.getItem(${JSON.stringify(snapshot.key)}); } catch { return null; } })()`).catch(() => null);
          if (snapshot.tabs.some((t) => t.id === id) && !found.has(id)) found.set(id, info.targetId);
        }
        if (found.size === snapshot.tabs.length) break;
        await sleep(100);
      }
    } finally {
      await Promise.allSettled([...tabSessions.values()].map((sessionId) => pipe.call('Target.detachFromTarget', { sessionId })));
    }
  }
  if (native && found.size !== snapshot.tabs.length) throw new Error(`native tab identity could not be verified (${found.size}/${snapshot.tabs.length} tabs matched within ${RESTORE_TIMEOUT_MS / 1000}s)`);
  let pages;
  if (native && found.size === snapshot.tabs.length) {
    pages = snapshot.tabs.map((t) => ({ ...t, physical: found.get(t.id), navigate: false }));
  } else {
    // Create replacement targets before discarding any startup pages, and assign their logical slots before attaching the client.
    const old = await pageInfos(pipe);
    pages = [];
    const groups = Map.groupBy(snapshot.tabs, (t) => t.window);
    for (const tabs of groups.values()) {
      for (const [index, tab] of tabs.entries()) {
        const { targetId } = await pipe.call('Target.createTarget', { url: 'about:blank', newWindow: index === 0 });
        await pipe.call('Target.activateTarget', { targetId });
        pages.push({ ...tab, physical: targetId, navigate: true });
      }
    }
    for (const t of old) await pipe.call('Target.closeTarget', { targetId: t.targetId });
    if (native) context.restoreWarning = 'native tab identity could not be verified; restored URLs instead';
  }
  // Remove only our marker, never clear the application's sessionStorage. A
  // page that cannot be reached for that (closed, busy) is no reason to fail
  // the restore: the marker is read only under this snapshot's key.
  for (const p of pages.filter((p) => !p.navigate)) {
    await evaluate(pipe, p.physical, `sessionStorage.removeItem(${JSON.stringify(snapshot.key)})`)
      .catch((err) => log(`${context.name ?? 'context'}: tab ${p.id}: restore marker not removed: ${err.message}`));
  }
  return pages;
}
