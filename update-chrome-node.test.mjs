// update-chrome-node.mjs (node --test): what the command line accepts, and
// that the pins of the four files it keeps in sync are found and replaced —
// nothing else in them touched.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { parseArgs, pickNodeMajor, repin, rewrites } from "./update-chrome-node.mjs";

test("command line: no arguments is the latest Stable; one version is that version", () => {
  assert.deepEqual(parseArgs([]), { check: false, chrome: null, nodeMajor: null });
  assert.deepEqual(parseArgs(["158.0.8127.88"]), { check: false, chrome: "158.0.8127.88", nodeMajor: null });
  assert.deepEqual(parseArgs(["--check"]), { check: true, chrome: null, nodeMajor: null });
  assert.deepEqual(parseArgs(["--check", "158.0.8127.88", "--node", "24"]), { check: true, chrome: "158.0.8127.88", nodeMajor: 24 });
  assert.deepEqual(parseArgs(["--node=24"]), { check: false, chrome: null, nodeMajor: 24 });
});

test("command line: what does not parse is an error, never the latest Stable in disguise", () => {
  // --node without a value used to swallow the version after it, or be ignored
  assert.throws(() => parseArgs(["--node"]), /--node needs a major version/);
  assert.throws(() => parseArgs(["158.0.8127.88", "--node"]), /--node needs a major version/);
  assert.throws(() => parseArgs(["--node", "21"]), /need Node >= 22/);
  assert.throws(() => parseArgs(["--node", "soon"]), /--node needs a major version/);
  assert.throws(() => parseArgs(["--node", "24", "--node", "26"]), /more than once/);
  assert.throws(() => parseArgs(["158.0.8127"]), /is not a Chrome for Testing version/);
  assert.throws(() => parseArgs(["stable"]), /is not a Chrome for Testing version/);
  assert.throws(() => parseArgs(["158.0.8127.88", "157.0.8103.78"]), /at most one Chrome for Testing version/);
  assert.throws(() => parseArgs(["--force"]), /unknown option --force/);
});

test("every file's pins are found and replaced, line for line, and only they", () => {
  for (const { file, subs } of rewrites("1.2.3.4", 99)) {
    const text = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    const next = repin(text, subs);
    const before = text.split("\n");
    const changed = next.split("\n").filter((line, i) => line !== before[i]);
    assert.equal(changed.length, 2, `${file}: the Chrome pin and the Node pin`);
    assert.ok(changed.every((line) => /\b1\.2\.3\.4\b/.test(line) || /\b99\b/.test(line)), `${file}: ${changed}`);
    assert.equal(repin(next, subs), next, `${file}: already pinned, nothing changes`);
  }
});

test("a pin that is not where the script expects it is an error, not a file left behind", () => {
  const [{ subs }] = rewrites("1.2.3.4", 99);
  assert.throws(() => repin("ARG CHROME_VERSION=1.0.0.0\n", subs), /pattern .* not found/);
  assert.equal(repin("ARG CHROME_VERSION=1.0.0.0\nARG NODE_VERSION=22\n", subs), "ARG CHROME_VERSION=1.2.3.4\nARG NODE_VERSION=99\n");
});

test("pickNodeMajor treats only non-empty LTS codenames as LTS", () => {
  const index = [
    { version: "v27.1.0", lts: undefined },
    { version: "v26.0.0", lts: null },
    { version: "v25.0.0", lts: "" },
    { version: "v24.2.0", lts: "Krypton" },
    { version: "v22.14.0", lts: "Jod" },
  ];
  assert.equal(pickNodeMajor(index).nodeMajor, 24);
  assert.equal(pickNodeMajor([{ version: "v26.0.0", lts: false }, { version: "v25.0.0", lts: false }]).nodeMajor, 26);
});
