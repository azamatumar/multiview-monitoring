#!/bin/bash
# Stop and remove the SRT Multiview container and image. Settings and data/ are kept.
set -euo pipefail
DOCKER=${DOCKER:-docker}
$DOCKER rm -f srt-multiview >/dev/null 2>&1 && echo "konteyner olib tashlandi" || echo "konteyner yo'q edi"
$DOCKER rmi srt-multiview >/dev/null 2>&1 && echo "image olib tashlandi" || echo "image yo'q edi"
echo "multiview.env va data/ joyida qoldi. To'liq o'chirish uchun shu papkani o'chiring."
