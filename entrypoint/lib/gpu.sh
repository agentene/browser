# shellcheck shell=bash
# shellcheck disable=SC2034 # GPU_DRIVER and GPU_RENDER_NODE are read by the display, Selkies and Chromium modules
# gpu.sh — automatic GPU selection for the desktop, browsers and encoder.
#
# GPU_DRIVER is mesa, nvidia or empty. GPU_RENDER_NODE is always a real
# render node or empty. An older NVIDIA runtime can expose /dev/nvidiactl
# without a DRM node: X11 can still try Vulkan, but labwc needs GBM.
#
# Only consider devices mapped into the container. The host's /sys and
# /proc/driver/nvidia alone say nothing about passthrough. Keep preferring
# Mesa on mixed /dev/dri mounts, where nvidia-drm may have no userspace.

gpu_detect() {
    local node nvidia_node=""
    GPU_DRIVER=""
    GPU_RENDER_NODE=""
    for node in /dev/dri/renderD*; do
        [ -c "${node}" ] || continue
        if grep -Eq '^DRIVER=nvidia(-drm)?$' "/sys/class/drm/${node##*/}/device/uevent" 2>/dev/null; then
            [ -n "${nvidia_node}" ] || nvidia_node="${node}"
            continue
        fi
        GPU_DRIVER=mesa
        GPU_RENDER_NODE="${node}"
        return 0
    done
    [ -c /dev/nvidiactl ] || return 0
    GPU_DRIVER=nvidia
    GPU_RENDER_NODE="${nvidia_node}"

    # Ubuntu's libgbm searches its multiarch path. CDI can mount the
    # backend under the host's lib or lib64 instead. labwc, Chromium,
    # Xvfb and Selkies all need to find the same allocator.
    if [ -z "${GBM_BACKENDS_PATH:-}" ]; then
        for node in /usr/lib/gbm /usr/lib64/gbm; do
            if [ -e "${node}/nvidia-drm_gbm.so" ]; then
                export GBM_BACKENDS_PATH="/usr/lib/x86_64-linux-gnu/gbm:${node}"
                break
            fi
        done
    fi
}
