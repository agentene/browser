# shellcheck shell=bash
# gpu.sh — GPU detection (gpu_detect).
#
# compose.gpu.yaml (Intel/AMD: /dev/dri passthrough) or
# compose.gpu-nvidia.yaml (nvidia runtime) pass a host GPU in; detect it
# here, for chromium's GPU policy (chromium.sh) and the Wayland compositor
# (display-wayland.sh, selkies.sh). Only DEVICE NODES count as evidence:
# /proc/driver/nvidia is visible in every container on a host with the
# kernel module loaded (it reflects the host kernel, not the container), and
# the nvidia toolkit only creates /dev/nvidiactl inside the container when
# the passthrough actually worked. A /dev/dri node owned by nvidia-drm is
# skipped — Mesa cannot drive it (only the injected nvidia GL stack can,
# detected via /dev/nvidiactl below).
#
# Sets:
#   GPU_RENDER_NODE     a Mesa render node (/dev/dri/renderD*), the
#                       "nvidia (/dev/nvidiactl)" marker, or empty without a GPU.
#   GPU_X11_RENDER_NODE the /dev/dri/renderD* node for Xvfb glamor/DRI3
#                       (Mesa node, or the NVIDIA render node when only
#                       NVIDIA is passed in), or empty without a usable node.

gpu_detect() {
    local node nvidia_node=""
    GPU_RENDER_NODE=""
    # shellcheck disable=SC2034 # read by display-x11.sh
    GPU_X11_RENDER_NODE=""
    for node in /dev/dri/renderD*; do
        [ -e "${node}" ] || continue
        if grep -q 'DRIVER=nvidia' "/sys/class/drm/${node##*/}/device/uevent" 2>/dev/null; then
            [ -n "${nvidia_node}" ] || nvidia_node="${node}"
            continue
        fi
        GPU_RENDER_NODE="${node}"
        # shellcheck disable=SC2034 # read by display-x11.sh
        GPU_X11_RENDER_NODE="${node}"
        break
    done
    if [ -z "${GPU_RENDER_NODE}" ] && [ -e /dev/nvidiactl ]; then
        GPU_RENDER_NODE="nvidia (/dev/nvidiactl)"
        # shellcheck disable=SC2034 # read by display-x11.sh
        GPU_X11_RENDER_NODE="${nvidia_node}"
        # Some NVIDIA CDI specs mount the GBM backend under the host's
        # /usr/lib/gbm. Ubuntu's libgbm only searches its multiarch path.
        # Both Xvfb and Selkies need the driver for DRI3 capture.
        if [ "${DISPLAY_BACKEND}" = "x11" ] && [ -z "${GBM_BACKENDS_PATH:-}" ] && [ -e /usr/lib/gbm/nvidia-drm_gbm.so ]; then
            export GBM_BACKENDS_PATH=/usr/lib/x86_64-linux-gnu/gbm:/usr/lib/gbm
        fi
    fi
    return 0
}

# gpu_has_mesa_node: true when GPU_RENDER_NODE is a device path Mesa drives.
gpu_has_mesa_node() {
    [[ "${GPU_RENDER_NODE}" == /dev/* ]]
}
