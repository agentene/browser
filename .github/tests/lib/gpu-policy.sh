#!/usr/bin/env bash
# Run inside the image on a GPU-less runner. Only vainfo is a fixture.
set -euo pipefail
# shellcheck source=../../../entrypoint/lib/common.sh
. /usr/local/lib/docker-entrypoint/lib/common.sh
# shellcheck source=../../../entrypoint/lib/gpu.sh
. /usr/local/lib/docker-entrypoint/lib/gpu.sh
# shellcheck source=../../../entrypoint/lib/chromium.sh
. /usr/local/lib/docker-entrypoint/lib/chromium.sh
# shellcheck source=../../../entrypoint/lib/selkies.sh
. /usr/local/lib/docker-entrypoint/lib/selkies.sh

cat >/tmp/vainfo <<'PROBE'
#!/usr/bin/env bash
set -eu
[[ "$*" = "--display drm --device /dev/dri/renderD137" ]]
[[ "$LIBVA_DRIVER_NAME:$NVD_BACKEND:$NVD_SINGLE_BUFFER" = nvidia:direct:1 ]]
echo "NVIDIA NVDEC driver"
echo "VAProfileH264High : VAEntrypointVLD"
exit "${PROBE_STATUS:-0}"
PROBE
chmod +x /tmp/vainfo
export PATH="/tmp:$PATH"
DROP=()
CHROMIUM_SANDBOXED=true
CHROMIUM_USER_DATA_DIR=/tmp/test-profile
SCREEN_WIDTH=1920 SCREEN_HEIGHT=1080
DISPLAY_BACKEND=wayland WAYLAND_DISPLAY=wayland-test

check_flags() {
    chromium_resolve_gpu
    chromium_build_flags
    selkies_video_defaults "$@"
    selkies_backend_args "$@"
}

gpu_detect
[[ -z "$GPU_DRIVER" && -z "$GPU_RENDER_NODE" ]]
WAYLAND_RENDER_NODE=
check_flags
[[ "$GPU_HW" = false && "${CHROMIUM_FLAGS[*]}" != *Vaapi* && "${SELKIES_BACKEND_ARGS[*]}" != *-dri=* ]]

GPU_DRIVER=nvidia GPU_RENDER_NODE=/dev/dri/renderD137
WAYLAND_RENDER_NODE="$GPU_RENDER_NODE"
CHROMIUM_EXTRA_ARGS=--enable-features=UserChoice
check_flags
[[ "${CHROMIUM_TAIL_FLAGS[*]}" = *"--render-node-override=$GPU_RENDER_NODE"*VaapiOnNvidiaGPUs*ResolutionBasedDecoderPriority* ]]
[[ "${CHROMIUM_FLAGS[-1]}" = "$CHROMIUM_EXTRA_ARGS" && "${CHROMIUM_FLAGS[*]}" != *Vulkan* ]]
[[ "${SELKIES_BACKEND_ARGS[*]}" = *"--encode-dri=$GPU_RENDER_NODE"* && "${SELKIES_BACKEND_ARGS[*]}" = *"--render-dri=$GPU_RENDER_NODE"* ]]
[[ "$PIXELFLUX_HOST_CAPTURE" = zwlr && "$SELKIES_VIDEO_STREAMING_MODE" = false ]]
unset CHROMIUM_EXTRA_ARGS

(
    unset SELKIES_VIDEO_FULLCOLOR SELKIES_VIDEO_STREAMING_MODE
    check_flags --video-lossless-still=true
    [[ "${SELKIES_BACKEND_ARGS[*]}" = *"--auto-gpu=false"* && "${SELKIES_BACKEND_ARGS[*]}" != *--render-dri* ]]
    [[ "$SELKIES_VIDEO_STREAMING_MODE" = true && "$SELKIES_VIDEO_FULLCOLOR" = false ]]
)
check_flags --gpu-id=-1
[[ "${SELKIES_BACKEND_ARGS[*]}" != *--encode-dri* ]]
check_flags --auto-gpu=false
[[ "${SELKIES_BACKEND_ARGS[*]}" != *--render-dri* ]]
(
    export SELKIES_ENCODE_DRI=/dev/dri/renderD138 SELKIES_RENDER_DRI=/dev/dri/renderD138
    check_flags
    [[ "${SELKIES_BACKEND_ARGS[*]}" != *-dri=* ]]
)

export PROBE_STATUS=1
check_flags
[[ "$GPU_HW" = true && "${CHROMIUM_FLAGS[*]}" != *Vaapi* && ${#CHROMIUM_NVDEC_ENV[@]} = 0 ]]
[[ "${SELKIES_BACKEND_ARGS[*]}" = *"--render-dri=$GPU_RENDER_NODE"* ]]
WAYLAND_RENDER_NODE=
check_flags
[[ "$GPU_HW" = false && "${CHROMIUM_FLAGS[*]}" != *render-node* && "${SELKIES_BACKEND_ARGS[*]}" = *--auto-gpu=false* ]]

unset PROBE_STATUS
DISPLAY_BACKEND=x11
check_flags
[[ "${CHROMIUM_FLAGS[*]}" = *"--use-angle=vulkan --enable-features=Vulkan,VulkanFromANGLE"* && ${#CHROMIUM_NVDEC_ENV[@]} = 0 ]]
DISPLAY_BACKEND=wayland GPU_DRIVER=mesa WAYLAND_RENDER_NODE="$GPU_RENDER_NODE"
check_flags
[[ "$GPU_HW" = true && "${CHROMIUM_FLAGS[*]}" != *Vaapi* && "${CHROMIUM_FLAGS[*]}" != *Vulkan* ]]
echo 'GPU selection, native overrides and fallbacks OK'
