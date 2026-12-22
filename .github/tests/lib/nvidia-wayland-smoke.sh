#!/usr/bin/env bash
# From the checkout root on an NVIDIA CDI host. No published ports, no
# host profile, no downloaded media. Reuse CI's PLAYWRIGHT_DEPS if set.
set -euo pipefail
# shellcheck source=smoke-lib.sh
. .github/tests/lib/smoke-lib.sh

image="${1:-agentene/browser:latest}"
# Bind mounts must be visible to the Docker daemon even with a private /tmp.
mkdir -p .docker-tmp
work="$(mktemp -d "$PWD/.docker-tmp/nvidia-wayland.XXXXXX")"
smoke_cleanup_path "$work"
if [ -z "${PLAYWRIGHT_DEPS:-}" ]; then
    cp .github/tests/lib/package{,-lock}.json "$work/"
    npm ci --prefix "$work" --ignore-scripts --no-audit --no-fund
    PLAYWRIGHT_DEPS="$work/node_modules"
fi
test -f "$PLAYWRIGHT_DEPS/cli-current/playwright-cli.js"
mkdir "$work/clips"
clip() {
    local name="$1" size="$2"
    shift 2
    ffmpeg -loglevel error -f lavfi -i "color=red:size=$size:rate=30:duration=2" \
        -vf 'drawbox=x=iw/2:y=0:w=iw/2:h=ih:color=blue:t=fill' -pix_fmt yuv420p \
        -threads 2 "$@" "$work/clips/$name"
}
clip small.mp4 320x180 -c:v libx264 -preset veryfast
clip h264.mp4 1920x1080 -c:v libx264 -preset veryfast
clip vp8.webm 640x360 -c:v libvpx -deadline realtime
clip vp9.webm 1280x720 -c:v libvpx-vp9 -deadline realtime -cpu-used 8
# Alternate solid red and blue. Access unit delimiters mark frame boundaries
# for WebCodecs. Disable B frames so presentation order is decode order.
ffmpeg -loglevel error -f lavfi -i 'color=red:size=1920x1080:rate=30:duration=2' \
    -vf "drawbox=color=blue:t=fill:enable='mod(n,2)'" -pix_fmt yuv420p -threads 2 \
    -c:v libx264 -preset veryfast -profile:v high -level:v 4.0 -bf 0 \
    -x264-params aud=1:scenecut=0 -f h264 "$work/clips/alternate.h264"

container="$(docker run -d --network none --device nvidia.com/gpu=all \
    -e ENABLE_AUTH=false -e DISPLAY_BACKEND=wayland -e SELKIES_MODE=websockets \
    -e PLAYWRIGHT_CLI_JS=/test-deps/node_modules/cli-current/playwright-cli.js \
    -v "$PWD/.github/tests:/tests:ro" -v "$PLAYWRIGHT_DEPS:/test-deps/node_modules:ro" \
    -v "$work/clips:/clips:ro" "$image")"
smoke_cleanup "$container" tail -100 /tmp/chromium.log /tmp/labwc.log
wait_until 60 1 'NVIDIA Wayland desktop' \
    docker exec "$container" curl -sfo /dev/null --max-time 5 http://127.0.0.1/browser/
# A second desktop shares only the test network namespace. Its 4:2:0
# live stream lets the first browser exercise hardware WebCodecs decode.
sender="$(docker run -d --network "container:$container" --device nvidia.com/gpu=all \
    -e ENABLE_AUTH=false -e DISPLAY_BACKEND=wayland -e SELKIES_MODE=websockets \
    -e HTTP_PORT=18080 -e CDP_PORT=19222 -e SELKIES_VIDEO_FULLCOLOR=false "$image")"
smoke_cleanup "$sender"
wait_until 60 1 'NVIDIA 4:2:0 sender' \
    docker exec "$container" curl -sfo /dev/null --max-time 5 http://127.0.0.1:18080/browser/
docker exec "$container" timeout 90 node /tests/nvidia-wayland.mjs
docker rm -fv "$sender" >/dev/null
docker exec "$container" timeout 120 node /tests/selkies-stream.mjs "$(dockerfile_pin SELKIES_VERSION)" --nvidia
assert_running "$container"
docker rm -fv "$container" >/dev/null
