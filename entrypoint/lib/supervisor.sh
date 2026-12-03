# shellcheck shell=bash
# supervisor.sh — PID 1 duties: start, watch and stop the services.
#
# Every daemon goes through start_service, which records its pid in `pids`:
# the cleanup trap stops exactly those, and supervisor_wait exits the
# container as soon as any of them dies (so `restart: always` recovers it).
# Never background a daemon any other way. A module whose service needs an
# orderly shutdown beyond a signal adds a function to STOP_HOOKS; the
# cleanup runs them, in order, before it signals anything. One with a step
# that has to wait for something after its own start (selkies.sh: a socket
# bound later) adds a function to TICK_HOOKS: the wait loop runs each on
# every pass until it succeeds — done — and drops it then.

supervisor_init() {
    pids=()
    STOP_HOOKS=()
    TICK_HOOKS=()
    trap 'supervisor_cleanup; exit 0' TERM INT
    trap 'supervisor_cleanup' EXIT
}

# supervisor_any_live: whether any supervised pid is still running (not a
# zombie waiting to be reaped by `wait` once the cleanup trap finishes).
supervisor_any_live() {
    local pid state
    for pid in "${pids[@]}"; do
        kill -0 "${pid}" 2>/dev/null || continue
        if [ -r "/proc/${pid}/stat" ]; then
            state="$(awk '{ sub(/^.*\) /, ""); print $1 }' "/proc/${pid}/stat" 2>/dev/null)"
            [ "${state}" = "Z" ] && continue
        fi
        return 0
    done
    return 1
}

supervisor_cleanup() {
    trap - TERM INT EXIT
    local hook
    for hook in "${STOP_HOOKS[@]}"; do
        "${hook}"
    done
    [ ${#pids[@]} -gt 0 ] && kill "${pids[@]}" 2>/dev/null
    # give services a moment to exit, then force-kill the survivors
    for _ in $(seq 1 20); do
        supervisor_any_live || break
        sleep 0.1
    done
    kill -KILL "${pids[@]}" 2>/dev/null
    wait "${pids[@]}" 2>/dev/null
    log "stopped"
}

# start_service <logfile|-> <command...>: runs the command in the background
# as a supervised service, its output into <logfile> ("-" = the container's
# own stdout/stderr). Its pid is left in SERVICE_PID.
start_service() {
    local log_file="$1"
    shift
    if [ "${log_file}" = "-" ]; then
        "$@" &
    else
        "$@" >"${log_file}" 2>&1 &
    fi
    SERVICE_PID=$!
    pids+=("${SERVICE_PID}")
}

# drop_if_dead <pid> <message...>: for a service that is only cosmetic (picom,
# the desktop background, PulseAudio) and may fail right after its start;
# call it after a foreground command (a sleep or a wait), by which time bash
# has reaped such a child, so kill -0 tells. A dead pid must leave `pids`
# here, during startup: the wait loop stops the container on finding one, so
# a service that fails on every start would restart-loop the container for
# good. Removes it and logs "WARNING: <message>" when the service is gone
# (returns 0 then); returns 1 while it runs — and stays supervised like every
# service.
drop_if_dead() {
    local pid="$1" i
    shift
    kill -0 "${pid}" 2>/dev/null && return 1
    for i in "${!pids[@]}"; do
        [ "${pids[$i]}" != "${pid}" ] || unset 'pids[i]'
    done
    log "WARNING: $*"
    return 0
}

# One pass over TICK_HOOKS (supervisor_wait): the functions not done stay.
# Each must return quickly: the loop runs it between its waits.
supervisor_tick() {
    local hook kept=()
    for hook in "${TICK_HOOKS[@]}"; do
        "${hook}" || kept+=("${hook}")
    done
    TICK_HOOKS=("${kept[@]}")
}

# Exit (and let docker restart) if any service dies. wait -n is only the
# wake-up: it returns for any child that terminates, one that already exited
# (during startup, say) included, and bash also reaps dead children by itself
# while running other commands — so it says nothing about which pid is gone.
# The loop finds that out itself, with kill -0 on every supervised pid
# before each wait; one that died during startup is caught by the first pass.
supervisor_wait() {
    local pid
    while :; do
        supervisor_tick
        for pid in "${pids[@]}"; do
            if ! kill -0 "${pid}" 2>/dev/null; then
                log "service pid ${pid} exited; shutting down"
                exit 1
            fi
        done
        # With tick hooks pending, poll every 0.2s; otherwise block in
        # `wait -n` until any child exits (GNU bash's wait has no -t flag).
        if [ ${#TICK_HOOKS[@]} -gt 0 ]; then
            sleep 0.2
        else
            wait -n 2>/dev/null || true
        fi
    done
}
