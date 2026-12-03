#!/usr/bin/env node
/**
 * update-chrome-node.mjs — keep the pinned Chrome for Testing + Node.js
 * versions in sync across the repo (Dockerfile, compose.yaml, and the
 * build-arg default tables in README.md / README.zh-CN.md).
 *
 * Versions come from live metadata instead of guesswork:
 *   1. Chrome: the Stable channel of Google's Chrome for Testing feed
 *      (last-known-good-versions-with-downloads.json); a version given on
 *      the command line is validated against known-good-versions-with-
 *      downloads.json. The linux64 zip must exist.
 *   2. Node.js (runs the CDP gateway): https://nodejs.org/dist/index.json
 *      lists every release; the script picks the NEWEST LTS major that
 *      satisfies NODE_MIN_MAJOR (production images should ride LTS lines).
 *      Only when no LTS major qualifies does it fall back to the newest
 *      even-numbered major (the next LTS line; odd majors never become LTS).
 *
 * Usage:
 *   node update-chrome-node.mjs                     # pin the latest stable Chrome for Testing
 *   node update-chrome-node.mjs 150.0.7871.100      # pin a specific version
 *   node update-chrome-node.mjs --node 22           # force the Node major
 *   node update-chrome-node.mjs --check             # exit 1 on drift, change nothing
 *
 * A malformed command line is an error, never a guess (a version that does
 * not parse does not fall back to the latest Stable); the four files are
 * rewritten only once every pattern of every one of them matched, so a
 * failure leaves none of them half-updated.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const repoRoot = path.dirname(fileURLToPath(import.meta.url));

// The CDP gateway and the CI smoke tests use the global WebSocket client.
const NODE_MIN_MAJOR = 22;
const CFT = "https://googlechromelabs.github.io/chrome-for-testing";
// CfT platform the image builds for (linux/amd64 only).
const PLATFORM = "linux64";
const VERSION_RE = /^\d+\.\d+\.\d+\.\d+$/;

const log = (msg) => console.log(`[update-chrome-node] ${msg}`);
const die = (msg) => {
  console.error(`[update-chrome-node] ERROR: ${msg}`);
  process.exit(1);
};

// What the command line asks for: { check, chrome, nodeMajor } — chrome the
// one version given (null: the latest Stable), nodeMajor the --node major
// (null: resolved from the Node release index). Throws on anything else.
export function parseArgs(args) {
  const options = { check: false, chrome: null, nodeMajor: null };
  const node = (value) => {
    if (options.nodeMajor !== null) throw new Error("--node given more than once");
    if (!/^\d+$/.test(value ?? ""))
      // The CDP gateway and the CI smoke tests use the global WebSocket client.
      throw new Error(`--node needs a major version number >= ${NODE_MIN_MAJOR}: --node ${NODE_MIN_MAJOR}`);
    if (Number(value) < NODE_MIN_MAJOR)
      throw new Error(`--node ${value}: the CDP gateway and the CI smoke tests need Node >= ${NODE_MIN_MAJOR}`);
    options.nodeMajor = Number(value);
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--check") options.check = true;
    else if (arg === "--node") node(args[++i]);
    else if (arg.startsWith("--node=")) node(arg.slice("--node=".length));
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else if (options.chrome === null) options.chrome = arg;
    else throw new Error(`unexpected argument ${arg}: at most one Chrome for Testing version can be given`);
  }
  if (options.chrome !== null && !VERSION_RE.test(options.chrome))
    throw new Error(`${options.chrome} is not a Chrome for Testing version (X.Y.Z.W)`);
  return options;
}

// The pinned defaults of each file with the given versions; throws when a
// pin the script knows of is not where it expects it (never rewrites a
// file it does not recognize).
export function rewrites(chromeVersion, nodeMajor) {
  return [
    {
      file: "Dockerfile",
      subs: [
        [/^(ARG CHROME_VERSION=)\S*/m, `$1${chromeVersion}`],
        [/^(ARG NODE_VERSION=)\S*/m, `$1${nodeMajor}`],
      ],
    },
    {
      file: "compose.yaml",
      subs: [
        [
          /^((\s*)CHROME_VERSION: "\$\{CHROME_VERSION:-)[^}]*(\}")$/m,
          `$1${chromeVersion}$3`,
        ],
        [/^((\s*)NODE_VERSION: "\$\{NODE_VERSION:-)[^}]*(\}")$/m, `$1${nodeMajor}$3`],
      ],
    },
    // The README build-arg tables mirror the same defaults (docs are a
    // deliverable); keep them riding along so they cannot drift.
    {
      file: "README.md",
      subs: [
        [/^(\| `CHROME_VERSION` \| `)[^`]+(`)/m, `$1${chromeVersion}$2`],
        [/^(\| `NODE_VERSION` \| `)[^`]+(`)/m, `$1${nodeMajor}$2`],
      ],
    },
    {
      file: "README.zh-CN.md",
      subs: [
        [/^(\| `CHROME_VERSION` \| `)[^`]+(`)/m, `$1${chromeVersion}$2`],
        [/^(\| `NODE_VERSION` \| `)[^`]+(`)/m, `$1${nodeMajor}$2`],
      ],
    },
  ];
}

// One file's text with its pins replaced; throws when a pin is not found.
export function repin(text, subs) {
  let next = text;
  for (const [re, replacement] of subs) {
    if (!re.test(next)) throw new Error(`pattern ${re} not found — update the script`);
    next = next.replace(re, replacement);
  }
  return next;
}

async function fetchJson(url, retries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "accept": "application/json" },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return await res.json();
      lastError = new Error(`${res.status} ${res.statusText} for ${url}`);
      if (res.status < 500 && res.status !== 429) throw lastError;
    } catch (err) {
      lastError = err;
      if (err instanceof Error && /^\d{3} /.test(err.message) && !/^(429|5\d\d) /.test(err.message)) {
        throw err;
      }
    }
    if (attempt < retries) {
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
  throw lastError;
}

export function pickNodeMajor(index) {
  // index.json is newest-first. Collect the majors that have shipped LTS
  // releases (r.lts is a non-empty codename string once the line goes LTS),
  // then prefer the newest LTS major >= NODE_MIN_MAJOR; fall back to the
  // newest even major (the upcoming LTS line) when no LTS qualifies.
  const majorOf = (r) => parseInt(String(r?.version ?? "").replace(/^v/, "").split(".")[0], 10);
  const ltsMajors = [
    ...new Set(index.filter((r) => typeof r?.lts === "string" && r.lts.length > 0).map(majorOf)),
  ].filter(Number.isInteger);
  const allMajors = [...new Set(index.map(majorOf))].filter(Number.isInteger);
  const pick = (majors) =>
    majors.filter((m) => m >= NODE_MIN_MAJOR).sort((a, b) => b - a)[0] ?? null;
  const nodeMajor = pick(ltsMajors) ?? pick(allMajors.filter((m) => m % 2 === 0));
  if (nodeMajor === null) return { nodeMajor: null, nodeSource: null };
  const nodeSource = ltsMajors.includes(nodeMajor)
    ? `newest Node LTS major >= ${NODE_MIN_MAJOR}`
    : `no LTS major >= ${NODE_MIN_MAJOR} -> newest even major`;
  return { nodeMajor, nodeSource };
}

async function main() {
  const { check: CHECK_ONLY, chrome: WANTED_CHROME, nodeMajor: FORCED_NODE_MAJOR } = parseArgs(process.argv.slice(2));

  // --- 1. which Chrome for Testing version? ---------------------------------
  let entry;
  if (WANTED_CHROME) {
    const all = await fetchJson(
      `${CFT}/known-good-versions-with-downloads.json`,
    ).catch((e) => die(`cannot reach the Chrome for Testing feed: ${e.message}`));
    entry = all.versions.find((v) => v.version === WANTED_CHROME);
    if (!entry) die(`Chrome for Testing ${WANTED_CHROME} is not a known-good version`);
  } else {
    log("resolving the Stable channel from the Chrome for Testing feed ...");
    const lkg = await fetchJson(
      `${CFT}/last-known-good-versions-with-downloads.json`,
    ).catch((e) => die(`cannot reach the Chrome for Testing feed: ${e.message}`));
    entry = lkg.channels?.Stable ?? die("feed has no Stable channel");
  }
  const chromeVersion = entry.version;
  if (typeof chromeVersion !== "string" || !VERSION_RE.test(chromeVersion))
    die(`feed returned an invalid Chrome for Testing version: ${String(chromeVersion)}`);
  if (!entry.downloads?.chrome?.some((d) => d.platform === PLATFORM))
    die(`Chrome for Testing ${chromeVersion} has no ${PLATFORM} download`);

  // --- 2. which Node major? --------------------------------------------------
  let nodeMajor = FORCED_NODE_MAJOR;
  let nodeSource = "forced via --node";
  if (!nodeMajor) {
    const index = await fetchJson("https://nodejs.org/dist/index.json").catch(
      (e) => die(`cannot reach nodejs.org/dist: ${e.message}`),
    );
    const picked = pickNodeMajor(index);
    nodeMajor = picked.nodeMajor;
    nodeSource = picked.nodeSource;
    if (nodeMajor === null)
      die(`no released Node major satisfies >= ${NODE_MIN_MAJOR}`);
  }

  log(`chrome for testing ${chromeVersion}`);
  log(`node ${nodeMajor} (${nodeSource})`);

  // --- 3. rewrite the pinned defaults — all of the files, or none -------------
  // Every file is read and rewritten in memory first: a missing file or a pin
  // that is not where the script expects it stops the run before the first write.
  const planned = [];
  for (const { file, subs } of rewrites(chromeVersion, nodeMajor)) {
    const abs = path.join(repoRoot, file);
    let text;
    try {
      text = readFileSync(abs, "utf8");
    } catch (e) {
      die(`cannot read ${file}: ${e.message}`);
    }
    let next;
    try {
      next = repin(text, subs);
    } catch (e) {
      die(`${file}: ${e.message}`);
    }
    if (next !== text) planned.push({ file, abs, next });
  }
  if (!planned.length) log("everything already in sync, nothing to do");
  for (const { file, abs, next } of planned) {
    if (CHECK_ONLY) log(`DRIFT: ${file} would be updated`);
    else {
      writeFileSync(abs, next);
      log(`updated ${file}`);
    }
  }
  if (CHECK_ONLY && planned.length)
    die("version drift detected — run: node update-chrome-node.mjs");
}

// Run as the script it is (the tests import the functions above).
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => die(e instanceof Error && e.message ? e.message : String(e)));
}

