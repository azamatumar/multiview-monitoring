#!/bin/bash
# SRT Multiview installer for Debian/Ubuntu.
#
#   ./install.sh            install (or update) in this folder and start it
#   ./install.sh --check    only check the machine, change nothing
#
# What it does: installs Docker if it is missing, makes Docker start at boot, creates
# multiview.env from the example, builds the image and starts the container. The container
# restarts by itself after a reboot.
set -euo pipefail
cd "$(dirname "$0")"

CHECK_ONLY=0
[ "${1:-}" = "--check" ] && CHECK_ONLY=1

say()  { printf '\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  ok    %s\n' "$*"; }
warn() { printf '  DIQQAT %s\n' "$*"; }
die()  { printf '  XATO  %s\n' "$*" >&2; exit 1; }

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null 2>&1 || die "root emas va sudo yo'q"
  SUDO="sudo"
fi

say "1. Mashinani tekshirish"
[ "$(uname -s)" = "Linux" ] || die "faqat Linux"
[ "$(uname -m)" = "x86_64" ] || warn "x86_64 emas ($(uname -m)); sinalmagan"
command -v apt-get >/dev/null 2>&1 || die "apt-get topilmadi (Debian/Ubuntu kerak)"
if [ -e /dev/fb0 ] && [ -r /sys/class/graphics/fb0/virtual_size ]; then
  ok "ekran: /dev/fb0 $(tr ',' 'x' < /sys/class/graphics/fb0/virtual_size)"
else
  die "/dev/fb0 topilmadi: devor to'g'ridan-to'g'ri framebuffer ga chiziladi"
fi
if [ -d /dev/snd ] && [ -r /proc/asound/cards ] && grep -q . /proc/asound/cards; then
  ok "ovoz kartasi: $(sed -n '1s/^ *//p' /proc/asound/cards)"
else
  warn "ovoz kartasi topilmadi: tasvir ishlaydi, ovoz chiqmaydi"
fi
if [ -e /dev/dri/renderD128 ]; then
  ok "GPU: /dev/dri/renderD128 (Intel bo'lsa dekod GPU da ishlaydi)"
else
  warn "GPU render qurilmasi yo'q: dekod CPU da ishlaydi"
fi
if lsusb 2>/dev/null | grep -qi "0fd9:"; then ok "Stream Deck ulangan"; else warn "Stream Deck ko'rinmadi (keyin ulasa ham bo'ladi)"; fi
CORES=$(nproc)
[ "$CORES" -ge 4 ] && ok "protsessor: $CORES oqim" || warn "protsessor: $CORES oqim (8 ta manba uchun kam)"

if [ "$CHECK_ONLY" = 1 ]; then
  command -v docker >/dev/null 2>&1 && ok "docker: $(docker --version | cut -d, -f1)" || warn "docker o'rnatilmagan (install.sh o'rnatadi)"
  say "Tekshiruv tugadi, hech narsa o'zgartirilmadi."
  exit 0
fi

say "2. Docker"
if ! command -v docker >/dev/null 2>&1; then
  $SUDO apt-get update -qq
  $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io
fi
ok "$(docker --version | cut -d, -f1)"
$SUDO systemctl enable --now docker >/dev/null 2>&1 || warn "docker xizmatini yoqib bo'lmadi"
ok "docker tizim yonganda avtomatik ishga tushadi"
DOCKER="docker"
if ! docker info >/dev/null 2>&1; then
  if [ -n "$SUDO" ]; then
    $SUDO usermod -aG docker "$(id -un)" || true
    warn "$(id -un) docker guruhiga qo'shildi; kuchga kirishi uchun qayta kiring. Hozircha sudo ishlatiladi."
    DOCKER="sudo docker"
  else
    die "docker ishlamayapti"
  fi
fi

say "3. Sozlama"
if [ ! -f multiview.env ]; then
  cp multiview.env.example multiview.env
  ok "multiview.env yaratildi (kerak bo'lsa tahrirlang)"
else
  ok "multiview.env bor, tegilmadi"
fi
mkdir -p data

say "4. Qurish va ishga tushirish (birinchi marta bir necha daqiqa)"
DOCKER="$DOCKER" ./start.sh

say "5. Tekshirish"
PORT=$(sed -n 's/^PORT=//p' multiview.env | tail -1)
PORT=${PORT:-8787}
for i in $(seq 1 20); do
  if curl -fsS -m 2 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    ok "boshqaruv javob beryapti: $(curl -s -m 2 "http://127.0.0.1:$PORT/api/health")"
    break
  fi
  sleep 1
  [ "$i" = 20 ] && warn "boshqaruv 20 soniyada javob bermadi: docker logs srt-multiview"
done

say "Tayyor."
echo "  Kompyuter yonganda dastur o'zi ishga tushadi."
echo "  Tok kelganda kompyuter o'zi yonishi uchun BIOS da 'Restore AC Power Loss = Power On' ni yoqing."
echo "  To'xtatish: ./stop.sh   Qayta ishga tushirish: ./start.sh   O'chirib tashlash: ./uninstall.sh"
