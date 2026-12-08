# shellcheck shell=bash
# audio.sh — bundled PulseAudio from the Selkies release (captured via pcmflux).
#
# Runs without a default.pa script (-n), loading only its unix socket and a
# placeholder sink (module-always-sink); Selkies' audio control plane loads
# module-null-sink / module-virtual-source from the bundled modules directory
# on demand and moves active streams over. Access is gated by the 0700
# PULSE_RUNTIME_PATH directory rather than a home cookie. --enable-memfd=no
# keeps POSIX shared-memory pools so monitor recording avoids per-block socket
# copies (matching upstream `selkies session`).

audio_start() {
    log "starting PulseAudio (socket ${PULSE_SERVER})"
    # PulseAudio demands a 0700 runtime dir owned by its own uid ("Failed to
    # create secure directory" + exit otherwise), so a plain root mkdir -p
    # breaks the RUN_USER mode: hand the dir over when dropping privileges.
    if [ -n "${RUN_UID}" ]; then
        # shellcheck disable=SC2153 # RUN_GID is set by privileges.sh
        install -d -o "${RUN_UID}" -g "${RUN_GID}" -m 700 "${PULSE_RUNTIME_PATH}"
    else
        mkdir -p "${PULSE_RUNTIME_PATH}"
        chmod 700 "${PULSE_RUNTIME_PATH}"
    fi
    start_service /tmp/pulseaudio.log \
        "${DROP[@]}" pulseaudio \
        -n \
        --daemonize=no \
        --exit-idle-time=-1 \
        --disallow-exit \
        --use-pid-file=no \
        --enable-memfd=no \
        --dl-search-path=/usr/local/lib/selkies/pulse/modules \
        --load="module-native-protocol-unix auth-anonymous=1 auth-cookie-enabled=0" \
        --load=module-always-sink
    # The wait ends as soon as PulseAudio is gone (nothing would create the
    # socket then) instead of running its full 10s.
    wait_until 50 0.2 pulseaudio_socket_or_dead "${SERVICE_PID}" \
        || log "WARNING: PulseAudio socket missing; streaming continues without audio (see /tmp/pulseaudio.log)"
    # Audio is no reason to restart the container for good (supervisor.sh).
    drop_if_dead "${SERVICE_PID}" "PulseAudio exited early; streaming continues without audio (see /tmp/pulseaudio.log)"
}

# pulseaudio_socket_or_dead <pid>: the socket exists, or the daemon is gone.
pulseaudio_socket_or_dead() {
    [ -S "${PULSE_SERVER#unix:}" ] || ! kill -0 "$1" 2>/dev/null
}
