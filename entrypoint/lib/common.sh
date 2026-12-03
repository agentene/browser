# shellcheck shell=bash
# common.sh — logging and small helpers shared by every module.
#
# Sourced by docker-entrypoint.sh; defines functions only.

log() { echo "[entrypoint] $*"; }
die() { echo "[entrypoint] ERROR: $*" >&2; exit 1; }

# wait_until <tries> <interval> <command...>: polls the command until it
# succeeds, <tries> times <interval> seconds apart; the exit status is the
# command's last result.
wait_until() {
    local tries="$1" interval="$2" _
    shift 2
    for _ in $(seq 1 "${tries}"); do
        "$@" && return 0
        sleep "${interval}"
    done
    "$@"
}

# wait_within <seconds> <interval> <command...>: like wait_until, but with a
# wall-clock budget: the command is polled until it succeeds or <seconds>
# have passed (at least once). For a probe that hangs before it fails — curl
# --max-time against a service that listens but does not answer — a count of
# tries would stretch <tries> x <interval> to <tries> x (hang + interval);
# with a budget only the last attempt can overrun it, by its own duration.
# Returns the command's last status.
wait_within() {
    local seconds interval deadline
    seconds="$1" interval="$2"
    deadline=$((SECONDS + seconds))
    shift 2
    while :; do
        "$@" && return 0
        [ "${SECONDS}" -lt "${deadline}" ] || return 1
        sleep "${interval}"
    done
}

# wait_service_until <pid> <tries> <interval> <command...>: like wait_until,
# returning 2 immediately if <pid> exits instead of waiting out the tries.
wait_service_until() {
    local pid="$1" tries="$2" interval="$3" _
    shift 3
    for _ in $(seq 1 "${tries}"); do
        "$@" && return 0
        kill -0 "${pid}" 2>/dev/null || return 2
        sleep "${interval}"
    done
    "$@"
}

# wait_service_within <pid> <seconds> <interval> <command...>: like
# wait_within, returning 2 immediately if <pid> exits.
wait_service_within() {
    local pid="$1" seconds="$2" interval="$3" deadline
    deadline=$((SECONDS + seconds))
    shift 3
    while :; do
        "$@" && return 0
        kill -0 "${pid}" 2>/dev/null || return 2
        [ "${SECONDS}" -lt "${deadline}" ] || return 1
        sleep "${interval}"
    done
}

# give_to_run_user [-R] <path...>: chown to the RUN_USER (privileges.sh);
# a no-op in root mode (RUN_USER=0). Always passes -h so a symlink planted
# by the run user can never transfer ownership of its root-owned target.
give_to_run_user() {
    [ -n "${RUN_UID}" ] || return 0
    local opts=(-h)
    if [ "${1:-}" = "-R" ]; then
        opts=(-R -h)
        shift
    fi
    # shellcheck disable=SC2153 # RUN_GID is set by privileges.sh
    chown "${opts[@]}" "${RUN_UID}:${RUN_GID}" "$@"
}

# refuse_symlink <path>: fail fast if <path> is a symbolic link (so PID 1
# never follows an attacker-planted link across a container restart).
refuse_symlink() {
    [ ! -L "$1" ] || die "$1 must not be a symbolic link"
}

# ipv4_literal_ok <text>: whether <text> is a dotted-quad IPv4 address
# (each octet 0-255, no leading zero — the form inet_pton accepts).
ipv4_literal_ok() {
    local o='(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])' re
    re="^${o}(\.${o}){3}\$"
    [[ "$1" =~ ${re} ]]
}

# ipv6_literal_ok <text>: whether <text> is an IPv6 address in its text form
# (RFC 4291; no zone id, no brackets) — the form nginx accepts in a listen
# address or a proxy URL. An exact grammar: a group is 1-4 hex digits, a
# trailing dotted quad counts as two, and "::" (at most one) replaces at
# least one group. ERE cannot count across "::", so the group numbers on
# either side of it are enumerated.
ipv6_literal_ok() {
    local h='[0-9A-Fa-f]{1,4}' o='(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])' v4 forms
    v4="${o}(\.${o}){3}"
    forms=(
        "${h}(:${h}){7}"                 # 1:2:3:4:5:6:7:8
        "(${h}:){6}${v4}"                # 1:2:3:4:5:6:1.2.3.4
        "::"                             # ::
        ":(:${h}){1,7}"                  # ::8 … ::2:3:4:5:6:7:8
        ":(:${h}){0,5}:${v4}"            # ::1.2.3.4 … ::2:3:4:5:6:1.2.3.4
        "(${h}:){1,7}:"                  # 1:: … 1:2:3:4:5:6:7::
        "(${h}:){1}(:${h}){1,6}"         # 1::8 … 1::2:3:4:5:6:7
        "(${h}:){2}(:${h}){1,5}"
        "(${h}:){3}(:${h}){1,4}"
        "(${h}:){4}(:${h}){1,3}"
        "(${h}:){5}(:${h}){1,2}"
        "(${h}:){6}(:${h}){1}"           # 1:2:3:4:5:6::7
        "(${h}:){1}(:${h}){0,4}:${v4}"   # 1::1.2.3.4 … 1::2:3:4:5:1.2.3.4
        "(${h}:){2}(:${h}){0,3}:${v4}"
        "(${h}:){3}(:${h}){0,2}:${v4}"
        "(${h}:){4}(:${h}){0,1}:${v4}"
        "(${h}:){5}:${v4}"               # 1:2:3:4:5::1.2.3.4
    )
    local IFS='|'
    [[ "$1" =~ ^(${forms[*]})$ ]]
}

# sockets_init: SOCKET_DIR (config.sh) afresh — the unix sockets nginx
# reaches Selkies, the console, CDP and the auth service on. /tmp survives
# `docker restart`, and a socket left from an earlier start would make its
# service fail to bind. Restricted to the run user (0700) in non-root mode,
# or root:nogroup (0750) in root mode so nginx's nobody workers can connect
# while other local accounts cannot.
sockets_init() {
    rm -rf "${SOCKET_DIR}"
    if [ -n "${RUN_UID}" ]; then
        mkdir -m 0700 "${SOCKET_DIR}" || die "cannot create ${SOCKET_DIR}"
        give_to_run_user "${SOCKET_DIR}" || die "cannot own ${SOCKET_DIR}"
    else
        mkdir -m 0750 "${SOCKET_DIR}" || die "cannot create ${SOCKET_DIR}"
        chown 0:nogroup "${SOCKET_DIR}" 2>/dev/null || chmod 0755 "${SOCKET_DIR}"
    fi
}
