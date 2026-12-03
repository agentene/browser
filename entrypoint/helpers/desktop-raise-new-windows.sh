#!/usr/bin/env bash
# desktop-raise-new-windows.sh true|false — whether a window that opens on
# the desktop comes to the front (true, what window managers usually do) or
# opens behind the window in front (false), so that e.g. the browser an
# automation run starts does not cover the one someone is watching. Applies
# to the windows opened from then on.
#
# The entrypoint runs it at start with the saved setting (settings.sh), the
# CDP gateway whenever the console's switch is flipped. What the desktop
# reads is /tmp/desktop-raise-new-windows (true/false):
#   x11      the screen follower (chromium-follow-screen.py) reads it each
#            time a window is created or asks to be activated
#   wayland  labwc cannot read it, so its config comes in one variant per
#            setting (display-wayland.sh); rc.xml points at the one in
#            effect, and SIGHUP makes labwc reload it
#
# Needs DISPLAY_BACKEND.
set -u

case "${1:-}" in
    true | false) ;;
    *)
        echo "usage: $0 true|false" >&2
        exit 2
        ;;
esac

tmp="$(mktemp /tmp/desktop-raise-new-windows.XXXXXX)" || exit 1
if ! printf '%s\n' "$1" >"${tmp}" || ! chmod 644 "${tmp}" || ! mv -f "${tmp}" /tmp/desktop-raise-new-windows; then
    rm -f "${tmp}"
    exit 1
fi
if [ "${DISPLAY_BACKEND:-}" = "wayland" ]; then
    ln -sfn "rc-raise-new-windows-$1.xml" /tmp/labwc/rc.xml || exit 1
    # labwc is not running yet during entrypoint startup (no pid file yet);
    # once running, signal its recorded PID directly with bash's builtin kill.
    if [ -s /tmp/labwc/pid ]; then
        read -r labwc_pid </tmp/labwc/pid || exit 1
        kill -HUP "${labwc_pid}" || exit 1
    fi
fi
