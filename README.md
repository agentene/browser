# agentene-browser

**A single Docker container that bundles Chrome for Testing with a live-viewable remote desktop and a public CDP endpoint.**

[![ci](https://github.com/agentene/browser/actions/workflows/ci.yaml/badge.svg)](https://github.com/agentene/browser/actions/workflows/ci.yaml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![docker image size](https://img.shields.io/docker/image-size/agentene/browser)](https://hub.docker.com/r/agentene/browser)
[![docker pulls](https://img.shields.io/docker/pulls/agentene/browser)](https://hub.docker.com/r/agentene/browser)

[English](README.md) | [简体中文](README.zh-CN.md)

The container starts everything it needs in one place and supervises it as PID 1:

```
docker run ─┬─ labwc       virtual Wayland desktop (Xvfb with DISPLAY_BACKEND=x11)
            ├─ PulseAudio  virtual audio
            ├─ Selkies ─── selkies.sock ─────────┐
            ├─ gateway ─┬─ console.sock ─────────┤
            │           ├─ desktop-ws.sock ──────┤
            │           ├─ cdp-gateway.sock ─────┼─ nginx: HTTP / HTTPS / CDP
            │           └─ Chrome (CDP pipes)   │
            └─ auth ────── auth.sock ────────────┘
```

* **Chromium with a public CDP endpoint** — connect [Playwright](https://playwright.dev) / Puppeteer / Selenium from *outside* the container via `connectOverCDP("http://localhost:9222")`.
* **Live-viewable desktop** — the browser runs **headed** on a headless Wayland desktop ([labwc](https://labwc.github.io/)) by default (Xvfb/X11 with `DISPLAY_BACKEND=x11`), and [Selkies](https://github.com/selkies-project/selkies) 2.x streams it to any browser over WebSockets/WebCodecs (WebRTC opt-in, audio included). Watch and interact with your automation as it runs.
* **Persistent profile** — cookies, logins and extensions survive container recreation via a bind mount.
* **HTTPS support** — self-signed by default, or bring your own certificate; existing valid pairs are always reused.
* **Sane defaults** — UTC timezone, `Auto` browser language (follows the caller's `Accept-Language`, falling back to `en-US`); timezone is a deployment setting; browser language is managed in web Settings.

## Table of contents

- [What's inside](#whats-inside)
- [Quick start](#quick-start)
  - [Docker Compose](#docker-compose)
  - [Plain docker run](#plain-docker-run)
- [Ports](#ports)
- [Connecting Playwright over CDP](#connecting-playwright-over-cdp)
- [CDP gateway (isolated contexts with your logins)](#cdp-gateway-isolated-contexts-with-your-logins)
- [Watching the desktop](#watching-the-desktop)
- [Login and CDP API key](#login-and-cdp-api-key)
- [Configuration](#configuration)
  - [Build arguments](#build-arguments)
  - [Environment variables](#environment-variables)
  - [Privilege drop (`RUN_USER`)](#privilege-drop-run_user)
  - [Timezone and language](#timezone-and-language)
- [HTTPS](#https)
- [GPU passthrough (optional)](#gpu-passthrough-optional)
  - [NVIDIA on Wayland](#nvidia-on-wayland)
  - [Wayland desktop (`DISPLAY_BACKEND=wayland`)](#wayland-desktop-display_backendwayland)
- [Persistence](#persistence)
- [Service toggles, health and restarts](#service-toggles-health-and-restarts)
- [Building from source](#building-from-source)
- [Keeping versions in sync](#keeping-versions-in-sync)
- [CI/CD and published images](#cicd-and-published-images)
- [Security considerations](#security-considerations)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)
- [License](#license)

## What's inside

| Component           | Version                      | Role                                                                    |
| ------------------- | ---------------------------- | ----------------------------------------------------------------------- |
| Ubuntu              | 26.04                        | base image                                                              |
| Node.js             | [pinned LTS](Dockerfile)     | runs the CDP gateway (newest LTS line)                                  |
| Chrome for Testing  | [pinned stable](Dockerfile)  | the automated browser, Google's official build of the Stable channel   |
| Selkies             | [pinned release](Dockerfile) | HTML5 remote desktop (web client, signaling, streaming)                 |
| nginx               | Ubuntu package               | front door: web UI (HTTP/HTTPS) + CDP endpoint, WebSocket-capable       |
| labwc               | Ubuntu package               | headless Wayland desktop, the default (`DISPLAY_BACKEND=wayland`)       |
| Xvfb                | Selkies bundle               | patched XLibre Xvfb for X11 (`DISPLAY_BACKEND=x11`: zero-copy `SELKIES-FRAMEBUFFER` / glamor + DRI3) |
| PulseAudio          | Selkies bundle               | audio server for the stream (bundled daemon + modules)                  |

nginx is the single public front door and every proxy speaks WebSocket (required by both CDP and Selkies signaling). Nothing behind it listens on a TCP port, not even on loopback: Selkies, the console, CDP and the auth service sit on unix sockets in `/tmp/agentene` (`selkies.sock`, `console.sock`, `cdp-gateway.sock`, `auth.sock`), and the browsers speak CDP with the gateway over a pipe (`--remote-debugging-pipe`) — they have no DevTools port at all. A loopback port would be reachable from inside the browser: a page opened at its address could talk to what listens there past nginx's login and the gateway's checks.

With web login enabled, nginx sends desktop WebSocket upgrades to the gateway on `desktop-ws.sock`. The gateway can close a signed-out viewer’s stream on both ends. In WebRTC mode only signaling passes through this relay. Desktop HTTP and desktops with web login disabled go directly to Selkies.

## Quick start

### Docker Compose

Needs Docker with Compose v2.24 or newer (the host-networking overlay uses the `!reset` tag, which older versions cannot parse).

```bash
git clone https://github.com/agentene/browser.git
cd browser

cp .env.example .env        # optional — defaults work out of the box
docker compose up -d --build
```

Then:

* **Desktop stream**: <http://localhost:8080/browser/> — the Chromium window, live.
* **Console**: <http://localhost:8080/console/> — browser management and settings, available with desktop streaming disabled too.
* **CDP endpoint**: <http://localhost:9222/json/version> — for Playwright et al.

Useful commands:

```bash
docker compose logs -f            # follow logs
docker compose exec browser bash  # shell in the container
docker compose down               # stop and remove the container (and compose's network)
```

### Plain docker run

```bash
docker build -t agentene/browser .

docker run -d --name agentene-browser \
  --restart always \
  -e LISTEN_ADDR=0.0.0.0 \
  -p 127.0.0.1:8080:80 \
  -p 127.0.0.1:9222:9222 \
  -v "$PWD/browser:/browser" \
  agentene/browser
```

Any argument other than the implicit `start` is exec'd instead of the supervisor, e.g. `docker run -it agentene/browser bash` drops to a shell.

## Ports

With Compose, configure just three access ports in `.env`; the same settings work in bridge and host modes:

| Service | Variable | Default access port |
| --- | --- | --- |
| Web UI (HTTP) | `HTTP_PORT` | `8080` |
| Web UI (HTTPS, opt-in) | `HTTPS_PORT` | `8443` |
| Chromium CDP | `CDP_PORT` | `9222` |

* **Bridge (default):** Docker publishes these ports on the host's `LISTEN_ADDR` and maps them to the container's HTTP / HTTPS / CDP ports (`80` / `443` / `9222`). The container listens on `0.0.0.0` to receive forwarded traffic; peers on the same Docker network still use the container ports.
* **[Host network](#host-network-compose):** nginx listens on the chosen access ports directly on the host's `LISTEN_ADDR`; there is no port mapping. Switching modes keeps the access URLs the same.

`LISTEN_ADDR` defaults to `127.0.0.1` when unset or empty. For access from other machines, set it to the desired host IP or to `0.0.0.0` for all IPv4 interfaces. Use IPv6 addresses bare (`::1`) or in brackets (`[::1]`). It is a literal address without a port, validated at start: `1.2.3.4:5`, `[::1]:443` or a malformed IPv4 stops the container with a clear error.

For example, `HTTP_PORT=18080` makes the console available at `http://localhost:18080/console/` in either mode. HTTPS is off by default: use `compose.https.yaml` to enable and publish it in bridge mode, or `ENABLE_HTTPS=true` in host mode (see [HTTPS](#https)).

With plain `docker run`, the same three variables set the listener ports directly and default to `80`, `443` and `9222`. To reach the console on host port `18080`, use `-e LISTEN_ADDR=0.0.0.0 -p 127.0.0.1:18080:80` in bridge mode or `--network host -e HTTP_PORT=18080` in host mode.

`PORT_FORWARDS` can add extra listeners that proxy to sibling containers — see [Docker network (compose)](#docker-network-compose).

## Connecting Playwright over CDP

The image exposes Chromium's DevTools protocol through nginx, so any CDP client on your host (or anywhere reachable) can drive the browser. You do **not** need Playwright browsers installed locally.

```bash
npm init -y && npm i playwright
node examples/connect-playwright.mjs https://example.com
```

<details>
<summary>examples/connect-playwright.mjs (essence)</summary>

```js
import { chromium } from "playwright";

const browser = await chromium.connectOverCDP("http://localhost:9222");
const context = browser.contexts()[0];            // reuse default context
const page = context.pages()[0] ?? await context.newPage();

await page.goto("https://example.com");
console.log(await page.title());
await browser.close();  // closes the CDP session, not the browser
```

</details>

Notes:

* The default context uses the **persisted profile**, so logins and cookies carry over between runs.
* `curl http://localhost:9222/json/version` is the quickest health check.
* Puppeteer works the same way: `puppeteer.connect({ browserURL: "http://localhost:9222" })`. Its `browser.close()` sends CDP `Browser.close`, which would close the shared main browser for every other client (leaving the container and gateway running); the gateway answers it instead and closes only that client's connection, as `browser.disconnect()` would. `CDP_ALLOW_BROWSER_CLOSE=true` passes it through.
* Once a [CDP API key](#login-and-cdp-api-key) is set, pass it as a header: `chromium.connectOverCDP(url, { headers: { Authorization: "Bearer <key>" } })` (Puppeteer: `connect({ browserURL, headers })`; `examples/connect-playwright.mjs` reads `CDP_API_KEY`). Without one the endpoint stays open, as before.
* Web pages cannot use the CDP API: the gateway refuses (403) every CDP request that carries an `Origin` header — the WebSocket handshake or `fetch` of a page in some browser, checked like Chromium's `--remote-allow-origins` — and every request whose `Sec-Fetch-Site` is anything but `none`: a page's request is cross-site, same-site, or — after DNS rebinding, a site pointing its own name at the container — same-origin, and that last one carries no `Origin` at all. So no site that you (or the container's own browser) has open can take over the browser, with or without an API key. CDP clients such as Playwright and Puppeteer send neither an `Origin` nor `Sec-Fetch-*` headers and are unaffected, and so is opening `/json/version` in the address bar (`Sec-Fetch-Site: none`). To let a page in (e.g. a DevTools frontend: `devtools://devtools`), list its origin in `CDP_ALLOW_ORIGINS`. A few non-browser clients send an `Origin` anyway — Python's `websocket-client` does unless given `suppress_origin=True` — and get 403, just as from Chromium itself since version 111; the gateway log names the origin.
* `/json/new` takes `PUT` only, as in Chromium itself (`GET` gets 405), so a mere link or image cannot open tabs.
* **Local files stay in `CDP_FILE_DIRS`** (default `/browser/downloads`, `./browser/downloads` on the host). A CDP command that makes the browser read a file by its path (a file input's `DOM.setFileInputFiles`, a drop, a PWA launch, an unpacked extension) is refused unless the file lies inside one of them; uploads Playwright sends as buffers (`setInputFiles({ name, mimeType, buffer })`) are not affected, and neither are paths on the client's machine, which never existed in the container. A download directory a client names elsewhere (Playwright's `connectOverCDP` names a temp directory of the client machine) is redirected into the first of them, which is also where the browsers' own downloads go.
* **`Target.exposeDevToolsProtocol` is refused** (whatever `CDP_FILE_DIRS` / `CDP_ALLOW_BROWSER_CLOSE` say): it gives a page's script a CDP channel of its own to the browser, which none of the checks above would ever see. For the same reason the browsers have no DevTools port (a page opened at its address could use it) and the gateway drives them over a pipe; `/json/*` is made by the gateway from CDP (`/json/protocol` is captured from the browser binary at image build). A DevTools window opened in the browser has such a channel as well — `CHROMIUM_ALLOW_DEVTOOLS=false` blocks them.

## CDP gateway (isolated contexts with your logins)

An *isolated* CDP client — `browser.newContext()` in Playwright, or a [playwright-cli](https://github.com/microsoft/playwright-cli) session with `"isolated": true` — normally gets a blank in-memory context: none of the logins in the persisted profile. Here a gateway that always sits in front of the CDP port backs every such context with **its own browser** instead: a separate Chromium running on a clone of the main profile. Each isolated context starts out logged in wherever the main browser is, yet nothing it does reaches the main browser or any other isolated context.

Clients need **no changes**: they keep connecting to `http://localhost:9222`. For example, this playwright-cli config gives every `-s=<session>` its own logged-in isolated context:

```json
{ "browser": { "browserName": "chromium", "isolated": true, "cdpEndpoint": "http://localhost:9222" } }
```

> [!TIP]
> Playwright gives every new context a default 1280×720 viewport, and the page then reports a 1280×720 *screen* as well, unlike the main browser's real one. Sites with risk control (shopping, banking) may take that for a different device and flag the login. Add `"contextOptions": { "viewport": null }` to the `browser` block so an isolated context uses its real window size, as the default context does.

How it works:

* nginx forwards the CDP port to a small gateway (`/usr/local/lib/cdp-gateway/gateway.mjs`).
* Clients that use the default context (`browser.contexts()[0]`) pass straight through to the main browser, unchanged.
* When a client creates a new context, the gateway answers `Target.createBrowserContext` itself:
  * it copies the profile, minus caches and the open tabs — an isolated context starts with no pages, like any new context. The copy is a reflink (instant, copy-on-write) since the profile (`/browser/user-data`) and the clones (`/browser/contexts`) share the `/browser` mount, on an XFS or btrfs host; otherwise it is a full copy. The gateway log (`/tmp/cdp-gateway.log`) says which one at startup;
  * starts a Chromium on the copy;
  * copies the live cookies (HttpOnly and session cookies included) and the live localStorage of the origins open in the main browser on top, since Chromium writes both to disk only lazily;
  * routes that context's traffic to the new browser.
  * This takes about 0.2–0.3 s.
* The context keeps its profile even while its browser process is stopped. Closing the context or disconnecting the client (`playwright-cli -s=… close`) destroys it: the process is stopped and its clone deleted. The next session gets a fresh clone, so it always has the main browser's current logins.
* Every isolated context inherits everything in the profile (cookies, localStorage, IndexedDB, service workers, extensions…) at the moment it starts. Later changes in the main browser do not flow into a running isolated context, and changes in one never flow back.

The CDP console lives at **`http://localhost:8080/console/`**, on the web HTTP/HTTPS listeners and protected by the built-in login. The gateway serves it on `console.sock`, sharing browser state with its separate CDP listener. `CONSOLE_SUBPATH` controls its public prefix; console URLs in this guide use the default `/console`. It shows the main browser and every isolated context as a card: on the left a live thumbnail of the tab in front with its title on a banner across the bottom, on the right a scrollable list of all its open tabs with the one in front highlighted. The console and sidebar follow Chrome’s selected tab by its unique ID, including when several tabs share the same title and URL. Clicking a tab in the list (or the thumbnail) switches the browser to it and raises its window. The card of the browser whose window is in front on the desktop — what the Selkies stream shows — glows softly and has *Showing* in place of its *Show* button. The cards update live: the page holds a WebSocket (`/console/ws`) over which the gateway pushes only what changed — tabs opened, closed or renamed, another tab in front, a new thumbnail (only while a console is open; at most every 2 seconds for the browser in front on the desktop, every 20 seconds for the others). Each card also offers two actions:

* *Show* raises that browser window in the Selkies stream. A stopped context instead offers *Start browser*.
* *Delete* force-closes an isolated context and disconnects its client. It asks for confirmation only while that context has a connected CDP client; the main browser's *Stop* button follows the same rule. Idle clients and direct tab connections count too.

When a browser has several windows, the gateway reads the last focused window ID through a temporary hidden CDP target of type `other`. Chrome keeps it outside the tab strip, and the gateway releases it when observation ends.

The header’s **+** icon button (*New browser*) opens an independent browser on a clone of the main profile, with a blank tab. It shares the **Maximum running isolated browsers** limit with CDP-created contexts and stays alive when the console disconnects; delete its card to stop it and remove its clone. Hovering or focusing a tab reveals its **×** button inside the right edge without changing the row width (always visible on touch devices); otherwise the title uses the full row width. The button closes only that tab (including tabs used by automation). Both actions are available in the sidebar too; `CDP_CONSOLE_ACTIONS=false` hides them and disables their API routes. When creating, starting or bringing a browser forward fails, the console shows the reason — the running limit is reached, the browser did not start — instead of a generic error.

Closing a context's last window in Selkies, or its last tab, clears its tabs and stops the browser process, freeing its running slot. Its context, profile (including cookies and localStorage) and owning CDP connection remain. The console and sidebar show **closing**, **stopped** and **starting** without a tab count. A stopped card offers **Start browser**, which opens a fresh window with exactly one blank tab, without restoring closed tabs; **waking** is reserved for hibernation. A CDP command can also restart the same context; `newPage()` creates one new page. **Hibernate** instead saves the open tabs before stopping, and **Wake** restores them. Closing one of several windows leaves the others running. A newly created context with no pages stays running for client setup. Additional incognito contexts or active CDP state that cannot survive a restart keep an empty browser running. Stopped profiles remain until deletion, client disconnect or container restart; the retained-hibernation limit applies only to hibernated profiles.

Each isolated context gets its own browser frame color, matching its console card, so windows on the desktop are easy to tell apart. The console pages get their state only over the `/console/ws` WebSocket: a full snapshot on connect, then changes; their actions are plain HTTP calls under `/console/api/`, and every write (`POST`/`PATCH`/`DELETE`) needs an `X-CDP-Console: 1` header, which no cross-site form can send. The console (and the sidebar below) speaks English and Simplified Chinese: under the default `Auto` language setting it follows the viewer's browser language (`Accept-Language`), and choosing an explicit language in the settings page (the gear in its header) saves `browser.language` on the server for both the console UI and new browser launches.

Click the header’s gear to replace the browser cards with a settings page, keeping the header in place. Its fields scroll above a fixed footer: **Restart** on the left, **Save and apply** and **Cancel** on the right. Language, *Raise the most recently active window* and *AI input display* stay unchanged until **Save and apply**, which applies them without restarting. **Cancel**, the gear again, or Escape returns to the cards and discards those pending edits; closing the sidebar also discards them. The *Access* controls keep their own dialogs and save independently: cancelling the settings page does not undo an account or API key change already saved there.

**Restart** immediately restarts the entire container, without a confirmation dialog or saving pending edits. It disconnects CDP clients and removes isolated contexts; the main browser closes normally to flush its profile. The page waits for the gateway to return, then reloads. This uses Docker’s restart policy: Compose already sets `restart: always`; with `docker run`, set `--restart always` (without a restart policy the container stops and stays stopped). `CDP_CONSOLE_RESTART=false` hides the button and disables the restart API. `GET /console/api/restart` reports `{ "enabled": true|false }`; `POST` accepts a restart with HTTP 202 and `{ "ok": true }`, using the same web login and `X-CDP-Console: 1` header as other console writes.

A browser window that opens on the desktop — e.g. the window of a new isolated context — comes to the front by default, as window managers do. Turn off *Raise the most recently active window* in the same settings page and new windows open behind the one in front instead, so an automation run does not take over the window you are watching; *Show* still brings any window forward. It applies to the windows opened from then on, and is saved on the server: the console's settings live in `/browser/settings/settings.json` (a JSON object by section, e.g. `{"desktop": {"raiseNewWindows": false}}`) on the `/browser` mount, so they survive container restarts and re-creation; they have no environment variables, and the console's `GET` / `PATCH /console/api/settings` read and change them. The switch is available when the desktop service is enabled. On Wayland labwc lowers the new window as it maps, before its first frame; on X11 the screen follower stands in for the missing window manager (Chromium asks it to activate a window instead of raising its own), so nothing gets switched back after the fact. With the switch on, the console leaves a window it has just opened to labwc, which brings it to the front by itself.

The same console also sits **next to the live desktop**: move the pointer to the right edge of the Selkies page and click the handle that appears (on touch screens it always shows). Drag the sidebar's left edge to resize it, up to half the page or 1000px, whichever is less (remembered per browser); its cards follow the width, side by side once there is room. The sidebar has the cards and actions of `/console/`; *Show* raises the window right in the stream you are watching. nginx injects the sidebar script (`cdp-gateway/panel.js`) into the Selkies page and uses the same `/console/api/` and `/console/ws` endpoints as the standalone console, independently of `BROWSER_SUBPATH`. Both follow the built-in login; the WebSocket also only accepts pages of the same origin. The sidebar is available whenever Selkies is on; without CDP it offers settings only.

**Seeing what an AI agent does.** CDP input (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Input.insertText`, …) goes straight into the page: the stream shows the page react — hover styles, clicks, typed text — but no pointer moves and no key shows, and native popups follow the desktop's own pointer (a tooltip opens where it rests, not where the agent points). So the Selkies page also draws the CDP clients' input over the stream (**AI input display**, on by default): a colored pointer per CDP connection (`AI #1`, `AI #2`, …) where it points, a ring for each click (dashed for a right click, `×2` for a double click), an arrow for the wheel, and a line at the bottom left with the key combos it presses (`Ctrl+A`, `Enter`) and the text it types. The gateway sees every client command on its way to the browsers, so this needs no change to the clients or the pages — nothing is injected into them; it maps the viewport's CSS pixels onto the desktop from the window's bounds and the page zoom, and holds each mark back about the stream's latency so it moves with the picture.
* Text typed into a password, one-time-code or card field (or anywhere inside a frame, where the focused field cannot be told) always shows as `••••` with a count — whatever moved the focus there, a client's `fill()` included. **AI input display** = `keys` shows only a count for all text; `off` turns the overlay off (the script remains available for live re-enabling, but the gateway watches and sends no input).
* Pointer input the stream does not show — into a background tab, a window behind the one in front — draws no pointer; a badge says where the agent is working instead, and its keys and text name that tab on their card — its title, the browser (`main`, `context-1`, …) when that window is not the one in front, the site when two tabs share the title: `AI #2 (context-1 › Pull requests)`.
* The CDP console (the sidebar and `/console/`) marks the tabs the agents work in with the same numbered, colored `AI #2` tag — on the tab in its list and on the browser's card, where a click brings that tab up — for a minute after the agent's last input.
* It reaches the sidebar's users only (the built-in login; the overlay's WebSocket is `/console/overlay`, same origin), and **AI input display** controls it for all viewers. The old per-browser visibility preference is no longer used. With nobody watching it costs nothing; while someone does, the gateway asks each page it draws for at most once a second where it sits.
* What is masked and where the page sits is asked of the page itself, in an isolated world: a page's own scripts can neither see the question nor answer it in place of the DOM.
* Limits: a client that emulates a viewport (`Emulation.setDeviceMetricsOverride`, e.g. Playwright's `viewport` option — every new Playwright context gets one by default) has its pointer drawn where that viewport sits on the window, at the top of the content area, dashed as approximate; a click done by script (`element.click()` through `Runtime.evaluate`) is no input and shows nothing.

**The main browser belongs to the gateway.** The gateway — not the browser — is the long-running service the container supervises: it launches the main browser as its own child, so closing the browser (its window, **Stop** on its card, a client's `Browser.close` with `CDP_ALLOW_BROWSER_CLOSE=true`) or a browser crash leaves the container running; its CDP clients without an isolated context get disconnected. The container starts without a main browser, so an idle container runs no Chromium at all. A stopped main browser starts on demand:

* when a CDP client uses the default context (`/json/new`, `browser.contexts()[0].newPage()`, any command for the main browser's pages). Connecting alone does not start it: while it is stopped the gateway answers the client's handshake (`/json/version`, `Browser.getVersion`, `Target.setAutoAttach`, …) itself and replays that setup once the browser is up, so clients need no changes — the first command that needs it just waits the second or two it takes to start. A client that works in isolated contexts only (`browser.newContext()`, playwright-cli) never runs it. One thing to know: a client connecting while it is stopped sees no pages until it opens one (`(await browser.pages())[0]` is empty — use `pages()[0] ?? newPage()`);
* with **Start browser** on the main browser's card in `/console/` or the Selkies sidebar.

**Stop** closes it the way closing its window does, so cookies and the session are saved to the profile first. Listings (`/json/list`) and the console do not start it, so health checks leave a stopped browser stopped.

**Isolated contexts do not hang off the main browser.** Each is a browser process of its own, the gateway's child like the main one, so the main browser closing (its window, **Stop**, a crash) leaves them — and their clients' connections — running: such a client is told its main-browser pages are gone (`Target.detachedFromTarget` / `Target.targetDestroyed`, as when they close), its commands in flight there fail, and its isolated context goes on. If it uses the default context again later, the main browser is started again for it. A client without an isolated context is disconnected, as before.

The main browser stays running when idle. Use **Stop**, close its last window, or send a permitted CDP browser-close command to stop it. The desktop stack (Xvfb or labwc, PulseAudio, Selkies) keeps running; without a viewer it costs little. With no browser window open the stream shows the desktop background: the picture that ships with the image (`entrypoint/assets/desktop-background.png`), centered at its own size on a neutral gray — drawn by `swaybg` on Wayland and by a native Cairo/Xlib helper on X11; it is fixed, not a setting.

The background's pixel storage is bounded by the picture dimensions, including at 4K and fractional output scales. Wayland uses a single color pixel stretched over the output plus an image-sized subsurface; the pinned `swaybg` build applies [`patches/swaybg-center-surfaces.patch`](patches/swaybg-center-surfaces.patch) and retains the checked [`memfd` allocations](patches/swaybg-memfd.patch). X11 uses a tiled 1×1 root pixmap and an image-sized window that passes input through and stays below the browsers; its native helper needs no resident Python PNG decoder. Resizing repositions or crops the picture without allocating a full-screen background bitmap. Docker's default 64 MiB `/dev/shm` is sufficient for the background; the desktop, browser and encoder still need their own memory.

**Hibernation at capacity.** **Capacity overflow policy** = `hibernate` (default) allows more isolated browsers than **Maximum running isolated browsers** to exist. Before creating or waking another browser, the gateway first selects an eligible browser with no open tabs; if several are empty, it selects the least recently used one. If no eligible browser is empty, it selects the least recently used eligible browser regardless of tab count. It gracefully closes that browser, retaining its profile and saved tabs. Starting, waking and still-exiting browsers occupy a running slot; the main browser is excluded. Set **Capacity overflow policy** = `reject` to restore the previous capacity error.

* The console and sidebar show running and hibernated counts, saved tabs, **Hibernate** and **Wake**. The tab list stays in place, in the same order, throughout hibernation and wake. Native restoration opens the saved windows directly, without briefly adding and closing a blank tab. Clicking a sleeping card or tab also wakes it. Console refreshes and thumbnails do not keep a browser active; LRU follows client CDP commands and explicit console actions.
* The CDP connection, context alias and top-level Playwright `Page` objects stay alive during hibernation. A command that needs the browser wakes it; `context.pages()` is a local list and does not. With existing tabs, unmodified playwright-cli `tab-list` wakes without adding a blank tab, while `tab-new` (with or without a URL) creates exactly one additional tab. Closing the last tab with `tab-close` stops the process and retires that Page, including immediately after waking; `tab-new` restarts the same context with one new tab. No new `open` is needed. An originally empty context keeps the CLI's usual default-page behavior.
* The gateway restores Playwright's utility world in frames that Chrome has already loaded. On the first `playwright-cli tab-select` after wake, the CLI can query WebMCP tools in the Chrome New Tab page's background frame.
* While the card shows **Hibernating**, client commands that need Chromium receive a CDP error. Once it shows **Hibernated**, a new command on a saved page can wake it immediately. The gateway records the trigger in `/tmp/cdp-gateway.log`, for example `waking (console focus)` or `waking (CDP Runtime.evaluate)`.
* The document reloads: JavaScript memory, old JSHandle/ElementHandle objects, child-frame and worker identities do not survive. The reload can interrupt in-flight commands and navigation-dependent reads. Reading an old response body or JS handle, answering a closed dialog, or replying to an old intercepted request returns a protocol error and leaves the browser asleep. Interception for new requests during restoration still works. The gateway rebuilds recognized Playwright helpers and declarative settings, never arbitrary business evaluations or input actions. Compatibility tests cover CLI 0.1.23 and 0.1.24; an unrecognized helper prevents hibernation until gateway compatibility is updated.
* Chrome's session restoration is preferred. A temporary, random sessionStorage key verifies tab identity (duplicate URLs remain distinct); the key is removed after native restoration. Deferred tabs load in the background for identity checks without being activated, preserving Chrome's selected tab in each window; slow startup gets a 15-second identity-check budget. This is a polling budget, not a limit on the entire wake operation. If identity cannot be verified, a tab cannot store the marker, or request interception / business init scripts / custom headers or user-agent must be installed before navigation, all tabs are restored from their URL snapshots instead. This fallback preserves the profile but does not promise tab history or sessionStorage. Failure is shown on the card, and a failed native restore is also logged in `/tmp/cdp-gateway.log`; a failed wake keeps the saved profile for retry.
* Browsers containing additional incognito contexts, direct page-WebSocket clients, non-flat CDP sessions, active debugging/recording, or unsupported helper state cannot hibernate. If no eligible browser remains, creation or wake returns a capacity error. Stop those sessions, close another browser, or increase the limit.
* **Maximum retained hibernated browsers** = `16` bounds the number of sleeping profiles, **not disk bytes**. Above it, the oldest sleeper is permanently deleted and its owning CDP connection disconnected; console-created browsers are included. `0` retains none. A client disconnect or `context.close()` still deletes its profile immediately. Console-created browsers otherwise live until deleted. All isolated profiles, including sleepers, are discarded on container restart.

Limits:

* Each running isolated browser typically uses a few hundred MB of RAM. Hibernation trades restart latency and page memory for fewer running processes.
* CDP carries no session names, so an isolated context is tied to one connection. Reopening a playwright-cli session with the same name gets a new one, not the old one.
* Only the *first* isolated context of a connection gets its own profile-cloned browser. Further `browser.newContext()` calls on the same connection — also ones made at the same time, e.g. in a `Promise.all` — create plain incognito contexts inside that browser, without the logins; open a new connection for another logged-in context.
* The profile is copied while the main browser runs. Cookies and the localStorage of open origins are re-synced live (see above), but other databases (IndexedDB, the history, …) are copied as they are on disk at that moment, so a write the main browser makes during the copy may be missing or, rarely, half there in the clone.
* A per-context `proxy` (`browser.newContext({ proxy })`, CDP's `proxyServer` / `proxyBypassList`) becomes the isolated context's own: its browser starts with `--proxy-server` / `--proxy-bypass-list` (after `CHROMIUM_EXTRA_ARGS`, so it wins over a proxy set there), and a proxy login works as usual. A malformed one fails the context. Other options of a fresh context do not apply: an isolated context runs with the main browser's settings.

## Watching the desktop

Open <http://localhost:8080/browser/>. Selkies streams the virtual display (with audio) straight into the browser tab — keyboard and mouse input go to the container. Chromium always runs with desktop windows, so automation can be watched in the stream. Click **Start browser** in the sidebar to begin manual browsing. Set **Browser language** in the web settings; manage startup pages in Chrome’s own **Settings → On startup**.

The desktop tab uses the Chrome icon and shows **Browser** in English or **浏览器** in Chinese, following the console language.

With the default web login enabled, the first visit asks you to create an administrator account. See [Login and CDP API key](#login-and-cdp-api-key).

### Serving under a subpath

Set the desktop and console prefixes independently in `.env` or the shell. The image supplies defaults when they are unset; Compose passes through configured values, including empty ones. Leading and trailing slashes are optional, and nested paths are supported:

```bash
BROWSER_SUBPATH=/tools/browser
CONSOLE_SUBPATH=/tools/console
```

The desktop's page, assets, API and WebSockets live under `/tools/browser/`. The console and sidebar use `/tools/console/`, including `/tools/console/__auth/` for their shared login, account controls and session renewal. nginx redirects either slash-less entry URL to its directory form.

`CONSOLE_SUBPATH` defaults to `/console`; an explicitly empty value or `/` puts it at the site root. `BROWSER_SUBPATH` defaults to `/browser`; an explicitly empty value or `/` puts the desktop at the site root. With Selkies enabled, the two prefixes must differ. One may be nested inside the other, provided it does not shadow the containing application's API or resources. If one application is at the root, it supplies `/`; otherwise `/` opens the desktop when enabled, or the console when streaming is disabled.

An outer reverse proxy must forward both namespaces **unchanged**, including the console's `__auth/` routes, preserve WebSocket headers, and pass `X-Forwarded-Proto` when terminating TLS. The example above can share one proxy location:

```nginx
location /tools/ {
    proxy_pass http://docker-host:8080;   # no URI part -> path kept as-is
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 86400s;
}
```

## Login and CDP API key

The standalone console and the desktop sidebar share the same web login. `ENABLE_AUTH=true` (the default) requires a session for both. With `ENABLE_AUTH=false`, both open directly, even when `auth.json` contains an account. Re-enabling web login uses the saved credentials.

* **First visit.** When web login is enabled and no account exists, both pages require you to create an administrator account. User names must be 1–32 characters and passwords 4–32 characters. These limits apply when creating or changing credentials. Older accounts with longer credentials can still sign in. This also applies to installations that previously skipped setup. Use the **setup code** from the container log (`docker compose logs browser`). A new code is generated on each start with web login enabled unless you set `AUTH_SETUP_CODE`. For scripted setup, send `{"code":"…","username":"…","password":"…"}` to `POST <web origin>/console/__auth/api/setup`.
* **Login.** With a login, every desktop and console request (pages, APIs, sidebar and WebSockets) on the web listeners needs a session. Without a session, the requested page prompts for the username and password (HTTP 401). The session is an `HttpOnly`, `SameSite=Lax` cookie valid for 7 days and renewed automatically: every open web UI or console page — an idle background tab included — gets it a fresh cookie about once a day, so it only expires 6–7 days after the last page was closed. Any number of browsers can be signed in at once; the desktop and console share the same web session. Cross-origin writes and WebSockets that carry it are refused (403). After 10 failed passwords from one address within 15 minutes that address gets 429 until the window ends. Signing out ends the session on the server too: a copy of its cookie stops working at logout (the server remembers signed-out sessions until it restarts, i.e. with the container).
* **CDP API key.** In either web login mode, a configured key is required for CDP discovery (`/json/*`) and every CDP WebSocket handshake (`/devtools/*`). Send `Authorization: Bearer <key>` or `X-API-Key: <key>`. A missing or incorrect key returns HTTP 401, even with a valid web session cookie. With no key configured, CDP clients can connect without one.
* **Access settings.** Open the gear in the console or the desktop sidebar. With web login enabled, **Login → Change…** requires the current password, a user name and a new password. Saving keeps this login and its open tabs connected. Other logins immediately lose their Selkies video, audio and input connections, and their open desktop, console and account pages show the login form at the same URL. **CDP API key → Change…** lets you enter or generate a key, copy it, or leave it empty to remove it. With web login enabled, key changes require the current password. With web login disabled, replacing or removing an existing key requires the current key. The account page at `<web origin>/console/__auth/` offers the same controls. The key control appears when CDP is enabled.
* **Storage and recovery.** `/browser/settings/auth.json` on the persistent mount (mode 0600) holds the salted scrypt password hash, SHA-256 API key hash and session secret. Copy the API key when you set it. To reset access after losing the password, delete this file. This also removes the CDP key and invalidates all sessions. With web login enabled, the next visit prompts for setup using the current container’s setup code. An unreadable file locks CDP and any enabled web login until the file is repaired or deleted.

The web login applies to the desktop and console listeners. `PORT_FORWARDS` listeners are outside its scope.

The built-in login is the only gate: Selkies' own Basic Auth and master token stay disabled (since 0.1.7). `SELKIES_BASIC_AUTH_PASSWORD`, `SELKIES_ENABLE_BASIC_AUTH`, `SELKIES_MASTER_TOKEN` and `--enable-basic-auth` / `--master-token` in `SELKIES_EXTRA_ARGS` are ignored — a deployment that relied on the Selkies password now gets the setup form instead.

## Configuration

### Web settings and upgrade migration

Configure browser, capacity, desktop and AI input preferences in **Settings** in either the console or the sidebar. Each row has its label on the left and its control aligned to the right edge of the group. Click anywhere in a dropdown to open it, or click a checkbox or its label to toggle it. The preferences persist on the mount at `/browser/settings/settings.json`. A file that is not a JSON object is kept aside as `settings.json.corrupt-<timestamp>`: the defaults take effect, the settings page says so (*Settings file*), and the next save writes a fresh file. **Save and apply** submits your draft and **Cancel** discards it. Most changes take effect on save. A note under the field tells you if a change applies to newly started browsers or requires restarting the container with **Restart**.

| Removed environment variable | Web setting | Default | Application |
| --- | --- | --- | --- |
| `CHROMIUM_LANG` | Language (interface and browser) | Auto | Interface and new browser processes after saving; no container restart |
| `CDP_CONTEXTS_MAX` | Maximum running isolated browsers | `4` (range 1–100) | Live; existing running browsers are not stopped on save |
| `CDP_CONTEXTS_OVERFLOW` | Capacity overflow policy | `hibernate` | Live; hibernate / reject |
| `CDP_CONTEXTS_HIBERNATED_MAX` | Maximum retained hibernated browsers | `16` (range 0–200) | Live; confirm the removal list when lowering below current usage |
| `CDP_INPUT_OVERLAY` | AI input display (all viewers) | `text` | Live; off / keys / text |
| `SCREEN_GEOMETRY` | Background browser resolution | `1920 × 1080` | Container restart; presets: 720p / 1080p / 1440p / 4K, depth fixed at 24 |

**Migrating existing environment settings:** the variables above no longer work in `.env`, Compose, or `docker run -e`. Startup logs identify them, but their old values are not imported; configure them in the web UI. Existing console settings and login state are retained; unset preferences use the defaults above. Deployment settings remain in the environment.

The autostart, startup-page, headless, rendering-policy, idle-close, audio-startup and resize controls have been removed from web settings too. Their old environment variables (`CHROMIUM_AUTOSTART`, `CHROMIUM_START_URL`, `CHROMIUM_HEADLESS`, `CHROMIUM_GPU`, `CHROMIUM_IDLE_TIMEOUT`, `SELKIES_AUDIO_ON_START`, `SELKIES_ENABLE_RESIZE`) are ignored. Main browsers start on demand, Chrome owns their startup pages, browsers always use the virtual desktop, and rendering automatically uses available hardware with software fallback. `--headless` in `CHROMIUM_EXTRA_ARGS` is rejected.

**Background browser resolution** is a single dropdown used at container startup and before launching a browser with no viewers. While viewing, the shared desktop follows the viewing window; page layouts and screenshots can change with it. Automatic resizing is always enabled and locked, and manual-resolution overrides (including `SELKIES_MANUAL_*` and related extra arguments) no longer apply. Valid saved width/height pairs migrate to the new resolution setting; an existing custom size remains available as a saved choice. Removed settings are ignored and cleaned from the file on the next save.

With CDP disabled (`ENABLE_CDP=false`), the console and web sidebar offer language and desktop settings without starting Chromium or exposing CDP. With Selkies disabled, the HTTP/HTTPS console, login and virtual desktop remain available; `/` opens the configured console entry; AI input display is unavailable because there is no stream. Audio starts on by default; viewers can turn it off or on with the Selkies audio button.

**Language** is one shared dropdown for the console/sidebar interface and Chrome, with **Auto** first and selected when no language has been saved. Auto uses the first entry of the calling browser's `Accept-Language` header, without searching later entries for a supported translation or sorting by quality weights. The interface currently supports `en-US` and `zh-CN`; other languages use English text while Chrome still receives the chosen language. Each new or woken browser process resolves Auto from the request or CDP connection that starts it. Missing, wildcard or invalid first entries use `en-US`. Running browsers keep their language. Saving an explicit language synchronizes the open consoles; Auto lets each viewer follow their own header. Existing saved browser languages are retained; the former local interface-language preference is ignored. Shared interface translations live in [`cdp-gateway/i18n.js`](cdp-gateway/i18n.js).

On upgrade, the gateway caps previously valid limits at 100 running browsers and 200 retained hibernated browsers. It writes the adjusted limits to disk the next time you save a change.

The retained-sleeper cap is shown only when the overflow policy is **Hibernate idle browsers**. Choosing **Reject new browsers** hides it and preserves its saved value. Lowering the cap first displays the browsers to delete; confirmation saves the change and removes them. A changed list requires confirmation again. Concurrent edits return a revision conflict and retain the draft for review. A persistence failure applies nothing; application failures identify saved and unapplied fields separately. Restarting removes all isolated browsers, including sleepers.

Settings API: `GET /console/api/settings` returns `values`, `effective`, `revision`, `pendingRestart`, `errors`, `capabilities`, `fields` and the request's detected `autoLanguage`. `PATCH` accepts `{ "revision": "<value from GET>", "patch": { "browser": { "language": "zh-CN" } } }`, with the login session and `X-CDP-Console: 1`. Revision conflicts return 409. Eviction previews also return 409 (`code: confirm_evictions`), with a browser list and a `confirmation` to include in the retry. Both console interfaces use this API on the web port.

Deployment parameters use environment variables. Manage runtime preferences in web Settings. With Compose, put deployment variables in `.env` (see [.env.example](.env.example)). Variables not explicitly listed in `compose.yaml` still reach the container through `env_file`, including native Selkies settings such as `SELKIES_MODE=webrtc` or `SELKIES_TURN_URL=...`.

`SELKIES_INTERNAL_PORT`, `CDP_INTERNAL_PORT`, `CDP_GATEWAY_INTERNAL_PORT`, `AUTH_INTERNAL_PORT` and `SELKIES_ADDR` are gone: the services behind nginx use unix sockets and the browsers a DevTools pipe (see [What's inside](#whats-inside)). A value still set is ignored, with a warning in the container log.

### Build arguments

| Arg | Default | Description |
| --- | --- | --- |
| `CHROME_VERSION` | `159.0.8154.112` | [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/) version (Stable channel by default; any version in the CfT known-good list works) |
| `NODE_VERSION` | `26` | Node.js major (kept in sync by [`update-chrome-node.mjs`](#keeping-versions-in-sync)) |
| `SELKIES_VERSION` | `2.3.1` | Selkies upstream release; its glibc release bundle (the standalone Rust server with `pixelflux`/`pcmflux`/`selkies-rtc` and the embedded HTML5 web client, plus the prebuilt webcam/gamepad interposers) is fetched from the GitHub release (see [`Dockerfile`](Dockerfile)) |
| `TZ` | `UTC` | container timezone, exposed as `ENV TZ` (runtime-overridable; Compose does not forward it as a build arg — a `TZ` in `.env` applies at the next start, without a rebuild) |

```bash
docker compose build --build-arg CHROME_VERSION=<version>
```

### Environment variables

**Service toggles**

| Variable         | Default | Description                                                           |
| ---------------- | ------- | --------------------------------------------------------------------- |
| `ENABLE_SELKIES` | `true`  | `true` \| `false` — `false` = skip desktop streaming + audio; keep the HTTP/HTTPS console and virtual desktop. Any other value (`1`, `yes`, `on`) stops the container at start |
| `ENABLE_CDP`     | `true`  | `true` \| `false` — `false` = skip Chromium + public CDP, keep the web settings service (remote-desktop-only container). Any other value stops the container at start |
| `CONSOLE_SUBPATH` | `/console` | Public prefix for the console, its API/WebSockets and shared `__auth/` routes; slashes optional, nested paths supported, explicitly empty = site root. See [Serving under a subpath](#serving-under-a-subpath) |
| `ENABLE_AUTH`    | `true`  | Require login for the desktop and console. `false` opens both directly. A configured CDP API key is enforced in either mode. See [Login and CDP API key](#login-and-cdp-api-key) |
| `AUTH_SETUP_CODE` | *(empty)* | Setup code for web login (8+ printable characters, no spaces). When web login is enabled, an empty value generates a random code in the container log on each start. Set it for scripted setup. |

**Ports**

For `HTTP_PORT`, `HTTPS_PORT` and `CDP_PORT` defaults and examples, see [Ports](#ports).

**Web UI / TLS**

| Variable                         | Default                                       | Description                                                                                                                                                                                       |
| -------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LISTEN_ADDR` | `127.0.0.1` | Access address; unset/empty means IPv4 loopback. Compose bridge mode uses it for host port binding (the container listens on `0.0.0.0`); host mode and plain `docker run` use it for every nginx listener (web UI, CDP, `PORT_FORWARDS`). `0.0.0.0` = all IPv4 interfaces. A literal address without a port — IPv4, bare IPv6 (`::1`) or bracketed (`[::1]`); `1.2.3.4:5`, `[::1]:443` and a malformed IPv4 are refused at start |
| `ALLOWED_HOSTS`                  | *(empty)*                                     | host names the web UI and the CDP port answer to, comma-separated (`.example.com` / `*.example.com` = its subdomains too), besides IP addresses and `localhost`; any other `Host` gets 421. Guards an open web UI / console (`ENABLE_AUTH=false`) against DNS rebinding — see [Security considerations](#security-considerations). All-hex names such as `cafe.de` are host names too, not IPv6 addresses: with a list set, they must be on it to be accepted. Empty = any host name |
| `ENABLE_HTTPS`                   | `false`                                       | `true` \| `false` — `true` = nginx also serves the web UI over TLS; see [HTTPS](#https) for publishing and certificates. Any other value stops the container at start                                                                                                                       |

**Extra port forwards**

| Variable        | Default   | Description                                                                                                                                                                                                                                                              |
| --------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PORT_FORWARDS` | *(empty)* | space/comma-separated `LISTEN=HOST:PORT` entries: nginx also listens on each `LISTEN` port and reverse-proxies it (WebSocket-capable) to `HOST:PORT` — typically a sibling container on the same docker network. Every entry is validated at start: the target must be `HOST:PORT` (DNS host name, IPv4 or `[IPv6]`, port 1–65535) and the listen port 1–65535 without leading zeros; a bad entry stops the container with a clear error instead of failing later in nginx. See [Docker network (compose)](#docker-network-compose) |

**Selkies**

The defaults favor reading and form entry. Full color keeps adjacent colored strokes distinct. For crisp text on high-density displays, leave HiDPI on and let the remote desktop follow the viewer. A fixed `SELKIES_SCALING_DPI` locks the scale, and CSS stretching can blur text. Existing viewers may have saved their own video settings in the Selkies sidebar.

With **Turbo** off, Selkies stops sending video once the picture settles. A blinking caret, an animation or a page update still counts as a change. Audio sends no Opus frames during sustained digital silence. Control messages, connection keepalives and bandwidth probes can still use the network.

| Variable                      | Default   | Description                                               |
| ----------------------------- | --------- | --------------------------------------------------------- |
| `SELKIES_ENCODER` | `h264enc` | Choose from `h264enc`, `h265enc`, `vp8enc`, `vp9enc`, `av1enc` and `jpeg` (WebSocket only). A single value locks the codec. A comma-separated list such as `h265enc,h264enc` lets viewers that cannot decode the first choice use the next one. |
| `SELKIES_EXTRA_ARGS`          | *(empty)* | extra CLI flags appended to `selkies` (Selkies' own auth stays off whatever they say — see [Login and CDP API key](#login-and-cdp-api-key)) |
| `SELKIES_MODE` | `websockets` | Select `websockets` or `webrtc` for streaming. WebRTC needs a non-loopback interface for ICE and may need a STUN/TURN server across NAT. |
| `SELKIES_FILE_DIALOGS` | `false` | Answer desktop portal file dialogs from the viewer. The container starts a private D-Bus session on demand. Saving to the viewer transfers the file once. If Chrome creates an empty file first, the viewer waits one second before fetching it. Choose **Session files** for apps that write later or keep editing the file. Automatic Chrome downloads still go to the configured download directory. |
| `SELKIES_VIDEO_FULLCOLOR` | `true` | Prefer 4:4:4 chroma. A viewer without decoder support can fall back to 4:2:0. On Intel/AMD GPUs without H.264 4:4:4, Selkies may switch to software x264. Set `false` to keep VA-API and eligible zero-copy capture. Chrome can still render on the GPU either way. |
| `SELKIES_USE_CPU` | `false` | Selkies selects an encoder automatically. Set `true` to request software encoding. |
| `SELKIES_FRAMERATE` | `30` | With `30` alone, the initial frame rate is 30 fps and viewers can adjust it from 8 to 240 fps. Use `30,8-120` to keep the same initial rate and limit the slider to 8–120 fps. |
| `SELKIES_RATE_CONTROL_MODE` | `crf,cbr` or `cbr,crf` | A detected GPU starts with adaptive CBR unless CPU encoding is requested. Otherwise start with CRF (constant quality). The first mode is the default. A single value locks it. |
| `SELKIES_VIDEO_BITRATE` | `4000,100-4000` | Initial CBR target and allowed range in kbps. With congestion control, the range also bounds the peak for capped CRF encoders such as x264. VA-API cannot cap CRF. This setting does not limit total network traffic. |
| `SELKIES_VIDEO_CRF` | `26` | Moving picture quality in CRF mode. Higher values generally use less bandwidth. |
| `SELKIES_VIDEO_PAINTOVER_CRF` | `15` | Target quality for a still video refresh. Lower values favor detail. On Wayland, capture may stop as soon as the screen stops changing, before a separate refresh. |
| `SELKIES_VIDEO_PAINTOVER_BURST_FRAMES` | `3` | Tail frames after a refresh or keyframe. Some CBR encoders continue until the picture settles. |
| `SELKIES_PAINT_OVER_JPEG_QUALITY` | `92` | Still refresh quality for the WebSocket JPEG encoder. |
| `SELKIES_VIDEO_STREAMING_MODE` | `false` | Turbo encodes every frame, even on an idle desktop. Toggle it in the side menu for video or games. |
| `SELKIES_VIDEO_LOSSLESS_STILL` | `false` | Request exact PNG tiles for a still 4:2:0 stream. This defaults full color to off and Turbo to on for Wayland readback, which needs more frames to deliver the tiles. X11 shared framebuffers work without Turbo. GPU zero-copy and XShm lack the required pixels. On NVIDIA Wayland, enabling this at startup selects readback and keeps NVENC available. The viewer toggle alone cannot change the capture path. |
| `SELKIES_VIDEO_ON_START` | `true` | video stream starts with the session; `false` = off until the side menu toggle |
| `SELKIES_AUDIO_ENABLED` | `true` | audio support; `false` tears audio down entirely, microphone included |
| `SELKIES_MICROPHONE_ENABLED` | `true` | accept the viewer's microphone (fed to Chromium as the `SelkiesVirtualMic` PulseAudio source) |
| `SELKIES_MICROPHONE_ON_START` | `false` | `true` = ask for the microphone on connect, `false` = wait for the side menu toggle, `demand` = only while an app records |
| `SELKIES_WEBCAM_ENABLED` | `true` | accept the viewer's webcam (forwarded to selkies' virtual V4L2 device) |
| `SELKIES_WEBCAM_ON_START` | `false` | `true` \| `false` \| `demand`, like `SELKIES_MICROPHONE_ON_START` |
| `SELKIES_GAMEPAD_ENABLED` | `true` | gamepad support |
| `SELKIES_GAMEPAD_ON_START` | `false` | poll the viewer's gamepads from the start; `false` = off until the side menu toggle |
| `BROWSER_SUBPATH`           | `/browser` | URL path prefix of the desktop, e.g. `/desk` → `http://host:8080/desk/`; empty = site root; must not overlap the console prefix or its resources (see [Serving under a subpath](#serving-under-a-subpath)) |

For a connection with about 1–2 Mbps available, try the following in `.env`. Adaptive CBR starts at 1200 kbps and can back off when the link slows down. The lower starting rate helps the last frame of a scroll arrive on time. Full color stays on. Recreate the container with `docker compose up -d` and check the video settings in a fresh browser profile if the viewer has saved other values.

```dotenv
SELKIES_RATE_CONTROL_MODE=cbr,crf
SELKIES_FRAMERATE=20,8-24
SELKIES_VIDEO_BITRATE=1200,100-2000
```

**Chromium / CDP**

| Variable                    | Default                                                                                            | Description                                                                                                                                                                                                                                          |
| --------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHROMIUM_EXTRA_ARGS`       | *(empty)*                                                                                          | extra chromium flags, e.g. `--proxy-server=http://host:3128`                                                                                                                                                                                         |
| `CHROMIUM_SANDBOX`          | `auto`                                                                                             | Chromium's own sandbox (main and context browsers): `auto` = on when the browsers run unprivileged (`RUN_USER` not `0`, the default) **and** the container may create user namespaces, `--no-sandbox` otherwise; `off` = always `--no-sandbox`. See [Privilege drop (`RUN_USER`)](#privilege-drop-run_user) |
| `CHROMIUM_ALLOW_FILE_URLS`  | `false`                                                                                            | `true` = the browsers may open `file://` URLs. Blocked by default (a managed `URLBlocklist` policy), because through the browser a page or a CDP client could read any file its user can — the login's session secret included. The CDP commands that name files by path are `CDP_FILE_DIRS`' business |
| `CHROMIUM_ALLOW_DEVTOOLS`   | `true`                                                                                             | `false` = the browsers open no DevTools window (a managed `URLBlocklist` policy: `devtools://*`, `chrome://inspect`). A DevTools window speaks CDP to its page on a channel of its own, past the CDP gateway's checks, and a CDP client can open one (a key press, a click in `chrome://inspect`) — set `false` when a CDP client must not get past `CDP_FILE_DIRS`. The CDP endpoint itself is not affected |
| `CHROME_BIN`                | `/opt/chrome-for-testing/chrome`                                                                  | the browser executable every browser (the main one and the isolated ones) runs — by default the Chrome for Testing the image installs. Rarely changed: for a derived image or a build mounted into the container. A path that is not executable stops the container at start |

**CDP gateway** (see [CDP gateway](#cdp-gateway-isolated-contexts-with-your-logins))

| Variable                    | Default                     | Description                                                                                                                                                                     |
| --------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CDP_ALLOW_ORIGINS`         | *(empty)*                   | web page origins allowed to use the CDP API, comma-separated (`*` = any), like Chromium's `--remote-allow-origins`; empty = none — see [Connecting Playwright over CDP](#connecting-playwright-over-cdp) |
| `CDP_CONSOLE_ACTIONS`       | `true`                      | allow creating independent browsers and closing individual tabs in the console and sidebar |
| `CDP_CONSOLE_RESTART`       | `true`                      | allow restarting the entire container from the console/sidebar settings; requires a container restart policy |
| `CDP_ALLOW_BROWSER_CLOSE`   | `false`                     | whether a client's `Browser.close` (Puppeteer's `browser.close()`) closes the shared browser (the container keeps running; the next client starts it again); `false` = only that client's connection (and its isolated context) is closed, `Browser.crash*` are refused |
| `CDP_FILE_DIRS`             | `/browser/downloads`        | directories (colon-separated) CDP clients may name local files in: a command that reads a file by path (`DOM.setFileInputFiles`, a drop, a PWA launch, `Extensions.loadUnpacked`) is refused for any other file (symlinks resolved), and a download directory elsewhere is redirected into the first one. The first one is also the browsers' download directory (a managed `DownloadDirectory` policy; created at start and handed to `RUN_USER`). Without this a CDP client could read any file the browser's user can (the login's `auth.json`) and write new files into its directories. `*` = no check and no policy — see [Connecting Playwright over CDP](#connecting-playwright-over-cdp) |

**Desktop / container**

| Variable             | Default        | Description                                                                                                                                                                                                                                                                      |
| -------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TZ`                 | `UTC`          | container timezone (any IANA zone, e.g. `Asia/Shanghai`)                                                                                                                                                                                                                         |
| `DISPLAY_BACKEND`    | `wayland`      | The [Wayland desktop](#wayland-desktop-display_backendwayland) uses labwc with GPU acceleration on Intel, AMD and [NVIDIA](#nvidia-on-wayland). `x11` uses Xvfb and picom. |
| `RUN_USER`           | `browser`      | the user the desktop stack (Xvfb or labwc, picom, PulseAudio, selkies, chromium, the CDP gateway, the auth service) and the nginx *workers* run as — unset/empty = `browser` (uid 1001, ships in the image); an existing username or `uid[:gid]`; `0` = everything runs as root. PID 1 and the nginx master stay root. See [Privilege drop (`RUN_USER`)](#privilege-drop-run_user) |

`XDG_RUNTIME_DIR`, `PULSE_RUNTIME_PATH` and `PULSE_SERVER` are standard environment variables for the desktop services, which the image sets itself. They can be overridden, but the image does not validate them and its services expect its own values: doing so is unsupported and at your own risk.

### Privilege drop (`RUN_USER`)

By default the desktop stack — Xvfb (or labwc), picom, PulseAudio, selkies
and Chromium (and the CDP gateway with its context browsers, and the auth
service), plus the nginx *workers* — runs as `browser`, the unprivileged user
the image ships (uid 1001). `RUN_USER` picks another user, or opts back into
running everything as root:

```bash
# compose (.env)
#RUN_USER=browser      # the default (unset or empty means the same)
RUN_USER=1000          # a numeric uid[:gid], e.g. to match the uid that
                       # owns ./browser on the host
RUN_USER=0             # no privilege drop: everything runs as root
```

When privilege dropping is disabled, the startup log includes `everything runs as root`. CI checks the owner of the running Chromium process for both the default setting and `RUN_USER=0`.

What it does:

* Accepts an existing username (`browser`, uid 1001, ships in the image) or `uid[:gid]`; missing passwd/group entries for a numeric id are synthesized at startup. `0` (also `0:<gid>` or `root`) turns the drop off — none of the points below apply then.
* PID 1 and the nginx **master** stay root: nginx binds the (by default privileged) listen ports and reads the TLS key, and the supervisor prepares the browser profile. Everything else is started via `setpriv`, with no capabilities.
* The browser profile (`/browser/user-data`) is `chown`ed to the user on every start — the first migration of a large root-owned profile (e.g. from a release before 0.1.5, which ran as root by default) can take a moment; afterwards it is a no-op walk.
* The run user keeps its own supplementary groups (the image's `browser` user is in `users`; a custom user's memberships likewise) and, in addition, gets the host gid of each `/dev/dri` / NVIDIA node, so the GPU device nodes stay usable.
* The CDP/web ports stay as they are. The gain is filesystem/privilege isolation — a compromised browser can no longer write as root.
* **Chromium's sandbox** (`CHROMIUM_SANDBOX=auto`) comes on as well when the container may also create user namespaces: Chromium then confines its renderers in their own user, PID and network namespaces plus seccomp-BPF (check `chrome://sandbox`). Docker's default seccomp profile forbids user namespaces, so this needs a profile that allows them — e.g. `security_opt: ["seccomp=unconfined"]` in a compose override (`--security-opt seccomp=unconfined` with `docker run`), at the cost of the container's own syscall filter. The entrypoint probes it at every start and logs `chromium: sandboxed …` or why not; without it the browsers keep `--no-sandbox`. Chromium's setuid helper is no way around this (it needs `CAP_SYS_ADMIN` for the same namespaces), so the image ships none. As root (`RUN_USER=0`) Chromium cannot sandbox itself at all.

### Timezone and language

Defaults are the container-friendly **UTC** timezone and **Auto** browser language (follows the caller's `Accept-Language`, falling back to `en-US`). Set the timezone through the environment. Choose the browser language from the dropdown in web Settings and save it. New browser processes use it without a container restart:

```bash
# with docker run
docker run -e TZ=Asia/Shanghai ...

# with compose (.env)
TZ=Asia/Shanghai
```

**Browser language** offers names such as “English (United States)” and “Chinese (Simplified)” while storing the corresponding locale tags. It sets both the browser UI language and `navigator.language`/`Accept-Language`. After saving, new isolated browsers, browsers woken from hibernation, and the main browser when started again use the selected language; already running browsers retain theirs. Before each process starts, the gateway updates that profile’s language preferences and the child’s environment, including profiles originally created in another language.

## HTTPS

TLS terminates at nginx. The certificate pair is **reused whenever a valid one exists** (self-signed counts as valid; "valid" = parseable cert + matching key) and a self-signed pair is generated **only** when no usable pair is found — into the `./tls` bind mount, so it persists and is reused across restarts. `./tls` is mounted by `compose.https.yaml` only, so without HTTPS no `./tls` directory is created.

**Option A — quick (self-signed):** uncomment one line in `.env`:

```bash
COMPOSE_FILE=compose.yaml:compose.https.yaml
```

This publishes `https://localhost:8443` and turns HTTPS on in one go.

**Option B — bring your own certificate:** drop `fullchain.pem` + `privkey.pem` into `./tls` on the host and use the overlay above (or set `ENABLE_HTTPS=true`). Existing valid pairs are always reused as-is; a broken pair (unparseable, mismatched, or only one of the two files present) stops the container with a clear error instead of being silently replaced. So does an encrypted private key — the container cannot answer a passphrase prompt: decrypt it (`openssl pkey -in privkey.pem -out decrypted.pem`) and mount the decrypted file as `privkey.pem`.

In bridge mode, `ENABLE_HTTPS=true` *without* the overlay means HTTPS works only inside the docker network (e.g. behind another reverse proxy); the host port stays unpublished. With `compose.host.yaml`, `ENABLE_HTTPS=true` serves HTTPS directly on `HTTPS_PORT`; to also mount `./tls` for persistent certificates, put `compose.https.yaml` before it (its port mapping is dropped, the mount stays). Without the `./tls` mount, a self-signed pair lives inside the container and is regenerated when it is recreated.

## GPU passthrough (optional)

By default everything renders in software (SwiftShader): the container runs anywhere, no GPU required. To render on the host's real GPU instead, add one of the opt-in overlays in `.env`:

```bash
# Intel / AMD — passes /dev/dri through:
COMPOSE_FILE=compose.yaml:compose.gpu.yaml

# NVIDIA with the NVIDIA driver and NVIDIA Container Toolkit
COMPOSE_FILE=compose.yaml:compose.gpu-nvidia.yaml
DISPLAY_BACKEND=wayland
# To minimize viewer CPU usage, uncomment for 4:2:0
# SELKIES_VIDEO_FULLCOLOR=false
```

The entrypoint detects the GPU at startup. The default [Wayland desktop](#wayland-desktop-display_backendwayland) uses Chromium’s native Wayland/EGL path. With `DISPLAY_BACKEND=x11`, Chromium uses `--use-angle=vulkan --enable-features=Vulkan` for hardware rendering and compositing. On NVIDIA it also enables `VulkanFromANGLE` so the compositor shares ANGLE’s Vulkan device. This avoids DMA-BUF import failures that can prevent WebGL context creation. SwiftShader remains available without a GPU or after a device failure.

The image bakes in the Mesa/VA-API userland for Intel/AMD; NVIDIA GL libraries cannot be baked in (they must match the host driver) — the nvidia container toolkit injects them at container start. Verify with `docker compose exec browser glxinfo -B` / `vainfo` (Intel/AMD) or `nvidia-smi` (NVIDIA), and with `chrome://gpu` in the streamed browser: WebGL should report the hardware renderer. [`examples/webgl-renderer-probe.mjs`](examples/webgl-renderer-probe.mjs) prints the WebGL renderer and the `chrome://gpu` feature status without any dependency: `node examples/webgl-renderer-probe.mjs localhost 9222` (the CDP endpoint; it sends no [API key](#login-and-cdp-api-key), so it works while none is set).

### NVIDIA on Wayland

Select the NVIDIA settings above in `.env` and run `docker compose up -d --build` from the checkout. On mixed hosts use only `compose.gpu-nvidia.yaml` for GPU passthrough. With host networking, keep `compose.host.yaml` last. The entrypoint prefers Mesa if `compose.gpu.yaml` also exposes an Intel or AMD render node. Remove any old `SELKIES_ENCODE_DRI` or `SELKIES_RENDER_DRI` pointing to another GPU so Selkies can follow the compositor.

Enable NVIDIA DRM modesetting on the host (`nvidia_drm.modeset=1`). The [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/cdi-support.html) CDI spec needs to expose `/dev/nvidiactl`, `/dev/dri/renderD*` and matching EGL/GBM, CUDA, `libnvcuvid` and `libnvidia-encode` libraries. Check that the spec has refreshed after driver changes.

* **Rendering** — labwc uses GLES and Chrome uses Wayland/EGL. Chrome enables GPU compositing, rasterization, WebGL and WebGPU as supported by the driver. If labwc fails to start on NVIDIA, the entrypoint saves `/tmp/labwc-gpu.log` and retries with pixman.
* **Video playback** — startup runs `vainfo` as the browser user on the same render node. On success, the main and isolated browsers try NVDEC through [nvidia-vaapi-driver](https://github.com/elFarto/nvidia-vaapi-driver/blob/v0.0.19/README.md#chrome), including for small videos. This path is experimental. A failed probe or an unsupported video format allows software decoding while keeping GPU rendering. For example, an RTX 2080 Ti decodes H.264, HEVC, VP8 and VP9 in hardware but uses the CPU for AV1.
* **Desktop streaming** — Selkies uses DMA-BUF zero-copy capture and NVENC on the same GPU. The default 4:4:4 stream keeps text sharp. If the viewer decodes 4:4:4 in software, try `SELKIES_VIDEO_FULLCOLOR=false` for more widely supported 4:2:0. Viewer decoding depends on the local device and browser. The VA-API driver does not provide NVENC to web pages using WebRTC or WebCodecs encoding.

Connect a viewer and play a video before checking the logs and utilization.

```bash
docker compose logs browser | grep -E 'labwc|NVDEC|Zero-copy capture|Encoder:'
docker compose exec browser nvidia-smi dmon -s u -c 5
```

Check rendering in `chrome://gpu`. To verify a particular video, look for `kVideoDecoderName` (`VaapiVideoDecoder`) and `kIsPlatformVideoDecoder` (`true`) on its player in `chrome://media-internals` and watch the `dec` and `enc` columns above. `NVDEC available` only confirms the startup probe. A custom `--enable-features` in `CHROMIUM_EXTRA_ARGS` replaces the defaults, so include `VaapiOnNvidiaGPUs`. To troubleshoot playback, `--disable-accelerated-video-decode` disables hardware decoding independently.

On a Ryzen 5 5600G and RTX 2080 Ti, the [hardware test](.github/tests/lib/nvidia-wayland-smoke.sh) checks the playback and streaming paths. In a separate playback benchmark, a viewer received a 1920×1080 H.264 4:4:4 stream at 24 fps from NVENC in both configurations. Each figure is the median CPU usage of the browser container over three 9-second runs with the same local clips. One logical CPU is 100%. Results vary with content and hardware.

| Video playing in Chrome | SwiftShader, software decoding and readback | EGL, NVDEC and DMA-BUF |
| --- | ---: | ---: |
| H.264 1080p60 | 130.1% | 21.7% |
| H.264 4K60 | 303.9% | 22.8% |
| VP9 720p30 | 55.5% | 17.4% |

### Wayland desktop (`DISPLAY_BACKEND=wayland`)

The default Wayland desktop runs Chrome in [labwc](https://labwc.github.io/), a headless compositor and window manager. Selkies captures its output using screencopy. On Intel/AMD hardware, the default 4:4:4 stream may require reading frames back for x264. For video or animation, try these settings in `.env` to keep frames on the GPU from Chromium through VA-API encoding (DMA-BUF zero-copy).

```bash
COMPOSE_FILE=compose.yaml:compose.gpu.yaml
SELKIES_VIDEO_FULLCOLOR=false
```

The following CPU measurements used hardware encoding on an AMD iGPU (Renoir) at 1920×1200 with the animated baidu.com homepage open. They cover the entire container.

| | `x11` | `wayland` |
| --- | --- | --- |
| nobody watching | 107% | 17% |
| a Selkies viewer connected | 335% (Xvfb saturated) | 29% |

How it differs from `x11`:

* Browser windows are maximized by labwc and keep their tab strip and address bar, and they stay locked that way: only the close button is shown, double/middle clicks on the tab strip do nothing, dragging a window or its edges (Alt+drag included) can neither move nor resize it, and *Minimize* / *Restore* from the tab strip's context menu are undone within a fraction of a second (the watcher that undoes them sleeps while no window is open, so an empty desktop costs no CPU); popups and the context menu are composited natively (no picom). Alt+Tab cycles windows; the CDP console's *Show* raises a window through labwc.
* labwc's own 60 Hz frame clock paces the browsers whether or not anyone watches the stream, and windows covered by others keep rendering, so automation behaves as on Xvfb.
* The mouse pointer is drawn only by the Selkies client, locally and without stream latency (labwc's own pointer is kept out of the video — it would trail behind as a second, "ghost" pointer). It stays an arrow: screencopy carries no cursor shape, so there is no text/hand cursor as on `x11`.
* Selkies' browser-driven resize resizes labwc's output to match the viewer window, starting from the **Desktop resolution** configured in web Settings (default `1920x1080`). On WebRTC connections the viewer waits for the initial video size before syncing DPI to avoid conflicting display updates.
* Chromium renders through its native Wayland/EGL path instead of the Vulkan flags above (Chromium does not support Vulkan with Wayland).
* Selkies captures labwc through wlr-screencopy (`PIXELFLUX_HOST_CAPTURE=zwlr`, set by the entrypoint). labwc also offers the newer ext-image-copy-capture, which pixelflux would prefer, but labwc cannot import the GPU buffers pixelflux allocates for it, so with a GPU the stream never starts.

Without GPU passthrough both desktops render in software with similar CPU cost. CI runs the Wayland smoke test in this configuration.

## Persistence

| Host path (compose)    | Container path         | Content                                                                    |
| ---------------------- | ---------------------- | -------------------------------------------------------------------------- |
| `./browser/user-data`  | `/browser/user-data`   | Chromium profile: cookies, logins, extensions, `navigator.language` prefs  |
| `./browser/settings`   | `/browser/settings`    | the console's settings (`settings.json`) and the [login + CDP API key](#login-and-cdp-api-key) (`auth.json`) |
| `./browser/contexts`   | `/browser/contexts`    | [CDP gateway](#cdp-gateway-isolated-contexts-with-your-logins) browser contexts — one profile clone each (wiped at every start) |
| `./browser/downloads`  | `/browser/downloads`   | the browsers' downloads, and the files CDP clients may upload by path (`CDP_FILE_DIRS`) |
| `./tls`                | `/etc/nginx/tls`       | TLS certificates (yours or the generated self-signed pair); only with `compose.https.yaml` |

`./browser` is one mount (`BROWSER_DATA_HOST_DIR`, default `./browser`), so the profile and the gateway's clones sit on the same filesystem: on an XFS or btrfs host every isolated context starts from a reflink of the profile instead of a full copy. Both host directories are git-ignored; `./tls` is created only when the HTTPS overlay is in use. The profile is the browser's `--user-data-dir`, so a login made in one run is still there after `docker compose down && up`. On stop the entrypoint closes the browser the orderly way (CDP `Browser.close`, as when its last window is closed) before it signals anything, so even cookies set a moment before reach the profile; a plain signal would drop them. Stale `Singleton*` lock files (a Chromium artifact of the previous container) are cleaned automatically at startup.

### Docker network (compose)

By default compose attaches the container to its own `<project>_default` network. Two `.env` knobs change that:

```bash
NETWORK_NAME=my-net NETWORK_EXTERNAL=false   # compose creates & manages my-net
NETWORK_NAME=existing NETWORK_EXTERNAL=true  # attach to an existing network,
                                             # e.g. shared with a reverse-proxy stack
```

Prefer `NETWORK_EXTERNAL=true` for networks that already exist (older compose versions refuse to adopt them otherwise).

Once the container shares a network with its siblings, `PORT_FORWARDS` exposes selected sibling services under container-local ports — handy when something inside this container (the browser, a script) expects `http://localhost:<port>`:

```bash
# .env — reach container web's GUI at http://localhost:3080
# inside this container (its network-facing port is 80; its :3080 is
# loopback-only inside that container and thus not addressable from here)
PORT_FORWARDS=3080=web:80
# multiple entries, space or comma separated:
#PORT_FORWARDS=3080=web:80 6080=onlyoffice-documentserver:80
```

The forwards are served by the same nginx front door (no extra process): WebSocket-capable, per-request DNS resolution via the container's DNS server (docker's embedded DNS on compose networks) — this container starts fine while a peer is still down (requests 502 until the peer answers) and follows a recreated peer's new IP. The entrypoint rejects port conflicts between active listeners, including forwards. Compose uses 80/443/9222 for HTTP/HTTPS/CDP inside a bridge container and the configured access ports in host mode.

### Host network (compose)

To let the browser reach apps running on the host itself — e.g. a dev server on `http://localhost:3000` — run the container on the host's network stack (`network_mode: host`) with the `compose.host.yaml` overlay:

```bash
# .env — keep compose.host.yaml LAST when combining overlays,
# e.g. compose.yaml:compose.gpu.yaml:compose.host.yaml
COMPOSE_FILE=compose.yaml:compose.host.yaml
#LISTEN_ADDR=127.0.0.1  # default; empty is the same. 0.0.0.0 = all IPv4 interfaces
```

What changes in this mode:

* The service listens directly on `HTTP_PORT`, `HTTPS_PORT` and `CDP_PORT` (defaults 8080, 8443 and 9222). To enable HTTPS, set `ENABLE_HTTPS=true`. To persist certificates in `./tls`, include `compose.https.yaml` before the host overlay.
* Only nginx's listeners take host ports: the services behind it are on unix sockets inside the container's own filesystem and the browsers have no DevTools port, so nothing of the container sits on the host's loopback past nginx (and the [CDP API key](#login-and-cdp-api-key)).
* `NETWORK_NAME` / `NETWORK_EXTERNAL` and `hostname` do not apply. `PORT_FORWARDS` still works but resolves names through the host's DNS (container names do not resolve) — usually you just point the browser at `localhost:<port>` directly.
* With `DISPLAY_BACKEND=x11`, if the host runs its own X server on `:0`, the entrypoint picks the next free display automatically. Xvfb listens on its filesystem socket only, so host processes cannot attach to the unauthenticated container display.

## Service toggles, health and restarts

* Container start == service start: the entrypoint is a minimal PID-1 supervisor that **exits when any service dies**, so `--restart always` / `restart: always` turns that into automatic recovery.
* The shared Compose healthcheck helper normalizes both path prefixes exactly as startup does. Every 30 s it polls the web listener's `<console prefix>/api/settings`, plus `<desktop prefix>/` when Selkies is enabled and the CDP listener's `/json/list` when CDP is enabled. It uses the container-side listen ports and accepts a normal response or 401 for a protected endpoint; redirects also count for the desktop entry page. These probes never start a browser. A plain `docker run` has no healthcheck (the image defines none).
* `ENABLE_SELKIES`, `ENABLE_CDP`, `ENABLE_HTTPS` and `ENABLE_AUTH` accept exactly `true` or `false`. Any other value (`1`, `yes`, `on`) stops the container at start with an error naming the knob.
* Both `ENABLE_SELKIES=false` and `ENABLE_CDP=false` at once is a configuration error and fails fast.
* Logs live in `/tmp/*.log` inside the container (`xvfb.log` or `labwc.log`, `picom.log`, `desktop-background.log`, `pulseaudio.log`, `session-bus.log` (with file dialogs enabled), `chromium.log`, `cdp-gateway.log`, `nginx/*.log`, …) — `docker compose logs` shows the entrypoint's own output plus Selkies' and nginx's. `nginx/access.log` leaves out the CDP port's `/json/*` requests (CDP clients poll them, often once a second).

## Building from source

```bash
docker compose build            # or: docker build -t agentene/browser .
```

The [`Dockerfile`](Dockerfile) has three stages. Two builders compile the desktop background clients (`swaybg` and the X11 helper) and the VA-API to NVDEC driver separately. The final stage is the `ubuntu:26.04` runtime image, one layer per concern: Node.js (the `browser` user is created here too), nginx, the desktop stack with Selkies' runtime dependencies (picom, labwc, `libpulse0`, the Mesa / VA-API / Vulkan userland), the pinned Selkies release bundle (the standalone Rust `selkies` executable with `pixelflux`/`pcmflux` and the web client compiled in, its patched XLibre `Xvfb` with glamor/DRI3 and `SELKIES-FRAMEBUFFER`, bundled PulseAudio + `libpulse`/glvnd, NVIDIA X11 EGL platform libraries, and the prebuilt webcam/gamepad `LD_PRELOAD` interposers), the CDP gateway's npm dependencies (`npm ci` from its lockfile), Chrome for Testing with its system dependencies and fonts, then the service sources and the supervisor (`COPY` layers). Chrome is downloaded straight from the official Chrome for Testing bucket (no Playwright involved); Selkies comes from its GitHub release.

The Chrome layer sits last among the heavy ones on purpose: `CHROME_VERSION` is the one pin that moves daily, so a bump rebuilds that layer alone — not Node, nginx, Selkies or the npm dependencies.

What each download is checked against (the build args are in the table above):

* The build verifies the SHA-256 of the `nvidia-vaapi-driver` source archive and checks that the driver links the GStreamer codec parsers used for H.264 and VP9. The Chromium patches cover [DMA-BUF synchronization](patches/nvidia-vaapi-sync.patch), [H.264 long-term reference indices](patches/nvidia-vaapi-h264.patch) and [VP8 slice offsets](patches/nvidia-vaapi-vp8.patch).
* The build checks shared libraries (`ldd` / `ldconfig`), an exact `selkies --version` match to `SELKIES_VERSION`, the embedded web client, the patched XLibre `Xvfb` (`-glamor` and multi-CRTC support), PulseAudio and its modules, and the bundled session bus daemon.
* `chrome.zip` is checked for intact archive CRCs, that `chrome --version` reports exactly `CHROME_VERSION`, and that the started build answers the same version at `/json/version`.

`docker build --check .` passes with no warnings.

## Keeping versions in sync

[`update-chrome-node.mjs`](update-chrome-node.mjs) re-pins Chrome and Node across `Dockerfile`, `compose.yaml` and the build-arg tables of both READMEs from live metadata: the Stable channel of the [Chrome for Testing feed](https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json) and the Node.js release index (newest LTS major). The Chrome version must ship a `linux64` build:

```bash
node update-chrome-node.mjs                  # pin the latest Stable Chrome for Testing
node update-chrome-node.mjs <version>        # pin a specific known-good version
node update-chrome-node.mjs --check          # drift check: exit 1 on drift, change nothing
node update-chrome-node.mjs --node 22        # force the Node major instead of the newest LTS
```

## CI/CD and published images

[![ci](https://github.com/agentene/browser/actions/workflows/ci.yaml/badge.svg)](https://github.com/agentene/browser/actions/workflows/ci.yaml)

Every pull request and every push to `main` or `dev` runs the same `lint` and `verify` jobs. `lint` runs the static checks (hadolint, `docker build --check`, shellcheck, `node --check`, `py_compile`) and the unit tests, on the Node major the image pins. `verify` then builds the `linux/amd64` image and runs the smoke tests against it (CDP endpoint, web UI, CDP gateway, Wayland and X11 desktops). A push to `dev` finishes after `verify`. [CI workflow](.github/workflows/ci.yaml)

The window-close test checks that the isolated browser exits and retains its profile. If `wlrctl` receives `SIGSEGV` while closing a Wayland window, the test also checks that the window disappeared from the compositor’s list. CI also probes the Selkies desktop at `/browser/` on its Unix socket before and after the resize tests.

The `verify` job stays strictly read-only (`contents: read`): it builds and loads the image locally, runs all smoke tests, and warms the BuildKit GitHub Actions cache. Only the `publish` job holds `packages: write`, reusing that warm cache to push the release tags below without leaving temporary verification tags in GHCR.

Releases are cut from `main` only — `dev` and feature branches are only tested. When a merge to `main` is a release (see below), the same CI run publishes the `linux/amd64` image (the only architecture the Dockerfile builds for); only a `VERSION` change also gets a git tag:

* **GHCR**: `ghcr.io/agentene/browser` (uses the built-in `GITHUB_TOKEN`)
* **Docker Hub**: `agentene/browser` (same `<owner>/<repo>` path as GHCR; needs the `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN` repo secrets of an account allowed to push there; skipped otherwise. A failed Docker Hub login is only a warning — GHCR still publishes)

Version scheme: the project's own version `X.Y.Z` (semver) lives in [`VERSION`](VERSION) and is bumped by hand. There are two kinds of release:

* **Code release `v<X.Y.Z>`** (e.g. `v0.1.0`) — a git tag pushed when a change of `VERSION` is merged to `main` (typically the `dev` → `main` merge). The image ships whatever Chrome for Testing is pinned at that commit.
* **Chrome release** (e.g. image tag `0.1.0-150.0.7871.100`) — the daily Chrome bump, merged **without a git tag**; `X.Y.Z` stays, the image tag suffix records the Chrome the same code was rebuilt on.

Both kinds publish the same image tags (for a Chrome release these are its only artifact):

| Image tag | Example | Meaning |
| --- | --- | --- |
| `<X.Y.Z>-<chrome-version>` | `0.1.0-150.0.7871.100` | exact build: project version + the Chrome for Testing pinned at that commit — pin this for reproducible deployments |
| `<X.Y.Z>` | `0.1.0` | newest build of that project version (moves with every Chrome bump) |
| `latest` | | newest release |

The floating tags `<X.Y.Z>` and `latest` move only while the commit is the tip of `main`: the publish jobs run one at a time, and a re-run of an older run or a manual run on an older commit pushes the immutable tags only, so `latest` can never move back to older code.

A merge to `main` that changes neither `VERSION` nor the Chrome pin releases nothing (the run leaves a notice) — so bump `VERSION` on `dev` before merging it. The `publish` job rejects a git tag that is neither `v<VERSION>` nor `v<VERSION>-<chrome-version>` of its commit, or whose commit is not on `main`. Releases publish no `sha-<short>` tag; only a manual run of the workflow on `main` (no tag) does, and nothing else.

The workflows pin every GitHub Action to a commit SHA; [Dependabot](.github/dependabot.yaml) keeps them current (weekly; its PRs target `dev`, so each bump runs CI before it merges).

### Automatic upstream updates

[`chrome-update.yaml`](.github/workflows/chrome-update.yaml) watches the Chrome for Testing feed for a new Stable release on a daily cron (also runnable manually) and drives the whole loop:

1. `update-chrome-node.mjs` re-pins Chrome and Node across the repo,
2. a bump PR is opened with the diff,
3. `ci.yaml` runs on the PR (lint + full build + smoke tests),
4. the PR squashes via auto-merge once CI is green,
5. the `publish` job in the same run publishes the image from `verify`'s warm cache → it lands on GHCR / Docker Hub as `<X.Y.Z>-<chrome-version>` — no git tag for a Chrome bump,
6. the `cleanup-update-branch` job in `ci.yaml` deletes the merged `chore/chrome-update` branch (kept if a newer bump already reuses it),

The `release-tag` job still tags a merged change of `VERSION` as the code release `v<X.Y.Z>` (if one merge changes both `VERSION` and the Chrome pin, the code release wins). Every git tag is released once: if it already exists on another commit, the job skips with a warning — bump `VERSION` to release a code change again. A re-run of a release run, whose tag already points at this commit, emits the release again, so its image is never silently unpublished.

For the fully automatic path, configure once:

* **Repo secret `CHROME_UPDATE_TOKEN`** — a PAT with `repo` scope (classic) or a fine-grained token with *Contents* + *Pull requests* read/write. It is needed because GitHub never fires `on: pull_request` for PRs created with the built-in `GITHUB_TOKEN` (the bump PR would carry no CI checks). Without the PAT the bump PR still opens and waits for a manual merge (close & reopen it to force CI). Release and publish do not need it: they run in the CI run of the merge itself.
* **Settings → General → Pull Requests → "Allow auto-merge"** enabled, so the PR can merge itself once checks pass.

Without the secret everything still works, just human-gated: the PR opens, you verify, you merge — publishing then runs automatically. A manually pushed git tag also publishes, as long as it is `v<VERSION>` or `v<VERSION>-<chrome-version>` of a commit on `main`; a manual Chrome or `VERSION` bump merged to main is released the same way (git-tagged only when `VERSION` changed).

## Security considerations

* **The CDP endpoint is open until you set a [CDP API key](#login-and-cdp-api-key).** Without one, full browser control is one TCP connect away. Even with one, publish `9222` on localhost or a trusted network only (or behind TLS: the key travels in a header, in clear text over plain HTTP). Compose defaults to `LISTEN_ADDR=127.0.0.1` in both bridge and [host networking](#host-network-compose), including an empty value; remote access requires an explicit different address.
* **CDP gateway contexts inherit your real logins.** Every isolated client starts out signed in wherever the main browser is. That is the point of the feature, and it is also the risk: hand the CDP endpoint only to automation you would trust with those accounts. The `/console/` page and its API follow the [built-in login](#login-and-cdp-api-key) (open when `ENABLE_AUTH=false`). The sidebar shares the same console API and login session.
* **Set up the login right after the first start.** The setup form needs the setup code from the container log, so a visitor who cannot read the log cannot claim the browser; still, the CDP API stays open until a key is set. Setting `ENABLE_AUTH=false` opens the web UI to everyone who can reach it — and, through DNS rebinding, to any web page a user on that network opens (a site that points its own host name at the container): set `ALLOWED_HOSTS` to the names you reach it by (IP addresses and `localhost` always work) to close that. The CDP API itself is not affected (it refuses every request a page can send: any `Origin`, and any `Sec-Fetch-Site` but `none` — a DNS-rebound page's same-origin GET included). Use HTTPS alongside the login whenever the web UI leaves a trusted network (plain HTTP sends the password and the session cookie in clear text).
* **Browser pages cannot reach the CDP API.** Requests with an `Origin` header are refused unless `CDP_ALLOW_ORIGINS` lists the origin, and requests whose `Sec-Fetch-Site` is anything but `none` (a DNS-rebound page's same-origin GET included) are refused outright. Nothing behind nginx is on a TCP port a page could open (unix sockets, and a DevTools pipe instead of a DevTools port), so a page — in any browser, the container's own included — only ever reaches the services through nginx.
* **CDP clients reach local files only in `CDP_FILE_DIRS`.** The browsers run as the container's user, so through them a CDP client could otherwise read any file that user can — `/browser/settings/auth.json` (the secret that signs login sessions) among them — and write new files into its directories (a fresh `auth.json` would claim the login before its setup). What closes that: `file://` URLs are blocked in the browsers (`CHROMIUM_ALLOW_FILE_URLS=false`), the gateway keeps every path a CDP command names (file inputs, drops, download directories, …) inside `CDP_FILE_DIRS`, and no CDP channel bypasses the gateway (no DevTools port, `Target.exposeDevToolsProtocol` refused). A DevTools window is one, unless `CHROMIUM_ALLOW_DEVTOOLS=false`: set it where a CDP client is not trusted with those files. Only loosen the others if every CDP client may read them. Even with a stolen session, changing the login or the API key needs the current password.
* By default Chromium runs with `--no-sandbox` (Docker's default seccomp profile forbids the user namespaces it needs — standard for containerized Chrome; as root, `RUN_USER=0`, it cannot sandbox at all). Allow user namespaces to get its sandbox (`CHROMIUM_SANDBOX`, see [Privilege drop (`RUN_USER`)](#privilege-drop-run_user)); either way, run the container as a dedicated user/VM you'd be comfortable exposing a browser to.
* Generated TLS keys are self-signed — browsers will warn; that is expected. Bring a real certificate for anything public.
* PID 1 and the nginx master run as **root** (the entrypoint binds the privileged ports 80/443 by default and prepares the profile); the desktop stack and the nginx workers run as the unprivileged `browser` user by default (`RUN_USER`, see [Privilege drop (`RUN_USER`)](#privilege-drop-run_user); `RUN_USER=0` keeps them on root as well). `--security-opt=no-new-privileges` works as-is. `--cap-drop=ALL` on its own stops the container from starting (the entrypoint and nginx still chown, switch uids and bind 80); add back what the startup needs:

  ```bash
  docker run --cap-drop=ALL --security-opt=no-new-privileges \
    --cap-add=CHOWN --cap-add=SETUID --cap-add=SETGID --cap-add=NET_BIND_SERVICE \
    --cap-add=FOWNER --cap-add=DAC_OVERRIDE --cap-add=KILL \
    ...   # the last three are not needed with RUN_USER=0
  ```

## Troubleshooting

| Symptom                                           | Fix                                                                                                                                                                                                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Container stops right at the start with an `ERROR:` line naming a knob | A value the image refuses, e.g. `ENABLE_…=1`, `LISTEN_ADDR=1.2.3.4:5` or a malformed `PORT_FORWARDS` entry. The line says what is accepted — see [Configuration](#environment-variables); with Compose, `docker compose logs browser` shows it. |
| `curl :9222/json/version` fails                   | `docker compose logs`; check `/tmp/chromium.log` inside the container. Port busy? change `CDP_PORT`.                                                                                                                                        |
| Container restarts in a loop with host networking | Check `docker compose logs` or `/tmp/nginx/error.log` for a port already in use, then choose an available `HTTP_PORT`, `HTTPS_PORT` or `CDP_PORT`. |
| Desktop or console unreachable                                | Check `/tmp/nginx/error.log` and `/tmp/cdp-gateway.log`. Desktop streaming requires `ENABLE_SELKIES=true`; `/console/` is available independently.                                                                                                                       |
| Browser window not in the stream                  | Click **Start browser**, or wake a hibernated browser and use **Show** to bring its window forward.                                                                                                                                                             |
| Isolated session fails with `CDP context limit reached` | `reject` mode is selected, or every running browser is temporarily ineligible for hibernation. Check card reasons, close an idle session, or raise **Maximum running isolated browsers**. Gateway log: `/tmp/cdp-gateway.log`; per-context chromium logs: `$CDP_CONTEXTS_DIR/<context>/chromium.log` while the context is alive (its directory is deleted with it, also after a failed startup — the reason is then in the gateway log). |
| Profile "in use by another process" after restart | normally auto-cleaned; `rm browser/user-data/Singleton*` if it persists.                                                                                                                                                                        |
| Locale not applied to an old profile              | select and save **Browser language** in web Settings, then restart the target browser; no container restart is needed.                                                                                                                            |
| HTTPS errors                                      | a broken or incomplete cert pair fails fast by design — fix or delete `tls/fullchain.pem` + `tls/privkey.pem` (a deleted pair is regenerated self-signed). An encrypted key is refused as well: mount a decrypted one.                                                                                                |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Issues and PRs are welcome — bug fixes, doc improvements and well-argued feature additions alike.

## License

[MIT](LICENSE) — the image additionally bundles Chromium, Selkies, nginx and other third-party software under their own licenses.
