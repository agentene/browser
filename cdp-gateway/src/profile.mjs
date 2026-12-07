// Cloning the main browser's profile for a context's chromium.

import { constants as fsConstants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CONTEXTS_DIR, MAIN_PROFILE } from './config.mjs';

// Profile entries not worth cloning: per-run lock/port files, caches (pure
// performance state, rebuilt on demand) and the main browser's open tabs —
// Sessions/ and Sessions_Encrypted/ (chromium 15x), or the older
// Current/Last Session|Tabs files. Clones start with "continue where you
// left off" (see adjustPrefs), so any session left in would reopen the
// main browser's tabs inside the context — asynchronously, so depending on
// timing Playwright files them under the main browser's context (it only
// registers a new context after its setup round-trips) and no tab list
// shows them.
const SKIP_NAMES = new Set([
  'DevToolsActivePort', 'Cache', 'Code Cache', 'GPUCache', 'GrShaderCache',
  'ShaderCache', 'GraphiteDawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
  'Crashpad', 'component_crx_cache', 'extensions_crx_cache',
  'Current Session', 'Current Tabs', 'Last Session', 'Last Tabs',
]);
// '.org.chromium.Chromium.' is chromium's atomic-write temp file (written,
// then renamed over the real one).
const SKIP_PREFIXES = ['Singleton', 'BrowserMetrics', 'Sessions', '.org.chromium.'];

// Whether a profile entry (file or directory) goes into the clone.
// Skip SQLite `-shm` shared-memory index files: copying a live `-shm` next
// to a `-wal` from a slightly different instant can corrupt the clone, while
// omitting `-shm` lets SQLite rebuild it cleanly from `-wal`.
export function cloned(source) {
  const base = path.basename(source);
  if (SKIP_NAMES.has(base)) return false;
  if (base.endsWith('-shm')) return false;
  return !SKIP_PREFIXES.some((p) => base.startsWith(p));
}

const CLONE_CONCURRENCY = 24;

// The main browser keeps writing while it is copied (most right after a CDP
// client restarted it), so an entry listed may be gone (renamed, deleted) by
// the time it is copied: it is left out, as if listed a moment later —
// fs.cp would fail the whole clone on it (ENOENT). Bounded concurrency avoids
// EMFILE on large profiles, and draining in-flight ops before rejecting
// prevents sibling copies from racing with destroy()'s fs.rm().
export async function cloneProfile(src, dst) {
  let firstError = null;
  const tasks = [];
  let active = 0;
  const waiters = [];
  const acquire = () => (active < CLONE_CONCURRENCY
    ? (active++, Promise.resolve())
    : new Promise((resolve) => waiters.push(resolve)));
  const release = () => {
    if (waiters.length) waiters.shift()();
    else active--;
  };
  async function walk(fromDir, toDir) {
    if (firstError) return;
    await fs.mkdir(toDir, { recursive: true });
    let entries;
    await acquire();
    try {
      if (firstError) return;
      entries = await fs.readdir(fromDir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      firstError ??= err;
      return;
    } finally {
      release();
    }
    const subdirs = [];
    for (const entry of entries) {
      if (firstError) break;
      const from = path.join(fromDir, entry.name);
      const to = path.join(toDir, entry.name);
      if (!cloned(from)) continue;
      if (entry.isDirectory()) {
        subdirs.push(walk(from, to));
      } else if (entry.isSymbolicLink() || entry.isFile()) {
        tasks.push((async () => {
          await acquire();
          try {
            if (firstError) return;
            if (entry.isSymbolicLink()) await fs.symlink(await fs.readlink(from), to);
            else await fs.copyFile(from, to, fsConstants.COPYFILE_FICLONE);
          } catch (err) {
            if (err.code !== 'ENOENT') firstError ??= err;
          } finally {
            release();
          }
        })());
      }
    }
    await Promise.allSettled(subdirs);
  }
  await walk(src, dst);
  await Promise.allSettled(tasks);
  if (firstError) throw firstError;
}

// Whether cloneProfile gets reflinks: FICLONE needs source and destination
// on one mount of a reflink-capable filesystem (XFS, btrfs), which is what
// the /browser mount (profile + CONTEXTS_DIR side by side) is for. Probed
// once on the seeded Preferences file, for the log only.
export async function probeReflink() {
  const probe = path.join(CONTEXTS_DIR, '.reflink-probe');
  try {
    await fs.copyFile(path.join(MAIN_PROFILE, 'Default', 'Preferences'), probe,
      fsConstants.COPYFILE_FICLONE_FORCE);
    return 'reflink (copy-on-write)';
  } catch (err) {
    return `full copy (no reflink: ${err.code || err.message}; needs ${CONTEXTS_DIR} and ${MAIN_PROFILE} on one XFS/btrfs mount)`;
  } finally {
    await fs.rm(probe, { force: true });
  }
}

// Adjust the clone's Preferences: the main browser is running, so they say
// it did not exit cleanly (a clone would greet the user with a "restore
// pages?" bubble), and the context gets its frame color (the theme's
// user_color2 as a signed ARGB int; the older user_color key is ignored).
// A clean exit plus any startup setting but "continue where you left off"
// makes chromium drop the session cookies (no expiry — most logins, e.g.
// taobao's cookie2/unb) while loading the cookie store, overlay included; so
// startup is switched to 1. The clone has no Sessions dir, so there are no
// tabs to restore.
export function adjustPrefs(prefs, color) {
  prefs.profile = { ...prefs.profile, exit_type: 'Normal', exited_cleanly: true };
  prefs.session = { ...prefs.session, restore_on_startup: 1 };
  const browser = prefs.browser || {};
  browser.theme = { ...browser.theme, user_color2: (0xff000000 | parseInt(color.slice(1), 16)) | 0, color_variant2: 3 };
  prefs.browser = browser;
  return prefs;
}

export async function preparePrefs(profile, color) {
  const prefsPath = path.join(profile, 'Default', 'Preferences');
  let prefs = {};
  try {
    prefs = JSON.parse(await fs.readFile(prefsPath, 'utf8'));
  } catch { /* fresh profile without Preferences */ }
  await fs.mkdir(path.dirname(prefsPath), { recursive: true });
  await fs.writeFile(prefsPath, JSON.stringify(adjustPrefs(prefs, color)));
}

// Only call before starting a process on this profile. In particular, changing
// the global language must never rewrite a running main browser's Preferences.
// A new clone or a sleeping browser can still carry the previous language.
export async function prepareLanguage(profile, language) {
  const prefsPath = path.join(profile, 'Default', 'Preferences');
  let prefs = {};
  try {
    prefs = JSON.parse(await fs.readFile(prefsPath, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
  }
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) prefs = {};
  const languages = [...new Set([language, language.split('-')[0]])].join(',');
  prefs.intl = { ...prefs.intl, accept_languages: languages, selected_languages: languages };
  await fs.mkdir(path.dirname(prefsPath), { recursive: true });
  // Use Chromium's temporary-file prefix so a concurrent clone skips it.
  const tmp = path.join(path.dirname(prefsPath), `.org.chromium.Chromium.language-${randomUUID()}`);
  try {
    await fs.writeFile(tmp, JSON.stringify(prefs), { mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, prefsPath);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
