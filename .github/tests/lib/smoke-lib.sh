# shellcheck shell=bash
# Shared helpers for the smoke-test steps of .github/workflows/ci.yaml (and
# the pin readers of chrome-update.yaml). Source it first thing in a step's
# `run:` block — steps start in the workspace root, under bash -euo pipefail:
#
#   . .github/tests/lib/smoke-lib.sh
#
# Every helper fails loudly — an `::error::` annotation plus a non-zero
# status — instead of letting a smoke test run past an unmet precondition.
# Function definitions only: sourcing it has no other side effect.

# wait_until <tries> <interval> <description> <command...>
#   Polls the command until it succeeds: at most <tries> times, <interval>
#   seconds apart (the contract of the entrypoint's own wait_until). The
#   command's failure never aborts the step; not succeeding at all does.
wait_until() {
    local tries="$1" interval="$2" description="$3" attempt=0
    shift 3
    until "$@"; do
        attempt=$((attempt + 1))
        if [ "$attempt" -ge "$tries" ]; then
            echo "::error::timed out waiting for ${description} (${tries} tries, ${interval}s apart)" >&2
            return 1
        fi
        sleep "$interval"
    done
}

# smoke_cleanup <container> [docker exec args...]
#   Registers a container for removal when the step exits, however it exits.
#   Call it right BEFORE the container's `docker run -d`, so that one which
#   fails to start (a host port already taken, ...) is removed as well. Its
#   `docker logs` output and — when args are given — the extra logs read with
#   `docker exec <container> <args...>` (e.g. `cat /tmp/cdp-gateway.log`) are
#   printed first; a container that does not exist (any more) is skipped.
# smoke_cleanup_volume <volume>
#   The same for a named volume (`docker volume rm`).
smoke_cleanup() {
    SMOKE_CONTAINERS+=("$1")
    SMOKE_LOG_READERS+=("${*:2}")
    trap smoke_on_exit EXIT
}

smoke_cleanup_volume() {
    SMOKE_VOLUMES+=("$1")
    trap smoke_on_exit EXIT
}

smoke_cleanup_path() {
    SMOKE_PATHS+=("$1")
    trap smoke_on_exit EXIT
}

smoke_on_exit() {
    local status=$? index container reader path last
    local -a args=()
    for index in "${!SMOKE_CONTAINERS[@]}"; do
        container="${SMOKE_CONTAINERS[index]}"
        [ -n "$container" ] || continue
        if docker inspect "$container" >/dev/null 2>&1; then
            docker logs "$container" 2>&1 || true
            reader="${SMOKE_LOG_READERS[index]}"
            if [ -n "$reader" ]; then
                # The registered docker exec arguments, split on whitespace.
                read -r -a args <<< "$reader"
                if ! docker exec "$container" "${args[@]}" 2>&1 && [ "${#args[@]}" -gt 0 ]; then
                    last="${args[${#args[@]}-1]}"
                    if [[ "$last" = /* ]]; then
                        docker cp "$container:$last" - 2>/dev/null | tar -xO 2>/dev/null | tail -n 200 || true
                    fi
                fi
            fi
            docker rm -f -v "$container" >/dev/null 2>&1 || true
        fi
    done
    for container in "${SMOKE_VOLUMES[@]}"; do
        docker volume rm "$container" >/dev/null 2>&1 || true
    done
    for path in ${SMOKE_PATHS[@]+"${SMOKE_PATHS[@]}"}; do
        if [ -n "$path" ]; then
            rm -rf "$path" 2>/dev/null || true
        fi
    done
    exit "$status"
}

# http_code <curl args...>   The HTTP status of the request: '000' when curl
#                             itself fails (nothing listening, timed out). It
#                             never fails the step, so callers assert the code.
# ws_code <curl args...>     The same for a WebSocket handshake. The runner's
#                             curl has no ws:// scheme: pass http(s):// URLs.
# http_json <curl args...>   A request carrying the JSON content type.
http_code() { curl -s --max-time 5 -o /dev/null -w '%{http_code}' "$@" || true; }
WS_HEADERS=(-H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==')
ws_code() { http_code "${WS_HEADERS[@]}" "$@"; }
http_json() { curl -s -H 'Content-Type: application/json' "$@"; }

# assert_running <container>
#   The container must still be running and must never have restarted (the
#   supervisor exits when a supervised service dies, so a restart means one did).
assert_running() {
    local state
    state="$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$1")"
    [ "$state" = "true 0" ] || {
        echo "::error::$1 must be 'running, 0 restarts', got '${state}'" >&2
        return 1
    }
}

# dockerfile_pin <ARG name>
#   The value of the Dockerfile's `ARG <name>=...` line (the source of truth
#   for the pinned versions); an inline comment after the value is dropped.
dockerfile_pin() {
    local value
    value="$(grep -m1 "^ARG $1=" Dockerfile | cut -d= -f2- | awk '{print $1}')" || {
        echo "::error file=Dockerfile::no 'ARG $1=' line in the Dockerfile" >&2
        return 1
    }
    printf '%s\n' "$value"
}

# project_version: VERSION with all whitespace removed.
project_version() { tr -d '[:space:]' < VERSION; }
