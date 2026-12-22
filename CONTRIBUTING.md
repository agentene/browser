# Contributing

Thanks for taking the time to improve this project! Issues and pull requests are both welcome.

## Getting started

```bash
git clone https://github.com/agentene/browser.git
cd browser
cp .env.example .env        # optional; defaults work
docker compose up -d --build
```

Verify your change before opening a PR. CI's `lint` job runs exactly the static checks below, on the Node major the image pins — the same list as [AGENTS.md](AGENTS.md#commands) (*Commands*), so change both when one of them changes:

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

CI's `verify` job also tests the web UI, the CDP gateway and both desktops. [The Selkies stream test](.github/tests/selkies-stream.mjs) checks decoded frames, input and resizing over WebSocket and WebRTC on Wayland and X11. Its WebSocket runs also check lossless still pixels and open and save files through the optional desktop portal. Recheck the client substitutions in `entrypoint/lib/nginx.sh` whenever upgrading Selkies.

[The desktop background test](.github/tests/desktop-background.py) covers bounded buffers, repeated 4K resizes, fractional Wayland scales and X11 input and stacking with 64 MiB `/dev/shm`. The Wayland pixel check installs `grim` only in its disposable test container.

CI checks the [GPU selection and fallback rules](.github/tests/lib/gpu-policy.sh) without a GPU. To exercise hardware, use a recent NVIDIA driver and CDI, a GPU with NVDEC for H.264, VP8 and VP9 plus NVENC for H.264 4:4:4, and a WebGPU-capable driver. The host needs npm and FFmpeg with libx264 and libvpx.

```bash
bash .github/tests/lib/nvidia-wayland-smoke.sh agentene/browser:latest
```

The [hardware test](.github/tests/nvidia-wayland.mjs) runs WebGPU compute and checks the actual video decoder and pixels in both the main and isolated browsers. It reads alternating red and blue frames inside the WebCodecs callback to catch stale DMA-BUF contents. Two isolated desktops check 4:2:0 hardware decoding past an H.264 long-term reference refresh. The viewer test also checks DMA-BUF and NVENC on a 4:4:4 stream. Clips and test dependencies stay in a temporary directory. The test publishes no ports.

## Repo layout

| Path | Purpose |
| --- | --- |
| `Dockerfile` | Ubuntu runtime image (with separate native background and NVIDIA VA-API driver build stages): Node.js, Chrome for Testing, nginx, picom/labwc/`libpulse0`, the CDP gateway's npm deps, the Selkies glibc release bundle (server, patched XLibre Xvfb, bundled PulseAudio, interposers) |
| `docker-entrypoint.sh` | PID-1 supervisor: Xvfb + picom (or labwc), PulseAudio, Selkies, Chromium (+ CDP gateway), nginx — a thin `main()` over the modules below |
| `entrypoint/lib/` | supervisor modules, one per concern (`config.sh` holds the environment defaults, `session-bus.sh` starts D-Bus for file dialogs, `nginx.sh` generates the nginx config) |
| `entrypoint/helpers/` | service helpers (labwc helpers, window lock, screen follower, profile seeding); `x11-desktop-background.c` is compiled with warnings as errors in the Dockerfile |
| `patches/` | NVIDIA VA-API fixes for DMA-BUF synchronization, H.264 long-term references and VP8 slice offsets in Chromium (`nvidia-vaapi-*.patch`). Build-time swaybg fixes (`swaybg-memfd.patch`: checked anonymous buffers; `swaybg-center-surfaces.patch`: a solid color and image-sized subsurface instead of a full-screen bitmap; upstream release pinned in `Dockerfile`), plus `brand-selkies.py` (localized manifests and icon cache-bust metadata served alongside Selkies' embedded web client) |
| `entrypoint/assets/` | desktop background, Selkies web icons and the WebRTC startup fix that nginx inserts into the Wayland client |
| `compose.yaml` | base compose file |
| `compose.https.yaml`, `compose.gpu.yaml`, `compose.gpu-nvidia.yaml`, `compose.host.yaml` | opt-in overlays: HTTPS, Intel/AMD GPU, NVIDIA GPU, host networking |
| `cdp-gateway/` | CDP gateway (always in front of the CDP port): Node service (`gateway.mjs` entry, modules in `src/`, unit tests in `test/`) + web `/console/` dashboard on a separate Unix socket |
| `auth-server/` | built-in web login (`ENABLE_AUTH=true`) and optional CDP API key: dependency-free Node service (`server.mjs`, modules in `src/`, unit tests in `test/`) + setup/login/account page and shared auth client scripts |
| `.env.example` | documented deployment configuration template (runtime preferences live in web Settings) |
| `update-chrome-node.mjs` | version-sync helper (Chrome for Testing ↔ Node) |
| `VERSION` | the project version `X.Y.Z` (semver, bumped by hand); code releases are git-tagged `v<VERSION>` (e.g. `v0.1.0`), daily Chrome bumps publish image tag `<VERSION>-<chrome-version>` (e.g. `0.1.0-150.0.7871.100`) without a git tag |
| `.github/workflows/ci.yaml` | lint → verify (read-only build + smoke tests; writes GHA cache) → release-tag (code: git tag `v<VERSION>`; Chrome bump: tagless) → publish (pushes from the warm GHA cache to GHCR + optional Docker Hub) |
| `.github/workflows/chrome-update.yaml` | daily Chrome for Testing (Stable) watch → bump PR → auto-merge → release → `chore/chrome-update` branch cleanup (in `ci.yaml`) |
| `.github/tests/` | the smoke tests CI runs against the built image; `lib/` holds their shared helpers (`smoke-lib.sh`, `lib.py`, `lib.mjs`, `cdp.mjs`, `hibernation-smoke.sh`) and the pinned, test-only Playwright CLIs |
| `.github/dependabot.yaml` | keeps the commit-SHA-pinned GitHub Actions current (weekly PRs to `dev`) |
| `examples/` | CDP client examples |

## Guidelines

* **Keep behavior configurable.** Runtime preferences belong in the shared web-settings schema and both console UIs, with safe defaults and matching bilingual docs. Deployment knobs belong in the environment, `compose.yaml` and both READMEs (plus `.env.example` when commonly changed); migrated preferences must never gain an environment fallback.
* **One PR per concern**, with a short rationale. For behavioral changes, explain how you verified it.
* **Scripts must pass their linters** (`shellcheck` for bash — the entrypoint, its modules and helpers; `node --check` for JS; `py_compile` for the Python helpers). The Dockerfile must stay `hadolint`-clean and `docker build --check`-clean.
* **Docs stay in sync**: `README.md` and `README.zh-CN.md` mirror each other; update both.
* **No secrets in the repo** — `.env`, `tls/` and `browser/` are git-ignored on purpose.
* Version bumps of Chrome/Node should go through `node update-chrome-node.mjs` (single source of truth) rather than hand edits.

## Commit style

No strict plugin enforced; a concise conventional-ish subject helps history browsing:

```
feat: add SELKIES_FRAMERATE passthrough docs
fix: clear Singleton locks before chromium launch
docs(cn): mirror HTTPS section of README
```

## Reporting security issues

Please do **not** open public issues for security problems — see [SECURITY.md](SECURITY.md).
