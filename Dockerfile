## agentene/browser

# Selkies upstream release: the wheels installed in the image (Step 2) and the
# device interposers built below come from the same tag.
#
# Each artifact this Dockerfile takes from the Selkies releases — the source
# archive built below and the three wheels of Step 2 — is also pinned by
# sha256, in the swaybg form (`echo "<sha256>  <file>" | sha256sum -c -`), so
# a replaced file fails the build instead of ending up in the image. Every
# *_SHA256 arg is the hash of exactly what its URL delivered on 2026-11-26
# (`curl -fsSL <url> | sha256sum`). The three wheel hashes equal the sha256
# GitHub lists for the release asset and the one PyPI lists for the same
# file; the source archive has nothing published to compare with (see
# below), so its hash pins what today's tag built from. What each one hashes:
#   SELKIES_SRC_SHA256
#       https://github.com/selkies-project/selkies/archive/refs/tags/${SELKIES_VERSION}.tar.gz
#   SELKIES_WHEEL_SHA256
#       https://github.com/selkies-project/selkies/releases/download/${SELKIES_VERSION}/selkies-${SELKIES_VERSION}-py3-none-any.whl
#   PIXELFLUX_SHA256
#       https://github.com/selkies-project/pixelflux/releases/download/${PIXELFLUX_VERSION}/pixelflux-${PIXELFLUX_VERSION}-${SELKIES_PYTAG}-${SELKIES_PYTAG}-manylinux_2_28_x86_64.whl
#   PCMFLUX_SHA256
#       https://github.com/selkies-project/pcmflux/releases/download/${PCMFLUX_VERSION}/pcmflux-${PCMFLUX_VERSION}-${SELKIES_PYTAG}-${SELKIES_PYTAG}-manylinux_2_28_x86_64.whl
# A version bump therefore stops on its hash until that is bumped too (hash
# the new artifact the same way, or take the value from the release's asset
# digest), and --build-arg-ing a version means passing its matching *_SHA256
# as well. The source archive is GitHub's on-demand archive of the tag, not an
# uploaded asset: were GitHub to regenerate it with different bytes, the build
# would stop here — re-verify the tag, then re-pin.
ARG SELKIES_VERSION=2.2.1
ARG SELKIES_SRC_SHA256=f47eb3912a8030a8ea634dd257d04872c288fa13a845beef121c1438aed28412

# === BUILD the Selkies device interposers ===
# LD_PRELOAD libraries that hand the viewer's webcam and gamepads to Chromium
# in an unprivileged container, with no /dev/video* or /dev/uinput:
# selkies_v4l2_interposer.so (a /dev/video0 fed over Selkies' webcam socket),
# selkies_input_interposer.so (/dev/input/js*/event1000+ over its gamepad
# sockets) and fake-udev's libudev.so.1 (lists those pads to Chromium, which
# discovers gamepads through libudev; everything else passes through to the
# real libudev). The release wheel carries none of them, so they are built
# from the tag's source; the entrypoint preloads them into Chromium only
# (entrypoint/lib/chromium.sh) — never into Selkies, which needs the real
# device nodes.
FROM ubuntu:26.04 AS interposers
ARG DEBIAN_FRONTEND=noninteractive
ARG SELKIES_VERSION
ARG SELKIES_SRC_SHA256
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
RUN apt-get update && \
    apt-get install -y --no-install-recommends curl ca-certificates gcc libc6-dev make && \
    mkdir -p /src /out && \
    curl -fsSL --retry 3 -o /tmp/selkies.tar.gz \
        "https://github.com/selkies-project/selkies/archive/refs/tags/${SELKIES_VERSION}.tar.gz" && \
    # the pinned checksum of the tag's archive (see the top of this file)
    echo "${SELKIES_SRC_SHA256}  /tmp/selkies.tar.gz" | sha256sum -c - && \
    tar -xzf /tmp/selkies.tar.gz -C /src --strip-components=1 && \
    # no PipeWire frame source: the webcam frames come over Selkies' socket
    make -C /src/addons/v4l2-interposer && \
    make -C /src/addons/input-interposer && \
    make -C /src/addons/fake-udev && \
    cp /src/addons/v4l2-interposer/selkies_v4l2_interposer.so \
       /src/addons/input-interposer/selkies_input_interposer.so /out/ && \
    # private directory: the fake libudev.so.1 must not shadow the system one
    # for everything else in the image
    cp -L /src/addons/fake-udev/libudev.so.1 /out/libudev.so.1

# === BUILD the desktop background clients ===
# The centered picture uses an image-sized surface over a constant-color background on both backends. Its buffers need only small alignment padding for output scale. Keep swaybg's memfd allocation checks too, including its fallback paths for compositors without the required protocols.
# The upstream release and archive checksum are pinned here. The X11 client uses Cairo/Xlib, replacing the resident Python PNG decoding process.
FROM ubuntu:26.04 AS swaybg-build
ARG DEBIAN_FRONTEND=noninteractive
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
RUN apt-get update && \
    apt-get install -y --no-install-recommends curl ca-certificates gcc libc6-dev \
        libcairo2-dev libwayland-dev libx11-dev libxext-dev meson ninja-build pkg-config wayland-protocols patch && \
    curl -fsSL --retry 3 -o /tmp/swaybg.tar.gz \
        https://github.com/swaywm/swaybg/archive/refs/tags/v1.2.1.tar.gz && \
    echo '45c4a1a3b83c86ddc321a6136402b708f195a022d0ccee4641b23d14c3a3c25e  /tmp/swaybg.tar.gz' | sha256sum -c - && \
    mkdir /src && tar -xzf /tmp/swaybg.tar.gz -C /src --strip-components=1
COPY patches/swaybg-memfd.patch patches/swaybg-center-surfaces.patch /tmp/
COPY entrypoint/helpers/x11-desktop-background.c /src/x11-desktop-background.c
# The shipped asset is PNG; Cairo reads it without GDK's extra loaders.
RUN patch --batch --fuzz=0 -d /src -p1 < /tmp/swaybg-memfd.patch && \
    patch --batch --fuzz=0 -d /src -p1 < /tmp/swaybg-center-surfaces.patch && \
    meson setup /src/build /src --buildtype=release -Dgdk-pixbuf=disabled -Dman-pages=disabled && \
    meson compile -C /src/build && \
    x11_flags="$(pkg-config --cflags --libs cairo-xlib xext)" && \
    read -r -a x11_build_flags <<< "${x11_flags}" && \
    cc -O2 -Wall -Wextra -Werror /src/x11-desktop-background.c -o /src/build/x11-desktop-background \
        "${x11_build_flags[@]}"

FROM ubuntu:26.04

ARG DEBIAN_FRONTEND=noninteractive
# Container timezone (default UTC = system default; override at build or run
# time, e.g. --build-arg TZ=Asia/Shanghai or -e TZ=Asia/Shanghai).
ARG TZ=UTC
ARG NODE_VERSION=26 # autogenerated via ./update-chrome-node.mjs

ENV LANG=C.UTF-8
ENV LC_ALL=C.UTF-8
# Expose the TZ build arg to runtime (Chromium/ICU and most tools read it);
# docker run -e TZ=... overrides it without a rebuild.
ENV TZ=${TZ}

# bash + pipefail so RUN pipes (chrome --version | grep, ...) fail fast
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# === INSTALL Node.js ===
# NodeSource's repository key is checked by fingerprint before apt trusts it.
# apt only verifies that the repository is signed by the key it was handed, so
# a different key served from the key URL would be trusted just the same; the
# pinned fingerprint turns that into a build failure. It is the primary key of
# nodesource-repo.gpg.key, uid "NSolid <nsolid-gpg@nodesource.com>" (RSA 2048,
# 2016). NodeSource publishes no fingerprint for this key — its documentation
# only names the retired 9FD3B784BC1C6FC31A8A0A1C1655A0AB68576280 one — so
# this value was read from the key deb.nodesource.com served on 2026-11-26
# (gpg --show-keys) and corroborated by the valid signature of exactly this
# key over deb.nodesource.com's own InRelease files. A mismatch means the key
# changed (a rotation, or something worse): confirm the new fingerprint with
# NodeSource before touching this pin — never by copying what was downloaded.
# gpg is installed for this one check and purged again in the same layer.
ARG NODESOURCE_PGP_FINGERPRINT=6F71F525282841EEDAF851B42F59B5F99B1BE0B4
RUN fail() { echo "ERROR: $*" >&2; exit 1; } && \
    apt-get update && \
    apt-get install -y --no-install-recommends curl ca-certificates tzdata gpg && \
    # apt reads the ASCII-armored key as is (signed-by=*.asc), so it is not
    # dearmored
    mkdir -p /etc/apt/keyrings && \
    curl -fsSL --retry 3 -o /etc/apt/keyrings/nodesource.asc https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key && \
    # gpg refuses a GNUPGHOME that does not exist (it creates only its default
    # one): a throwaway keyring directory, private as gpg insists, removed below
    mkdir -p /tmp/gnupg && chmod 700 /tmp/gnupg && \
    # the first fpr record is the primary key's fingerprint
    GNUPGHOME=/tmp/gnupg gpg --batch --show-keys --with-colons /etc/apt/keyrings/nodesource.asc > /tmp/nodesource-key.txt && \
    key_fingerprint="$(awk -F: '$1 == "fpr" { print $10; exit }' /tmp/nodesource-key.txt)" && \
    { [ "${key_fingerprint}" = "${NODESOURCE_PGP_FINGERPRINT}" ] || fail \
        "deb.nodesource.com served a repository key that is not the pinned one (NODESOURCE_PGP_FINGERPRINT=${NODESOURCE_PGP_FINGERPRINT}); apt must not trust it. The fetched key (https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key) is:" \
        "$(printf '\n'; GNUPGHOME=/tmp/gnupg gpg --batch --show-keys /etc/apt/keyrings/nodesource.asc 2>&1)"; } && \
    rm -rf /tmp/gnupg /tmp/nodesource-key.txt && \
    echo "deb [signed-by=/etc/apt/keyrings/nodesource.asc] https://deb.nodesource.com/node_${NODE_VERSION}.x nodistro main" >> /etc/apt/sources.list.d/nodesource.list && \
    apt-get update && \
    apt-get install -y --no-install-recommends nodejs && \
    # gpg has served its one purpose; its dependencies go with it
    apt-get purge -y --auto-remove -o APT::AutomaticRemove::Purge=true gpg && \
    # clean apt cache
    rm -rf /var/lib/apt/lists/* && \
    # The unprivileged user RUN_USER=browser drops to (uid 1001: ubuntu:26.04
    # already ships ubuntu as 1000). useradd, not adduser: the base image
    # only ships the former.
    groupadd -g 1001 browser && \
    useradd -m -u 1001 -g browser -G users -s /bin/bash browser

# === NGINX FRONT DOOR (CDP endpoint + web reverse proxy) ===
# nginx serves the web UI on HTTP_PORT and, with ENABLE_HTTPS=true, HTTPS_PORT.
# CDP_PORT proxies HTTP and WebSocket requests to the CDP gateway's Unix socket.
RUN apt-get update && \
    apt-get install -y --no-install-recommends nginx openssl && \
    rm -rf /var/lib/apt/lists/*

# === SELKIES REMOTE DESKTOP ===
# Installed per the upstream Ubuntu instructions (selkies docs/start.md).
# Selkies serves the HTML5 web client, signaling and media on a single port
# (default 8080) over WebSockets; WebRTC is opt-in with --mode=webrtc.

# Step 1: system dependencies from the documented Ubuntu/Debian list
# (curl/ca-certificates are already installed above), minus what nothing in
# the image runs: the full Xorg server (only Xvfb is used), x11-utils, wmctrl,
# jq and python3-dev (there is no compiler to use its headers; every wheel
# is prebuilt). x11-xserver-utils stays: selkies falls back to its xrandr /
# xset binaries when a native RandR/XKB call fails.
# The lib* packages are the libraries selkies (ctypes) and pixelflux
# dlopen() at runtime, which neither apt nor ldd can see: libX11-xcb, EGL,
# GL, VA-API (libva + libva-drm: hardware H.264 on Intel/AMD; NVENC comes
# from the host-injected NVIDIA driver), Vulkan and libwayland-server. The
# last four, libX11, libxcb, libxkbcommon and libgbm, are listed for the same
# reason although other packages here happen to pull them in today: the
# wheels load them, so this layer must not depend on a coincidence (nor on
# the chrome layer, which links them too and is installed after this one).
# What the wheels link against is checked by the import smoke test below,
# and pcmflux bundles its own libpulse/libXtst.
# libpam-systemd and fonts-liberation are here for two dependencies with
# alternatives (a | b) whose outcome must not depend on this layer running
# before the chrome layer: libseat1 (labwc's) takes `seatd | logind` and
# fontconfig-config takes `fonts-dejavu-core | fonts-liberation | ...`. Asked
# for this list alone, apt adds the standalone seatd daemon and the DejaVu
# fonts for them; the image has logind from libpam-systemd and liberation
# from the chrome layer instead. Naming both resolves the alternatives that
# way whichever layer comes first, so moving this layer ahead of chrome left
# the installed set exactly what it was.
# GPU-passthrough userland (compose.gpu.yaml / compose.gpu-nvidia.yaml):
# libgl1-mesa-dri = Mesa GL/EGL drivers (iris/radeonsi/...) so chromium can
# render on a passed-through Intel/AMD GPU; mesa-vulkan-drivers = the Vulkan
# ICDs chromium's default ANGLE/Vulkan backend renders through
# (works on the Xvfb display: offscreen rendering + xcb present, no
# window-system GL visuals needed); intel-media-va-driver-non-free = Intel
# VA-API for Broadwell+ (mesa-va-drivers already covers AMD and older
# Intel); mesa-utils/vainfo/vulkan-tools = verification tools.
# NVIDIA GL/EGL/Vulkan userland is intentionally NOT installed here — the
# nvidia container toolkit injects host-matching libraries at runtime.
# picom = compositing manager for the Xvfb display: chromium only alpha-
# blends its popup (context menu) shadows when a compositor is present, so
# the entrypoint runs picom alongside Xvfb (entrypoint/lib/display-x11.sh).
# python3-xlib = the entrypoint's screen follower: no window manager runs on
# the Xvfb display, so it keeps the chromium window sized to the screen when
# Selkies resizes it (entrypoint/lib/chromium.sh).
# labwc + wlr-randr + wlrctl = the DISPLAY_BACKEND=wayland desktop (the
# default): labwc is
# the headless Wayland compositor + window manager Selkies captures (it
# maximizes the browser windows), wlr-randr sizes its output at startup and
# wlrctl raises a window for the CDP console. The background clients built above paint the desktop (entrypoint/lib/desktop-background.sh).
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    python3 xvfb x11-xserver-utils picom python3-xlib \
    labwc wlr-randr wlrctl pulseaudio \
    libx11-xcb1 libegl1 libgl1 libva2 libva-drm2 libvulkan1 \
    libwayland-client0 libwayland-server0 \
    libx11-6 libxcb1 libxkbcommon0 libgbm1 \
    libpam-systemd fonts-liberation \
    mesa-va-drivers libgl1-mesa-dri intel-media-va-driver-non-free \
    mesa-vulkan-drivers mesa-utils vainfo vulkan-tools && \
    rm -rf /var/lib/apt/lists/*

# The NVIDIA Vulkan ICD manifest (nvidia_icd.json) arrives with the toolkit
# injection — CDI mounts it at /etc/vulkan/icd.d, the legacy hook at
# /usr/share/vulkan/icd.d — and the Ubuntu loader scans both paths, so
# nothing is baked here on purpose: a static copy would make the loader
# enumerate the GPU twice (verified: GPU0/GPU1 duplicates).

# Step 2: the Selkies Python package, installed from the official upstream
# release artifacts (docs.selkies.io). Selkies 2.x is a single pure-Python
# wheel that bundles the HTML5 web client; it pins matching pixelflux/pcmflux
# releases (the *_VERSION args below). All three wheels are also on PyPI, but
# the GitHub release assets are the ones fetched here and installed
# together. Their sha256 are pinned like the source archive's (see the top of
# this file), and everything else pip installs comes from
# requirements/runtime.txt: the complete dependency closure of these wheels
# on the image's Python, every package pinned by version and sha256, so no
# prebuilt wheel from PyPI reaches the image unlocked. Installs the one
# `selkies` console command; its tools are subcommands (`selkies resize`,
# `selkies gpu-probe`, `selkies session` — the hyphenated console scripts
# are gone since 2.2.0).
# ubuntu:26.04 ships Python 3.14 -> SELKIES_PYTAG=cp314; if the base image's
# Python ever moves, bump SELKIES_PYTAG (the selkies wheel itself is
# py3-none-any) and regenerate requirements/runtime.txt for the new tag.
# python3-pip is installed and purged within this step.
# The GitHub release CDN answers these assets with intermittent 504s
# in bursts of half a minute and more, hence retries spread over ~100 s.
ARG SELKIES_VERSION
ARG SELKIES_WHEEL_SHA256=18503b5c1491a04194f0a45fa10c547ffe5b4a24f33496ce5d56e97370a6a3cd
ARG PIXELFLUX_VERSION=2.2.3
ARG PIXELFLUX_SHA256=971aa5daa249f7f431c3f189bbd1205ddf013678957c84e466111dcd06c9fe65
ARG PCMFLUX_VERSION=2.2.1
ARG PCMFLUX_SHA256=cc703adcefcf0fc6e8daecb5c4e2bac9f2cfb4de16b9deafef8ea13201daf09b
ARG SELKIES_PYTAG=cp314
# --mount keeps the lock file out of the image: pip only reads it here.
RUN --mount=type=bind,source=requirements/runtime.txt,target=/tmp/runtime-requirements.txt \
    apt-get update && \
    apt-get install -y --no-install-recommends python3-pip && \
    curl -fsSL --retry 3 -o "/tmp/selkies-${SELKIES_VERSION}-py3-none-any.whl" \
    "https://github.com/selkies-project/selkies/releases/download/${SELKIES_VERSION}/selkies-${SELKIES_VERSION}-py3-none-any.whl" && \
    echo "${SELKIES_WHEEL_SHA256}  /tmp/selkies-${SELKIES_VERSION}-py3-none-any.whl" | sha256sum -c - && \
    curl -fsSL --retry 3 -o "/tmp/pixelflux-${PIXELFLUX_VERSION}-${SELKIES_PYTAG}-${SELKIES_PYTAG}-manylinux_2_28_x86_64.whl" \
    "https://github.com/selkies-project/pixelflux/releases/download/${PIXELFLUX_VERSION}/pixelflux-${PIXELFLUX_VERSION}-${SELKIES_PYTAG}-${SELKIES_PYTAG}-manylinux_2_28_x86_64.whl" && \
    echo "${PIXELFLUX_SHA256}  /tmp/pixelflux-${PIXELFLUX_VERSION}-${SELKIES_PYTAG}-${SELKIES_PYTAG}-manylinux_2_28_x86_64.whl" | sha256sum -c - && \
    curl -fsSL --retry 3 -o "/tmp/pcmflux-${PCMFLUX_VERSION}-${SELKIES_PYTAG}-${SELKIES_PYTAG}-manylinux_2_28_x86_64.whl" \
    "https://github.com/selkies-project/pcmflux/releases/download/${PCMFLUX_VERSION}/pcmflux-${PCMFLUX_VERSION}-${SELKIES_PYTAG}-${SELKIES_PYTAG}-manylinux_2_28_x86_64.whl" && \
    echo "${PCMFLUX_SHA256}  /tmp/pcmflux-${PCMFLUX_VERSION}-${SELKIES_PYTAG}-${SELKIES_PYTAG}-manylinux_2_28_x86_64.whl" | sha256sum -c - && \
    # pip's --require-hashes needs the same three hashes, one per file: they
    # are taken from the args above, so each hash lives in one place
    printf '%s\n' \
      "selkies @ file:///tmp/selkies-${SELKIES_VERSION}-py3-none-any.whl --hash=sha256:${SELKIES_WHEEL_SHA256}" \
      "pixelflux @ file:///tmp/pixelflux-${PIXELFLUX_VERSION}-${SELKIES_PYTAG}-${SELKIES_PYTAG}-manylinux_2_28_x86_64.whl --hash=sha256:${PIXELFLUX_SHA256}" \
      "pcmflux @ file:///tmp/pcmflux-${PCMFLUX_VERSION}-${SELKIES_PYTAG}-${SELKIES_PYTAG}-manylinux_2_28_x86_64.whl --hash=sha256:${PCMFLUX_SHA256}" \
      > /tmp/release-wheels.txt && \
    # --require-hashes: pip verifies the hash of every file it installs and
    # refuses anything that is not pinned with == and a hash in these two
    # files. --only-binary=:all: as with the lock: wheels, no source builds.
    PIP_BREAK_SYSTEM_PACKAGES=1 pip3 install --no-cache-dir --require-hashes --only-binary=:all: \
        -r /tmp/release-wheels.txt -r /tmp/runtime-requirements.txt && \
    pip3 check && \
    # pip is needed only to install the wheels; none of their dependencies
    # come from the apt python3-* packages it pulls in
    apt-get purge -y --auto-remove python3-pip && \
    rm -rf /var/lib/apt/lists/* && \
    rm -f /tmp/selkies-*.whl /tmp/pixelflux-*.whl /tmp/pcmflux-*.whl /tmp/release-wheels.txt && \
    # smoke-test the console commands, the exact version, the bundled web
    # client and that every library the native wheels link against resolves
    python3 -c "import pixelflux, pcmflux" && \
    selkies --help >/dev/null && \
    selkies --version | grep -qx "selkies ${SELKIES_VERSION}" && \
    selkies resize --help >/dev/null && \
    python3 -c "import importlib.resources as r; assert (r.files('selkies.selkies_web') / 'index.html').is_file(), 'web client missing'"

# The device interposers built in the first stage (see there); the entrypoint
# preloads them into Chromium from this directory.
COPY --from=interposers /out/ /usr/local/lib/selkies-interposers/

# Browser manager and console (always on): a Node service between
# nginx and chromium that gives every isolated CDP context its own browser on
# a clone of the main profile. Its single dependency (ws) is pinned in
# package-lock.json and installed reproducibly with npm ci.
COPY cdp-gateway/package.json cdp-gateway/package-lock.json /usr/local/lib/cdp-gateway/
RUN npm ci --omit=dev --no-audit --no-fund --prefix /usr/local/lib/cdp-gateway && \
    rm -rf ~/.npm/

# === CHROME FOR TESTING ===
# The browser is Google's Chrome for Testing (CfT) build of the Stable
# channel, downloaded straight from the official CfT bucket. Override with any version in the CfT known-good
# feed: --build-arg CHROME_VERSION=<version>.
#
# Placement: the last of the heavy layers. Nothing below needs the browser
# except the cheap COPY layers of the service sources, and CHROME_VERSION is
# the one pin that moves daily (update-chrome-node.mjs), so a bump rebuilds
# this layer — not Node, nginx, Selkies or the gateway's npm dependencies.
#
# No sha256 is pinned for chrome.zip, on purpose: update-chrome-node.mjs
# re-pins CHROME_VERSION here every day and could not keep a hash in step, so
# one would go stale at every bump (and Chrome for Testing publishes no
# checksums to take it from). What the download gets instead is checked
# below: the archive's own CRCs, its chrome-linux64/chrome binary, and the
# version — which the archive carries in no file of its own (Chrome for
# Testing ships no VERSION file), so it is read from the browser itself:
# what `chrome --version` prints and what the started build answers at
# /json/version. Integrity and authenticity otherwise rest on HTTPS to
# Google's bucket and the version in the URL — a deliberate limit next to
# the sha256 pins at the top of the file.
ARG CHROME_VERSION=158.0.8127.107
# The image is linux/amd64 only (the CfT linux64 build, x86_64 wheels).
# The apt packages: the shared libraries chrome links against, the font set
# (emoji, CJK, Thai, Cyrillic, ...) pages are expected to render with, and
# the library chrome dlopen()s at runtime (invisible to ldd):
# libgtk-3-0t64 (native file-chooser/print dialogs — without it
# <input type=file> opens nothing; chrome uses GTK 3 on X11 and Wayland
# alike, GTK 4 only with an explicit --gtk-version=4). Only fontconfig fonts
# count: chrome renders no Type1 or X11 bitmap fonts.
# unzip is needed only to unpack the archive.
RUN fail() { echo "ERROR: $*" >&2; exit 1; } && \
    apt-get update && \
    apt-get install -y --no-install-recommends unzip \
    libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 \
    libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 \
    libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 \
    libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
    libfontconfig1 libfreetype6 fonts-noto-color-emoji fonts-unifont \
    fonts-liberation fonts-ipafont-gothic \
    fonts-wqy-zenhei fonts-tlwg-loma-otf fonts-freefont-ttf \
    libgtk-3-0t64 && \
    curl -fsSL --retry 3 -o /tmp/chrome.zip \
    "https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux64/chrome-linux64.zip" && \
    # fail "<what>" stops the build with a line that says what went wrong.
    # What stands in for a checksum (see above), each with its own message.
    # First the download itself: the archive's CRCs, then the layout every
    # step below relies on
    { unzip -tq /tmp/chrome.zip || fail "chrome.zip for ${CHROME_VERSION} is not an intact zip archive (unzip -t failed): a corrupt or truncated download"; } && \
    { unzip -q /tmp/chrome.zip -d /tmp/chrome-unpack || fail "unzip could not extract chrome.zip for ${CHROME_VERSION}"; } && \
    { [ -x /tmp/chrome-unpack/chrome-linux64/chrome ] || \
        fail "chrome.zip for ${CHROME_VERSION} does not contain the expected executable chrome-linux64/chrome binary"; } && \
    mv /tmp/chrome-unpack/chrome-linux64 /opt/chrome-for-testing && \
    rm -rf /tmp/chrome.zip /tmp/chrome-unpack && \
    apt-get purge -y unzip && \
    rm -rf /var/lib/apt/lists/* && \
    # smoke-test: every shared library resolves. And the version, the point
    # of the pin: the banner must end in exactly the pinned version (a build
    # that cannot even start fails here with the loader's own words)
    chrome_version="$(/opt/chrome-for-testing/chrome --version 2>&1 || true)" && \
    { [ "$(printf '%s\n' "${chrome_version}" | awk '{print $NF}')" = "${CHROME_VERSION}" ] || \
        fail "the downloaded Chrome does not run or is not version ${CHROME_VERSION} (a missing shared library or a wrong build); it says: ${chrome_version}"; } && \
    # The protocol description chromium serves at /json/protocol, captured
    # from this very binary: at runtime the browsers speak CDP on a pipe to
    # the CDP gateway only (no DevTools port, no HTTP endpoint), and the
    # gateway serves this copy (chrome-remote-interface and the like ask for it).
    # Its /json/version too: what the gateway answers a client with while the
    # main browser is stopped (a client connecting does not start it).
    # This one run gets GSettings' memory backend: the Selkies layers above
    # have installed the desktop GSettings schemas, so Chrome's GTK would
    # otherwise initialise dconf and leave its state file in the image's
    # /root/.cache (as it never could while no schemas existed yet here).
    chrome_log=/tmp/cft-chrome.log && \
    { GSETTINGS_BACKEND=memory /opt/chrome-for-testing/chrome --headless --no-sandbox --disable-gpu \
        --user-data-dir=/tmp/cft-profile --remote-debugging-port=0 about:blank >"${chrome_log}" 2>&1 & } && \
    chrome_pid=$! && \
    # Chrome writes DevToolsActivePort once its DevTools listener is up; the
    # loop gives it 15 s (150 x 0.1 s) and stops early if it dies
    for _ in $(seq 1 150); do \
        [ -s /tmp/cft-profile/DevToolsActivePort ] && break; \
        kill -0 "${chrome_pid}" 2>/dev/null || break; \
        sleep 0.1; \
    done && \
    if [ ! -s /tmp/cft-profile/DevToolsActivePort ]; then \
        if kill -0 "${chrome_pid}" 2>/dev/null; then why="did not open its DevTools port within 15 s"; else why="exited before opening its DevTools port"; fi; \
        fail "Chrome for Testing ${CHROME_VERSION} ${why} (no /tmp/cft-profile/DevToolsActivePort), so its /json/protocol cannot be captured. It fails to start headless on this build host, e.g. on a missing shared library or a seccomp/sandbox restriction. Its complete output, kept in /tmp/cft-chrome.log in this failed layer:" "$(printf '\n'; cat "${chrome_log}")"; \
    fi && \
    devtools_port="$(head -n1 /tmp/cft-profile/DevToolsActivePort)" && \
    curl -fsS -o /opt/chrome-for-testing/devtools-protocol.json \
        "http://127.0.0.1:${devtools_port}/json/protocol" && \
    grep -q '"domains"' /opt/chrome-for-testing/devtools-protocol.json && \
    curl -fsS -o /opt/chrome-for-testing/devtools-version.json \
        "http://127.0.0.1:${devtools_port}/json/version" && \
    # ...and be the pinned build: the Browser field is what the CDP gateway
    # answers clients with (quotes included in the pattern, so the value has
    # to match whole, not as the start of a longer version)
    browser_field="Chrome/${CHROME_VERSION}" && quote='"' && \
    { grep -qE -- "${quote}Browser${quote}:[[:space:]]*${quote}${browser_field}${quote}" /opt/chrome-for-testing/devtools-version.json || \
        fail "the Chrome that just started is not the pinned build: its /json/version (kept as devtools-version.json) says $(grep -o -m1 -E "${quote}Browser${quote}:[[:space:]]*${quote}[^${quote}]*${quote}" /opt/chrome-for-testing/devtools-version.json), expected ${quote}Browser${quote}: ${quote}${browser_field}${quote}"; } && \
    { kill "${chrome_pid}"; wait "${chrome_pid}" || true; } && \
    # its child processes may still be writing into the profile for a moment
    for _ in 1 2 3 4 5; do rm -rf /tmp/cft-profile && break; sleep 1; done && \
    { [ ! -e /tmp/cft-profile ] || fail "could not remove the throwaway profile /tmp/cft-profile"; } && \
    rm -f "${chrome_log}"

# Step 3: Selkies attaches to an existing headless labwc (or, with
# DISPLAY_BACKEND=x11, an X display) and PulseAudio server.
# docker-entrypoint.sh starts both (labwc/Xvfb + PulseAudio) plus Selkies
# (serving its web client on a unix socket in SOCKET_DIR, like everything
# behind the front door — nginx is the only public listener), Chrome for
# Testing and that nginx front door in one place, so container start is
# service start; combine with `docker run --restart=always` for boot
# persistence.
# The entrypoint defaults these itself (entrypoint/lib/config.sh); they are
# set here only so `docker exec` shells (glxinfo, pactl, ...) reach the
# X11 desktop (DISPLAY_BACKEND=x11). They are the defaults, not the live
# values: exec sees DISPLAY=:0 even where the entrypoint moved to a free
# display or, with the default DISPLAY_BACKEND=wayland, runs no X server at
# all (labwc's socket name is in /tmp/labwc-display).
# After the chrome layer on purpose: these are defaults for the running
# container, and set any earlier, Chrome's one-off build-time run above would
# see them too and leave its dconf state behind in the image's /tmp.
ENV DISPLAY=":0"
ENV XDG_RUNTIME_DIR="/tmp"
ENV PULSE_RUNTIME_PATH="/tmp/pulse"
ENV PULSE_SERVER="unix:/tmp/pulse/native"

# Default container ports for HTTP, HTTPS and CDP. Docker publishes them with
# the Compose port mappings or docker run -p.
EXPOSE 80 443 9222

COPY cdp-gateway/gateway.mjs cdp-gateway/dashboard.html cdp-gateway/panel.js cdp-gateway/overlay.js cdp-gateway/settings-ui.js cdp-gateway/console-ui.js cdp-gateway/i18n.js cdp-gateway/raise-window.py cdp-gateway/front-window.py /usr/local/lib/cdp-gateway/
COPY cdp-gateway/src/ /usr/local/lib/cdp-gateway/src/

# Built-in login + CDP API key (entrypoint/lib/auth.sh): nginx checks every
# CDP request and, with ENABLE_AUTH=true, every web UI / console request
# with this dependency-free Node service. It also serves setup/login and the
# console's login + API key controls (ui.js).
COPY auth-server/server.mjs auth-server/page.html auth-server/ui.js auth-server/client.js /usr/local/lib/auth-server/
COPY auth-server/src/ /usr/local/lib/auth-server/src/

# Keep background rebuilds independent of the service dependency layers.
COPY --from=swaybg-build /src/build/swaybg /src/build/x11-desktop-background /usr/local/bin/
COPY --from=swaybg-build /src/LICENSE /usr/local/share/licenses/swaybg/LICENSE

# The supervisor: a thin docker-entrypoint.sh that sources its stage modules
# (lib/*.sh) and runs the helper scripts (helpers/*) from
# /usr/local/lib/docker-entrypoint.
COPY entrypoint/ /usr/local/lib/docker-entrypoint/
# The branding script imports Pillow: pillow is pinned in requirements/runtime.txt
# like every other package, so this step relies on an explicit, hashed
# requirement and not on a dependency selkies happens to pull in.
RUN --mount=type=bind,source=patches/brand-selkies.py,target=/tmp/brand-selkies.py \
    python3 /tmp/brand-selkies.py /usr/local/lib/docker-entrypoint/assets/chrome-logo.png
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod -R u=rwX,go=rX /usr/local/lib/docker-entrypoint && \
    chmod 755 /usr/local/lib/docker-entrypoint/helpers/*.sh \
        /usr/local/bin/docker-entrypoint.sh

# Container start == services start. Any argument other than "start" is exec'd
# instead, e.g. `docker run -it <image> bash`.
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
