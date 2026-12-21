# shellcheck shell=bash
# selkies.sh — the Selkies HTML5 remote desktop, on a unix socket behind nginx.
#
# Extra settings ride the native SELKIES_* env vars (CLI > env > default),
# e.g. SELKIES_ENCODER (selkies' own default: h264enc).
# FILE_DIALOGS_ACTIVE lets nginx adapt saves only when the portal is on.

selkies_start() {
    local extra_args=()
    [ -n "${SELKIES_EXTRA_ARGS:-}" ] && read -r -a extra_args <<< "${SELKIES_EXTRA_ARGS}"
    selkies_backend_args
    selkies_media_defaults "${extra_args[@]}"
    FILE_DIALOGS_ACTIVE=false
    if selkies_option_on file_dialogs "${extra_args[@]}"; then
        # shellcheck disable=SC2034 # read by nginx_selkies_core in nginx.sh
        FILE_DIALOGS_ACTIVE=true
        session_bus_start
    fi

    log "starting selkies on ${SELKIES_SOCKET} (${DISPLAY_BACKEND}, path ${BROWSER_SUBPATH:-/}, fronted by nginx)"
    # TLS terminates at nginx, so selkies itself always serves plain HTTP on
    # the socket nginx proxies to. A unix socket, not a loopback port: a page
    # in the browser could open a loopback port's origin and use the desktop
    # past nginx's login (config.sh). In Selkies 2.3+, an explicit --port /
    # SELKIES_PORT or --https-port opens TCP listeners alongside --unix-socket,
    # so they stay cleared after extra_args. Authentication belongs to nginx:
    # Basic Auth and token-based secure mode stay disabled even when extra args
    # or native env settings request them. Automatic resizing is fixed and
    # locked; zero manual dimensions prevent native overrides from enabling
    # manual sizing.
    start_service - \
        "${DROP[@]}" selkies \
        --unix-socket="${SELKIES_SOCKET}" \
        --subfolder="${BROWSER_SUBPATH}" \
        "${SELKIES_BACKEND_ARGS[@]}" \
        "${extra_args[@]}" \
        --port= \
        --https-port=0 \
        --enable-https=false \
        --enable-resize='true|locked' \
        --manual-resolution='false|locked' --manual-width=0 --manual-height=0 \
        --audio-on-start=true \
        --enable-basic-auth=false \
        --master-token=
    SELKIES_PID="${SERVICE_PID}"
}

# Hold nginx back until Selkies answers on its socket: it binds only after
# attaching to the display (~0.5 s after its start on X11 and Wayland alike,
# by which time chromium is up and nginx would already be serving), so the
# first web UI requests got 502s and the "ready" line came early. Any HTTP
# answer counts. A wall-clock 30s (wait_service_within): an attempt that hangs
# counts against the budget, and a crash aborts startup immediately.
selkies_wait_ready() {
    local rc=0
    wait_service_within "${SELKIES_PID}" 30 0.2 curl -sS -o /dev/null --max-time 2 --unix-socket "${SELKIES_SOCKET}" http://selkies/ >/dev/null 2>&1 || rc=$?
    if [ "${rc}" -eq 2 ]; then
        die "selkies exited early while starting"
    elif [ "${rc}" -ne 0 ]; then
        log "WARNING: selkies is not answering on ${SELKIES_SOCKET} after 30s; nginx serves 502 until it does"
    fi
    # Bound already: opened right here. Not yet: the supervisor's wait loop
    # keeps calling for it until it is (TICK_HOOKS, supervisor.sh).
    selkies_open_socket || TICK_HOOKS+=(selkies_open_socket)
}

# selkies_open_socket: once the socket exists, it is opened to the nginx
# workers (success); while Selkies has not bound it yet, failure.
# Selkies creates the socket with its own user — root with RUN_USER=0, when
# the workers are nobody — and mode 0755, so as it is they cannot connect to
# it. Decoupled from the readiness probe on purpose. The chmod used to be
# the success branch of the probe, and Selkies binds its socket only once it
# is up: slower than the probe's 30s, there was no socket to chmod when the
# probe gave up, and the one bound afterwards stayed root-only for good —
# every desktop request a 502, on every restart alike.
selkies_open_socket() {
    [ -S "${SELKIES_SOCKET}" ] || return 1
    chmod 0666 "${SELKIES_SOCKET}"
}

# Read a native boolean for a prerequisite without changing the arguments
# Selkies receives. Its last CLI value wins over the environment. A bare
# switch is true, and the optional |locked suffix only affects viewers.
selkies_option_on() {
    local name="$1" var="SELKIES_${1^^}" value
    value="${!var:-}"
    shift
    while (( $# )); do
        case "${1%%=*}" in
            "--${name}"|"--${name//_/-}")
                if [[ "$1" == *=* ]]; then
                    value="${1#*=}"
                elif (( $# > 1 )) && [[ "$2" != -* ]]; then
                    value="$2"
                else
                    value=true
                fi
                ;;
        esac
        shift
    done
    value="${value%%|*}"
    [[ "${value,,}" =~ ^[[:space:]]*(true|1)[[:space:]]*$ ]]
}

# Audio starts on via the fixed CLI default above; viewers can toggle it.
# Other media defaults use native SELKIES_* env vars so a user value (including
# a "|locked" suffix) wins. Video and audio start with the session;
# microphone, webcam and gamepads wait
# for the side menu toggle (selkies itself starts audio and gamepads, and has
# microphone and webcam off).
# Turbo (video_streaming_mode) is off: selkies would encode every frame even
# of a still desktop, ~2.5% of a core at 1080p for as long as a viewer
# watches; damage-gated, a still screen costs next to nothing and changes
# still stream at the full frame rate. The side menu turns it on for video
# or games.
selkies_media_defaults() {
    local turbo=false
    # On an idle labwc output, host capture stops delivering frames. The
    # lossless refresh needs a later frame to collect the completed tiles.
    # GPU zero-copy has no readable pixels to refresh in the first place.
    if [ "${DISPLAY_BACKEND}" = wayland ] && selkies_option_on video_lossless_still "$@" \
        && { ! gpu_has_mesa_node || selkies_option_on use_cpu "$@"; }; then
        turbo=true
    fi
    export SELKIES_VIDEO_STREAMING_MODE="${SELKIES_VIDEO_STREAMING_MODE:-${turbo}}"
    export SELKIES_VIDEO_ON_START="${SELKIES_VIDEO_ON_START:-true}"
    export SELKIES_AUDIO_ENABLED="${SELKIES_AUDIO_ENABLED:-true}"
    export SELKIES_MICROPHONE_ENABLED="${SELKIES_MICROPHONE_ENABLED:-true}"
    export SELKIES_MICROPHONE_ON_START="${SELKIES_MICROPHONE_ON_START:-false}"
    export SELKIES_WEBCAM_ENABLED="${SELKIES_WEBCAM_ENABLED:-true}"
    export SELKIES_WEBCAM_ON_START="${SELKIES_WEBCAM_ON_START:-false}"
    export SELKIES_GAMEPAD_ENABLED="${SELKIES_GAMEPAD_ENABLED:-true}"
    export SELKIES_GAMEPAD_ON_START="${SELKIES_GAMEPAD_ON_START:-false}"
    # Tell selkies the browsers get the input and webcam interposers
    # (chromium.sh), so uinput_gamepad=auto never also registers kernel pads
    # where /dev/uinput happens to be writable: chromium would see every pad
    # twice.
    export SELKIES_INTERPOSER="${SELKIES_INTERPOSER:-/usr/local/lib/selkies-interposers/selkies_input_interposer.so}"
    export SELKIES_WEBCAM_INTERPOSER="${SELKIES_WEBCAM_INTERPOSER:-/usr/local/lib/selkies-interposers/selkies_v4l2_interposer.so}"
    # Brand the embedded web client's icons and dashboard title natively.
    export SELKIES_UI_TITLE="${SELKIES_UI_TITLE:-Browser}"
    export SELKIES_UI_ICON="${SELKIES_UI_ICON:-/usr/local/lib/docker-entrypoint/assets/chrome-logo.png}"
}

# Display-backend specific selkies flags, into SELKIES_BACKEND_ARGS.
selkies_backend_args() {
    SELKIES_BACKEND_ARGS=()
    if [ "${DISPLAY_BACKEND}" != "wayland" ]; then
        # On dual-GPU hosts (e.g. AMD/Intel + NVIDIA) with /dev/dri passthrough
        # alone (no /dev/nvidiactl), selkies' auto-GPU probe picks the NVIDIA
        # render node first and falls back to CPU x264; point it at the Mesa
        # node instead unless the user chose an encode node or NVIDIA is live.
        if gpu_has_mesa_node && [ ! -e /dev/nvidiactl ]; then
            [ -n "${SELKIES_ENCODE_DRI:-}${DRI_NODE:-}" ] \
                || SELKIES_BACKEND_ARGS+=(--encode-dri="${GPU_RENDER_NODE}")
        fi
        return 0
    fi
    # Capture labwc (display-wayland.sh) as an external compositor: frames
    # come in by screencopy into GPU buffers the encoder reads in place, and
    # input/clipboard go back through labwc's virtual keyboard/pointer and
    # data-control protocols. Selkies still brings up its own (idle)
    # compositor as well. Render and encode on the GPU labwc and chromium
    # use: the frames only stay on the GPU when it is the same one, and
    # selkies' own pick is the first GPU it finds — on a host with an extra
    # NVIDIA card that can be one the container has no driver for, which
    # silently degrades to x264 on the CPU.
    SELKIES_BACKEND_ARGS=(--wayland=true --wayland-host-display="${WAYLAND_DISPLAY}")
    # Capture through wlr-screencopy. labwc >= 0.9 also offers
    # ext-image-copy-capture, which pixelflux prefers, but labwc fails to
    # import the GPU buffers pixelflux allocates for it (EGL_BAD_MATCH every
    # frame, the stream never starts) — verified with pixelflux 2.2.1 on an
    # AMD GPU, and still so with 2.2.3 (repeated capture failures, black
    # picture).
    export PIXELFLUX_HOST_CAPTURE=zwlr
    if gpu_has_mesa_node; then
        [ -n "${SELKIES_RENDER_DRI:-}${DRINODE:-}" ] \
            || SELKIES_BACKEND_ARGS+=(--render-dri="${GPU_RENDER_NODE}")
        [ -n "${SELKIES_ENCODE_DRI:-}${DRI_NODE:-}" ] \
            || SELKIES_BACKEND_ARGS+=(--encode-dri="${GPU_RENDER_NODE}")
    fi
    return 0
}
