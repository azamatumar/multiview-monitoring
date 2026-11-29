import fs from "node:fs";
import { drawText, drawTextCenter, drawTextRight, measure } from "./text.js";

// Colours are BGR, the framebuffer's byte order.
const BG = [15, 12, 10];
const TILE = [26, 21, 18];
const LINE = [48, 40, 35];
const TEXT = [228, 234, 236];
const SOFT = [186, 176, 169];
const MUTED = [160, 149, 142];
const DIM = [130, 119, 111];
const GREEN = [128, 222, 74];
const AMBER = [32, 176, 255];
const RED = [94, 107, 255];
const INK_ON = [4, 18, 26];
const WELL = [43, 35, 30];
const DARK = [19, 15, 13];
const GHOST = [44, 36, 31];
const BADGE_LIVE = [42, 58, 31];
const BADGE_BAD = [30, 28, 70];
const BADGE_OFF = [39, 32, 27];
const HEADER_H = 44;

function fillRect(buf, stride, sw, sh, x, y, w, h, c) {
  x = Math.round(x);
  y = Math.round(y);
  w = Math.round(w);
  h = Math.round(h);
  if (w <= 0 || h <= 0) return;
  if (x < 0) {
    w += x;
    x = 0;
  }
  if (y < 0) {
    h += y;
    y = 0;
  }
  if (x >= sw || y >= sh) return;
  if (x + w > sw) w = sw - x;
  if (y + h > sh) h = sh - y;
  if (w <= 0 || h <= 0) return;
  const first = y * stride + x * 4;
  for (let i = 0; i < w; i++) {
    const o = first + i * 4;
    buf[o] = c[0];
    buf[o + 1] = c[1];
    buf[o + 2] = c[2];
    buf[o + 3] = 255;
  }
  const rowBytes = w * 4;
  for (let yy = 1; yy < h; yy++) buf.copy(buf, first + yy * stride, first, first + rowBytes);
}

function fillRound(buf, stride, sw, sh, x, y, w, h, r, c) {
  x = Math.round(x);
  y = Math.round(y);
  w = Math.round(w);
  h = Math.round(h);
  const rad = Math.min(r, Math.floor(w / 2), Math.floor(h / 2));
  for (let row = 0; row < h; row++) {
    let inset = 0;
    const edge = row < rad ? rad - row - 0.5 : row >= h - rad ? row - (h - rad) + 0.5 : 0;
    if (edge > 0) inset = Math.ceil(rad - Math.sqrt(rad * rad - edge * edge));
    fillRect(buf, stride, sw, sh, x + inset, y + row, w - inset * 2, 1, c);
  }
}

function outline(buf, stride, sw, sh, x, y, w, h, t, c) {
  fillRect(buf, stride, sw, sh, x, y, w, t, c);
  fillRect(buf, stride, sw, sh, x, y + h - t, w, t, c);
  fillRect(buf, stride, sw, sh, x, y, t, h, c);
  fillRect(buf, stride, sw, sh, x + w - t, y, t, h, c);
}

function blit(dst, stride, dx, dy, src, sw, sh) {
  const rowBytes = sw * 4;
  if (!src || src.length < rowBytes * sh) return;
  for (let y = 0; y < sh; y++) {
    src.copy(dst, (dy + y) * stride + dx * 4, y * rowBytes, y * rowBytes + rowBytes);
  }
}

// Nearest-neighbour "cover" scale of a BGRA frame into a small tightly packed buffer.
function scaleCover(src, sw, sh, dst, dw, dh) {
  const scale = Math.max(dw / sw, dh / sh);
  const ox = (sw - dw / scale) / 2;
  const oy = (sh - dh / scale) / 2;
  const cols = new Int32Array(dw);
  for (let x = 0; x < dw; x++) cols[x] = Math.max(0, Math.min(sw - 1, Math.floor(ox + (x + 0.5) / scale))) * 4;
  for (let y = 0; y < dh; y++) {
    const row = Math.max(0, Math.min(sh - 1, Math.floor(oy + (y + 0.5) / scale))) * sw * 4;
    let o = y * dw * 4;
    for (let x = 0; x < dw; x++) {
      const s = row + cols[x];
      dst[o] = src[s];
      dst[o + 1] = src[s + 1];
      dst[o + 2] = src[s + 2];
      dst[o + 3] = 255;
      o += 4;
    }
  }
}

function spark(buf, stride, sw, sh, x, y, w, h, values, color) {
  const vals = Array.isArray(values) ? values : [];
  if (vals.length < 2 || w < 8 || h < 6) return;
  let max = 0.001;
  for (const value of vals) if (value > max) max = value;
  let prev = null;
  for (let i = 0; i < vals.length; i++) {
    const px = x + Math.round((i / (vals.length - 1)) * (w - 2));
    const py = y + h - 2 - Math.round((Math.max(0, vals[i]) / max) * (h - 2));
    if (prev) {
      const steps = Math.max(Math.abs(px - prev[0]), Math.abs(py - prev[1]), 1);
      for (let s = 0; s <= steps; s++) {
        const xx = Math.round(prev[0] + ((px - prev[0]) * s) / steps);
        const yy = Math.round(prev[1] + ((py - prev[1]) * s) / steps);
        fillRect(buf, stride, sw, sh, xx, yy, 2, 2, color);
      }
    }
    prev = [px, py];
  }
}

function rateParts(mbps) {
  const n = Number(mbps);
  if (!Number.isFinite(n) || n <= 0) return ["--", ""];
  if (n >= 1) return [n.toFixed(1), "Mb/s"];
  return [String(Math.round(n * 1000)), "kb/s"];
}

function hms(ms) {
  const s = Math.max(0, Math.floor(Number(ms) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n) => String(n).padStart(2, "0");
  if (h > 0) return `${p(h)}:${p(m)}:${p(ss)}`;
  return `${p(m)}:${p(ss)}`;
}

function clock() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function statusWord(status) {
  if (status === "live") return "JONLI";
  if (status === "connecting") return "ULANMOQDA";
  if (status === "offline" || status === "error") return "UZILGAN";
  if (status === "off") return "O'CHIQ";
  return "TAYYOR";
}

function statusColor(status) {
  if (status === "live") return GREEN;
  if (status === "connecting") return AMBER;
  if (status === "offline" || status === "error") return RED;
  return MUTED;
}

function badgeColors(tile) {
  if (tile.monitor) return [AMBER, INK_ON];
  if (tile.status === "live") return [BADGE_LIVE, GREEN];
  if (tile.status === "offline" || tile.status === "error") return [BADGE_BAD, RED];
  return [BADGE_OFF, MUTED];
}

function formatLine(s) {
  if (!s || !s.width) return "";
  const fps = Number(s.fps) > 0 ? ` · ${Math.round(Number(s.fps))} fps` : "";
  return `${s.width}×${s.height}${fps}`;
}

// Largest of `fonts` in which the text fits; otherwise the smallest, cut with an ellipsis.
function fitText(text, fonts, maxW) {
  for (const font of fonts) if (measure(font, text) <= maxW) return [font, text];
  const font = fonts[fonts.length - 1];
  let cut = String(text);
  while (cut.length > 1 && measure(font, `${cut}\u2026`) > maxW) cut = cut.slice(0, -1);
  return [font, `${cut.trimEnd()}\u2026`];
}

// A match title on one line if it fits, else split at the dash onto two smaller lines,
// else cut. Returns the font and the lines.
function titleLines(text, fonts, maxW) {
  for (const font of fonts) if (measure(font, text) <= maxW) return [font, [text]];
  const parts = String(text).split(/\s+[\u2014\u2013-]\s+/);
  if (parts.length === 2) {
    const first = `${parts[0]} \u2014`;
    for (const font of ["ui14b", "ui12b"]) {
      if (measure(font, first) <= maxW && measure(font, parts[1]) <= maxW) return [font, [first, parts[1]]];
    }
  }
  const [font, cut] = fitText(text, [fonts[fonts.length - 1]], maxW);
  return [font, [cut]];
}

function panelKey(tile, w, h, mode) {
  const s = tile.srt || {};
  const hist = tile.rateHist || [];
  return [
    w, h, mode, tile.name, tile.matchTime, tile.matchRound, tile.host, tile.port, tile.status, tile.monitor ? 1 : 0, tile.monitorTrack,
    rateParts(s.videoMbps).join(""), Number(s.rttMs || 0).toFixed(1), s.lost, s.drop, s.retrans,
    hms(s.timeMs), formatLine(s), hist.length, hist[hist.length - 1],
  ].join("|");
}

// Draws everything in a tile's info panel except the moving meter fills.
// Returns the buffer and the meter wells (panel-relative) for the per-frame fills.
function renderPanel(tile, w, h, mode) {
  const buf = Buffer.alloc(w * h * 4);
  const st = w * 4;
  const R = (x, y, rw, rh, c) => fillRect(buf, st, w, h, x, y, rw, rh, c);
  const T = (x, y, text, font, c, sp) => drawText(buf, st, w, h, x, y, text, font, c, sp || 0);
  const TR = (right, y, text, font, c, sp) => drawTextRight(buf, st, w, h, right, y, text, font, c, sp || 0);
  R(0, 0, w, h, TILE);
  const s = tile.srt || {};
  const live = tile.status === "live";
  const off = tile.status === "off";
  const word = statusWord(tile.status);
  const wordColor = statusColor(tile.status);
  const [badgeBg, badgeInk] = badgeColors(tile);
  const address = tile.host ? `${tile.host}:${tile.port}` : "manba yo'q";
  const endpoint = tile.matchTime ? `${tile.matchTime} \u00b7 ${address}` : address;
  const title = tile.name || `Ekran ${tile.id}`;
  const nameColor = off ? MUTED : TEXT;
  const [rate, unit] = rateParts(s.videoMbps);
  const meters = [];
  const tall = mode !== "bottom";
  const label = (x, y, text) => T(x, y, text, "ui11b", MUTED, 1);
  const stat = (x, y, name, value, suffix) => {
    label(x, y, name);
    const end = T(x, y + 15, value, tall ? "mono18" : "mono16", TEXT);
    if (suffix) T(end + 5, y + (tall ? 21 : 19), suffix, "mono11", MUTED);
  };
  const well = (x, y, bw, bh, index) => {
    // Each track is a left/right pair of wells.
    const half = Math.floor((bw - 2) / 2);
    fillRound(buf, st, w, h, x, y, half, bh, 2, WELL);
    fillRound(buf, st, w, h, x + bw - half, y, half, bh, 2, WELL);
    meters.push({ x, y, w: bw, h: bh, half });
    const solo = tile.monitor && tile.monitorTrack === index + 1;
    const mix = tile.monitor && !tile.monitorTrack;
    const tag = `T${index + 1}`;
    const tw = measure("mono12b", tag);
    const cx = x + Math.floor(bw / 2);
    if (solo) fillRound(buf, st, w, h, cx - Math.floor(tw / 2) - 5, y + bh + 6, tw + 10, 18, 3, AMBER);
    drawTextCenter(buf, st, w, h, cx, y + bh + 7, tag, "mono12b", solo ? INK_ON : mix ? AMBER : MUTED);
  };

  if (!tall) {
    const P = 16;
    const metersW = off ? 0 : 4 * 16 + 3 * 10;
    const mx0 = w - P - metersW;
    const L = off ? w - P : mx0 - 18;
    fillRound(buf, st, w, h, P, 14, 40, 40, 6, badgeBg);
    drawTextCenter(buf, st, w, h, P + 20, 20, String(tile.id), "ui22b", badgeInk);
    const wx = TR(L, 16, word, "ui12b", wordColor, 1);
    const [nameFont, lines] = titleLines(title, ["ui20b", "ui14b", "ui12b"], wx - 22 - (P + 52));
    if (lines.length === 2) {
      T(P + 52, 9, lines[0], nameFont, nameColor);
      T(P + 52, 25, lines[1], nameFont, nameColor);
      T(P + 52, 43, endpoint, "mono12", off ? DIM : MUTED);
    } else {
      T(P + 52, nameFont === "ui20b" ? 13 : nameFont === "ui14b" ? 17 : 19, lines[0], nameFont, nameColor);
      T(P + 52, 39, endpoint, "mono12", off ? DIM : MUTED);
    }
    if (!off) fillRound(buf, st, w, h, wx - 13, 20, 7, 7, 4, wordColor);
    if (live) TR(L, 37, hms(s.timeMs), "mono12", MUTED);
    if (off) {
      T(P, 74, "Manba yoqilmagan.", "ui13", DIM);
      if (h >= 120) T(P, 93, "Stream Deck da tugmani 1 soniya bosib turing.", "ui13", DIM);
      return { buf, meters };
    }
    R(mx0 - 10, 14, 1, h - 28, LINE);
    for (let i = 0; i < 4; i++) well(mx0 + i * 26, 14, 16, h - 14 - 28 - 14, i);
    if (h >= 230) {
      label(P, 74, "BITREYT");
      const end = T(P, 88, rate, "mono24", live ? TEXT : MUTED);
      const uend = unit ? T(end + 5, 101, unit, "mono12", MUTED) : end;
      spark(buf, st, w, h, uend + 14, 88, L - uend - 14, 30, tile.rateHist, GREEN);
      const col2 = P + Math.floor((L - P) / 2);
      stat(P, 132, "RTT", Number(s.rttMs || 0).toFixed(1), "ms");
      stat(col2, 132, "YO'QOTISH", String(s.lost || 0), "paket");
      if (h >= 300) {
        stat(P, 180, "TASHLANGAN", String(s.drop || 0));
        stat(col2, 180, "QAYTA YUBORISH", String(s.retrans || 0));
      }
      T(P, h - 30, formatLine(s), "mono12", MUTED);
    } else {
      const end = T(P, 70, rate, "mono20", live ? TEXT : MUTED);
      const uend = unit ? T(end + 5, 79, unit, "mono12", MUTED) : end;
      T(uend + 16, 79, `RTT ${Number(s.rttMs || 0).toFixed(1)} ms`, "mono12", MUTED);
      T(P, h - 30, `${formatLine(s)}${s.lost ? ` · yo'qotish ${s.lost}` : ""}`, "mono12", MUTED);
    }
    return { buf, meters };
  }

  const full = mode === "full";
  const P = 18;
  const badge = full ? 48 : 40;
  fillRound(buf, st, w, h, P, 18, badge, badge, 6, badgeBg);
  drawTextCenter(buf, st, w, h, P + badge / 2, full ? 25 : 24, String(tile.id), full ? "ui28b" : "ui22b", badgeInk);
  const nameMax = w - P - (P + badge + 12);
  const [nameFont, lines] = titleLines(title, full ? ["ui24b", "ui20b", "ui14b", "ui12b"] : ["ui20b", "ui14b", "ui12b"], nameMax);
  // In the narrow rail the address goes on its own row under the badge so it is never cut.
  if (lines.length === 2) {
    T(P + badge + 12, full ? 20 : 15, lines[0], nameFont, nameColor);
    T(P + badge + 12, full ? 40 : 33, lines[1], nameFont, nameColor);
  } else {
    const nameDrop = { ui24b: 0, ui20b: full ? 3 : 0, ui14b: full ? 8 : 4, ui12b: full ? 10 : 6 }[nameFont];
    T(P + badge + 12, (full ? 22 : 24) + nameDrop, lines[0], nameFont, nameColor);
  }
  const ay = 18 + badge + 10;
  T(P, ay, fitText(tile.matchRound && full ? `${tile.matchRound} \u00b7 ${endpoint}` : endpoint, ["mono12", "mono11"], w - P * 2)[1], "mono12", off ? DIM : MUTED);
  const sy = ay + 24;
  if (!off) fillRound(buf, st, w, h, P, sy + 4, 8, 8, 4, wordColor);
  T(off ? P : P + 14, sy, word, "ui12b", wordColor, 1);
  if (live) TR(w - P, sy, hms(s.timeMs), "mono12", MUTED);
  if (off) {
    T(P, sy + 34, "Manba yoqilmagan.", "ui13", DIM);
    return { buf, meters };
  }
  let y = sy + 28;
  R(P, y, w - P * 2, 1, LINE);
  label(P, y + 14, "AUDIO · 4 TREK");
  const top = y + 36;
  const mh = Math.max(110, Math.min(330, Math.floor(h * 0.33)));
  const barW = full ? 30 : 20;
  const gap = Math.min(30, Math.floor((w - P * 2 - barW * 4) / 3));
  const mx = Math.floor((w - (barW * 4 + gap * 3)) / 2);
  for (let i = 0; i < 4; i++) well(mx + i * (barW + gap), top, barW, mh, i);
  y = top + mh + 38;
  if (y + 100 <= h) {
    R(P, y, w - P * 2, 1, LINE);
    label(P, y + 14, "BITREYT");
    const end = T(P, y + 28, rate, full ? "mono30" : "mono24", TEXT);
    if (unit) T(end + 6, y + (full ? 46 : 41), unit, "mono12", MUTED);
    spark(buf, st, w, h, P, y + 68, w - P * 2, 32, tile.rateHist, GREEN);
    y += 116;
  }
  const col2 = P + Math.floor((w - P * 2) / 2);
  if (y + 40 <= h) {
    stat(P, y, "RTT", Number(s.rttMs || 0).toFixed(1), "ms");
    stat(col2, y, "YO'QOTISH", String(s.lost || 0));
    y += 52;
  }
  if (y + 40 <= h) {
    stat(P, y, "TASHLANGAN", String(s.drop || 0));
    stat(col2, y, "QAYTA YUB.", String(s.retrans || 0));
    y += 52;
  }
  if (y + 20 <= h) T(P, y + 2, formatLine(s), "mono12", MUTED);
  if (full && y + 110 <= h) {
    R(P, h - 62, w - P * 2, 1, LINE);
    T(P, h - 48, "Gridga qaytish: Stream Deck da", "ui13", MUTED);
    const end = T(P, h - 29, String(tile.id), "ui14b", AMBER);
    T(end + 5, h - 29, "ni yana bosing.", "ui13", MUTED);
  }
  return { buf, meters };
}

function renderHeader(w, scene, time) {
  const h = HEADER_H;
  const buf = Buffer.alloc(w * h * 4);
  const st = w * 4;
  fillRect(buf, st, w, h, 0, 0, w, h, BG);
  fillRect(buf, st, w, h, 0, h - 1, w, 1, LINE);
  const sum = scene.summary || {};
  let x = drawText(buf, st, w, h, 16, 13, "SRT MULTIVIEW", "ui15b", TEXT, 2) + 30;
  fillRound(buf, st, w, h, x, 18, 8, 8, 4, sum.live ? GREEN : DIM);
  x = drawText(buf, st, w, h, x + 16, 13, String(sum.live || 0), "ui14b", TEXT);
  x = drawText(buf, st, w, h, x + 4, 13, `/ ${sum.total || 0} jonli`, "ui14", SOFT) + 30;
  if (sum.date) {
    const games = sum.matches
      ? `Bugun ${sum.matches} o'yin`
      : sum.next
        ? `Bugun o'yin yo'q \u00b7 keyingisi ${sum.next.date.slice(0, 5)}`
        : "Bugun o'yin yo'q";
    x = drawText(buf, st, w, h, x, 13, games, "ui14", sum.matches ? TEXT : MUTED) + 30;
  }
  if (sum.monitorSlot) {
    x = drawText(buf, st, w, h, x, 13, "Tinglash:", "ui14", SOFT) + 6;
    const what = `${sum.monitorName || `Ekran ${sum.monitorSlot}`} · ${sum.monitorTrack ? `Trek ${sum.monitorTrack}` : "hamma treklar"}`;
    x = drawText(buf, st, w, h, x, 13, what, "ui14b", AMBER) + 14;
    const vol = Math.max(0, Math.min(1, Number(sum.volume) || 0));
    fillRound(buf, st, w, h, x, 19, 96, 6, 3, LINE);
    if (vol > 0) fillRound(buf, st, w, h, x, 19, Math.max(6, Math.round(96 * vol)), 6, 3, AMBER);
    drawText(buf, st, w, h, x + 106, 14, `${Math.round(vol * 100)}%`, "mono13", SOFT);
  } else {
    drawText(buf, st, w, h, x, 13, "Ovoz o'chirilgan", "ui14", MUTED);
  }
  const cx = drawTextRight(buf, st, w, h, w - 16, 9, time, "mono20", TEXT);
  const dx = sum.date ? drawTextRight(buf, st, w, h, cx - 16, 14, sum.date, "mono13", SOFT) : cx;
  drawTextRight(buf, st, w, h, dx - 20, 14, `${scene.ip || "0.0.0.0"}:${scene.httpPort || 8787}`, "mono13", MUTED);
  return buf;
}

export function createCompositor({ device, width, height, stride }) {
  const bytes = stride * height;
  const buffers = [Buffer.alloc(bytes, 0), Buffer.alloc(bytes, 0)];
  let screen = buffers[0];
  let writing = false;
  let fd = null;
  let timer = null;
  let getScene = () => ({ tiles: [] });
  let frames = 0;
  let ok = false;
  let rateAt = 0;
  let rateSeq = 0;
  let rateShown = 0;
  let rateShows = 0;
  let rateSlot = "";
  let dirty = false;
  let kickAt = 0;
  let header = { key: "", buf: null };
  // The background and tile fills are static between layout or status changes, so each
  // of the two screen buffers is cleared only when this key changes, not on every frame.
  const cleared = new Map();
  let clearNow = false;
  const panels = new Map();
  const thumbs = new Map();

  function unblank() {
    try {
      fs.writeFileSync("/sys/class/graphics/fb0/blank", "0");
    } catch {
      /* console blank is optional */
    }
    try {
      const max = fs.readFileSync("/backlight/max_brightness", "utf8").trim();
      fs.writeFileSync("/backlight/brightness", `${max}\n`);
    } catch {
      /* backlight sysfs may be absent */
    }
  }

  function safePresent() {
    try {
      present();
    } catch (err) {
      console.error(`Ekran chizilmadi: ${err.message}`);
    }
  }

  function noteRate(tile) {
    const seq = tile.frame.seq | 0;
    const now = Date.now();
    if (rateSlot !== tile.id) {
      rateSlot = tile.id;
      rateSeq = seq;
      rateShown = seq;
      rateShows = 0;
      rateAt = now;
      return;
    }
    if (seq !== rateShown) {
      rateShows += 1;
      rateShown = seq;
    }
    if (now - rateAt >= 1000) {
      const src = tile.frame.srcFps || Number(tile.srt?.fps) || 0;
      console.log(`FS_RATE ekran ${tile.id} kadr +${seq - rateSeq}/s ko'rsatildi ${rateShows}/s manba ${Math.round(src)} fps`);
      rateSeq = seq;
      rateShows = 0;
      rateAt = now;
    }
  }

  function drawTile(tile, scene) {
    const sw = width;
    const sh = height;
    const big = Boolean(scene.fullscreen);
    const mode = big ? "full" : tile.mode || "bottom";
    const pic = tile.pic || { x: tile.x, y: tile.y, w: tile.w, h: tile.h };
    const panel = tile.panel;
    if (!big && clearNow) fillRect(screen, stride, sw, sh, tile.x, tile.y, tile.w, tile.h, mode === "side" ? TILE : DARK);
    if (tile.frame && tile.frameW === pic.w && tile.frameH === pic.h) {
      blit(screen, stride, pic.x, pic.y, tile.frame, pic.w, pic.h);
      if (big) noteRate(tile);
    } else {
      fillRect(screen, stride, sw, sh, pic.x, pic.y, pic.w, pic.h, DARK);
      const large = pic.h >= 200;
      const fh = large ? 145 : 53;
      drawTextCenter(screen, stride, sw, sh, pic.x + pic.w / 2, pic.y + Math.floor((pic.h - fh) / 2), String(tile.id), large ? "ui120b" : "ui44b", GHOST);
      if (tile.status === "connecting" || tile.status === "offline" || tile.status === "error") {
        drawTextCenter(screen, stride, sw, sh, pic.x + pic.w / 2, pic.y + pic.h - 34, statusWord(tile.status), "ui12b", statusColor(tile.status), 1);
      }
    }
    if (tile.monitor && !big) {
      const tag = `TINGLANMOQDA · ${tile.monitorTrack ? `T${tile.monitorTrack}` : "HAMMASI"}`;
      const tw = measure("ui12b", tag, 1);
      fillRound(screen, stride, sw, sh, pic.x + 10, pic.y + 10, tw + 20, 24, 4, AMBER);
      drawText(screen, stride, sw, sh, pic.x + 20, pic.y + 14, tag, "ui12b", INK_ON, 1);
    }
    if (panel && panel.w > 0 && panel.h > 0) {
      const key = panelKey(tile, panel.w, panel.h, mode);
      let cached = panels.get(tile.id);
      if (!cached || cached.key !== key) {
        cached = { key, ...renderPanel(tile, panel.w, panel.h, mode) };
        panels.set(tile.id, cached);
      }
      blit(screen, stride, panel.x, panel.y, cached.buf, panel.w, panel.h);
      const levels = Array.isArray(tile.levels) ? tile.levels : [];
      for (let i = 0; i < cached.meters.length; i++) {
        const m = cached.meters[i];
        const lr = tile.levelsLR;
        for (let side = 0; side < 2; side++) {
          const raw = lr ? lr[i * 2 + side] : levels[i];
          const level = Math.max(0, Math.min(1, Number(raw) || 0));
          const fill = Math.round(m.h * level);
          if (fill <= 0) continue;
          const color = level > 0.92 ? RED : level > 0.75 ? AMBER : GREEN;
          const bx = side === 0 ? m.x : m.x + m.w - m.half;
          fillRect(screen, stride, sw, sh, panel.x + bx, panel.y + m.y + m.h - fill, m.half, fill, color);
        }
      }
    }
    if (big) {
      outline(screen, stride, sw, sh, pic.x, pic.y, pic.w, pic.h, 3, tile.monitor ? AMBER : statusColor(tile.status));
    } else if (tile.monitor) {
      outline(screen, stride, sw, sh, tile.x, tile.y, tile.w, tile.h, 3, AMBER);
    } else {
      outline(screen, stride, sw, sh, tile.x, tile.y, tile.w, tile.h, 1, tile.status === "offline" || tile.status === "error" ? RED : LINE);
    }
  }

  function drawStrip(scene) {
    const box = scene.stripBox;
    const items = scene.strip || [];
    if (!box || !items.length) return;
    const sw = width;
    const sh = height;
    const gap = 8;
    const cw = Math.floor((box.w - gap * (items.length - 1)) / items.length);
    const now = Date.now();
    items.forEach((item, i) => {
      const x = box.x + i * (cw + gap);
      const current = item.id === scene.fullscreen;
      const hasFrame = item.status === "live" && item.frame && item.frame.length >= item.frameW * item.frameH * 4;
      if (hasFrame) {
        let thumb = thumbs.get(item.id);
        if (!thumb || thumb.w !== cw || thumb.h !== box.h) {
          thumb = { w: cw, h: box.h, buf: Buffer.alloc(cw * box.h * 4), at: 0 };
          thumbs.set(item.id, thumb);
        }
        if (now - thumb.at >= 100) {
          scaleCover(item.frame, item.frameW, item.frameH, thumb.buf, cw, box.h);
          thumb.at = now;
        }
        blit(screen, stride, x, box.y, thumb.buf, cw, box.h);
        fillRound(screen, stride, sw, sh, x + 8, box.y + 8, 26, 26, 4, current ? AMBER : BG);
        drawTextCenter(screen, stride, sw, sh, x + 21, box.y + 12, String(item.id), "ui15b", current ? INK_ON : TEXT);
      } else {
        fillRect(screen, stride, sw, sh, x, box.y, cw, box.h, DARK);
        drawTextCenter(screen, stride, sw, sh, x + cw / 2, box.y + Math.floor((box.h - 53) / 2) - 8, String(item.id), "ui44b", LINE);
        drawTextCenter(screen, stride, sw, sh, x + cw / 2, box.y + box.h - 24, statusWord(item.status), "ui11b", item.status === "off" ? DIM : statusColor(item.status), 1);
      }
      outline(screen, stride, sw, sh, x, box.y, cw, box.h, current ? 3 : 1, current ? AMBER : LINE);
    });
  }

  function present() {
    if (writing || fd == null) return;
    const scene = getScene() || {};
    const sw = width;
    const sh = height;
    const shape = `${scene.fullscreen}|${(scene.tiles || []).map((t) => `${t.id},${t.x},${t.y},${t.w},${t.h},${t.monitor ? 1 : 0},${t.status}`).join(";")}|${(scene.strip || []).map((s) => s.status).join(",")}`;
    clearNow = cleared.get(screen) !== shape;
    if (clearNow) {
      cleared.set(screen, shape);
      fillRect(screen, stride, sw, sh, 0, HEADER_H, sw, sh - HEADER_H, BG);
    }
    const time = clock();
    const sum = scene.summary || {};
    const key = `${time}|${sum.live}|${sum.total}|${sum.monitorSlot}|${sum.monitorName}|${sum.monitorTrack}|${sum.volume}|${scene.ip}|${scene.httpPort}|${sum.date}|${sum.matches}|${sum.next?.date}`;
    if (header.key !== key) header = { key, buf: renderHeader(sw, scene, time) };
    blit(screen, stride, 0, 0, header.buf, sw, HEADER_H);
    for (const tile of scene.tiles || []) drawTile(tile, scene);
    if (scene.fullscreen) drawStrip(scene);

    const painted = screen;
    screen = painted === buffers[0] ? buffers[1] : buffers[0];
    writing = true;
    fs.write(fd, painted, 0, painted.length, 0, (err) => {
      writing = false;
      if (err) console.error(`Ekran yozilmadi: ${err.message}`);
      if (dirty) {
        dirty = false;
        safePresent();
      }
    });
    frames += 1;
    if (frames % 250 === 0) unblank();
  }

  return {
    get ok() {
      return ok;
    },
    open() {
      try {
        fd = fs.openSync(device, "r+");
        ok = true;
        unblank();
        return true;
      } catch (err) {
        console.error(`Framebuffer ochilmadi (${device}): ${err.message}`);
        ok = false;
        return false;
      }
    },
    start(sceneFn, intervalMs = 20) {
      getScene = sceneFn;
      if (fd == null) return;
      safePresent();
      // The timer only paints while no fullscreen frames are driving the screen;
      // a free-running 20 ms tick is not in phase with a 50 fps source and drops frames.
      timer = setInterval(() => {
        if (Date.now() - kickAt < 100) return;
        safePresent();
      }, intervalMs);
    },
    // Paint as soon as a fullscreen frame lands. If the previous screen write is
    // still in flight, repaint the moment it finishes instead of waiting for a tick.
    kick() {
      if (fd == null || !timer) return;
      kickAt = Date.now();
      if (writing) {
        dirty = true;
        return;
      }
      safePresent();
    },
    stop(message) {
      if (timer) clearInterval(timer);
      timer = null;
      if (fd == null) return;
      try {
        fillRect(screen, stride, width, height, 0, 0, width, height, [0, 0, 0]);
        drawText(screen, stride, width, height, 40, 40, message || "SRT MULTIVIEW TOXTADI", "ui20b", AMBER);
        fs.writeSync(fd, screen, 0, screen.length, 0);
      } catch {
        /* shutting down */
      }
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
      fd = null;
      ok = false;
    },
  };
}
