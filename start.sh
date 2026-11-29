#!/bin/bash
# Build the image and (re)start the SRT Multiview container. Settings come from multiview.env.
set -euo pipefail
cd "$(dirname "$0")"
DOCKER=${DOCKER:-docker}
mkdir -p data
[ -f multiview.env ] || cp multiview.env.example multiview.env
W=$(cut -d, -f1 /sys/class/graphics/fb0/virtual_size)
H=$(cut -d, -f2 /sys/class/graphics/fb0/virtual_size)
STRIDE=$(cat /sys/class/graphics/fb0/stride)
EXTRA=()
# Keeps the panel backlight on where the machine has one (laptops, all-in-ones).
[ -d /sys/class/backlight/intel_backlight ] && EXTRA+=(-v /sys/class/backlight/intel_backlight:/backlight)
$DOCKER build -t srt-multiview .
$DOCKER rm -f srt-multiview >/dev/null 2>&1 || true
$DOCKER run -d --name srt-multiview --restart unless-stopped --init \
  --network host --privileged --shm-size=256m \
  --device /dev/fb0 \
  -v /dev/snd:/dev/snd \
  -v /dev:/host-dev \
  -e HOST_DEV=/host-dev \
  -v /sys/class/graphics/fb0:/sys/class/graphics/fb0 \
  ${EXTRA[@]+"${EXTRA[@]}"} \
  -v "$PWD/data:/app/data" \
  --env-file multiview.env \
  -e FB_DEVICE=/dev/fb0 \
  -e FB_WIDTH="$W" \
  -e FB_HEIGHT="$H" \
  -e FB_STRIDE="$STRIDE" \
  -e DATA_DIR=/app/data \
  srt-multiview
PORT=$(sed -n 's/^PORT=//p' multiview.env | tail -1)
IP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1)
echo "SRT Multiview: http://${IP:-localhost}:${PORT:-8787}"
