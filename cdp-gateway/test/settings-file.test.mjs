// settings-file.mjs: what is read from an unreadable settings file, and
// how a sound one is written to last (node --test).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { readSettings, unreadableSettings, writeSettings } from '../src/settings-file.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-file-'));
const file = path.join(dir, 'settings.json');
const notes = [];
const warn = (message) => notes.push(message);
const siblings = () => fs.readdirSync(dir).sort();

after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a missing file is the defaults, with nothing to say', () => {
  assert.deepEqual(readSettings(file, warn), {});
  assert.deepEqual(notes, []);
  assert.equal(unreadableSettings(), null);
});

test('a sound file is read, migrated as the schema says, with nothing to say', () => {
  fs.writeFileSync(file, JSON.stringify({ browser: { language: 'zh-CN' }, media: { audioOnStart: true } }));
  const saved = readSettings(file, warn);
  assert.equal(saved.browser.language, 'zh-CN');
  assert.equal(saved.media, undefined, 'a removed preference is dropped');
  assert.equal(unreadableSettings(), null);
  assert.deepEqual(notes, []);
  assert.deepEqual(siblings(), ['settings.json']);
});

for (const [name, text, why] of [
  ['truncated JSON', '{"browser": {"language": "zh-CN"', 'is not JSON ('],
  ['an empty file', '', 'is not JSON ('],
  ['an array', '[]', 'is not a JSON object;'],
  ['null', 'null', 'is not a JSON object;'],
  ['a number', '42', 'is not a JSON object;'],
  ['a string', '"x"', 'is not a JSON object;'],
]) {
  test(`an unreadable file (${name}) is kept as .corrupt-<timestamp>, and the defaults are in effect until a save`, () => {
    fs.writeFileSync(file, text);
    notes.length = 0;
    assert.deepEqual(readSettings(file, warn), {});
    const kept = siblings().find((name) => /^settings\.json\.corrupt-\d+$/.test(name));
    assert.ok(kept, siblings().join(', '));
    const where = path.join(dir, kept);
    assert.equal(fs.readFileSync(where, 'utf8'), text, 'kept exactly as it was');
    assert.equal(fs.existsSync(file), false, 'not parsed again on the next start');
    const problem = unreadableSettings();
    assert.match(problem, new RegExp(`^${file} ${why.replace('(', '\\(')}`), problem);
    assert.ok(problem.endsWith(`; moved to ${where}. The defaults are in effect until you save.`), problem);
    assert.equal(notes.length, 1);
    assert.match(notes[0], new RegExp(`^${file} .*; moved to ${where}; using the defaults$`), notes[0]);

    // the next start finds no file but the kept one, and says so
    notes.length = 0;
    assert.deepEqual(readSettings(file, warn), {});
    assert.equal(unreadableSettings(), `${file} was unreadable and is kept as ${where}. The defaults are in effect until you save.`);
    assert.deepEqual(notes, [`${file} is missing; its unreadable copy is ${where}; using the defaults`]);

    // a save writes a sound file: from then on nothing is wrong
    notes.length = 0;
    writeSettings(file, { browser: { language: 'en-US' } }, warn);
    assert.deepEqual(readSettings(file, warn), { browser: { language: 'en-US' } });
    assert.equal(unreadableSettings(), null);
    assert.deepEqual(notes, []);
    assert.equal(fs.readFileSync(where, 'utf8'), text, 'the unreadable copy stays for its owner');
    fs.rmSync(file);
    fs.rmSync(where);
  });
}

test('a file that cannot be opened at all is not touched', () => {
  notes.length = 0;
  const notAFile = path.join(dir, 'a-directory');
  fs.mkdirSync(notAFile);
  try {
    assert.deepEqual(readSettings(notAFile, warn), {});
    assert.equal(unreadableSettings(), null, 'not a problem of the content');
    assert.equal(notes.length, 1);
    assert.match(notes[0], /^.*a-directory: EISDIR/);
    assert.ok(fs.statSync(notAFile).isDirectory(), 'renamed nothing');
    assert.deepEqual(siblings(), ['a-directory']);
  } finally { fs.rmdirSync(notAFile); }
});

test('a file that cannot be moved aside is left in place, and said so', { skip: process.getuid?.() === 0 && 'root moves files in any directory' }, () => {
  const locked = path.join(dir, 'locked');
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'settings.json'), 'not json');
  fs.chmodSync(locked, 0o500);
  try {
    notes.length = 0;
    assert.deepEqual(readSettings(path.join(locked, 'settings.json'), warn), {});
    assert.equal(fs.readFileSync(path.join(locked, 'settings.json'), 'utf8'), 'not json');
    assert.match(unreadableSettings(), /is not JSON \(.*\); it could not be moved aside \(EACCES.*\); left in place\. The defaults are in effect until you save\.$/);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /left in place; using the defaults$/);
  } finally {
    fs.chmodSync(locked, 0o700);
    fs.rmSync(locked, { recursive: true, force: true });
  }
});

test('a save reaches the disk before it replaces the file: fsync the file, rename, fsync the directory', (t) => {
  fs.writeFileSync(file, '{"browser":{"language":"zh-CN"}}');
  const order = [];
  const real = { fsync: fs.fsyncSync, rename: fs.renameSync };
  t.mock.method(fs, 'fsyncSync', (fd) => {
    order.push(fs.fstatSync(fd).isDirectory() ? 'fsync directory' : 'fsync file');
    return real.fsync(fd);
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    order.push('rename');
    assert.ok(order.includes('fsync file'), 'the new content is on the disk before it replaces anything');
    return real.rename(from, to);
  });
  notes.length = 0;
  writeSettings(file, { contexts: { maxRunning: 2 } }, warn);
  assert.deepEqual(order, ['fsync file', 'rename', 'fsync directory']);
  assert.equal(fs.readFileSync(file, 'utf8'), '{\n  "contexts": {\n    "maxRunning": 2\n  }\n}\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'private, as before');
  assert.deepEqual(siblings(), ['settings.json'], 'no temporary left behind');
  assert.deepEqual(notes, []);
});

test('a write that fails keeps the old file and leaves nothing behind; a directory that will not flush is reported, not fatal', (t) => {
  fs.writeFileSync(file, '{"browser":{"language":"zh-CN"}}');
  const realWrite = fs.writeFileSync;
  const full = t.mock.method(fs, 'writeFileSync', (fd, data, ...rest) => {
    if (typeof fd === 'number') {
      const err = new Error('ENOSPC: no space left on device, write');
      err.code = 'ENOSPC';
      throw err;
    }
    return realWrite(fd, data, ...rest);
  });
  notes.length = 0;
  assert.throws(() => writeSettings(file, {}, warn), /ENOSPC/);
  full.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), '{"browser":{"language":"zh-CN"}}', 'the old file, untouched');
  assert.deepEqual(siblings(), ['settings.json'], 'the temporary file went with the attempt');
  assert.deepEqual(notes, []);

  const realFsync = fs.fsyncSync;
  const flush = t.mock.method(fs, 'fsyncSync', (fd) => {
    if (fs.fstatSync(fd).isDirectory()) {
      const err = new Error('EINVAL: invalid argument, fsync');
      err.code = 'EINVAL';
      throw err;
    }
    return realFsync(fd);
  });
  writeSettings(file, { browser: { language: 'en-GB' } }, warn);
  flush.mock.restore();
  assert.deepEqual(readSettings(file, warn), { browser: { language: 'en-GB' } }, 'the file is in place all the same');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /its directory could not be flushed to the disk \(EINVAL: invalid argument, fsync\)$/);
});
