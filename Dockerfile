FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive TZ=Asia/Tashkent
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg alsa-utils ca-certificates tzdata iptables iproute2 intel-media-va-driver \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -hide_banner -protocols | grep -E -q '^[[:space:]]+srt$' \
    && ffmpeg -hide_banner -loglevel error \
      -f lavfi -i testsrc=size=320x180:rate=25:duration=0.2 \
      -f lavfi -i sine=frequency=440:sample_rate=48000:duration=0.2 \
      -filter_complex "[0:v]scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:(ow-iw)/2:(oh-ih)/2:color=black,format=bgra[v];[1:a]aformat=sample_fmts=s16:sample_rates=48000:channel_layouts=stereo[a]" \
      -map "[v]" -frames:v 1 -f rawvideo -y /tmp/v.raw \
      -map "[a]" -c:a pcm_s16le -f s16le -y /tmp/a.raw \
    && rm -f /tmp/v.raw /tmp/a.raw

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public ./public
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libsrt-gnutls-dev \
    && gcc -shared -fPIC -O2 -o /usr/local/lib/srtstats.so /app/server/srtstats.c -ldl -lsrt-gnutls -lpthread \
    && gcc -O2 -o /usr/local/bin/hidfeature /app/server/hidfeature.c \
    && apt-get purge -y gcc libc6-dev libsrt-gnutls-dev \
    && apt-get autoremove -y \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production PORT=8787
CMD ["node", "server/index.js"]
