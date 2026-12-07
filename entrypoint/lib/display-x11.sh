# shellcheck shell=bash
# display-x11.sh — the X11 desktop (DISPLAY_BACKEND=x11): patched XLibre Xvfb + picom.
#
# Uses the Selkies bundle's patched XLibre Xvfb:
#   * Without a GPU: system-memory framebuffer shared read-only via the
#     SELKIES-FRAMEBUFFER extension (sealed memfd + 16x16 dirty-tile bitmap +
#     eventfd), avoiding per-frame XShm copies and XDamage round trips.
#   * With a GPU: -glamor -dri <node> puts the screen pixmap on the GPU so
#     Selkies captures through DRI3 zero-copy + SELKIES-SEMAPHORE.
#   * Dynamic RandR framebuffer sizing: starts at SCREEN_GEOMETRY and grows or
#     shrinks its screen pixmap on demand (no 8192x4096 upfront allocation).
# picom only supplies the compositing chromium needs for its popup shadows.

display_x11_start() {
    x11_pick_display
    x11_start_xvfb
    x11_preset_size
    x11_start_compositor
    # whether new windows come to the front; the screen follower
    # (chromium.sh) applies it, no window manager runs here
    settings_apply_desktop
}

# X clients try the display's ABSTRACT socket (@/tmp/.X11-unix/X<n>) before
# the filesystem one, and abstract sockets live in the network namespace.
# With network_mode: host a host X server (Xorg/Xwayland) on the same display
# number would capture chromium/selkies and make Xvfb fail — so skip to the
# next display number nobody uses there.
x11_pick_display() {
    local disp_num disp_wanted
    disp_num="${DISPLAY#*:}"
    disp_wanted="${disp_num}"
    while grep -q "[[:space:]]@/tmp/\.X11-unix/X${disp_num}\$" /proc/net/unix 2>/dev/null; do
        disp_num=$((disp_num + 1))
        [ "${disp_num}" -le $((disp_wanted + 100)) ] || die "no free X display found from :${disp_wanted} upwards"
    done
    if [ "${disp_num}" != "${disp_wanted}" ]; then
        log "display :${disp_wanted} is already taken in this network namespace (host network?) -> using :${disp_num}"
    fi
    DISPLAY=":${disp_num}"
}

x11_display_ready() {
    [ -S "$1" ] || return 1
    timeout 2 "${DROP[@]}" xset -display "${DISPLAY}" q >/dev/null 2>&1
}

# x11_launch_xvfb <use_glamor: true|false> <render_node>: start Xvfb once and
# wait until its filesystem socket completes an X11 handshake (proving glamor
# init finished rather than stalling or exiting after socket bind). On failure
# the dead/stalled process is removed from `pids` and its socket/lock cleaned
# up so the caller can fall back to software mode.
x11_launch_xvfb() {
    local use_glamor="$1" render_node="$2"
    local disp_num="${DISPLAY#*:}"
    local xsocket="/tmp/.X11-unix/X${disp_num}"
    local xvfb_env=(env -u GALLIUM_DRIVER -u MESA_LOADER_DRIVER_OVERRIDE -u LIBGL_KOPPER_DRI2)
    local xvfb_args=("${DISPLAY}" -verbose 1 -screen 0 "${SCREEN_GEOMETRY}"
        -nolisten tcp -nolisten local -ac -noreset -s 0 -dpms)

    if [ "${use_glamor}" = "true" ]; then
        xvfb_args+=(-glamor -dri "${render_node}")
    else
        # Without a GPU node, keep GLX probing on Mesa's EGL and disable
        # external EGL platforms so a host-injected vendor stack never crashes
        # the software framebuffer server.
        local mesa_egl=/usr/share/glvnd/egl_vendor.d/50_mesa.json
        [ -f "${mesa_egl}" ] && xvfb_env+=(__EGL_VENDOR_LIBRARY_FILENAMES="${mesa_egl}")
        xvfb_env+=(__EGL_EXTERNAL_PLATFORM_CONFIG_FILENAMES="")
    fi

    rm -f "/tmp/.X${disp_num}-lock" "${xsocket}"
    start_service /tmp/xvfb.log \
        "${DROP[@]}" "${xvfb_env[@]}" Xvfb "${xvfb_args[@]}"
    if wait_service_within "${SERVICE_PID}" 15 0.2 x11_display_ready "${xsocket}"; then
        return 0
    fi
    kill "${SERVICE_PID}" 2>/dev/null || true
    wait "${SERVICE_PID}" 2>/dev/null || true
    drop_if_dead "${SERVICE_PID}" "Xvfb attempt (glamor=${use_glamor}) did not come up on ${DISPLAY}"
    rm -f "/tmp/.X${disp_num}-lock" "${xsocket}"
    return 1
}

# Start the patched XLibre Xvfb at SCREEN_GEOMETRY: its RandR implementation
# resizes the screen pixmap dynamically on demand, up to the GPU texture limit
# (glamor) or 32767x32767 (software). Prefer glamor + DRI3 when a render node
# is present, with automatic fallback to software SELKIES-FRAMEBUFFER if glamor
# cannot come up.
x11_start_xvfb() {
    local render_node="${SELKIES_RENDER_DRI:-${DRINODE:-${GPU_X11_RENDER_NODE:-}}}"
    if [ -n "${render_node}" ] && [ -e "${render_node}" ]; then
        log "starting Xvfb on display ${DISPLAY} (${SCREEN_GEOMETRY}, glamor on ${render_node})"
        if x11_launch_xvfb true "${render_node}"; then
            return 0
        fi
        log "WARNING: Xvfb glamor on ${render_node} failed (see /tmp/xvfb.log); falling back to software framebuffer"
    fi

    log "starting Xvfb on display ${DISPLAY} (${SCREEN_GEOMETRY}, software SELKIES-FRAMEBUFFER)"
    x11_launch_xvfb false "" \
        || die "Xvfb did not create /tmp/.X11-unix/X${DISPLAY#*:}; see /tmp/xvfb.log"
}

# Ensure the initial RandR mode is set to SCREEN_WIDTHxSCREEN_HEIGHT at 60 Hz
# through the same path a browser resize takes.
x11_preset_size() {
    if ! "${DROP[@]}" selkies resize "${SCREEN_WIDTH}x${SCREEN_HEIGHT}" >/tmp/display-preset.log 2>&1; then
        log "WARN: presetting ${SCREEN_WIDTH}x${SCREEN_HEIGHT} failed (see /tmp/display-preset.log); the display stays at ${SCREEN_GEOMETRY} until a client resizes it"
    fi
}

# Compositing manager for the fresh display. No WM runs here and Xvfb has no
# compositor of its own, and without a compositing manager chromium refuses
# to alpha-blend its popup windows: the right-click context menu loses its
# drop shadow and — being a plain white sheet — looks borderless against
# light pages. picom only needs to RUN: chromium paints the shadow itself
# into an ARGB popup window, picom supplies the blending. picom's own
# decorations stay off (shadow=false) so nothing is painted on top of
# chromium's; the backend is pinned to xrender so it works identically on both
# software and glamor-backed Xvfb. Cosmetic, so a picom that fails to start
# only warns and is dropped from the supervised services (supervisor.sh); once
# running it is supervised like every service (its exit later stops the
# container).
x11_start_compositor() {
    printf 'shadow = false\nfading = false\nbackend = "xrender"\n' >/tmp/picom.conf
    log "starting picom compositor on display ${DISPLAY}"
    start_service /tmp/picom.log "${DROP[@]}" picom --config /tmp/picom.conf
    sleep 0.5
    drop_if_dead "${SERVICE_PID}" "picom exited early; popup menus will render without shadows (see /tmp/picom.log)"
}
