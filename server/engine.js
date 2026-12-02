import { spawn, execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fullscreenTile, tileGrid, layoutNeeded } from "./layout.js";
import { assertCallerArgs, buildCallerUrl, buildFfmpegArgs, buildBigArgs, VAAPI_DEVICE } from "./srt.js";
import { applySettings, applySlotUpdate } from "./validate.js";

const SOURCE_HOST = "192.168.0.214";
const SOURCE_PORTS = [9998, 9987, 9976, 9965, 9954, 9943, 9932, 9921];
const PCM_FRAME = 3840;

function lanIp() {
  const found = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === "IPv4" && !item.internal) found.push(item.address);
    }
  }
  return (
    found.find((ip) => ip.startsWith("192.168.")) ||
    found.find((ip) => ip.startsWith("10.")) ||
    found[0] ||
    "127.0.0.1"
  );
}

function defaultConfig() {
  return {
    layout: 8,
    fullscreen: null,
    monitorSlot: null,
    monitorTrack: 0,
    volume: 0.7,
    auto: true,
    portOffset: 1,
    slots: SOURCE_PORTS.map((port, i) => ({
      id: String(i + 1),
      name: `Ekran ${i + 1}`,
      enabled: true,
      host: SOURCE_HOST,
      port,
      latency: 120,
      passphrase: "",
      pbkeylen: 16,
      streamId: "",
    })),
  };
}

function emptyLevels() {
  return [0, 0, 0, 0];
}

function freshQueues() {
  return [[], [], [], []];
}

function pushPcm(state, index, buf) {
  state.queues[index].push(buf);
  state.queued[index] += buf.length;
  const cap = PCM_FRAME * 6;
  while (state.queued[index] > cap && state.queues[index].length) {
    const head = state.queues[index][0];
    const drop = Math.min(head.length, PCM_FRAME);
    if (drop === head.length) state.queues[index].shift();
    else state.queues[index][0] = head.subarray(drop);
    state.queued[index] -= drop;
  }
}

function takePcm(state, index, bytes) {
  if (state.queued[index] < bytes) return null;
  const out = Buffer.allocUnsafe(bytes);
  let filled = 0;
  const queue = state.queues[index];
  while (filled < bytes) {
    const head = queue[0];
    const n = Math.min(head.length, bytes - filled);
    head.copy(out, filled, 0, n);
    filled += n;
    if (n === head.length) queue.shift();
    else queue[0] = head.subarray(n);
  }
  state.queued[index] -= bytes;
  return out;
}

function toStereo(chunk, channels) {
  if (channels <= 1) {
    const samples = Math.floor(chunk.length / 2);
    const out = Buffer.allocUnsafe(samples * 4);
    for (let i = 0; i < samples; i++) {
      const s = chunk.readInt16LE(i * 2);
      out.writeInt16LE(s, i * 4);
      out.writeInt16LE(s, i * 4 + 2);
    }
    return out;
  }
  const n = chunk.length - (chunk.length % 4);
  return n === chunk.length ? chunk : chunk.subarray(0, n);
}

function mixStereo(parts) {
  if (!parts.length) return null;
  if (parts.length === 1) return parts[0];
  const out = Buffer.allocUnsafe(parts[0].length);
  const scale = 1 / parts.length;
  for (let i = 0; i < out.length; i += 2) {
    let sum = 0;
    for (const part of parts) sum += part.readInt16LE(i);
    let s = Math.round(sum * scale);
    if (s > 32767) s = 32767;
    else if (s < -32768) s = -32768;
    out.writeInt16LE(s, i);
  }
  return out;
}

function round3(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 1000) / 1000;
}

function parseRate(text) {
  const match = String(text || "").match(/^(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?$/);
  if (!match) return 0;
  const num = Number(match[1]);
  const den = match[2] ? Number(match[2]) : 1;
  if (!den || !Number.isFinite(num)) return 0;
  const value = num / den;
  if (value < 1 || value > 240) return 0;
  return value;
}

function parseSrtStat(line) {
  const out = {};
  for (const part of line.split(/\s+/).slice(1)) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return {
    rtt: Number(out.rtt) || 0,
    recv: Number(out.recv) || 0,
    lost: Number(out.lost) || 0,
    drop: Number(out.drop) || 0,
    retrans: Number(out.retrans) || 0,
    rate: Number(out.rate) || 0,
    bw: Number(out.bw) || 0,
    time: Number(out.time) || 0,
  };
}

function scrub(tail) {
  if (!tail) return "";
  const lines = tail
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const picked =
    [...lines].reverse().find((line) => /error|fail|refused|timed|timeout|invalid|unable|reset/i.test(line)) ||
    lines.at(-1) ||
    "";
  return picked
    .replace(/passphrase=[^&\s]*/gi, "passphrase=***")
    .replace(/srt:\/\/\S+/gi, "srt://…")
    .slice(0, 180);
}

function peakS16(buf) {
  let max = 0;
  const n = buf.length - (buf.length % 2);
  for (let i = 0; i < n; i += 2) {
    const v = Math.abs(buf.readInt16LE(i));
    if (v > max) max = v;
  }
  return max / 32768;
}

// Peak of the left and right channel of interleaved stereo s16. `phase` is how many bytes
// of the current 4-byte frame earlier chunks already consumed, so a chunk that starts
// mid-frame does not swap the channels.
function peakStereo(buf, phase, out) {
  let l = 0;
  let r = 0;
  let i = phase % 2;
  let pos = (phase + i) % 4;
  for (; i + 1 < buf.length; i += 2) {
    const v = Math.abs(buf.readInt16LE(i));
    if (pos === 0) {
      if (v > l) l = v;
    } else if (v > r) r = v;
    pos = pos === 0 ? 2 : 0;
  }
  out[0] = l / 32768;
  out[1] = r / 32768;
}

function scaleS16(buf, gain) {
  if (gain >= 0.999) return buf;
  const out = Buffer.allocUnsafe(buf.length - (buf.length % 2));
  for (let i = 0; i < out.length; i += 2) {
    let s = Math.round(buf.readInt16LE(i) * gain);
    if (s > 32767) s = 32767;
    else if (s < -32768) s = -32768;
    out.writeInt16LE(s, i);
  }
  return out;
}

// Keep the newest complete frame only. A fullscreen frame is several megabytes,
// and concatenating every pipe chunk copies that buffer again, so one frame
// costs more wall time than the source interval and the picture runs slow.
// `wanted`, when given, is asked before a frame is assembled; answering false discards the
// bytes without copying them. Frames are handed out from a ring of three buffers, so a frame
// stays valid until two newer ones have arrived and nothing is allocated per frame.
export function readFrames(stream, frameBytes, onFrame, wanted, opts) {
  if (frameBytes < 1) return;
  // `all` hands over every frame (for paced playout); the default keeps only the newest.
  const all = Boolean(opts && opts.all);
  const ring = new Array((opts && opts.ring) || 3).fill(null);
  let turn = 0;
  const chunks = [];
  let buffered = 0;
  let offset = 0;
  stream.on("data", (chunk) => {
    if (!chunk.length) return;
    chunks.push(chunk);
    buffered += chunk.length;
    for (;;) {
      const count = Math.floor(buffered / frameBytes);
      if (count < 1) return;
      const skip = Boolean(wanted) && !wanted();
      let drop = skip ? count * frameBytes : all ? 0 : (count - 1) * frameBytes;
      buffered -= drop;
      while (drop > 0) {
        const avail = chunks[0].length - offset;
        if (avail <= drop) {
          drop -= avail;
          chunks.shift();
          offset = 0;
        } else {
          offset += drop;
          drop = 0;
        }
      }
      if (skip) return;
      const frame = ring[turn] || (ring[turn] = Buffer.allocUnsafe(frameBytes));
      turn = (turn + 1) % ring.length;
      let filled = 0;
      while (filled < frameBytes) {
        const head = chunks[0];
        const avail = head.length - offset;
        const take = avail < frameBytes - filled ? avail : frameBytes - filled;
        head.copy(frame, filled, offset, offset + take);
        filled += take;
        buffered -= take;
        if (take === avail) {
          chunks.shift();
          offset = 0;
        } else {
          offset += take;
        }
      }
      onFrame(frame, all ? 1 : count);
      if (!all) return;
    }
  });
}

export function createEngine({ dataDir, width, height, alsaDevice, ffmpegPath }) {
  const file = path.join(dataDir, "config.json");
  let config = defaultConfig();
  const rt = new Map();
  const listeners = new Set();
  let frameHook = null;
  let aplay = null;
  let audioClosing = null;
  let audioOk = false;
  let audioPrimed = false;
  let audioUnderruns = 0;
  const ip = lanIp();

  for (let i = 1; i <= 8; i++) {
    rt.set(String(i), {
      gen: 0,
      proc: null,
      timer: null,
      status: "off",
      error: "",
      bitrate: "",
      fps: "",
      srcW: 0,
      srcH: 0,
      srcFps: 0,
      audioBps: 0,
      srt: null,
      rateHist: [],
      rttHist: [],
      callerUrl: "",
      startedAt: 0,
      firstFrameMs: 0,
      videoQueued: 0,
      knownTracks: null,
      retryNow: false,
      errPending: "",
      frame: null,
      frameSeq: 0,
      frameW: 0,
      frameH: 0,
      videoQ: [],
      bigQ: [],
      levels: emptyLevels(),
      holds: emptyLevels(),
      levelsLR: [0, 0, 0, 0, 0, 0, 0, 0],
      holdsLR: [0, 0, 0, 0, 0, 0, 0, 0],
      pcmPhase: [0, 0, 0, 0],
      queues: freshQueues(),
      queued: emptyLevels(),
      trackChannels: emptyLevels(),
      probing: false,
      errTail: "",
    });
  }

  function emit() {
    for (const fn of listeners) fn();
  }

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const base = defaultConfig();
      config.layout = [1, 2, 4, 6, 8].includes(parsed.layout) ? parsed.layout : 8;
      config.volume = Number.isFinite(parsed.volume) ? Math.min(1, Math.max(0, parsed.volume)) : 0.7;
      config.monitorSlot = /^[1-8]$/.test(parsed.monitorSlot || "") ? parsed.monitorSlot : null;
      config.monitorTrack = [0, 1, 2, 3, 4].includes(Number(parsed.monitorTrack)) ? Number(parsed.monitorTrack) : 0;
      config.fullscreen = /^[1-8]$/.test(parsed.fullscreen || "") ? parsed.fullscreen : null;
      config.auto = parsed.auto !== false;
      config.portOffset = parsed.portOffset === 0 ? 0 : 1;
      config.slots = base.slots.map((slot) => {
        const found = (parsed.slots || []).find((item) => String(item.id) === slot.id) || {};
        const host = String(found.host || "");
        return {
          ...slot,
          name: String(found.name || slot.name).slice(0, 40),
          enabled: Boolean(found.enabled) && host !== "" && !/listener|rendezvous/i.test(host),
          host: /listener|rendezvous/i.test(host) ? "" : host,
          port: Number(found.port) || 9000,
          latency: 120,
          passphrase: String(found.passphrase || ""),
          pbkeylen: [16, 24, 32].includes(Number(found.pbkeylen)) ? Number(found.pbkeylen) : 16,
          streamId: String(found.streamId || ""),
        };
      });
    } catch (err) {
      if (err.code !== "ENOENT") console.error(`Sozlama o'qilmadi: ${err.message}`);
      config = defaultConfig();
    }
  }

  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function grid() {
    const base = tileGrid(config.layout, width, height);
    if (!config.fullscreen) return base;
    const big = fullscreenTile(width, height);
    return {
      ...base,
      fullscreen: config.fullscreen,
      panel: big.panel,
      strip: big.strip,
      tiles: base.tiles.map((tile) =>
        tile.id === config.fullscreen
          ? { ...tile, x: big.x, y: big.y, w: big.w, h: big.h, mode: "full", pic: { x: big.x, y: big.y, w: big.w, h: big.h }, panel: big.panel }
          : tile,
      ),
    };
  }

  // Decode size never depends on fullscreen: every source always decodes its small grid
  // picture. The large picture comes from a helper decoder that exists only while one
  // source is fullscreen, so switching never restarts the main caller or its audio.
  function baseTile(id) {
    const tile = tileGrid(config.layout, width, height).tiles.find((item) => item.id === id);
    // Decode exactly the 16:9 picture box, not the whole cell.
    return tile ? { ...tile, w: tile.pic.w, h: tile.pic.h } : tile;
  }

  const bigSize = fullscreenTile(width, height);
  const bigBytes = bigSize.w * bigSize.h * 4;
  let hw = false;
  // GRID_FPS (e.g. 25) shows the grid tiles at a reduced rate; fullscreen stays at source rate.
  const gridFps = Math.max(0, Number(process.env.GRID_FPS || 0)) || 0;
  // FULL_FPS does the same for the fullscreen picture.
  const fullFps = Math.max(0, Number(process.env.FULL_FPS || 0)) || 0;
  const HELPER_GPU_MAX = Number(process.env.HELPER_GPU_MAX || 4);
  let helper = null;
  let helperTimer = null;

  function detectHw() {
    if ((process.env.HWACCEL || "").toLowerCase() === "none") return false;
    try {
      execFileSync(
        ffmpegPath,
        ["-hide_banner", "-loglevel", "error", "-init_hw_device", `vaapi=va:${VAAPI_DEVICE}`, "-f", "lavfi", "-i", "nullsrc=s=64x64:d=0.1", "-frames:v", "1", "-f", "null", "-"],
        { stdio: "ignore", timeout: 8000 },
      );
      return true;
    } catch {
      return false;
    }
  }

  // Until the helper delivers its first sharp frame (about half a second), and if a source
  // refuses a second caller, the fullscreen picture is the grid picture scaled up.
  function softBig(state, frame, count) {
    const sw = state.frameW;
    const sh = state.frameH;
    if (!sw || !sh || frame.length < sw * sh * 4) return;
    if (!state.softBuf) {
      state.softBuf = Buffer.allocUnsafe(bigBytes);
      state.softCols = new Int32Array(bigSize.w);
    }
    const out = state.softBuf;
    const cols = state.softCols;
    for (let x = 0; x < bigSize.w; x++) cols[x] = Math.min(sw - 1, Math.floor((x * sw) / bigSize.w));
    const aligned = frame.byteOffset % 4 === 0 && out.byteOffset % 4 === 0;
    if (aligned) {
      const src = new Uint32Array(frame.buffer, frame.byteOffset, sw * sh);
      const dst = new Uint32Array(out.buffer, out.byteOffset, bigSize.w * bigSize.h);
      let o = 0;
      for (let y = 0; y < bigSize.h; y++) {
        const row = Math.min(sh - 1, Math.floor((y * sh) / bigSize.h)) * sw;
        for (let x = 0; x < bigSize.w; x++) dst[o++] = src[row + cols[x]];
      }
    } else {
      for (let y = 0; y < bigSize.h; y++) {
        const row = Math.min(sh - 1, Math.floor((y * sh) / bigSize.h)) * sw * 4;
        const line = y * bigSize.w * 4;
        for (let x = 0; x < bigSize.w; x++) frame.copy(out, line + x * 4, row + cols[x] * 4, row + cols[x] * 4 + 4);
      }
    }
    state.bigSeq = (state.bigSeq || 0) + count;
    out.seq = state.bigSeq;
    out.srcFps = state.srcFps || 0;
    state.bigFrame = out;
    state.bigReady = true;
    if (frameHook) frameHook();
  }

  // ---- paced playout ----------------------------------------------------------------
  // Decoded frames arrive unevenly (measured: 24-73 ms apart for a 25 fps picture), and
  // showing each one the moment it lands makes motion look fast-then-slow. Frames wait in
  // a short queue and are put on screen on a steady clock instead; all sources flip on
  // the same beat, so the wall is repainted once per beat.
  const paceStart = Date.now();
  let paceTimer = null;

  function notePace(state, key) {
    const now = Date.now();
    const last = state[`${key}At`];
    if (last) {
      const gap = now - last;
      if (gap < 90) state[`${key}Ema`] = state[`${key}Ema`] ? state[`${key}Ema`] * 0.95 + gap * 0.05 : gap;
    }
    state[`${key}At`] = now;
  }

  function resetPace(state) {
    state.videoQ = [];
    state.bigQ = [];
    state.vPrimed = false;
    state.bPrimed = false;
  }

  // One step of a queue on its beat. Returns the frame to show now, or null.
  function paceStep(state, queue, key, fpsSetting, elapsed) {
    const primedKey = `${key}Primed`;
    if (!queue.length && !state[primedKey]) return null;
    const period = fpsSetting > 0 ? 1000 / fpsSetting : state[`${key}Ema`] > 30 ? 40 : 20;
    const beat = Math.floor(elapsed / period);
    if (beat === state[`${key}Beat`]) return null;
    state[`${key}Beat`] = beat;
    if (!state[primedKey]) {
      if (queue.length < 2) return null; // build one frame of reserve first
      state[primedKey] = true;
    }
    if (!queue.length) {
      state[primedKey] = false; // ran dry: hold the last picture and rebuild the reserve
      paceStat(state).dry += 1;
      return null;
    }
    const stat = paceStat(state);
    const now = Date.now();
    if (state.shownAt) {
      const gap = now - state.shownAt;
      if (gap < stat.min) stat.min = gap;
      if (gap > stat.max) stat.max = gap;
    }
    state.shownAt = now;
    stat.shown += 1;
    return queue.shift();
  }

  function paceStat(state) {
    const now = Date.now();
    if (!state.paceWin || now - state.paceWin.since >= 5000) {
      if (state.paceWin) state.pace = state.paceWin;
      state.paceWin = { since: now, shown: 0, min: 9999, max: 0, dry: 0, drop: 0 };
    }
    return state.paceWin;
  }

  function paceTick() {
    const elapsed = Date.now() - paceStart;
    let changed = false;
    if (config.fullscreen) {
      const state = rt.get(config.fullscreen);
      const frame = state ? paceStep(state, state.bigQ, "b", fullFps, elapsed) : null;
      if (frame) {
        state.bigFrame = frame;
        state.bigReady = true;
        changed = true;
      }
    } else {
      for (const state of rt.values()) {
        const frame = paceStep(state, state.videoQ, "v", gridFps, elapsed);
        if (frame) {
          state.frame = frame;
          changed = true;
        }
      }
    }
    if (changed && frameHook) frameHook();
  }

  function stopHelper() {
    if (helperTimer) clearTimeout(helperTimer);
    helperTimer = null;
    if (helper) {
      const old = helper;
      helper = null;
      old.proc.kill("SIGKILL");
    }
    for (const state of rt.values()) {
      state.bigReady = false;
      state.bigSharp = false;
      state.bigFrame = null;
      state.bigQ = [];
      state.bPrimed = false;
    }
  }

  function startHelper(id) {
    const slot = config.slots.find((item) => item.id === id);
    if (!slot || !shouldRun(id)) return;
    const url = buildCallerUrl(slot);
    const state = rt.get(id);
    // The integrated GPU keeps up with the small grid pictures of every source, but with
    // many sources it cannot also scale and read back the large picture at full rate
    // (measured: ~35 fps with eight). The CPU is mostly idle then, so it takes the helper.
    const decoding = [...rt.values()].filter((item) => item.proc).length;
    const useHw = hw && !state.noHw && decoding <= HELPER_GPU_MAX;
    const args = buildBigArgs({ url, width: bigSize.w, height: bigSize.h, hw: useHw, fps: fullFps });
    assertCallerArgs(args, url);
    const proc = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "ignore"] });
    const me = { id, url, proc, frames: 0, startedAt: Date.now() };
    helper = me;
    readFrames(proc.stdout, bigBytes, (frame, count) => {
      if (helper !== me || config.fullscreen !== id) return;
      if (!me.frames) console.log(`ekran ${id} katta kadr ${Date.now() - me.startedAt} ms${useHw ? " (GPU)" : " (CPU)"}`);
      me.frames += count;
      state.bigSeq = (state.bigSeq || 0) + count;
      frame.seq = state.bigSeq;
      frame.srcFps = state.srcFps || 0;
      state.bigSharp = true;
      notePace(state, "b");
      state.bigQ.push(frame);
      if (state.bigQ.length > 4) {
        state.bigQ.shift();
        paceStat(state).drop += 1;
      }
    }, null, { all: true, ring: 8 });
    proc.on("error", () => {});
    proc.on("exit", () => {
      if (helper !== me) return;
      helper = null;
      state.bigSharp = false;
      if (!me.frames) {
        me.fails = (startHelper.fails || 0) + 1;
        startHelper.fails = me.fails;
        if (me.fails === 3) console.error(`ekran ${id} katta kadr uchun ikkinchi ulanish ochilmadi, kattalashtirilgan grid kadri ko'rsatiladi`);
      } else {
        startHelper.fails = 0;
      }
      const wait = (startHelper.fails || 0) >= 3 ? 10000 : 1000;
      helperTimer = setTimeout(() => {
        helperTimer = null;
        if (!helper && config.fullscreen === id) startHelper(id);
      }, wait);
    });
  }

  function syncHelper() {
    const want = config.fullscreen && shouldRun(config.fullscreen) ? config.fullscreen : null;
    const slot = want ? config.slots.find((item) => item.id === want) : null;
    const url = slot ? buildCallerUrl(slot) : "";
    if (helper && (helper.id !== want || helper.url !== url)) stopHelper();
    if (!want) {
      if (helperTimer || helper) stopHelper();
      for (const state of rt.values()) state.bigReady = false;
      return;
    }
    for (const [id, state] of rt) if (id !== want) state.bigReady = false;
    if (!helper && !helperTimer) {
      startHelper.fails = 0;
      startHelper(want);
    }
  }

  // ---- schedule: today's matches drive the sources while `auto` is on --------------------
  let sched = { date: "", plan: [], today: [], next: null };
  let scheduleChanged = null;
  let schedStatus = { source: "none", fetchedAt: 0, error: "", count: 0 };
  let schedApplied = "";
  let schedShape = "";
  let schedNamed = false;

  function planFor(slot) {
    if (!config.auto) return null;
    const item = sched.plan[Number(slot.id) - 1];
    return item && slot.enabled && item.host === slot.host && item.port === slot.port ? item : null;
  }

  // Applies only when the plan itself changes, so a manual tweak made in between survives
  // until the schedule next moves (a new day, a new match on a port, an edited sheet).
  function applySchedule() {
    if (!config.auto) return false;
    const plan = sched.plan;
    if (!plan.length) {
      if (schedNamed) {
        for (const slot of config.slots) slot.name = `Ekran ${slot.id}`;
        schedNamed = false;
        schedApplied = "";
        schedShape = "";
        save();
        return true;
      }
      return false;
    }
    const applied = JSON.stringify(plan.map((item) => [item.host, item.port, item.current.title]));
    if (applied === schedApplied) return false;
    const shape = plan.map((item) => `${item.host}:${item.port}`).join("|");
    plan.forEach((item, index) => {
      const slot = config.slots[index];
      slot.host = item.host;
      slot.port = item.port;
      slot.name = item.current.title.slice(0, 40);
      slot.enabled = true;
      slot.passphrase = "";
      slot.streamId = item.current.streamId || "";
    });
    if (shape !== schedShape) {
      for (let i = plan.length; i < config.slots.length; i++) config.slots[i].enabled = false;
      config.layout = Math.max(2, layoutNeeded(plan.length));
      config.fullscreen = null;
    }
    schedApplied = applied;
    schedShape = shape;
    schedNamed = true;
    save();
    console.log(`Jadval: ${sched.date} ${plan.length} manba -> ${plan.map((item) => `${item.host}:${item.port} ${item.current.time} ${item.current.title}`).join(" | ")}`);
    return true;
  }

  function scheduleView() {
    return {
      date: sched.date,
      auto: config.auto,
      portOffset: config.portOffset,
      source: schedStatus.source,
      fetchedAt: schedStatus.fetchedAt,
      error: schedStatus.error,
      total: schedStatus.count,
      today: sched.today,
      next: sched.next,
    };
  }

  function shouldRun(id) {
    const slot = config.slots.find((item) => item.id === id);
    return Boolean(slot && slot.enabled && slot.host && Number(id) <= config.layout);
  }

  let pumpTimer = null;
  let tapOn = false;

  function killProc(id) {
    const state = rt.get(id);
    state.gen += 1;
    state.probing = false;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    if (state.proc) {
      state.proc.kill("SIGKILL");
      state.proc = null;
    }
    state.queues = freshQueues();
    state.queued = emptyLevels();
    resetPace(state);
  }

  function noteStreamLine(state, line) {
    const shown = line.match(/showinfo.*\ss:(\d{3,5})x(\d{3,5})/);
    if (shown) {
      state.srcW = Number(shown[1]);
      state.srcH = Number(shown[2]);
    }
    if (/Video:/i.test(line) && /h264/i.test(line)) {
      const size = line.match(/(\d{3,5})x(\d{3,5})/);
      if (size) {
        state.srcW = Number(size[1]);
        state.srcH = Number(size[2]);
      }
      const fps = line.match(/(\d+(?:\.\d+)?)\s*fps/i);
      if (fps) {
        const value = Number(fps[1]);
        // The input stream is reported first; later lines describe the (possibly thinned) output.
        if (value >= 1 && value <= 240 && !state.srcFps) state.srcFps = value;
      }
    }
    const audio = /pcm_/i.test(line) ? null : line.match(/Audio:\s*aac.*?([\d.]+)\s*kb\/s/i);
    if (audio) state.audioBps += Math.round(Number(audio[1]) * 1000);
  }

  function startDecode(id, gen, url, tile, tracks) {
    const state = rt.get(id);
    if (state.gen !== gen || !shouldRun(id)) return;
    const useHw = hw && !state.noHw;
    const args = buildFfmpegArgs({ url, width: tile.w, height: tile.h, tracks, hw: useHw, fps: gridFps });
    assertCallerArgs(args, url);
    const stdio = ["ignore", "pipe", "pipe", "ignore", "ignore", "ignore", "ignore", "pipe"];
    state.trackChannels = emptyLevels();
    tracks.forEach((channels, index) => {
      state.trackChannels[index] = channels <= 1 ? 1 : 2;
      stdio[3 + index] = "pipe";
    });
    state.startedAt = Date.now();
    state.firstFrameMs = 0;
    state.videoQueued = 0;
    console.log(`caller ekran ${id} -> ${url.split("?")[0]} latency ${config.slots.find((item) => item.id === id)?.latency || 120} ms treklar ${tracks.join(",") || "yo'q"}`);
    const env = { ...process.env };
    const statsSo = process.env.SRT_STATS_SO || "/usr/local/lib/srtstats.so";
    if (fs.existsSync(statsSo)) env.LD_PRELOAD = env.LD_PRELOAD ? `${statsSo}:${env.LD_PRELOAD}` : statsSo;
    const proc = spawn(ffmpegPath, args, { stdio, env });
    state.proc = proc;
    state.probing = false;
    const frameBytes = tile.w * tile.h * 4;
    readFrames(proc.stdio[1], frameBytes, (frame, count) => {
      if (state.gen !== gen) return;
      state.frameSeq += count;
      frame.seq = state.frameSeq;
      frame.srcFps = state.srcFps || 0;
      state.videoQueued = 1;
      if (config.fullscreen) {
        state.videoQ = [];
        state.vPrimed = false;
        state.frame = frame;
        if (config.fullscreen === id && !state.bigSharp) softBig(state, frame, count);
      } else {
        notePace(state, "v");
        if (!state.frame) state.frame = frame;
        state.videoQ.push(frame);
        if (state.videoQ.length > 4) {
          state.videoQ.shift();
          paceStat(state).drop += 1;
        }
      }
      state.hwFails = 0;
      if (!state.firstFrameMs) {
        state.firstFrameMs = Date.now() - state.startedAt;
        console.log(`ekran ${id} birinchi kadr ${state.firstFrameMs} ms`);
      }
      if (state.status !== "live") {
        state.status = "live";
        state.error = "";
        emit();
      }
    }, () => {
      // While another picture is fullscreen this one is only a thumbnail, so ten frames a
      // second are enough; the rest are discarded unread.
      if (state.gen !== gen || !config.fullscreen || !state.firstFrameMs) return true;
      if (config.fullscreen === id && !state.bigSharp) return true;
      const now = Date.now();
      if (now - (state.thumbAt || 0) < 100) return false;
      state.thumbAt = now;
      return true;
    }, { all: true, ring: 8 });
    const lrScratch = [0, 0];
    state.pcmPhase = [0, 0, 0, 0];
    tracks.forEach((channels, index) => {
      const stream = proc.stdio[3 + index];
      if (!stream) return;
      const ch = channels <= 1 ? 1 : 2;
      stream.on("data", (chunk) => {
        if (state.gen !== gen) return;
        const peak = peakS16(chunk);
        if (peak > state.holds[index]) state.holds[index] = peak;
        if (ch === 2) {
          peakStereo(chunk, state.pcmPhase[index], lrScratch);
          state.pcmPhase[index] = (state.pcmPhase[index] + chunk.length) % 4;
        } else {
          lrScratch[0] = peak;
          lrScratch[1] = peak;
        }
        if (lrScratch[0] > state.holdsLR[index * 2]) state.holdsLR[index * 2] = lrScratch[0];
        if (lrScratch[1] > state.holdsLR[index * 2 + 1]) state.holdsLR[index * 2 + 1] = lrScratch[1];
        if (config.monitorSlot !== id) return;
        const solo = config.monitorTrack;
        if (solo !== 0 && solo !== index + 1) return;
        pushPcm(state, index, toStereo(chunk, ch));
        if (config.monitorSlot === id) pumpAudio();
      });
    });
    let progress = "";
    proc.stdio[7].on("data", (chunk) => {
      if (state.gen !== gen) return;
      progress += chunk.toString();
      let nl;
      while ((nl = progress.indexOf("\n")) >= 0) {
        const line = progress.slice(0, nl).trim();
        progress = progress.slice(nl + 1);
        const eq = line.indexOf("=");
        if (eq < 0) continue;
        const key = line.slice(0, eq);
        const val = line.slice(eq + 1);
        if (key === "fps") state.fps = val;
      }
      if (progress.length > 8000) progress = progress.slice(-2000);
    });
    state.errPending = "";
    proc.stdio[2].on("data", (chunk) => {
      if (state.gen !== gen) return;
      state.errPending += chunk.toString();
      let nl;
      while ((nl = state.errPending.indexOf("\n")) >= 0) {
        const line = state.errPending.slice(0, nl).trim();
        state.errPending = state.errPending.slice(nl + 1);
        if (line.startsWith("SRTSTAT ")) {
          state.srt = parseSrtStat(line);
          state.rateHist.push(state.srt.rate);
          state.rttHist.push(state.srt.rtt);
          if (state.rateHist.length > 48) state.rateHist.shift();
          if (state.rttHist.length > 48) state.rttHist.shift();
          continue;
        }
        noteStreamLine(state, line);
        if (/matches no streams/i.test(line) && tracks.length && !state.retryNow) {
          state.knownTracks = tracks.slice(0, -1);
          state.retryNow = true;
          proc.kill("SIGKILL");
        }
        if (line && /error|fail|matches no streams|invalid|timed out|unable/i.test(line)) {
          state.errTail = `${state.errTail}\n${line}`.slice(-4000);
        }
      }
      if (state.errPending.length > 8000) state.errPending = state.errPending.slice(-2000);
    });
    const watch = setTimeout(() => {
      if (state.gen === gen && state.status !== "live") proc.kill("SIGKILL");
    }, 5000);
    proc.on("exit", () => {
      clearTimeout(watch);
      if (state.gen !== gen) return;
      state.proc = null;
      if (!shouldRun(id)) {
        state.status = "off";
        emit();
        return;
      }
      // A source the GPU cannot decode falls back to the CPU for that slot only.
      if (useHw && !state.firstFrameMs && /vaapi|hwaccel|hw_frames|Impossible to convert|Failed setup for format/i.test(state.errTail || "")) {
        state.hwFails = (state.hwFails || 0) + 1;
        if (state.hwFails >= 2) {
          state.noHw = true;
          console.error(`ekran ${id} GPU dekod ishlamadi, CPU ga o'tildi`);
        }
      }
      state.status = "offline";
      state.error = scrub(state.errTail) || "Ulanmagan";
      emit();
      const wait = state.retryNow ? 40 : 800;
      state.retryNow = false;
      state.timer = setTimeout(() => {
        state.timer = null;
        if (state.gen !== gen) return;
        if (shouldRun(id)) launch(id);
      }, wait);
    });
    proc.on("error", (err) => {
      if (state.gen !== gen) return;
      state.error = err.message;
      state.status = "offline";
      emit();
    });
  }

  function launch(id) {
    const slot = config.slots.find((item) => item.id === id);
    const tile = baseTile(id);
    const state = rt.get(id);
    if (!slot || !tile || !shouldRun(id)) return;
    const sameSize = state.frameW === tile.w && state.frameH === tile.h;
    killProc(id);
    if (!sameSize) state.frame = null;
    const gen = state.gen;
    state.status = "connecting";
    state.error = "";
    state.errTail = "";
    state.frameSeq = 0;
    state.frameW = tile.w;
    state.frameH = tile.h;
    state.probing = false;
    state.trackChannels = emptyLevels();
    state.srt = null;
    state.fps = "";
    state.srcW = 0;
    state.srcH = 0;
    state.srcFps = 0;
    state.audioBps = 0;
    state.videoQueued = 0;
    const url = buildCallerUrl(slot);
    state.callerUrl = url;
    const tracks = state.knownTracks || [2, 2];
    startDecode(id, gen, url, tile, tracks);
    emit();
  }

  function activeTracks(state) {
    const active = [];
    if (!config.monitorTrack) {
      for (let i = 0; i < 4; i++) if (state.trackChannels[i]) active.push(i);
      return active;
    }
    const index = config.monitorTrack - 1;
    return state.trackChannels[index] ? [index] : [];
  }

  function nextFrame() {
    const id = config.monitorSlot;
    if (!id) return null;
    const state = rt.get(id);
    if (!state) return null;
    const active = activeTracks(state);
    const ready = active.filter((index) => state.queued[index] >= PCM_FRAME);
    if (!ready.length) return null;
    const parts = ready.map((index) => takePcm(state, index, PCM_FRAME));
    return parts.length === 1 ? parts[0] : mixStereo(parts);
  }

  function hasPrebuffer() {
    const id = config.monitorSlot;
    const state = id && rt.get(id);
    if (!state) return false;
    const active = activeTracks(state);
    return active.some((index) => state.queued[index] >= PCM_FRAME * 2);
  }

  function stopAudio() {
    audioPrimed = false;
    const proc = aplay;
    aplay = null;
    audioOk = false;
    if (!proc) return;
    // The sound device stays busy until the old player has exited; opening a new one
    // before that fails with "Device or resource busy".
    audioClosing = proc;
    proc.once("exit", () => {
      if (audioClosing === proc) audioClosing = null;
    });
    try {
      proc.stdin.end();
    } catch {
      /* already closed */
    }
    setTimeout(() => {
      try {
        proc.kill("SIGTERM");
      } catch {
        /* exited */
      }
    }, 30);
  }

  // ---- audio out ---------------------------------------------------------------------
  // One player stays open for the whole session. Closing and reopening the sound device on
  // every source or track change made it pop, and cut the old sound mid-wave. Instead the
  // old sound is ramped to zero, silence keeps the device running while the new source
  // buffers, and the new sound is ramped in.
  const SILENCE = Buffer.alloc(PCM_FRAME);
  const MS_PER_BYTE = 1000 / (48000 * 4);
  let fedUntil = 0; // wall-clock time up to which sound has been handed to the player
  let lastL = 0;
  let lastR = 0;
  let fadeIn = false;
  let audioSource = "";

  // ---- keeping the player's queue short ------------------------------------------------
  // Sound is handed over by the wall clock, but the sound card runs on its own crystal
  // (measured: 47996 Hz, not 48000). Uncorrected, the difference piles up in the pipe to
  // the player - seconds per day - and every volume or source change is heard that much
  // later. The card's own play position is read once a second, and single samples are
  // dropped or repeated so the queue stays near QUEUE_TARGET ms.
  const QUEUE_TARGET = 110;
  const hwMatch = /hw:(\d+)(?:,(\d+))?/.exec(alsaDevice || "");
  const hwStatus = hwMatch ? `/proc/asound/card${hwMatch[1]}/pcm${hwMatch[2] || 0}p/sub0/status` : "";
  let fedFrames = 0; // sample frames handed to the player since it was opened
  let lastHw = -1;
  let syncAt = 0;
  let queueMs = -1; // sound waiting between this process and the loudspeaker
  let trim = 0; // share of sample frames to drop (+) or repeat (-)
  let trimAcc = 0;

  function resetQueueSync() {
    fedFrames = 0;
    lastHw = -1;
    queueMs = -1;
    trim = 0;
    trimAcc = 0;
  }

  function syncQueue(now) {
    if (!hwStatus || now - syncAt < 1000) return;
    syncAt = now;
    let hw = -1;
    try {
      const text = fs.readFileSync(hwStatus, "utf8");
      if (/state:\s*RUNNING/.test(text)) hw = Number(/hw_ptr\s*:\s*(\d+)/.exec(text)?.[1] ?? -1);
    } catch {
      /* not an ALSA hardware device: no correction */
    }
    if (hw < 0) return;
    let queued = (fedFrames - hw) / 48;
    if (hw < lastHw || queued < -50 || queued > 2000) {
      // The player restarted its count (after an underrun): take the queue as nominal.
      fedFrames = hw + QUEUE_TARGET * 48;
      queued = QUEUE_TARGET;
      queueMs = queued;
    }
    lastHw = hw;
    queueMs = queueMs < 0 ? queued : queueMs * 0.7 + queued * 0.3;
    if (queueMs > 300) {
      // Far too much waiting (a stall): stop handing sound over until it has played out.
      const excess = queueMs - QUEUE_TARGET;
      fedUntil += excess;
      syncAt = now + excess; // measure again only once that has drained
      queueMs = -1;
      trim = 0;
      return;
    }
    // At most one sample frame per 20 ms block is dropped or repeated (0.1%).
    trim = Math.max(-0.001, Math.min(0.001, (queueMs - QUEUE_TARGET) / 20000));
  }

  // Drops or repeats one sample frame now and then; far too little to hear.
  function trimmed(buf) {
    trimAcc += (buf.length / 4) * trim;
    if (trimAcc >= 1 && buf.length > 16) {
      trimAcc -= 1;
      const cut = (buf.length >> 3) << 2;
      return Buffer.concat([buf.subarray(0, cut), buf.subarray(cut + 4)]);
    }
    if (trimAcc <= -1 && buf.length > 16) {
      trimAcc += 1;
      const cut = (buf.length >> 3) << 2;
      return Buffer.concat([buf.subarray(0, cut + 4), buf.subarray(cut)]);
    }
    return buf;
  }

  function writeAudio(buf) {
    const out = trimmed(buf);
    aplay.stdin.write(out);
    fedFrames += out.length / 4;
    fedUntil += buf.length * MS_PER_BYTE;
    lastL = buf.readInt16LE(buf.length - 4);
    lastR = buf.readInt16LE(buf.length - 2);
  }

  // 5 ms from the last sample down to silence.
  function rampDown() {
    if (!lastL && !lastR) return;
    const n = 240;
    const buf = Buffer.allocUnsafe(n * 4);
    for (let i = 0; i < n; i++) {
      const g = 1 - (i + 1) / n;
      buf.writeInt16LE(Math.round(lastL * g), i * 4);
      buf.writeInt16LE(Math.round(lastR * g), i * 4 + 2);
    }
    writeAudio(buf);
  }

  // First 10 ms of a new source rise from silence.
  function rampUp(frame) {
    const out = Buffer.from(frame);
    const n = Math.min(480, Math.floor(out.length / 4));
    for (let i = 0; i < n; i++) {
      const g = i / n;
      out.writeInt16LE(Math.round(out.readInt16LE(i * 4) * g), i * 4);
      out.writeInt16LE(Math.round(out.readInt16LE(i * 4 + 2) * g), i * 4 + 2);
    }
    return out;
  }

  function pumpAudio() {
    if (!aplay) {
      if (audioClosing) return;
      openAudio();
      fedUntil = 0;
      lastL = 0;
      lastR = 0;
      resetQueueSync();
      // 40 ms of head start that the clock below does not count: it is the reserve that
      // carries the sound across a moment when this process is busy.
      if (aplay?.stdin?.writable) {
        aplay.stdin.write(SILENCE);
        aplay.stdin.write(SILENCE);
        fedFrames += SILENCE.length / 2;
      }
    }
    if (!audioOk || !aplay?.stdin?.writable) return;
    const now = Date.now();
    // After a long stall start over; a short one is made up below so the device's own
    // buffer is never drawn down (resetting here is what used to cause underruns).
    if (fedUntil < now - 400) fedUntil = now;
    syncQueue(now);
    const key = config.monitorSlot ? `${config.monitorSlot}/${config.monitorTrack}` : "";
    if (key !== audioSource) {
      audioSource = key;
      rampDown();
      audioPrimed = false;
      fadeIn = true;
    }
    if (key && !audioPrimed && hasPrebuffer()) audioPrimed = true;
    // The ear hears loudness roughly logarithmically, so the fader is not used as a plain
    // multiplier (10% would still be loud, -20 dB): 50% is -15 dB, 10% is -50 dB.
    const gain = Math.pow(config.volume, 2.5);
    // Real sound, at most 80 ms ahead of the clock so switching stays quick.
    // At zero volume the source is still played out (as silence), so that turning the
    // volume back up does not start with sound that waited in the queue.
    while (key && audioPrimed && fedUntil - now < 80) {
      const frame = nextFrame();
      if (!frame) break;
      let out = scaleS16(frame, gain);
      if (fadeIn) {
        out = rampUp(out);
        fadeIn = false;
      }
      if (tapOn) {
        try {
          fs.appendFileSync("/tmp/monitor.raw", out);
        } catch {
          /* tap is optional */
        }
      }
      writeAudio(out);
    }
    // Nothing to play (muted, switching, source gap): feed silence so the device keeps running.
    // While real sound is flowing only a true gap is filled; otherwise stay 40 ms ahead.
    // The player holds a reserve of its own, so with real sound flowing a late packet is
    // simply waited for; silence is cut in only when that reserve is nearly used up.
    const floor = key && audioPrimed ? -30 : 40;
    while (fedUntil - now < floor) {
      if (lastL || lastR) {
        rampDown();
        fadeIn = true;
      }
      writeAudio(SILENCE);
    }
  }

  function reconcile() {
    if (config.monitorSlot && Number(config.monitorSlot) > config.layout) {
      config.monitorSlot = null;
    }
    if (config.fullscreen && Number(config.fullscreen) > config.layout) {
      config.fullscreen = null;
    }
    for (const slot of config.slots) {
      const state = rt.get(slot.id);
      if (shouldRun(slot.id)) {
        const tile = baseTile(slot.id);
        const running = Boolean(state.proc) || state.probing;
        const sized = tile && state.frameW === tile.w && state.frameH === tile.h;
        const sameUrl = state.callerUrl === buildCallerUrl(slot);
        if (!tile || !running || !sized || !sameUrl) launch(slot.id);
      } else if (state.proc || state.timer || state.probing || state.status !== "off") {
        killProc(slot.id);
        state.status = "off";
        state.error = "";
        state.bitrate = "";
        state.fps = "";
        state.frame = null;
        state.bigReady = false;
        state.levels = emptyLevels();
        state.holds = emptyLevels();
        state.levelsLR = [0, 0, 0, 0, 0, 0, 0, 0];
        state.holdsLR = [0, 0, 0, 0, 0, 0, 0, 0];
        state.trackChannels = emptyLevels();
      }
    }
    syncHelper();
    emit();
  }

  function ensureFfmpeg() {
    const out = execFileSync(ffmpegPath, ["-hide_banner", "-protocols"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!out.split("\n").some((line) => line.trim() === "srt")) {
      throw new Error("ffmpeg SRT protokolini qo'llab-quvvatlamaydi");
    }
  }

  function unmuteMixer() {
    execFile("amixer", ["-c", "0", "sset", "Auto-Mute Mode", "Disabled"], () => {});
    for (const name of ["Master", "Speaker", "Headphone", "PCM", "Front", "Line Out"]) {
      // Full level at the sound card (70% here was about -20 dB per control); loudness is
      // set by the app's own volume, which the operator controls.
      execFile("amixer", ["-c", "0", "sset", name, "100%", "unmute"], () => {});
    }
  }

  function openAudio() {
    const proc = spawn(
      "aplay",
      ["-D", alsaDevice, "-f", "S16_LE", "-c", "2", "-r", "48000", "--buffer-time=100000", "--period-time=20000", "-"],
      { stdio: ["pipe", "ignore", "pipe"] },
    );
    let err = "";
    proc.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      err = (err + text).slice(-500);
      if (/underrun|xrun/i.test(text)) {
        audioUnderruns += 1;
        console.error(`aplay underrun ${audioUnderruns}`);
      }
    });
    proc.stdin.on("error", () => {});
    proc.stdin.on("drain", () => pumpAudio());
    proc.on("error", (error) => {
      audioOk = false;
      console.error(`Dinamik ochilmadi: ${error.message}`);
    });
    proc.on("exit", (code) => {
      if (aplay === proc) {
        audioOk = false;
        aplay = null;
        audioPrimed = false;
      }
      if (code) console.error(`aplay yopildi (${code}) ${err}`);
    });
    aplay = proc;
    audioOk = true;
    unmuteMixer();
  }

  function srtView(slot, state) {
    const stats = state.srt;
    const audioMbps = state.audioBps > 0 ? state.audioBps / 1e6 : 0;
    const total = stats?.rate || 0;
    const videoMbps = total > 0 ? Math.max(0, audioMbps > 0 && total > audioMbps * 0.5 ? total - audioMbps : total) : 0;
    const measured = Number(state.fps);
    // This is the rate actually shown (GRID_FPS thins it); ffmpeg's guess of a live input's
    // own rate is unreliable with the short probe used here.
    const fps = measured > 1 ? measured : state.srcFps || 0;
    let monitor = "";
    if (config.monitorSlot === slot.id) monitor = config.monitorTrack ? `trek ${config.monitorTrack}` : "barcha trek";
    return {
      endpoint: slot.host ? `srt://${slot.host}:${slot.port}` : "",
      mode: "caller",
      videoMbps: round3(videoMbps),
      audioMbps: round3(audioMbps),
      rttMs: stats ? round3(stats.rtt) : 0,
      lost: stats ? stats.lost : 0,
      drop: stats ? stats.drop : 0,
      recv: stats ? stats.recv : 0,
      retrans: stats ? stats.retrans : 0,
      bandwidthMbps: stats && stats.bw > 0 ? round3(stats.bw) : 0,
      timeMs: stats ? stats.time : 0,
      width: state.srcW || 0,
      height: state.srcH || 0,
      fps: round3(fps),
      monitor,
      live: state.status === "live" && Boolean(stats && (stats.recv > 0 || stats.time > 0)),
    };
  }

  function viewSlot(slot) {
    const state = rt.get(slot.id);
    const visible = Number(slot.id) <= config.layout;
    let status = "off";
    if (slot.enabled && !visible) status = "hidden";
    else if (slot.enabled && visible) status = state.status;
    return {
      id: slot.id,
      name: slot.name,
      pace: state.pace ? { shown: state.pace.shown, minMs: state.pace.min, maxMs: state.pace.max, dry: state.pace.dry, drop: state.pace.drop } : null,
      match: (() => {
        const item = planFor(slot);
        return item ? { time: item.current.time, round: item.current.round, listenPort: item.listenPort } : null;
      })(),
      enabled: slot.enabled,
      visible,
      host: slot.host,
      port: slot.port,
      latency: slot.latency,
      pbkeylen: slot.pbkeylen,
      streamId: slot.streamId,
      hasPassphrase: Boolean(slot.passphrase),
      status,
      bitrate: state.bitrate,
      fps: state.fps,
      srt: srtView(slot, state),
      levels: state.levels.map((level) => Number(level.toFixed(3))),
      levelsLR: state.levelsLR.map((level) => Number(level.toFixed(3))),
      error: state.error,
      firstFrameMs: state.firstFrameMs || 0,
      videoQueued: state.frame ? 1 : 0,
      audioQueuedMs: config.monitorSlot === slot.id ? Math.round((Math.max(...state.queued) / (48000 * 4)) * 1000) : 0,
    };
  }

  return {
    ip,
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    start() {
      ensureFfmpeg();
      hw = detectHw();
      console.log(hw ? `Dekod: Intel GPU (VAAPI ${VAAPI_DEVICE})` : "Dekod: CPU");
      load();
      // The source, track and volume the operator last chose are kept across restarts.
      for (const slot of config.slots) slot.latency = 120;
      save();
      unmuteMixer();
      pumpTimer = setInterval(() => {
        tapOn = fs.existsSync("/tmp/srt-audio-tap");
        pumpAudio();
      }, 10);
      paceTimer = setInterval(paceTick, 5);
      reconcile();
      console.log(`Caller-only monitor. Transcode yo'q. Tarqatish yo'q. http://${ip}:${process.env.PORT || 8787}`);
    },
    stop() {
      if (pumpTimer) clearInterval(pumpTimer);
      if (paceTimer) clearInterval(paceTimer);
      stopHelper();
      for (const id of rt.keys()) killProc(id);
      if (aplay) {
        aplay.kill("SIGKILL");
        aplay = null;
      }
    },
    decayMeters(factor = 0.72) {
      for (const state of rt.values()) {
        for (let i = 0; i < 4; i++) {
          state.levels[i] = Math.max(state.holds[i], state.levels[i] * factor);
          state.holds[i] = 0;
          if (state.levels[i] < 0.005) state.levels[i] = 0;
        }
        for (let i = 0; i < 8; i++) {
          state.levelsLR[i] = Math.max(state.holdsLR[i], state.levelsLR[i] * factor);
          state.holdsLR[i] = 0;
          if (state.levelsLR[i] < 0.005) state.levelsLR[i] = 0;
        }
      }
    },
    tick() {
      return {
        audioOk,
        monitorSlot: config.monitorSlot,
        monitorTrack: config.monitorTrack,
        fullscreen: config.fullscreen,
        slots: config.slots.map((slot) => {
          const state = rt.get(slot.id);
          const visible = Number(slot.id) <= config.layout;
          return {
            id: slot.id,
            enabled: slot.enabled,
            status: slot.enabled && !visible ? "hidden" : slot.enabled ? state.status : "off",
            fps: state.fps,
            srt: srtView(slot, state),
            levels: state.levels.map((level) => Number(level.toFixed(3))),
            levelsLR: state.levelsLR.map((level) => Number(level.toFixed(3))),
            error: state.error,
          };
        }),
      };
    },
    publicState(screenOk) {
      return {
        serverIp: ip,
        port: Number(process.env.PORT || 8787),
        screen: Boolean(screenOk),
        audioOk,
        layout: config.layout,
        monitorSlot: config.monitorSlot,
        monitorTrack: config.monitorTrack,
        fullscreen: config.fullscreen,
        volume: config.volume,
        audioQueueMs: Math.round(queueMs),
        audioTrim: Math.round(trim * 1e5) / 1e5,
        audioUnderruns,
        policy: { callerOnly: true, transcode: false, distribute: false },
        schedule: scheduleView(),
        slots: config.slots.map(viewSlot),
      };
    },
    get portOffset() {
      return config.portOffset;
    },
    // The server recomputes the plan (it depends on portOffset) when a setting changes.
    onScheduleSetting(fn) {
      scheduleChanged = fn;
    },
    // Called by the server whenever the sheet was read or the clock moved on.
    setSchedule(view, status) {
      sched = view || { date: "", plan: [], today: [], next: null };
      schedStatus = status || schedStatus;
      if (applySchedule()) reconcile();
      else emit();
    },
    onFullscreenFrame(fn) {
      frameHook = typeof fn === "function" ? fn : null;
    },
    wallScene(httpPort) {
      const view = grid();
      const source = view.fullscreen ? view.tiles.filter((tile) => tile.id === view.fullscreen) : view.tiles;
      const tiles = source.map((tile) => {
        const slot = config.slots.find((item) => item.id === tile.id);
        const state = rt.get(tile.id);
        const item = planFor(slot);
        return {
          ...tile,
          name: slot.name,
          matchTime: item ? item.current.time : "",
          matchRound: item ? item.current.round : "",
          host: slot.host,
          port: slot.port,
          status: slot.enabled ? state.status : "off",
          fps: state.fps,
          srt: srtView(slot, state),
          levels: state.levels,
          levelsLR: state.levelsLR,
          monitor: config.monitorSlot === tile.id,
          monitorTrack: config.monitorSlot === tile.id ? config.monitorTrack : 0,
          hasPassphrase: Boolean(slot.passphrase),
          rateHist: state.rateHist,
          rttHist: state.rttHist,
          frame: view.fullscreen ? (state.bigReady ? state.bigFrame : null) : state.frame,
          frameW: view.fullscreen ? bigSize.w : state.frameW,
          frameH: view.fullscreen ? bigSize.h : state.frameH,
        };
      });
      return {
        ip,
        httpPort,
        fullscreen: view.fullscreen || null,
        panel: view.panel || null,
        tiles,
        summary: {
          live: config.slots.filter((slot) => Number(slot.id) <= config.layout && slot.enabled && rt.get(slot.id).status === "live").length,
          total: config.layout,
          monitorSlot: config.monitorSlot,
          monitorName: config.slots.find((slot) => slot.id === config.monitorSlot)?.name || "",
          monitorTrack: config.monitorTrack,
          volume: config.volume,
          date: sched.date,
          auto: config.auto,
          matches: sched.today.length,
          next: sched.next,
        },
        stripBox: view.strip || null,
        strip: view.fullscreen
          ? config.slots
              .filter((slot) => Number(slot.id) <= config.layout)
              .map((slot) => {
                const state = rt.get(slot.id);
                return { id: slot.id, status: slot.enabled ? state.status : "off", frame: state.frame, frameW: state.frameW, frameH: state.frameH };
              })
          : null,
      };
    },
    updateSlot(id, body) {
      const prev = config.slots.find((item) => item.id === id);
      if (!prev) return { error: "Noto'g'ri ekran" };
      const result = applySlotUpdate(prev, body);
      if (result.error) return result;
      const index = config.slots.findIndex((item) => item.id === id);
      config.slots[index] = result.slot;
      if (result.slot.enabled && config.layout < layoutNeeded(id)) {
        config.layout = layoutNeeded(id);
      }
      save();
      reconcile();
      return { ok: true };
    },
    updateSettings(body) {
      const result = applySettings(body);
      if (result.error) return result;
      const prevSlot = config.monitorSlot;
      const prevTrack = config.monitorTrack;
      const prevAuto = config.auto;
      const prevOffset = config.portOffset;
      Object.assign(config, result.settings);
      if (config.auto !== prevAuto || config.portOffset !== prevOffset) {
        schedApplied = "";
        if (scheduleChanged) scheduleChanged();
        applySchedule();
      }
      if (!config.monitorSlot) config.monitorTrack = 0;
      if (config.monitorSlot !== prevSlot || config.monitorTrack !== prevTrack) {
        audioPrimed = false;
        for (const state of rt.values()) {
          state.queues = freshQueues();
          state.queued = emptyLevels();
        }
      }
      save();
      reconcile();
      return { ok: true };
    },
  };
}
