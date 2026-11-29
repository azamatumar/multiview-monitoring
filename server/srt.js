// Caller input only. Outputs are raw pixels and PCM for the local wall.

const BANNED_CODECS = new Set([
  "libx264",
  "libx265",
  "h264",
  "hevc",
  "aac",
  "libopus",
  "mp3",
  "mpegts",
  "flv",
  "hls",
  "rtsp",
  "h264_nvenc",
  "hevc_nvenc",
]);

export function buildCallerUrl(slot) {
  const pairs = [
    ["mode", "caller"],
    ["transtype", "live"],
    ["tlpktdrop", "1"],
    ["pkt_size", "1316"],
    ["latency", String(Math.round(Number(slot.latency) * 1000))],
    ["connect_timeout", "1500"],
  ];
  if (slot.passphrase) {
    pairs.push(["passphrase", slot.passphrase]);
    pairs.push(["pbkeylen", String(slot.pbkeylen || 16)]);
  }
  if (slot.streamId) pairs.push(["streamid", slot.streamId]);
  const query = pairs
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  return `srt://${slot.host}:${slot.port}?${query}`;
}

// Each entry is that audio stream's channel count. Tracks stay separate:
// pipe 3..6 are track 1..4. They are never mixed here.
export const VAAPI_DEVICE = "/dev/dri/renderD128";

// With `hw` the Intel GPU decodes and scales (VAAPI) and only the small BGRA picture
// is copied back; without it everything runs on the CPU as before.
function inputOptions(hw) {
  return hw ? ["-hwaccel", "vaapi", "-hwaccel_device", VAAPI_DEVICE, "-hwaccel_output_format", "vaapi"] : [];
}

// `fps`, when set, thins the picture to that rate before scaling (monitoring tiles do not
// need the full source rate). It is opt-in; by default every source frame is shown.
function pictureChain(input, width, height, hw, label, fps) {
  const pad = `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`;
  if (fps > 0) input = `${input}fps=${fps},`;
  if (hw) {
    return `${input}scale_vaapi=w=${width}:h=${height}:force_original_aspect_ratio=decrease:format=bgra,hwdownload,format=bgra,${pad}[${label}]`;
  }
  return `${input}scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=fast_bilinear,${pad},format=bgra[${label}]`;
}

// Each entry is that audio stream's channel count. Tracks stay separate:
// pipe 3..6 are track 1..4. They are never mixed here.
export function buildFfmpegArgs({ url, width, height, tracks, hw, fps }) {
  // The one-frame showinfo branch reports the source size (the short probe leaves it unknown
  // in the stream header); it works on GPU frames too.
  const filters = [
    `[0:v]split[full][pic];[full]select=eq(n\\,0),showinfo,nullsink;${pictureChain("[pic]", width, height, hw, "wall", fps)}`,
  ];
  for (let i = 0; i < tracks.length; i++) {
    if (tracks[i] <= 1) {
      filters.push(`[0:a:${i}]aformat=sample_fmts=s16:sample_rates=48000:channel_layouts=mono[a${i}]`);
    } else {
      filters.push(`[0:a:${i}]pan=stereo|c0=c0|c1=c1,aformat=sample_fmts=s16:sample_rates=48000[a${i}]`);
    }
  }
  const args = [
    "-hide_banner",
    "-loglevel",
    "info",
    "-nostdin",
    "-fflags",
    "nobuffer",
    "-flags",
    "low_delay",
    "-analyzeduration",
    "20000",
    "-probesize",
    "65536",
    "-fpsprobesize",
    "0",
    "-rw_timeout",
    "2000000",
    "-thread_queue_size",
    "8",
    ...inputOptions(hw),
    "-i",
    url,
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[wall]",
    "-pix_fmt",
    "bgra",
    "-vsync",
    "0",
    "-f",
    "rawvideo",
    "-max_interleave_delta",
    "0",
    "-muxdelay",
    "0",
    "-muxpreload",
    "0",
    "pipe:1",
  ];
  for (let i = 0; i < tracks.length; i++) {
    const channels = tracks[i] <= 1 ? 1 : 2;
    args.push(
      "-map",
      `[a${i}]`,
      "-c:a",
      "pcm_s16le",
      "-ac",
      String(channels),
      "-ar",
      "48000",
      "-f",
      "s16le",
      "-max_interleave_delta",
      "0",
      "-muxdelay",
      "0",
      "-muxpreload",
      "0",
      `pipe:${3 + i}`,
    );
  }
  args.push("-progress", "pipe:7", "-nostats");
  return args;
}

// The fullscreen picture comes from a second, video-only caller that runs only while a
// source is shown large, so the always-on decoders stay small and cheap.
export function buildBigArgs({ url, width, height, hw, fps }) {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-fflags",
    "nobuffer",
    // On the CPU this decoder must use frame threads to reach 50 fps at this size; that
    // costs two frames (40 ms) of picture delay, so low_delay stays off for it.
    ...(hw ? ["-flags", "low_delay"] : ["-threads", "3"]),
    "-analyzeduration",
    "20000",
    "-probesize",
    "65536",
    "-fpsprobesize",
    "0",
    "-rw_timeout",
    "2000000",
    "-thread_queue_size",
    "8",
    ...inputOptions(hw),
    "-i",
    url,
    "-an",
    "-filter_complex",
    pictureChain("[0:v]", width, height, hw, "big", fps),
    "-map",
    "[big]",
    "-pix_fmt",
    "bgra",
    "-vsync",
    "0",
    "-f",
    "rawvideo",
    "pipe:1",
  ];
}

export function assertCallerArgs(args, url) {
  const urls = args.filter((a) => typeof a === "string" && /^[a-z]+:\/\//.test(a));
  if (urls.length !== 1 || urls[0] !== url) {
    throw new Error("SRT caller input only");
  }
  if (!url.startsWith("srt://") || !url.includes("mode=caller")) {
    throw new Error("SRT caller input only");
  }
  if (/mode=listener|mode=rendezvous/i.test(url)) {
    throw new Error("Listener and rendezvous are disabled");
  }
  for (const arg of args) {
    if (BANNED_CODECS.has(arg)) throw new Error(`Blocked codec ${arg}`);
  }
  const formats = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-f") formats.push(args[i + 1]);
  }
  for (const format of formats) {
    if (format !== "rawvideo" && format !== "s16le") {
      throw new Error(`Blocked format ${format}`);
    }
  }
}
