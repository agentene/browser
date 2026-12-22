# AGENTS.md

Guidance for AI coding agents (Codex, Claude Code, Cursor, …) working in this
repository. Human-oriented intro and rationale: [CONTRIBUTING.md](CONTRIBUTING.md).
User-facing docs: [README.md](README.md) / [README.zh-CN.md](README.zh-CN.md).

## What this repo is

A single Docker image (`agentene/browser`) bundling a
Chrome for Testing browser, a live-viewable Selkies remote desktop, and a
public CDP endpoint behind one nginx front door. It is an infrastructure
repo, not an application codebase: the deliverables are a Dockerfile, a bash
PID-1 supervisor, compose files, a Node version-sync script, and mirrored
bilingual docs. Apart from the small `node --test` suites of the CDP gateway
and the auth server there are no unit tests — "testing" means static lint + image build +
runtime smoke tests.

| Path | Role |
| --- | --- |
| `Dockerfile` | ubuntu:26.04 runtime image (with separate native background and NVIDIA VA-API driver build stages): Node.js, pinned Chrome for Testing (Stable, downloaded straight from the CfT bucket — no Playwright involved; its layer sits last of the heavy ones so the daily bump rebuilds nothing else), nginx, picom/labwc/`libpulse0`, the CDP gateway's npm deps, and the pinned Selkies glibc release bundle (standalone Rust server linking pixelflux/pcmflux/selkies-rtc with the web client embedded, patched XLibre Xvfb with glamor/DRI3 and `SELKIES-FRAMEBUFFER`, bundled PulseAudio + modules, NVIDIA X11 EGL platform libs, and prebuilt interposers). **Source of truth for pinned versions.** |
| `docker-entrypoint.sh` | PID-1 supervisor, kept thin: passthrough mode, sources the modules below, runs the stages labwc (or Xvfb → picom) → PulseAudio → Selkies → Chromium (+ CDP gateway) → nginx, then supervises |
| `entrypoint/lib/*.sh` | The supervisor's modules, one per concern (installed to `/usr/local/lib/docker-entrypoint/lib`): `common` (log/die/helpers: `wait_until`, `wait_within` — a wall-clock budget for probes that may hang —, `give_to_run_user`, the address checks `ipv4_literal_ok`/`ipv6_literal_ok`, `sockets_init`), `config` (**the env knob reference + defaults/validation** — the `ENABLE_*` switches take strictly `true`/`false`, `LISTEN_ADDR` is a literal address without a port, anything else `die`s at start; a few module-local knobs — `SELKIES_EXTRA_ARGS`, `RUN_USER`, `CHROME_BIN` — are defaulted in their own module; settings the image fixes on purpose (data/TLS paths, X11 tuning, …) are constants there, not knobs), `privileges` (RUN_USER → `DROP`; the run user keeps its own supplementary groups plus the GPU device groups), `settings` (the CDP console's persisted settings, `/browser/settings/settings.json` — shared schema, live application and pending restarts; no preference env knobs), `auth` (web login controlled by `ENABLE_AUTH`, and independent CDP API key checks), `supervisor` (`start_service`, `drop_if_dead`, traps, the wait loop; `STOP_HOOKS` for orderly shutdowns, and `TICK_HOOKS` — a hook the wait loop runs on every pass until it succeeds, used by `selkies` to open its socket once it is bound), `gpu`, `display-x11`, `display-wayland`, `desktop-background` (the fixed background picture, both backends), `audio` (PulseAudio), `selkies`, `chromium`, `cdp-gateway`, `tls`, `nginx` (**generates `/tmp/nginx/nginx.conf` at every container start**; validates the `PORT_FORWARDS` entries right after `config_load`, before any service starts). Function definitions only — no side effects at source time |
| `entrypoint/helpers/` | Standalone helpers the services run (labwc cursor theme + startup hook, window lock, X11 screen follower, the native X11 background in `x11-desktop-background.c`, the new-windows-to-the-front switch, chromium prefs seeding). The C helper is compiled with warnings as errors in the Dockerfile; scripts are installed directly |
| `patches/` | NVIDIA VA-API fixes for DMA-BUF synchronization, H.264 long-term references and VP8 slice offsets in Chromium (`nvidia-vaapi-*.patch`). Build-time swaybg fixes (`swaybg-memfd.patch`: checked anonymous buffers; `swaybg-center-surfaces.patch`: a solid color and image-sized subsurface instead of a full-screen bitmap; upstream release pinned in `Dockerfile`). `brand-selkies.py` generates the localized web-app manifests and icon cache-bust metadata nginx serves alongside Selkies' embedded web client. |
| `entrypoint/assets/` | Static files installed with the modules. `desktop-background.png` supplies the desktop background and `chrome-logo.png` supplies the Selkies web icons. |
| `.shellcheckrc` | Lets shellcheck follow the module `source` statements |
| `compose.yaml` | Base stack; reads `.env` (`env_file` passes unlisted vars through, e.g. native `SELKIES_*`) |
| `compose.https.yaml`, `compose.gpu.yaml`, `compose.gpu-nvidia.yaml`, `compose.host.yaml` | Opt-in overlays (HTTPS publishing + the `./tls` cert mount; Intel/AMD `/dev/dri`; NVIDIA CDI; host networking — keep it last in `COMPOSE_FILE`) |
| `.env.example` | The commonly changed runtime knobs, documented (the full reference is the READMEs' Configuration section + `entrypoint/lib/config.sh`) |
| `cdp-gateway/` | CDP gateway (always in front of the CDP port): `gateway.mjs` (Node entry point; the gateway itself is the ES modules in `src/`, one per concern — the module map is in `gateway.mjs`'s header; sole dep `ws` pinned via `package-lock.json`, installed with `npm ci` in the image; `test/` holds `node --test` unit tests, not shipped in the image), `dashboard.html` (`CONSOLE_SUBPATH`, default `/console/`, on the web port, served by the dedicated console socket), `panel.js` (the same console as a sidebar nginx injects into the Selkies page whenever Selkies is on (settings-only without CDP)), `console-ui.js` (the console logic itself — cards, tabs, actions, the settings page, restart — shared by `dashboard.html`, which loads it with a script tag, and by the sidebar `panel.js`, which loads it from beside itself; nginx injects nothing further), `settings-ui.js` (the settings form both surfaces mount), `overlay.js` (the CDP clients' input — pointer, clicks, keys, typed text — drawn over the Selkies stream, injected next to the sidebar; fed by `src/input-overlay.mjs`, controlled by the `overlay.mode` setting), `raise-window.py` (X restacking for the dashboard; `wlrctl` on Wayland), `front-window.py` (reports the PID of the topmost X browser window for the front marker. The console reads the selected tab from Chrome's tab targets in `targets.mjs`) |
| `auth-server/` | Web login (`ENABLE_AUTH=true` by default) and independent CDP API key: `server.mjs` (dependency-free Node service on a unix socket that nginx asks about web UI / console requests when login is enabled — `check/web`, a session cookie — and every CDP request — `check/cdp`, the API key once one is set — via `auth_request`; also serves the setup/login form nginx shows in place on 401, the account page and the auth API under `<console prefix>/__auth/` on the web listeners), `src/` (`store.mjs`: `/browser/settings/auth.json`, scrypt/SHA-256 hashes, sessions; `secrets.mjs`; `limiter.mjs`; `revocations.mjs`: the sessions a logout ended, persisted beside `auth.json` across restarts and cleared on secret rotation; `session-watches.mjs`: the protected WebSockets a session's end tears down), `page.html` (setup/login/account page), `ui.js` (the shared *Access* rows + dialogs), `client.js` (nginx injects this shared authentication bootstrap into both entry pages; it mounts `ui.js`, synchronizes language and renews the session via `api/renew`, idle tabs included), `test/` (`node --test`, not shipped) |
| `VERSION` | The project's own version, `X.Y.Z` (semver, hand-edited). Git release tags are `v<VERSION>` (code releases; a Chrome bump publishes only the `<VERSION>-<chrome-version>` image tag) — see [Releases](#releases) |
| `update-chrome-node.mjs` | Version-sync script — resolves the Stable channel of the Chrome for Testing feed + the newest Node LTS, and rewrites the Chrome/Node pins in `Dockerfile` + `compose.yaml` + the README build-arg tables together |
| `update-chrome-node.test.mjs` | The version-sync script's unit tests (`node --test`): the command line it accepts, and that the pins of the four files are found and replaced — nothing else in them touched |
| `.github/tests/` | The smoke tests CI's `verify` job runs against the built image; nothing of it ships in the image |
| `.github/tests/lib/` | Their shared helpers — `smoke-lib.sh`, `lib.py`, `lib.mjs`, `cdp.mjs`, `hibernation-smoke.sh` — and the pinned, test-only Playwright CLIs (`package.json` + lockfile; current and previous release) |
| `.github/dependabot.yaml` | Keeps the GitHub Actions current: every `uses:` is pinned to a commit SHA, Dependabot moves SHA and version comment together (weekly, PRs to `dev`, so each bump runs CI) |
| `docs/` | Review reports, e.g. `code-audit-2026-11-26.md` (a dated snapshot — findings, not a living document) |
| `.github/workflows/ci.yaml` | lint → verify (read-only build + smoke tests; writes GHA BuildKit cache) → release-tag → publish (builds from the warm GHA cache and pushes to GHCR always, Docker Hub when its login works; `linux/amd64` only; floating tags only while the commit is main's tip) |
| `.github/workflows/chrome-update.yaml` | Daily cron: re-pin to the latest Stable Chrome for Testing → bump PR → auto-merge → release (ci.yaml's `cleanup-update-branch` then deletes `chore/chrome-update`) |
| `examples/` | CDP client examples (`connect-playwright.mjs`, `webgl-renderer-probe.mjs`) |
| `README.md` / `README.zh-CN.md` | Mirrored EN / zh-CN user docs |

Untracked local state — never commit: `.env`, `tls/`, `browser/`
(all git-ignored, as are `cdp-gateway/node_modules/` from a local `npm install`, the scratch dirs `detect/`, `.playwright-cli/`, `.docker-tmp/`, and `*.log` / `__pycache__/`).

## Commands

Static checks — CI's `lint` job runs exactly these (on the Node major the image pins); all must pass before any commit. [CONTRIBUTING.md](CONTRIBUTING.md) repeats the same list — change both together:

```bash
docker run --rm -i -e HADOLINT_CONFIG=/.hadolint.yaml \
  -v "$PWD/.hadolint.yaml:/.hadolint.yaml" hadolint/hadolint:v2.12.0 < Dockerfile
docker run --rm -v "$PWD:/mnt" -w /mnt koalaman/shellcheck:v0.10.0 \
  docker-entrypoint.sh entrypoint/lib/*.sh entrypoint/helpers/*.sh .github/tests/lib/*.sh
grep -qxE '[0-9]+\.[0-9]+\.[0-9]+' VERSION                   # X.Y.Z, one line
node --check update-chrome-node.mjs
node --test update-chrome-node.test.mjs                     # version-sync script unit tests
for f in cdp-gateway/gateway.mjs cdp-gateway/src/*.mjs cdp-gateway/panel.js cdp-gateway/overlay.js cdp-gateway/settings-ui.js cdp-gateway/console-ui.js cdp-gateway/i18n.js; do node --check "$f"; done
npm ci --prefix cdp-gateway && npm test --prefix cdp-gateway   # gateway unit tests
for f in auth-server/server.mjs auth-server/src/*.mjs auth-server/ui.js auth-server/client.js; do node --check "$f"; done
npm test --prefix auth-server                                  # auth server unit tests (no deps)
for f in .github/tests/*.mjs .github/tests/lib/*.mjs; do node --check "$f"; done   # CI test scripts
python3 -m py_compile entrypoint/helpers/*.py patches/*.py
python3 -m py_compile .github/tests/*.py .github/tests/lib/*.py
python3 .github/tests/compose-paths.py                         # unset/empty/override forwarding
python3 .github/tests/compose-ports.py                         # bridge publishing and host listeners
python3 .github/tests/listen-address.py                        # default, empty, IPv4 and IPv6 addresses
docker build --check .
```

Build and smoke-test:

```bash
docker compose build

# CDP path (Selkies off)
docker run -d --name cdp-smoke -e LISTEN_ADDR=0.0.0.0 -p 127.0.0.1:9222:9222 -e ENABLE_SELKIES=false \
  agentene/browser:latest
curl -sf http://127.0.0.1:9222/json/version | jq -e '.Browser and .webSocketDebuggerUrl'
docker rm -f cdp-smoke

# Web-UI path (CDP off, login off)
docker run -d --name web-smoke -e LISTEN_ADDR=0.0.0.0 -p 127.0.0.1:8080:80 -e ENABLE_CDP=false -e ENABLE_AUTH=false \
  agentene/browser:latest
curl -sf http://127.0.0.1:8080/browser/ | grep -qi '<html'
docker rm -f web-smoke
```

CI additionally smoke-tests the CDP gateway (an isolated context is created, driven and disposed with raw CDP), the default Wayland desktop and the X11 one (`DISPLAY_BACKEND=x11`), plus bounded background buffers, repeated 4K resizes, fractional Wayland scales and X11 input/stacking with 64 MiB `/dev/shm` (`.github/tests/desktop-background.py`) — see the `verify` job in `ci.yaml`. The Wayland pixel check installs `grim` only in its disposable test container; the production image does not include it.

CI also runs `.github/tests/lib/gpu-policy.sh` inside the image without a GPU. On an NVIDIA CDI host, `bash .github/tests/lib/nvidia-wayland-smoke.sh agentene/browser:latest` checks real WebGL2, WebGPU compute, NVDEC in both browser types and DMA-BUF capture with NVENC. See [CONTRIBUTING.md](CONTRIBUTING.md) for hardware and host tools.

When a smoke test fails: container logs live in `/tmp/*.log` (`xvfb.log`,
`labwc.log`, `picom.log`, `chromium.log`, `pulseaudio.log`,
`cdp-gateway.log`, `auth-server.log`, `nginx/error.log`, …); `docker logs` shows the
entrypoint's own output plus Selkies' and nginx's stdout/stderr (both run
with `start_service -`).

Version sync:

```bash
node update-chrome-node.mjs                  # pin the latest Stable Chrome for Testing (+ newest Node LTS)
node update-chrome-node.mjs <version>        # pin a specific CfT known-good version
node update-chrome-node.mjs --check          # drift check: exit 1 on drift (manual; no workflow runs it)
node update-chrome-node.mjs --node 22        # force the Node major
```

## Hard rules

1. **Never hand-edit the Chrome/Node pins.** They live in two files
   (`Dockerfile`, `compose.yaml`) plus the mirrored
   build-arg default tables in both READMEs; only
   `update-chrome-node.mjs` keeps them all in sync (the README tables
   used to drift before the script covered them). Beyond those tables,
   never hardcode the pinned version in docs or comments — link to the
   Dockerfile instead.
2. **A `SELKIES_VERSION` bump** installs the single glibc release bundle
   (`selkies-${SELKIES_VERSION}-x86_64-linux-gnu.tar.gz`) which carries the
   standalone Rust server (linking `pixelflux`, `pcmflux`, `selkies-rtc` and
   the embedded web client), the patched XLibre `Xvfb` (with `xkbcomp`, `xkb`
   data, glamor/DRI3 and `SELKIES-FRAMEBUFFER`), bundled PulseAudio + modules,
   NVIDIA's X11 EGL platform libs, bundled `libpulse`/glvnd, and the prebuilt
   interposers. No sha256 hash is pinned; the build verifies the installed
   binaries' version, embedded web client, `-glamor` Xvfb flags, PulseAudio
   modules, and shared libraries directly.
3. **There is no static nginx config in the repo.** Listener/proxy/TLS
   changes go into the heredocs in `entrypoint/lib/nginx.sh` (certificates:
   `entrypoint/lib/tls.sh`) that generate `/tmp/nginx/nginx.conf`;
   `nginx -t` runs on the generated file before start.
4. **Use three port variables.** `HTTP_PORT`, `HTTPS_PORT` and `CDP_PORT`
   default to 8080/8443/9222 for Compose access. Bridge mode publishes them
   on `LISTEN_ADDR` and sets the container listeners to 80/443/9222 on
   `0.0.0.0`. Host mode passes the configured ports and address directly to
   the listeners. Startup and the healthcheck read the same container values.
   `LISTEN_ADDR` defaults to `127.0.0.1` when unset or empty. With plain
   `docker run`, the three port variables configure the image listeners
   (defaults 80/443/9222). Bridge publishing needs `-e LISTEN_ADDR=0.0.0.0`
   and an explicit host IP in `-p` for host-local access.
5. **Runtime preferences belong in the web settings schema and both console UIs**,
   with shared defaults/validation in `cdp-gateway/src/settings-schema.mjs` and
   startup adaptation through `entrypoint/lib/settings.sh`. Never add an env
   fallback for a migrated preference. Deployment knobs still need defaults,
   validation and a reference comment in `entrypoint/lib/config.sh`, matching
   Compose and BOTH READMEs, and `.env.example` for commonly changed knobs.
6. **Docs are a deliverable.** `README.md` and `README.zh-CN.md` mirror each
   other; update both or the change is incomplete.
7. **Lint gates are hard:** shellcheck-clean (keep the existing
   `# shellcheck disable=... # reason` style), hadolint-clean under
   `.hadolint.yaml` (each `ignored` rule there documents its justification —
   extend that pattern instead of silencing inline), `docker build --check`-
   clean, `node --check`-clean.
8. **No secrets or runtime state in git.** `.env`, `tls/`,
   `browser/` are ignored on purpose; never weaken that.

## Architecture invariants — do not break

* **PID-1 semantics.** Any argv other than `start` is `exec`'d as a command
  (passthrough mode — `docker run -it <image> bash` depends on it; it runs
  before any module is sourced). In start mode the supervisor exits when ANY
  supervised service dies, so `restart: always` recovers the container. New
  daemons must be started with `start_service <log|-> <cmd...>`
  (`entrypoint/lib/supervisor.sh`), which puts them in the `pids` array the
  cleanup trap and the wait loop watch; never background something any
  other way.
* **Entrypoint module layout.** `docker-entrypoint.sh` only sources
  `entrypoint/lib/*.sh` and calls the stage functions in order from
  `main()`. Modules define functions only; cross-module state lives in
  UPPER_CASE globals (documented at the top of the module that sets them),
  function-local temporaries are `local`. Add a new service as a new module
  (plus its `. ` line with a `# shellcheck source=` directive) rather than
  growing an existing one; scripts a service *runs* (Python, long-lived
  loops) go to `entrypoint/helpers/` as files, not heredocs. Runtime paths
  under `/tmp` (logs, `/tmp/labwc-display`, …) are part of the contract
  with CI and users — keep them stable.
* **Host networking must keep working.** With `compose.host.yaml` the
  container shares the host's network namespace: every port is a host
  port, there is no docker DNS, and X abstract sockets are shared — hence
  Xvfb's `-nolisten local` and the free-display probe. Never hardcode a
  port, `127.0.0.11`, or `:0` (and never an abstract unix socket).
* **No internal TCP ports; nginx is the only public front door.** A
  loopback port is reachable from inside the browser: a page opened at its
  address talks to what listens there past nginx's login and the gateway's
  checks. So nothing behind nginx listens on one: Selkies, the CDP gateway
  and the auth service sit on unix sockets in `SOCKET_DIR` (`/tmp/agentene`,
  `config.sh`; filesystem sockets, never abstract ones — host networking
  shares those), and the browsers speak CDP on `--remote-debugging-pipe`
  to the gateway only — no DevTools port, ever (a new internal service
  gets a socket there too). The same goes for any other CDP channel the
  gateway cannot see (`Target.exposeDevToolsProtocol` is refused, DevTools
  windows are `CHROMIUM_ALLOW_DEVTOOLS`). Every public listener is an
  nginx proxy and must stay WebSocket-capable (CDP and Selkies signaling
  both need the Upgrade/Connection headers).
* **Entrypoint shell style:** `set -uo pipefail` deliberately WITHOUT `-e`
  (it covers the sourced modules too);
  fatal conditions use `die`, warnings use `log`. Preserve that pattern —
  commands whose failure must abort startup need an explicit check.
* **TLS policy:** reuse any parseable cert/key pair that belongs together
  (self-signed counts as valid); self-sign ONLY when no usable pair exists;
  a broken pair fails fast, never gets silently replaced.
* **Built-in login (`ENABLE_AUTH`).** nginx stays the only enforcement
  point. With web login enabled, desktop and console requests go through
  `auth_request` to the auth service's `check/web`. With both login and
  Selkies enabled, nginx sends desktop upgrades to the gateway's
  `desktop-ws.sock`. The gateway registers the viewer on `auth.sock` before
  upgrading on `selkies.sock`. Revocation sends a WebSocket Close to both
  peers so stock Selkies tears down the viewer's WebRTC media and input too.
  Desktop HTTP and Selkies' internal signaling peer use `selkies.sock`
  directly. Console WebSockets share the same session watch. The page's idle
  `/console/ws/session` connection works with the sidebar closed and with CDP
  disabled. The CDP listener always uses `check/cdp`. On a web 401 nginx
  serves the auth service's page in place
  (no redirects); a CDP 401 is JSON. Public account routes live only at
  the web listener's `<CONSOLE_SUBPATH>/__auth/`. Its own
  locations are exempt (`auth_request off`). The CDP API stays open while no
  API key is set, so CDP clients never need changes by default; the session
  cookie never opens the CDP API. Its state is console-managed in
  `/browser/settings/auth.json` — no env knobs besides the on/off switch
  and `AUTH_SETUP_CODE` (the setup form's code, random and logged when
  empty). Enabling web login requires setup whenever credentials are missing,
  including old `web.login=false` files. Disabling it ignores saved credentials.
  Replacing or removing a configured key then requires the current key.
  The gateway and the auth service refuse request targets that
  nginx and the WHATWG URL parser would read differently (backslashes,
  whitespace, a leading `//` — a host to the parser, merged slashes to
  nginx): nginx picks the auth check by its reading, the services route
  by theirs.
  Internal tools talk to the services on their sockets (`curl
  --unix-socket`), never to the public CDP port (it may need a key).
* **The CDP gateway always owns the CDP port** (not a knob — there is
  no nginx → chromium path, the browsers have no port). nginx proxies the
  whole CDP listener to its dedicated `cdp-gateway.sock` without `sub_filter`, passing the Host
  the client dialed: the gateway builds `/json/*` from CDP over the pipes
  (`targets.mjs`; `/json/protocol` is captured from the binary at image
  build) with ws:// URLs on that host — changing it breaks
  `connectOverCDP` from outside. Each client connection is a session on
  the browser's pipe that behaves like a WebSocket of its own (`pipe.mjs`:
  ids mapped, its own session implied, other connections' sessions out of
  reach, its `disposeOnDetach` contexts disposed with it); a pipe-driven
  chromium reports `navigator.webdriver=true` unless
  `--disable-blink-features=AutomationControlled` (`launch.mjs` merges it
  into the flags). Clients must never need changes: default-context
  traffic passes through as it came (every client frame is checked and
  re-serialized, replies stay unparsed), and
  only an isolated `Target.createBrowserContext` gets its own browser (a
  separate chromium on a profile clone, killed with its context). Context
  browsers get the main browser's flags via `chromium_mode_flags` +
  `CHROMIUM_COMMON_FLAGS`/`CHROMIUM_TAIL_FLAGS` — new chromium flags belong
  in one of those so context browsers inherit them. The gateway is in
  `pids`; the main chromium (started on demand) and the context chromiums are its children and are
  cleaned up by it — the browser exiting never stops the container, the
  next client starts it again. There is no idle timeout or automatic idle shutdown.
* **Two display backends (`DISPLAY_BACKEND=wayland|x11`, default wayland).**
  `wayland` replaces Xvfb/picom with labwc on the wlroots *headless*
  backend, which Selkies captures as an external compositor
  (`--wayland-host-display`, screencopy, dmabuf zero-copy with a GPU).
  Keep it headless: Selkies' built-in compositor paces clients at a few,
  varying fps while no viewer is connected, which stalls Playwright's
  rAF-based actionability checks. labwc runs with
  `WLR_SCENE_DISABLE_VISIBILITY=1` (otherwise covered windows get no frame
  callbacks at all) and an all-transparent Xcursor theme (the headless
  output paints the pointer into the captured frames, doubling the
  client-drawn one), maximizes every window by rule, and the CDP console
  raises windows with `wlrctl` by app_id (`cdp-main`, `cdp-<context>`).
  Selkies captures labwc through wlr-screencopy (`PIXELFLUX_HOST_CAPTURE=zwlr`,
  forced in `entrypoint/lib/selkies.sh`): pixelflux's preferred
  ext-image-copy-capture path breaks on labwc 0.9 with a GPU (labwc rejects
  the dmabufs, no stream) — re-test before dropping it.
  Chromium's Vulkan flags are X11-only (Chromium rejects Vulkan with
  Wayland). X11-only, always on: picom, the chromium screen follower, the
  8192x4096 RandR ceiling and the free-display probe from `:0`.
* **GPU selection is automatic.** X11 hardware GL goes through Vulkan/ANGLE
  (`--use-angle=vulkan --enable-features=Vulkan`) because native GL cannot work
  on the Xvfb display; Wayland uses EGL. SwiftShader stays allowed as a fallback.
  Browsers always run headed; the virtual display starts even with Selkies off.
  Chrome owns its startup pages. Desktop resolution is one saved choice; Selkies
  always follows the viewer window, with manual sizing disabled and locked.
* **Chromium flag order matters:** the entrypoint appends its flags before
  `CHROMIUM_EXTRA_ARGS` so user flags win (Chromium honors the last
  occurrence of a repeated switch). Keep new flags on the entrypoint side of
  that boundary.

The gateway also provides settings-only mode with `ENABLE_CDP=false`: it stays
supervised on `console.sock`, serves the console settings and restart action,
and refuses browser operations. Neither the CDP socket nor its public listener
is opened in that mode. The web HTTP listener (and HTTPS when enabled) always
serves `CONSOLE_SUBPATH` (default `/console`), including with Selkies disabled. The gateway uses distinct
HTTP and WebSocket handlers for its sockets; never select a handler from a
request header. nginx maps the public console prefix to the socket's fixed
internal `/console/`; internal probes and stop hooks use that socket path.
`BROWSER_SUBPATH` controls only the desktop (default `/browser`). Both prefixes share validation,
allow explicit empty/root values and reject conflicting namespaces. The sidebar
uses the console's configured public prefix; both pages share the authentication
client under that prefix's `__auth/`. The Compose healthcheck is the shared
`entrypoint/helpers/healthcheck.sh`, which calls `config_web_paths` for the same
path defaults, normalization and validation, and reads container-side listen ports.
Compose forwards optional path values without defining their defaults. The sidebar
remains on the web UI. Settings writes require a revision; reductions
that delete sleepers also require confirmation bound to the exact removal list.

## Releases

Version scheme — two parts, joined by `-` on Chrome releases:

* **Project version** `X.Y.Z` (semver) lives in the root `VERSION` file and
  is changed by hand, in the PR that makes the change: patch for fixes,
  minor for features / new knobs, major for breaking changes (removed or
  renamed knobs, changed defaults users must react to). Bump it whenever an
  image-affecting change should be released.
* **Chrome version** — the 4-part `ARG CHROME_VERSION` pin (only
  `update-chrome-node.mjs` touches it). A Chrome bump does NOT change
  `VERSION`; it only adds a suffixed image release.

Two kinds of release:

* **Code release** `v<VERSION>` (e.g. `v0.1.0`) — a merge to main that
  changes `VERSION` (the `dev` → `main` merge). The only kind with a git
  tag. Wins if the same merge also moves the Chrome pin.
* **Chrome release** (e.g. image tag `0.1.0-150.0.7871.100`) — a merge to
  main that changes only the `ARG CHROME_VERSION` pin (the daily bump).
  No git tag: `VERSION` stays and the `<VERSION>-<chrome-version>` image
  tag records the Chrome rebuild.

Both publish the same Docker image tags: `<VERSION>-<chrome-version>` (the
Chrome pinned at that commit), the floating `<VERSION>` and `latest` — no
`sha-<short>` (only a tagless manual dispatch on main publishes that).

A git tag is immutable: each `v<VERSION>` is released once (an existing tag
on another commit is skipped with a warning; one that already points at this
commit — a re-run — is released again) — to re-release a code change, bump
`VERSION`.
A Chrome bump needs no released-once marker: the automatic bump only merges
when the pin moves, and re-publishing an identical
`<VERSION>-<chrome-version>` image is harmless.

Releases are cut from `main` only: develop on `dev` / feature branches, bump
`VERSION` there, and the merge to `main` is the release (a merge that
changes neither `VERSION` nor the Chrome pin releases nothing). Routine
releases are fully automated — do not hand-tag. In the main-push CI run, the
`release-tag` job pushes the code-release tag (with `GITHUB_TOKEN`, so it
triggers no second run) or just marks a tagless Chrome release, and the
`publish` job publishes right after it from `verify`'s warm BuildKit GHA
cache (GHCR always; Docker Hub when the `DOCKERHUB_*` secrets exist and
the login works).
The floating `<VERSION>` / `latest` move only while the commit is main's tip.
`publish` refuses a
git tag that is neither `v<VERSION>` nor `v<VERSION>-<CHROME_VERSION>` of its
own commit, or whose commit is not on `main`, so a manual tag must follow the
same scheme. The daily
`chrome-update.yaml` cron opens the bump PR and auto-merges it once CI is
green (the merge publishes the image without a git tag); the
`cleanup-update-branch` job in `ci.yaml` then deletes the merged
`chore/chrome-update` branch.

## Commit style

Conventional-ish subjects: `feat:`, `fix:`, `docs(cn):`, `chore:`, `ci:`.
One PR per concern, with a short rationale and how it was verified (which
smoke test ran, which logs were checked).
