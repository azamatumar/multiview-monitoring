import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import express from "express";
import { createCompositor } from "./compositor.js";
import { createEngine } from "./engine.js";
import { createSchedule } from "./schedule.js";
import { startStreamDeck } from "./streamdeck.js";

const port = Number(process.env.PORT || 8787);

function lanCidr(ip) {
  const parts = String(ip || "").split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  if (parts[0] === 192 && parts[1] === 168) return `192.168.${parts[2]}.0/24`;
  if (parts[0] === 10) return `10.${parts[1]}.${parts[2]}.0/24`;
  return null;
}

let firewallWarned = false;
function openControlPort(cidr) {
  if (!cidr) return;
  const rule = ["-p", "tcp", "-s", cidr, "--dport", String(port), "-j", "ACCEPT"];
  execFile("/usr/sbin/iptables", ["-C", "INPUT", ...rule], (missing) => {
    if (!missing) return;
    execFile("/usr/sbin/iptables", ["-I", "INPUT", "1", ...rule], (err, _out, stderr) => {
      if (err) {
        if (!firewallWarned) {
          firewallWarned = true;
          console.error(`Boshqaruv porti ochilmadi: ${(stderr || err.message || "").trim()}`);
        }
        return;
      }
      console.log(`Boshqaruv ochiq ${cidr} -> tcp/${port}`);
    });
  });
}
const width = Number(process.env.FB_WIDTH || 1920);
const height = Number(process.env.FB_HEIGHT || 1080);
const stride = Number(process.env.FB_STRIDE || width * 4);
const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const compositor = createCompositor({
  device: process.env.FB_DEVICE || "/dev/fb0",
  width,
  height,
  stride,
});
const screenOk = compositor.open();
const engine = createEngine({
  dataDir,
  width,
  height,
  alsaDevice: process.env.ALSA_DEVICE || "plughw:0,0",
  ffmpegPath: process.env.FFMPEG || "ffmpeg",
});

const clients = new Set();
function broadcast(obj) {
  const packet = `data: ${JSON.stringify(obj)}\n\n`;
  for (const res of clients) {
    try {
      res.write(packet);
    } catch {
      clients.delete(res);
    }
  }
}

engine.on(() => broadcast({ type: "state", ...engine.publicState(compositor.ok) }));

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));
app.use((_req, res, next) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'none'; object-src 'none'; frame-src 'none'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'",
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    mode: "caller",
    transcode: false,
    distribute: false,
    screen: compositor.ok,
  });
});

// Wall preview for the control page: one small JPEG still of the composed screen, at most
// once a second and only while someone asks. A separate ffmpeg reads the framebuffer, so the
// frame loop is never blocked. Stills only; no stream leaves the box.
const wallShot = { at: 0, jpg: null, pending: null };
function wallJpeg() {
  if (wallShot.jpg && Date.now() - wallShot.at < 1000) return Promise.resolve(wallShot.jpg);
  if (wallShot.pending) return wallShot.pending;
  wallShot.pending = new Promise((resolve, reject) => {
    if (!compositor.ok || stride !== width * 4) {
      reject(new Error("screen unavailable"));
      return;
    }
    const args = [
      "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgra", "-video_size", `${width}x${height}`,
      "-i", process.env.FB_DEVICE || "/dev/fb0", "-frames:v", "1", "-vf", "scale=1280:-2", "-q:v", "5", "-c:v", "mjpeg", "-f", "image2pipe", "pipe:1",
    ];
    execFile("ffmpeg", args, { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 4000 }, (err, out) => {
      if (err || !out || out.length < 1000) reject(err || new Error("empty"));
      else resolve(out);
    });
  })
    .then((jpg) => {
      wallShot.jpg = jpg;
      wallShot.at = Date.now();
      return jpg;
    })
    .finally(() => {
      wallShot.pending = null;
    });
  return wallShot.pending;
}

app.get("/api/wall.jpg", (_req, res) => {
  wallJpeg().then(
    (jpg) => {
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "no-store");
      res.end(jpg);
    },
    () => res.status(503).end(),
  );
});

app.post("/api/schedule/refresh", (_req, res) => {
  schedule.refresh().then(() => {
    pushSchedule();
    res.json(engine.publicState(compositor.ok));
  });
});

app.get("/api/state", (_req, res) => {
  res.json(engine.publicState(compositor.ok));
});

app.get("/api/events", (req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(`data: ${JSON.stringify({ type: "state", ...engine.publicState(compositor.ok) })}\n\n`);
  clients.add(res);
  const ping = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(ping);
    }
  }, 15000);
  req.on("close", () => {
    clearInterval(ping);
    clients.delete(res);
  });
});

app.put("/api/slots/:id", (req, res) => {
  if (!/^[1-8]$/.test(req.params.id)) {
    res.status(400).json({ error: "Noto'g'ri ekran" });
    return;
  }
  const result = engine.updateSlot(req.params.id, req.body);
  if (result.error) {
    res.status(400).json(result);
    return;
  }
  res.json(engine.publicState(compositor.ok));
});

app.put("/api/settings", (req, res) => {
  const result = engine.updateSettings(req.body);
  if (result.error) {
    res.status(400).json(result);
    return;
  }
  res.json(engine.publicState(compositor.ok));
});

app.use((req, res, next) => {
  if (req.path === "/" || req.path.endsWith(".js") || req.path.endsWith(".css") || req.path.endsWith(".html")) {
    res.setHeader("Cache-Control", "no-cache");
  }
  next();
});
app.use(express.static(path.join(root, "public")));

let meterTicks = 0;
const tick = setInterval(() => {
  engine.decayMeters(0.936);
  meterTicks += 1;
  if (meterTicks % 3 === 0) broadcast({ type: "tick", ...engine.tick() });
}, 20);

function shutdown() {
  clearInterval(tick);
  clearInterval(firewallTimer);
  engine.stop();
  compositor.stop("SRT MULTIVIEW TOXTADI");
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

try {
  engine.start();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const gridFps = Math.max(0, Number(process.env.GRID_FPS || 0)) || 0;
compositor.start(() => engine.wallScene(port), gridFps ? Math.round(1000 / gridFps) : 20);
engine.onFullscreenFrame(() => compositor.kick());
startStreamDeck({ engine, hostDev: process.env.HOST_DEV || "/host-dev" });

// Match schedule: read the sheet every five minutes, re-plan every twenty seconds (the
// plan depends on the clock: a new day, or the next match on a port).
const SHEET_ID = process.env.SHEET_ID || "";
const schedule = createSchedule({
  dataDir,
  url: process.env.SHEET_CSV_URL || (SHEET_ID ? `https://docs.google.com/spreadsheets/d/${SHEET_ID}/export?format=csv&gid=${process.env.SHEET_GID || "0"}` : ""),
});
const pushSchedule = () => engine.setSchedule(schedule.view(new Date(), engine.portOffset), schedule.status());
engine.onScheduleSetting(() => {
  const view = schedule.view(new Date(), engine.portOffset);
  engine.setSchedule(view, schedule.status());
});
pushSchedule();
schedule.refresh().then(pushSchedule);
setInterval(() => schedule.refresh().then(pushSchedule), 300000).unref();
setInterval(pushSchedule, 20000).unref();

const firewallTimer = setInterval(() => openControlPort(lanCidr(engine.ip)), 60000);
openControlPort(lanCidr(engine.ip));

const server = app.listen(port, "0.0.0.0", () => {
  const cores = os.cpus().length;
  console.log(`Boshqaruv http://${engine.ip}:${port}  ekran ${width}x${height}  yadrolar ${cores}`);
});
server.on("error", (err) => {
  console.error(err.message);
  process.exit(1);
});

// Optional second listener for access from outside the LAN (router forwards this port).
// It has no password: anyone who reaches it can change sources. Unset WAN_PORT to close it.
const wanPort = Number(process.env.WAN_PORT || 0);
if (wanPort > 0 && wanPort !== port) {
  const openWan = () => {
    const rule = ["-p", "tcp", "--dport", String(wanPort), "-j", "ACCEPT"];
    execFile("/usr/sbin/iptables", ["-C", "INPUT", ...rule], (missing) => {
      if (!missing) return;
      execFile("/usr/sbin/iptables", ["-I", "INPUT", "1", ...rule], (err, _out, stderr) => {
        if (err) console.error(`WAN porti ochilmadi: ${(stderr || err.message || "").trim()}`);
        else console.log(`WAN ochiq (parolsiz) -> tcp/${wanPort}`);
      });
    });
  };
  const wan = app.listen(wanPort, "0.0.0.0", () => {
    openWan();
    setInterval(openWan, 60000).unref();
  });
  wan.on("error", (err) => console.error(`WAN tinglanmadi: ${err.message}`));
}
