# shellcheck shell=bash
# chromium.sh — the Chrome for Testing browser, driven by the CDP gateway.
#
# The flags are assembled in three parts — CHROMIUM_COMMON_FLAGS, the
# display backend part (chromium_mode_flags) and CHROMIUM_TAIL_FLAGS —
# so the CDP gateway (cdp-gateway.sh) launches its per-context browsers
# with the exact same policy. New chromium flags belong in one of those.
# Everything the entrypoint adds goes BEFORE CHROMIUM_EXTRA_ARGS, so user
# flags win (chromium honors the last occurrence of a repeated switch).
#
# The main browser is not started here: its command line goes to
# CHROMIUM_MAIN_FLAGS_FILE and the CDP gateway starts it as its own child —
# on demand. The gateway
# is the supervised service, so the browser closing or crashing never stops
# the container; the next CDP client or the console starts it again. The
# browsers open no DevTools port: the gateway adds --remote-debugging-pipe
# and speaks CDP with each on its pipe (cdp-gateway/src/pipe.mjs).
#
# Sets for cdp-gateway.sh: CHROME_BIN, CHROMIUM_COMMON_FLAGS,
# CHROMIUM_TAIL_FLAGS, CHROMIUM_ENV, CHROMIUM_LOCALE_POSIX,
# CHROMIUM_MAIN_FLAGS_FILE. Also CHROMIUM_SANDBOXED (true|false, for the log).

# Chrome for Testing's managed policy directory (compiled into the binary);
# the browsers started by the gateway read it as well.
CHROMIUM_POLICY_DIR=/etc/opt/chrome_for_testing/policies/managed

chromium_start() {
    CHROME_BIN="${CHROME_BIN:-/opt/chrome-for-testing/chrome}"
    [ -x "${CHROME_BIN}" ] || die "chrome binary not found: ${CHROME_BIN}"

    chromium_resolve_gpu
    chromium_resolve_sandbox
    chromium_write_policy
    chromium_build_flags
    chromium_build_env
    chromium_start_follower
    chromium_prepare_profile
    chromium_launch
}

# --- GPU: hardware GL when the container owns a real GPU (gpu.sh) --------------
# GPU_HW follows the compositor on Wayland. X11 can use ANGLE/Vulkan
# even without a DRM node. CHROMIUM_NVDEC_ENV is non-empty only after
# the VA-API bridge can actually open the selected GPU as the run user.
chromium_resolve_gpu() {
    GPU_HW=false
    CHROMIUM_NVDEC_ENV=()
    if [ "${DISPLAY_BACKEND}" = wayland ]; then
        [ -z "${WAYLAND_RENDER_NODE}" ] || GPU_HW=true
    elif [ -n "${GPU_DRIVER}" ]; then
        GPU_HW=true
    fi
    log "chromium: automatic rendering, hardware=${GPU_HW}${GPU_DRIVER:+ (${GPU_DRIVER} ${GPU_RENDER_NODE})}"
    [ "${DISPLAY_BACKEND}" = wayland ] && [ "${GPU_HW}" = true ] && [ "${GPU_DRIVER}" = nvidia ] || return 0

    # CUDA and libnvcuvid are optional parts of a toolkit mount. Never
    # assume they work just because EGL did. Chromium needs all planes
    # exported with one modifier, including for small video surfaces.
    local capabilities
    local nvdec_env=(LIBVA_DRIVER_NAME="${LIBVA_DRIVER_NAME:-nvidia}"
        NVD_BACKEND="${NVD_BACKEND:-direct}" NVD_SINGLE_BUFFER=1)
    if capabilities="$(timeout -k 1 5 "${DROP[@]}" env "${nvdec_env[@]}" \
        vainfo --display drm --device "${WAYLAND_RENDER_NODE}" 2>&1)" \
        && [[ "${capabilities}" == *NVDEC* && "${capabilities}" == *VAEntrypointVLD* ]]; then
        CHROMIUM_NVDEC_ENV=("${nvdec_env[@]}")
        log "chromium: NVDEC available via VA-API on ${WAYLAND_RENDER_NODE}"
    else
        log "WARNING: NVDEC unavailable, keeping GPU rendering. Check libcuda and libnvcuvid with vainfo --display drm --device ${WAYLAND_RENDER_NODE}"
    fi
}

# --- sandbox (CHROMIUM_SANDBOX) -------------------------------------------------
# Chromium sandboxes its renderers in user + PID + network namespaces (plus
# seccomp-BPF). Inside a container that needs two things: an unprivileged
# browser (chromium refuses to sandbox itself as root — RUN_USER) and
# permission to create user namespaces, which docker's default seccomp
# profile withholds (a profile that allows them, or seccomp=unconfined,
# grants it). The setuid helper is no way around it: it needs CAP_SYS_ADMIN
# for the same namespaces (verified: "setuid sandbox: failed to move to new
# namespaces"), so the image ships none. auto probes, as the run user, what
# chromium would do first; without it the browsers run with --no-sandbox, as
# before. Sets CHROMIUM_SANDBOXED.
chromium_resolve_sandbox() {
    CHROMIUM_SANDBOXED=false
    # shellcheck disable=SC2153 # CHROMIUM_SANDBOX is set by config.sh
    if [ "${CHROMIUM_SANDBOX}" = "off" ]; then
        log "chromium: sandbox off (CHROMIUM_SANDBOX=off)"
    elif [ -z "${RUN_UID}" ]; then
        log "chromium: no sandbox — the browsers run as root (RUN_USER=${RUN_USER}; drop it, or set an unprivileged user, to sandbox them)"
    elif "${DROP[@]}" unshare --user --map-root-user true 2>/dev/null; then
        CHROMIUM_SANDBOXED=true
        log "chromium: sandboxed (user namespaces, as ${RUN_NAME})"
    else
        log "chromium: no sandbox — the container may not create user namespaces (docker's default seccomp profile); see the README's CHROMIUM_SANDBOX"
    fi
}

# --- managed policy (CHROMIUM_ALLOW_FILE_URLS, CHROMIUM_ALLOW_DEVTOOLS,
# CDP_FILE_DIRS) --------------------------------------------------------------
# Read by every browser, the context browsers too, whatever their flags.
# Written at every start, so the knobs can change.
#   URLBlocklist file://*  a page or CDP client opening file:// URLs could
#                          read whatever the browser's user can
#   URLBlocklist devtools://*, chrome://inspect
#                          (CHROMIUM_ALLOW_DEVTOOLS=false) a DevTools window
#                          speaks CDP to its page on a channel of its own,
#                          past the gateway's checks; a CDP client can open
#                          one (a key press, chrome://inspect). Blocked, the
#                          window opens on an error page without that
#                          channel. (DeveloperToolsAvailability would block
#                          the CDP endpoint as well.)
#   DownloadDirectory      the browsers' own download directory, the first
#                          CDP_FILE_DIRS entry: fixed, so a CDP client cannot
#                          point it elsewhere (through chrome://settings,
#                          say). Download directories a CDP client names
#                          itself are the gateway's business (file-access.mjs)
# What reaches local files through CDP commands without a URL (a file
# input's DOM.setFileInputFiles, ...) is checked by the gateway, not here.
chromium_write_policy() {
    local policy="${CHROMIUM_POLICY_DIR}/agentene.json" entries=() blocked=()
    if [ "${CHROMIUM_ALLOW_FILE_URLS}" = "true" ]; then
        log "chromium: file:// URLs allowed (CHROMIUM_ALLOW_FILE_URLS=true)"
    else
        blocked+=('"file://*"')
    fi
    if [ "${CHROMIUM_ALLOW_DEVTOOLS}" = "false" ]; then
        log "chromium: DevTools windows blocked (CHROMIUM_ALLOW_DEVTOOLS=false)"
        blocked+=('"devtools://*"' '"chrome://inspect"')
    fi
    if [ "${#blocked[@]}" -gt 0 ]; then
        local list
        list="$(printf '%s, ' "${blocked[@]}")"
        entries+=("\"URLBlocklist\": [${list%, }]")
    fi
    if [ "${CDP_FILE_DIRS}" = "*" ]; then
        log "chromium: CDP clients may name local files anywhere (CDP_FILE_DIRS=*)"
    else
        local download_dir="${CDP_FILE_DIRS%%:*}"
        refuse_symlink "${download_dir}"
        { mkdir -p "${download_dir}" && give_to_run_user "${download_dir}"; } \
            || die "cannot create the download directory ${download_dir} (the first CDP_FILE_DIRS entry)"
        # config.sh allows no character that would need escaping in JSON
        entries+=("\"DownloadDirectory\": \"${download_dir}\"")
    fi
    if [ "${#entries[@]}" -eq 0 ]; then
        rm -f "${policy}"
        return 0
    fi
    local body
    body="$(printf '  %s,\n' "${entries[@]}")"
    { mkdir -p "${CHROMIUM_POLICY_DIR}" \
        && printf '{\n%s\n}\n' "${body%,}" >"${policy}" \
        && chmod 644 "${policy}"; } \
        || die "cannot write the chromium policy ${policy} (read-only root filesystem?); set CHROMIUM_ALLOW_FILE_URLS=true and CDP_FILE_DIRS=* to run without it"
}

# Display-specific flags, shared by the main and isolated browsers.
chromium_mode_flags() {
    MODE_FLAGS=()
    if [ "${DISPLAY_BACKEND}" = "wayland" ]; then
        # Headed in labwc, which maximizes every browser window itself (see
        # its rc.xml in display-wayland.sh), so no geometry is pinned here.
        MODE_FLAGS+=(--ozone-platform=wayland --start-maximized --no-first-run)
    else
        # Headed on the Xvfb display (DISPLAY_BACKEND=x11; wayland is the
        # default): the browser window shows up in the Selkies stream, so
        # automation can be watched live.
        # No window manager runs on this Xvfb display, so --start-maximized
        # would be inert; chrome would otherwise restore a stale window position
        # from the persisted profile (e.g. +184+163, off the screen) and
        # shaves 1px off a window size that exactly matches the screen.
        # Pin the window to the top-left corner and ask for one extra pixel
        # per axis: the result covers the screen exactly (the spillover is
        # clipped by the screen edges).
        MODE_FLAGS+=(--window-position="0,0" \
            --window-size="$((SCREEN_WIDTH + 1)),$((SCREEN_HEIGHT + 1))" \
            --no-first-run)
    fi
}

chromium_build_flags() {
    CHROMIUM_COMMON_FLAGS=(
        # shared memory goes to /tmp instead of /dev/shm, so docker's 64 MB
        # default /dev/shm is enough and no --shm-size / shm_size is needed
        # (verified: 12 heavy tabs, 0 KB used in /dev/shm, no crash)
        --disable-dev-shm-usage
        # suppress the "Chrome for testing is only for automated testing"
        # banner bar (verified pixel-level: the ~36px band disappears)
        --disable-infobars
        # skip the field-trial testing config Chrome for Testing bakes in,
        # as Playwright's own launches do: one of its experiments throttles
        # requestAnimationFrame to 15 fps once a page has painted nothing
        # for ~5 s (verified headed and headless, X11 and Wayland), which
        # slows Playwright's rAF-based actionability checks on static pages
        --disable-field-trial-config)
    # (chromium_resolve_sandbox)
    [ "${CHROMIUM_SANDBOXED}" = "true" ] || CHROMIUM_COMMON_FLAGS=(--no-sandbox "${CHROMIUM_COMMON_FLAGS[@]}")

    local features disabled_features=HttpsFirstBalancedModeAutoEnable,HttpsUpgrades,HttpsFirstModeV2
    CHROMIUM_TAIL_FLAGS=()
    # Hardware GL via the Vulkan/ANGLE backend. Explicit on purpose:
    # chromium's automatic backend selection prefers the native-GL path,
    # which cannot work on the software Xvfb display (no window-system GL
    # visuals -> "Couldn't find an EGLConfig", the GPU process exits and
    # chrome://gpu ends up all-disabled). Vulkan renders offscreen and
    # presents to the X window via xcb, which needs no GL visuals.
    # --enable-features=Vulkan moves the display compositor (viz) onto
    # Vulkan too. Without it viz composites in software and chrome://gpu
    # reports WebGL/WebGPU as "enabled_readback"
    # ("Hardware accelerated but at reduced performance" — GPU frames are
    # read back into the CPU compositor). With it, verified on the AMD
    # iGPU (RADV): gpu_compositing=enabled, webgl/webgpu=enabled (no
    # readback). If the Vulkan stack is unusable, chromium falls back
    # internally and SwiftShader (allowed below) keeps WebGL alive.
    # Both are appended before CHROMIUM_EXTRA_ARGS so a user's own
    # --enable-features there still wins (chromium keeps the last
    # occurrence of a repeated switch).
    # X11 only: on Wayland chromium renders through EGL natively (ANGLE GL on
    # the GPU, verified on the AMD iGPU: gpu_compositing=enabled, radeonsi),
    # and declares itself incompatible with Vulkan ("'--ozone-platform=
    # wayland' is not compatible with Vulkan"; with the flags a context
    # browser's GPU process crashed and its page stopped rendering).
    if [ "${GPU_HW}" = "true" ] && [ "${DISPLAY_BACKEND}" = "x11" ]; then
        features=Vulkan
        # On NVIDIA, let viz share ANGLE's Vulkan device. With separate
        # devices the DMA-BUF import can fail with VK_ERROR_FEATURE_NOT_PRESENT
        # even though chrome://gpu lists WebGL as enabled.
        [ "${GPU_DRIVER}" != nvidia ] || features+=,VulkanFromANGLE
        CHROMIUM_TAIL_FLAGS+=(--use-angle=vulkan "--enable-features=${features}")
    elif [ "${GPU_HW}" = true ] && [ "${GPU_DRIVER}" = nvidia ]; then
        # Use labwc's device for buffer allocation and VA-API. Keep ANGLE
        # and the display compositor on EGL and Chrome's GPU checks intact.
        CHROMIUM_TAIL_FLAGS+=(--render-node-override="${WAYLAND_RENDER_NODE}")
        if (( ${#CHROMIUM_NVDEC_ENV[@]} )); then
            CHROMIUM_TAIL_FLAGS+=(--enable-features=VaapiOnNvidiaGPUs)
            # Otherwise src= videos below 360p prefer software decoding.
            disabled_features+=,ResolutionBasedDecoderPriority
        fi
    fi
    # Software WebGL fallback: Chrome 137+ gates SwiftShader behind
    # --enable-unsafe-swiftshader; without the switch WebGL is unavailable.
    # Keep WebGL available without hardware or after a device failure.
    CHROMIUM_TAIL_FLAGS+=(--enable-unsafe-swiftshader)
    # Keep plain http:// pages as they are (typical for CDP automation
    # against internal or intercepted sites): no HTTPS-First / HTTPS-Upgrade.
    # Appended before CHROMIUM_EXTRA_ARGS so a --disable-features passed
    # there still wins (chromium keeps the last occurrence of a repeated
    # switch).
    CHROMIUM_TAIL_FLAGS+=("--disable-features=${disabled_features}")
    if [ -n "${CHROMIUM_EXTRA_ARGS:-}" ]; then
        # split the flag string into words — same semantics as an unquoted
        # expansion, but robust for the array append
        local extra_flags flag
        read -r -a extra_flags <<< "${CHROMIUM_EXTRA_ARGS}"
        for flag in "${extra_flags[@]}"; do
            case "${flag}" in
                --headless|--headless=*) die "headless browsers are no longer supported; remove ${flag} from CHROMIUM_EXTRA_ARGS" ;;
            esac
        done
        CHROMIUM_TAIL_FLAGS+=("${extra_flags[@]}")
    fi

    chromium_mode_flags
    # The Wayland app_id the CDP console raises the main window by (the
    # gateway gives each context browser its own, cdp-<context>).
    local main_window_flags=()
    if [ "${DISPLAY_BACKEND}" = "wayland" ]; then
        main_window_flags=(--class=cdp-main)
    fi
    CHROMIUM_FLAGS=("${CHROMIUM_COMMON_FLAGS[@]}"
        --user-data-dir="${CHROMIUM_USER_DATA_DIR}"
        "${MODE_FLAGS[@]}" "${main_window_flags[@]}" "${CHROMIUM_TAIL_FLAGS[@]}")
}

# Environment of the browsers (main and contexts), into CHROMIUM_ENV and
# CHROMIUM_LOCALE_POSIX.
chromium_build_env() {
    # Chromium on Linux ignores --lang for both UI and Accept-Language; the
    # LANG env var is what selects them (verified with LANG=zh_CN.UTF-8:
    # Chinese UI, zh-CN navigator.language, zh-CN,zh selected_languages).
    # Map the BCP-47 spelling (e.g. en-US) to the POSIX one (en_US.UTF-8).
    CHROMIUM_LOCALE_POSIX="$(echo "${CHROMIUM_LANG}" | tr '-' '_').UTF-8"

    # Title bar behavior of the Wayland browsers (main and contexts; the
    # buttons and click actions of chromium's own frame come from GSettings
    # org.gnome.desktop.wm.preferences, read here from a keyfile instead of
    # a dconf daemon): only the close button, and double/middle clicks on
    # the tab strip do nothing — the default double-click un-maximizes the
    # window. Verified: a double-click keeps the window maximized with
    # 'none', and restores it to 945x1060 without. The right-click context
    # menu (with Minimize/Restore) ignores these settings; the window lock
    # loop next to labwc (display-wayland.sh) undoes what it does.
    CHROMIUM_ENV=()
    if [ "${DISPLAY_BACKEND}" = "wayland" ]; then
        # Recreate afresh so a run-user symlink left across `docker restart`
        # cannot redirect root's write of keyfile.
        rm -rf /tmp/chromium-config
        mkdir -p /tmp/chromium-config/glib-2.0/settings || die "cannot create /tmp/chromium-config"
        cat >/tmp/chromium-config/glib-2.0/settings/keyfile <<'GSKEYFILE'
[org/gnome/desktop/wm/preferences]
button-layout=':close'
action-double-click-titlebar='none'
action-middle-click-titlebar='none'
GSKEYFILE
        # XDG_CONFIG_HOME is also where chromium keeps its crashpad
        # database: a dropped chromium that cannot write there dies at
        # startup ("chrome_crashpad_handler: --database is required").
        give_to_run_user -R /tmp/chromium-config || die "cannot own /tmp/chromium-config"
        CHROMIUM_ENV=(GSETTINGS_BACKEND=keyfile XDG_CONFIG_HOME=/tmp/chromium-config "${CHROMIUM_NVDEC_ENV[@]}")
    fi
    CHROMIUM_ENV=(LANG="${CHROMIUM_LOCALE_POSIX}" LC_ALL="${CHROMIUM_LOCALE_POSIX}" "${CHROMIUM_ENV[@]}")
    chromium_device_interposers
}

# The viewer's webcam and gamepads (Selkies' webcam_enabled/gamepad_enabled)
# reach applications through Selkies' sockets in XDG_RUNTIME_DIR, which the
# interposers built into the image (Dockerfile) turn into /dev/video0 and
# /dev/input/js*/event1000+ for the processes they are preloaded into;
# fake-udev lists those pads to chromium's libudev-based gamepad discovery.
# The browsers alone get them: Selkies must keep seeing the real device nodes.
chromium_device_interposers() {
    local dir=/usr/local/lib/selkies-interposers
    [ "${ENABLE_SELKIES}" = "true" ] || return 0
    # The input interposer adds its nodes to a /dev/input listing, so the
    # directory has to exist; a container's /dev has none.
    [ -d /dev/input ] || mkdir -m1777 /dev/input 2>/dev/null \
        || log "WARNING: cannot create /dev/input; gamepads may not reach chromium"
    CHROMIUM_ENV+=(LD_PRELOAD="${dir}/selkies_v4l2_interposer.so:${dir}/selkies_input_interposer.so:${dir}/libudev.so.1${LD_PRELOAD:+:${LD_PRELOAD}}")
}

# Screen follower (X11, headed only). The launch flags size the window for
# the startup screen only, and no window manager runs on this display to
# re-maximize it, so after Selkies' browser-driven resize the window stayed
# at SCREEN_GEOMETRY: a larger screen showed it in one corner next to black,
# a smaller one cropped it. The helper refits chromium's main windows on
# every screen change. It also stands in for the window manager in
# deciding whether new windows come to the front (settings.sh),
# which chromium only hands over when the follower is up before it: it
# checks for a window manager once. Once started it is supervised like
# every service. X11 only: labwc does both on the Wayland desktop.
chromium_start_follower() {
    if [ "${DISPLAY_BACKEND}" != "x11" ]; then
        return 0
    fi
    log "starting chromium screen follower on display ${DISPLAY}"
    start_service /tmp/chromium-follow-screen.log \
        "${DROP[@]}" python3 -u "${ENTRYPOINT_HELPERS}/chromium-follow-screen.py"
    wait_service_until "${SERVICE_PID}" 50 0.1 grep -qx ready /tmp/chromium-follow-screen.log \
        || die "the chromium screen follower did not come up within 5s; see /tmp/chromium-follow-screen.log"
}

chromium_prepare_profile() {
    # A persisted profile carries Singleton* lock files from the previous
    # run, bound to the old container hostname/pid; chrome refuses to start
    # on them ("profile in use by another process"). They are runtime-only
    # artifacts, so clear them before every launch.
    rm -f "${CHROMIUM_USER_DATA_DIR}"/SingletonLock \
          "${CHROMIUM_USER_DATA_DIR}"/SingletonSocket \
          "${CHROMIUM_USER_DATA_DIR}"/SingletonCookie
    # Seed the profile's language prefs (rationale in the helper).
    "${DROP[@]}" mkdir -p "${CHROMIUM_USER_DATA_DIR}/Default"
    "${DROP[@]}" python3 "${ENTRYPOINT_HELPERS}/chromium-seed-prefs.py" \
        "${CHROMIUM_USER_DATA_DIR}/Default/Preferences" "${CHROMIUM_LANG}"
}

# Hands the main browser's command line to the CDP gateway, which launches it
# (cdp-gateway.sh).
chromium_launch() {
    CHROMIUM_MAIN_FLAGS_FILE=/tmp/cdp-gateway-main-flags
    # NUL-separated, read by the gateway; the log file is pre-created for
    # the (possibly dropped) gateway, which appends a run per start
    printf '%s\0' "${CHROMIUM_FLAGS[@]}" >"${CHROMIUM_MAIN_FLAGS_FILE}" \
        || die "cannot write the main browser's flags to ${CHROMIUM_MAIN_FLAGS_FILE}"
    # The gateway refuses to launch a browser whose log it cannot open, so a
    # log file that cannot be created or handed over must stop the startup.
    { : >/tmp/chromium.log && give_to_run_user /tmp/chromium.log; } \
        || die "cannot prepare the browser log /tmp/chromium.log"
    log "chromium: on demand — the CDP gateway starts it when a CDP client uses the default context or from the console"
}
