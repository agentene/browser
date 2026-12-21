# shellcheck shell=bash
# session-bus.sh — the optional FileChooser portal and Chromium need the
# same session bus. Export DBUS_SESSION_BUS_ADDRESS for both. A deployment
# supplying its own bus keeps it.

session_bus_start() {
    [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] || return 0
    local socket="${SOCKET_DIR}/session-bus.sock"
    export DBUS_SESSION_BUS_ADDRESS="unix:path=${socket}"
    log "starting session bus for Selkies file dialogs on ${socket}"
    start_service /tmp/session-bus.log "${DROP[@]}" /usr/local/libexec/selkies/dbus-daemon \
        --config-file=/usr/local/share/selkies/dbus-1/session.conf \
        --address="${DBUS_SESSION_BUS_ADDRESS}" --nofork --nopidfile --nosyslog
    wait_service_until "${SERVICE_PID}" 50 0.1 test -S "${socket}" \
        || die "session bus did not start (see /tmp/session-bus.log)"
}
