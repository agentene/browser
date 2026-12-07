// The console's persisted settings as a file (settings.mjs), read the same
// way by the entrypoint's read-only startup adapter (settings-startup.mjs).

import fs from 'node:fs';
import path from 'node:path';
import { isObject, migrateSettings } from './settings-schema.mjs';

// What the last read found wrong with the file, as the console shows it
// (settings.mjs puts it in its view's errors): null when all is well.
let unreadable = null;

export function unreadableSettings() {
  return unreadable;
}

export function readSettings(file, warn = () => {}) {
  unreadable = null;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') warn(`${file}: ${err.message}; using the defaults`);
    else keptEarlier(file, warn);
    return {};
  }
  let saved;
  let why = 'is not a JSON object';
  try {
    saved = JSON.parse(text);
  } catch (err) {
    why = `is not JSON (${err.message})`;
  }
  if (isObject(saved)) return migrateSettings(saved);
  // A file that is there but is no settings is kept for its owner and never
  // parsed again: renamed in place, so that the next save does not write
  // over the only copy of what was there. (A file that merely cannot be
  // opened — permissions, a directory — is not touched.)
  let backup = null;
  try {
    backup = `${file}.corrupt-${Date.now()}`;
    fs.renameSync(file, backup);
  } catch (err) {
    backup = null; // its directory is not writable: it stays where it is
    why += `; it could not be moved aside (${err.message})`;
  }
  const where = backup ? `moved to ${backup}` : 'left in place';
  unreadable = `${file} ${why}; ${where}. The defaults are in effect until you save.`;
  warn(`${file} ${why}; ${where}; using the defaults`);
  return {};
}

// No file, but an unreadable one kept beside where it was: the settings
// were lost before this process read them (the entrypoint's adapter runs
// first). The defaults are in effect, and the console says so.
function keptEarlier(file, warn) {
  let names;
  try {
    names = fs.readdirSync(path.dirname(file));
  } catch {
    return; // nothing was ever saved there
  }
  const kept = names.filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`)).sort().at(-1);
  if (!kept) return;
  const where = path.join(path.dirname(file), kept);
  unreadable = `${file} was unreadable and is kept as ${where}. The defaults are in effect until you save.`;
  warn(`${file} is missing; its unreadable copy is ${where}; using the defaults`);
}

// Written to last: the new content goes to a temporary file, which is
// flushed to the disk before it replaces the settings file by rename, and
// the rename is flushed too. A crash or a power loss in between leaves the
// old file or the new one, never a half-written one.
export function writeSettings(file, saved, warn = () => {}) {
  const tmp = `${file}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(saved, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* nothing left to close */ }
    }
    try { fs.unlinkSync(tmp); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  // The rename itself has to reach the disk too, or a crash could bring the
  // old file back. The new file is in place by now: a filesystem that will
  // not flush its directory is reported, not held against the save.
  let dir;
  try {
    dir = fs.openSync(path.dirname(file), 'r');
    fs.fsyncSync(dir);
  } catch (err) {
    warn(`${file}: its directory could not be flushed to the disk (${err.message})`);
  } finally {
    if (dir !== undefined) fs.closeSync(dir);
  }
}
