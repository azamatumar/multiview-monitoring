// Elgato Stream Deck over hidraw. No keyboard required.
import { screen } from "./screen.js";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import jpeg from "jpeg-js";
import { FONT8 } from "./font8x8.js";
import { drawTextCenter } from "./text.js";

const VENDOR = 0x0fd9;

const MODELS = {
  0x0060: { name: "Stream Deck", keys: 15, cols: 5, icon: 72, gen: 1, packet: 8191, split: true, keyOffset: 0, rtl: true },
  0x0063: { name: "Stream Deck Mini", keys: 6, cols: 3, icon: 80, gen: 1, packet: 1024, keyOffset: 0, rotate: true },
  0x0090: { name: "Stream Deck Mini", keys: 6, cols: 3, icon: 80, gen: 2, packet: 1024, keyOffset: 0 },
  0x00b3: { name: "Stream Deck Mini", keys: 6, cols: 3, icon: 80, gen: 2, packet: 1024, keyOffset: 0 },
  0x00b8: { name: "Stream Deck 6", keys: 6, cols: 3, icon: 80, gen: 2, packet: 1024, keyOffset: 0 },
  0x006d: { name: "Stream Deck", keys: 15, cols: 5, icon: 72, gen: 2, packet: 1024, keyOffset: 3 },
  0x0080: { name: "Stream Deck MK.2", keys: 15, cols: 5, icon: 72, gen: 2, packet: 1024, keyOffset: 3 },
  0x00a5: { name: "Stream Deck MK.2", keys: 15, cols: 5, icon: 72, gen: 2, packet: 1024, keyOffset: 3 },
  0x00b9: { name: "Stream Deck 15", keys: 15, cols: 5, icon: 72, gen: 2, packet: 1024, keyOffset: 3 },
  0x00e4: { name: "Stream Deck 15", keys: 15, cols: 5, icon: 72, gen: 2, packet: 1024, keyOffset: 3 },
  0x006c: { name: "Stream Deck XL", keys: 32, cols: 8, icon: 96, gen: 2, packet: 1024, keyOffset: 3 },
  0x008f: { name: "Stream Deck XL", keys: 32, cols: 8, icon: 96, gen: 2, packet: 1024, keyOffset: 3 },
};

function flipIndex(cols, index) {
  const half = (cols - 1) / 2;
  const diff = ((index % cols) - half) * -half;
  return index + diff;
}

const INK = [245, 242, 232];
const NIGHT = [12, 16, 22];
const AMBER = [232, 163, 23];
const INK_ON = [24, 16, 6];
const GREEN = [36, 150, 78];
const RED = [168, 42, 40];

function blank() {
  return { action: "blank" };
}
function folderKey(n) {
  return { action: "open", slot: String(n), icon: "folder" };
}
function padKeys(keys, count) {
  const out = keys.slice(0, count);
  while (out.length < count) out.push(blank());
  return out;
}

function homeKeys(model, miniPage) {
  if (model.keys === 6) {
    if (miniPage) {
      return [
        folderKey(6),
        folderKey(7),
        folderKey(8),
        { action: "mute", icon: "mute", label: "JIM" },
        { action: "vol", icon: "voldn", delta: -0.05, label: "-" },
        { action: "mini", icon: "back", page: 0, label: "1-5" },
      ];
    }
    return [folderKey(1), folderKey(2), folderKey(3), folderKey(4), folderKey(5), { action: "mini", icon: "next", page: 1, label: "6-8" }];
  }
  const folders = [];
  for (let n = 1; n <= 8; n++) folders.push(folderKey(n));
  if (model.keys >= 32) {
    return padKeys(
      [
        ...folders,
        { action: "mute", icon: "mute", label: "JIM" },
        { action: "vol", icon: "voldn", delta: -0.05, label: "-" },
        { action: "vol", icon: "volup", delta: 0.05, label: "+" },
        { action: "status", icon: "heard" },
      ],
      model.keys,
    );
  }
  return padKeys(
    [
      ...folders.slice(0, 5),
      ...folders.slice(5),
      { action: "mute", icon: "mute", label: "JIM" },
      blank(),
      { action: "vol", icon: "voldn", delta: -0.05, label: "-" },
      { action: "vol", icon: "volup", delta: 0.05, label: "+" },
      { action: "status", icon: "heard" },
    ],
    model.keys,
  );
}

function folderKeys(model, slot, more) {
  const top = [
    { action: "listen", icon: "ear", label: "ESHITISH", slot },
    { action: "track", icon: "bars", track: 1, label: "T1", slot },
    { action: "track", icon: "bars", track: 2, label: "T2", slot },
    { action: "track", icon: "bars", track: 3, label: "T3", slot },
    { action: "track", icon: "bars", track: 4, label: "T4", slot },
  ];
  const bottom = [
    { action: "fullscreen", icon: "expand", label: "KATTA", slot },
    { action: "video", icon: "screen", label: "VIDEO", slot },
    { action: "back", icon: "back", label: "ORQA" },
    { action: "vol", icon: "voldn", delta: -0.05, label: "-" },
    { action: "vol", icon: "volup", delta: 0.05, label: "+" },
  ];
  if (model.keys === 6) {
    if (more) return [bottom[0], bottom[1], bottom[2], bottom[3], bottom[4], { action: "more", icon: "back", page: 0, label: "AUDIO" }];
    return [...top, { action: "more", icon: "next", page: 1, label: "YANA" }];
  }
  const middle = model.keys >= 32 ? [{ action: "info", icon: "info", slot }] : [blank(), blank(), { action: "info", icon: "info", slot }, blank(), blank()];
  const cols = model.cols;
  while (middle.length < cols) middle.push(blank());
  const row3 = model.keys >= 32 ? padKeys([], cols) : [];
  return padKeys([...padKeys(top, cols), ...middle.slice(0, cols), ...row3, ...padKeys(bottom, cols)], model.keys);
}

// 15-key decks get one flat page: no folders, every action is one press away.
//   1  2  3  4  5
//   6  7  8  -  +
//   T1 T2 T3 T4 JIM
function flatKeys() {
  const keys = [];
  for (let n = 1; n <= 8; n++) keys.push({ action: "slot", slot: String(n) });
  keys.push({ action: "vol", delta: -0.05, flat: "-" }, { action: "vol", delta: 0.05, flat: "+" });
  for (let n = 1; n <= 4; n++) keys.push({ action: "trk", track: n });
  keys.push({ action: "jim" });
  return keys;
}

const F_AMBER = [255, 176, 32];
const F_INK_ON = [26, 18, 4];
const F_KEY = [27, 32, 39];
const F_TEXT = [236, 234, 228];
const F_MUTED = [142, 149, 160];
const F_GREEN = [74, 222, 128];
const F_RED = [255, 107, 94];
const F_RED_INK = [26, 10, 8];
const F_OFF = [17, 20, 24];
const F_OFF_INK = [93, 101, 112];
const F_WELL = [42, 48, 56];
const F_WELL_ON = [185, 122, 14];

function paintFlat(size, key, state) {
  const st = size * 4;
  let px;
  const text = (y, str, font, c) => drawTextCenter(px, st, size, size, size / 2, y, str, font, c);
  if (key.action === "slot") {
    const slot = (state.slots || []).find((item) => item.id === key.slot) || {};
    const heard = state.monitorSlot === key.slot;
    const status = slot.enabled ? slot.status : "off";
    let bg = F_KEY;
    let ink = F_TEXT;
    if (heard) {
      bg = F_AMBER;
      ink = F_INK_ON;
    } else if (status === "offline" || status === "error") {
      bg = F_RED;
      ink = F_RED_INK;
    } else if (status === "connecting") {
      ink = F_AMBER;
    } else if (status !== "live") {
      bg = F_OFF;
      ink = F_OFF_INK;
    }
    px = canvas(size, bg);
    text(Math.round(size * 0.14), key.slot, "ui40b", ink);
    if (status === "live" && !heard) box(px, size, size * 0.2, size - 9, size * 0.6, 4, F_GREEN);
    if (state.fullscreen === key.slot) {
      box(px, size, 0, 0, size, 4, F_TEXT);
      box(px, size, 0, size - 4, size, 4, F_TEXT);
      box(px, size, 0, 0, 4, size, F_TEXT);
      box(px, size, size - 4, 0, 4, size, F_TEXT);
    }
    return px;
  }
  if (key.action === "trk") {
    const slot = (state.slots || []).find((item) => item.id === state.monitorSlot);
    const on = Boolean(slot) && state.monitorTrack === key.track;
    const mix = Boolean(slot) && !state.monitorTrack;
    px = canvas(size, on ? F_AMBER : F_KEY);
    const ink = on ? F_INK_ON : mix ? F_AMBER : slot ? F_TEXT : F_OFF_INK;
    // Left and right channel side by side, twelve steps each.
    const wellH = Math.round(size * 0.44);
    const barW = 9;
    const gap = 4;
    const x0 = Math.round(size / 2 - barW - gap / 2);
    for (let side = 0; side < 2; side++) {
      const raw = slot ? (slot.levelsLR || [])[(key.track - 1) * 2 + side] : 0;
      const level = Math.max(0, Math.min(1, Number(raw) || 0));
      const steps = Math.ceil(level * 12);
      const wx = x0 + side * (barW + gap);
      box(px, size, wx, 8, barW, wellH, on ? F_WELL_ON : F_WELL);
      if (steps > 0) {
        const fill = Math.round((wellH * steps) / 12);
        const hot = steps >= 12 ? F_RED : steps >= 10 ? F_AMBER : F_GREEN;
        box(px, size, wx, 8 + wellH - fill, barW, fill, on ? F_INK_ON : hot);
      }
    }
    text(size - 26, `T${key.track}`, "mono15b", ink);
    return px;
  }
  if (key.action === "vol") {
    px = canvas(size, F_KEY);
    text(4, key.flat === "+" ? "+" : String.fromCharCode(0x2212), "ui34", F_TEXT);
    const vol = Math.max(0, Math.min(1, Number(state.volume) || 0));
    const bw = Math.round(size * 0.6);
    const bx = Math.round((size - bw) / 2);
    box(px, size, bx, size - 22, bw, 5, F_WELL);
    if (vol > 0) box(px, size, bx, size - 22, Math.max(2, Math.round(bw * vol)), 5, F_TEXT);
    text(size - 15, `${Math.round(vol * 100)}%`, "ui10b", F_MUTED);
    return px;
  }
  const muted = !state.monitorSlot;
  px = canvas(size, muted ? F_RED : F_KEY);
  const ink = muted ? F_RED_INK : F_TEXT;
  iconSpeaker(px, size, ink, "x");
  text(size - 16, "JIM", "ui10b", ink);
  // Holding this key steps the layout, so it also shows how many screens are on.
  text(4, `${state.layout} EKRAN`, "ui10b", muted ? F_RED_INK : F_MUTED);
  return px;
}

function keysFor(model, ui) {
  if (model.keys === 15) return flatKeys();
  if (ui.view === "in" && ui.slot) return folderKeys(model, ui.slot, ui.more);
  return homeKeys(model, ui.mini);
}

function canvas(size, rgb) {
  const px = Buffer.alloc(size * size * 4);
  for (let i = 0; i < px.length; i += 4) {
    px[i] = rgb[0];
    px[i + 1] = rgb[1];
    px[i + 2] = rgb[2];
    px[i + 3] = 255;
  }
  return px;
}

function dot(px, size, x, y, c) {
  x = Math.round(x);
  y = Math.round(y);
  if (x < 0 || y < 0 || x >= size || y >= size) return;
  const o = (y * size + x) * 4;
  px[o] = c[0];
  px[o + 1] = c[1];
  px[o + 2] = c[2];
}

function box(px, size, x, y, w, h, c) {
  const x0 = Math.round(x);
  const y0 = Math.round(y);
  const x1 = Math.round(x + w);
  const y1 = Math.round(y + h);
  for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) dot(px, size, xx, yy, c);
}

function disc(px, size, cx, cy, r, c) {
  const rr = r * r;
  for (let yy = -r; yy <= r; yy++) {
    for (let xx = -r; xx <= r; xx++) if (xx * xx + yy * yy <= rr) dot(px, size, cx + xx, cy + yy, c);
  }
}

function glyphText(px, size, x, y, str, c, scale) {
  const text = String(str || "").toUpperCase();
  let cx = Math.round(x);
  for (const ch of text) {
    const glyph = FONT8[ch.charCodeAt(0)] || FONT8[63];
    for (let row = 0; row < 8; row++) {
      const bits = glyph[row] | 0;
      for (let col = 0; col < 8; col++) {
        if (!(bits & (1 << col))) continue;
        box(px, size, cx + col * scale, y + row * scale, scale, scale, c);
      }
    }
    cx += 8 * scale;
  }
}

function centerText(px, size, y, str, c, scale) {
  const w = String(str || "").length * 8 * scale;
  glyphText(px, size, (size - w) / 2, y, str, c, scale);
}

function iconFolder(px, size, num, fg, ink) {
  const m = size * 0.14;
  box(px, size, m, m + size * 0.02, size * 0.38, size * 0.14, fg);
  box(px, size, m - size * 0.02, m + size * 0.14, size - m * 1.6, size * 0.46, fg);
  const scale = size >= 90 ? 4 : 3;
  centerText(px, size, m + size * 0.22, String(num), ink, scale);
}

function iconEar(px, size, fg, hole) {
  const cx = size * 0.42;
  const cy = size * 0.36;
  const r = size * 0.2;
  disc(px, size, cx, cy, r, fg);
  disc(px, size, cx + r * 0.15, cy, r * 0.42, hole);
  disc(px, size, cx + r * 0.85, cy + r * 0.95, r * 0.42, fg);
}

function iconBars(px, size, fg, dim, track) {
  const base = size * 0.62;
  const w = size * 0.1;
  const gap = size * 0.06;
  const total = 4 * w + 3 * gap;
  let x = (size - total) / 2;
  for (let i = 1; i <= 4; i++) {
    const hot = i === track;
    const h = size * (hot ? 0.42 : 0.16 + i * 0.04);
    box(px, size, x, base - h, w, h, hot ? fg : dim);
    x += w + gap;
  }
}

function iconExpand(px, size, fg) {
  const t = Math.max(3, size * 0.07);
  const a = size * 0.18;
  const b = size * 0.58;
  const len = size * 0.22;
  for (const [x, y, dx, dy] of [
    [a, a, 1, 1],
    [b, a, -1, 1],
    [a, b, 1, -1],
    [b, b, -1, -1],
  ]) {
    box(px, size, dx < 0 ? x - len + t : x, y, len, t, fg);
    box(px, size, x, dy < 0 ? y - len + t : y, t, len, fg);
  }
}

function iconScreen(px, size, fg) {
  const x = size * 0.16;
  const y = size * 0.16;
  const w = size * 0.68;
  const h = size * 0.42;
  box(px, size, x, y, w, h, fg);
  box(px, size, x + size * 0.06, y + size * 0.06, w - size * 0.12, h - size * 0.12, [8, 10, 14]);
  box(px, size, size * 0.42, y + h, size * 0.16, size * 0.1, fg);
  box(px, size, size * 0.3, y + h + size * 0.1, size * 0.4, size * 0.06, fg);
}

function iconArrow(px, size, fg, dir) {
  const cy = size * 0.36;
  const len = size * 0.34;
  const t = Math.max(4, size * 0.08);
  const left = dir < 0;
  const x0 = left ? size * 0.22 : size * 0.4;
  box(px, size, x0, cy - t / 2, len, t, fg);
  const tip = left ? x0 : x0 + len;
  for (let i = 0; i < size * 0.16; i++) {
    box(px, size, tip + (left ? i : -i), cy - i - 1, 2, i * 2 + 2, fg);
  }
}

function iconSpeaker(px, size, fg, mark) {
  const y = size * 0.28;
  box(px, size, size * 0.16, y + size * 0.08, size * 0.16, size * 0.22, fg);
  for (let i = 0; i < size * 0.18; i++) box(px, size, size * 0.32 + i, y + size * 0.08 - i * 0.5, 2, size * 0.22 + i, fg);
  if (mark === "x") {
    const x = size * 0.62;
    const s = size * 0.2;
    for (let i = 0; i < s; i++) {
      box(px, size, x + i, y + i, 3, 3, fg);
      box(px, size, x + s - i, y + i, 3, 3, fg);
    }
  } else if (mark === "-") {
    box(px, size, size * 0.64, size * 0.4, size * 0.2, size * 0.07, fg);
  } else if (mark === "+") {
    box(px, size, size * 0.64, size * 0.4, size * 0.2, size * 0.07, fg);
    box(px, size, size * 0.7, size * 0.33, size * 0.07, size * 0.22, fg);
  }
}

function paintKey(size, key, state, ui) {
  if (!key || key.action === "blank") return canvas(size, [0, 0, 0]);
  if (key.action === "slot" || key.action === "trk" || key.action === "jim" || key.flat) return paintFlat(size, key, state);
  const slotId = key.slot || ui.slot;
  const slot = (state.slots || []).find((item) => item.id === slotId);
  const heard = state.monitorSlot === slotId;
  const whole = heard && !state.monitorTrack;
  const trackOn = heard && state.monitorTrack === key.track;
  let bg = [22, 28, 38];
  let fg = INK;
  let hole = NIGHT;
  if (key.action === "open" && state.monitorSlot === key.slot) {
    bg = AMBER;
    fg = INK_ON;
  }
  if (key.action === "listen" && whole) {
    bg = AMBER;
    fg = INK_ON;
    hole = AMBER;
  }
  if (key.action === "track" && trackOn) {
    bg = AMBER;
    fg = INK_ON;
  }
  if (key.action === "mute" && !state.monitorSlot) {
    bg = RED;
    fg = INK;
  }
  if (key.action === "video") {
    bg = slot?.enabled ? GREEN : RED;
    fg = INK;
  }
  if (key.action === "fullscreen" && state.fullscreen === slotId) {
    bg = AMBER;
    fg = INK_ON;
  }
  const px = canvas(size, bg);
  const dim = bg === AMBER ? [90, 60, 16] : [150, 156, 148];
  if (key.icon === "folder") iconFolder(px, size, key.slot, fg, bg);
  else if (key.icon === "ear") iconEar(px, size, fg, hole);
  else if (key.icon === "bars") iconBars(px, size, fg, dim, key.track);
  else if (key.icon === "expand") iconExpand(px, size, fg);
  else if (key.icon === "screen") iconScreen(px, size, fg);
  else if (key.icon === "back") iconArrow(px, size, fg, -1);
  else if (key.icon === "next") iconArrow(px, size, fg, 1);
  else if (key.icon === "mute") iconSpeaker(px, size, fg, "x");
  else if (key.icon === "voldn") iconSpeaker(px, size, fg, "-");
  else if (key.icon === "volup") iconSpeaker(px, size, fg, "+");
  else if (key.icon === "heard") {
    if (state.monitorSlot) {
      iconEar(px, size, fg, bg);
      centerText(px, size, size * 0.58, String(state.monitorSlot), fg, size >= 90 ? 4 : 3);
    } else {
      iconSpeaker(px, size, fg, "x");
      centerText(px, size, size * 0.62, "JIM", fg, 2);
    }
  } else if (key.icon === "info") {
    const word = slot?.status === "live" ? "JONLI" : slot?.status === "connecting" ? "ULAN" : "YOQ";
    centerText(px, size, size * 0.12, slotId || "", fg, 3);
    centerText(px, size, size * 0.48, word, fg, 1);
    centerText(px, size, size * 0.68, slot?.port ? String(slot.port) : "", fg, 2);
  }
  if (key.label && key.icon !== "folder" && key.icon !== "info" && key.icon !== "heard") {
    const scale = key.label.length > 6 ? 1 : 2;
    centerText(px, size, size - 8 * scale - 3, key.label, fg, scale);
  }
  return px;
}

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}

function writePng(file, rgba, size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  fs.writeFileSync(file, png);
}

function transform(pixels, size, model) {
  const out = Buffer.alloc(pixels.length);
  const sample = (x, y) => {
    const sx = Math.max(0, Math.min(size - 1, x));
    const sy = Math.max(0, Math.min(size - 1, y));
    return pixels.subarray((sy * size + sx) * 4, (sy * size + sx) * 4 + 4);
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sx = x;
      let sy = y;
      if (model.rotate) {
        sx = y;
        sy = size - 1 - x;
      }
      if (model.gen === 2 || model.rtl) {
        sx = size - 1 - sx;
        sy = size - 1 - sy;
      }
      sample(sx, sy).copy(out, (y * size + x) * 4);
    }
  }
  return out;
}

function jpegBytes(pixels, size) {
  return jpeg.encode({ data: pixels, width: size, height: size }, 70).data;
}

function bmpBytes(pixels, size) {
  const row = size * 3;
  const pad = (4 - (row % 4)) % 4;
  const stride = row + pad;
  const pixelBytes = stride * size;
  const header = Buffer.alloc(54);
  header.write("BM", 0);
  header.writeUInt32LE(54 + pixelBytes, 2);
  header.writeUInt32LE(54, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(size, 18);
  header.writeInt32LE(size, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  const body = Buffer.alloc(pixelBytes);
  for (let y = 0; y < size; y++) {
    const srcY = size - 1 - y;
    for (let x = 0; x < size; x++) {
      const s = (srcY * size + x) * 4;
      const d = y * stride + x * 3;
      body[d] = pixels[s + 2];
      body[d + 1] = pixels[s + 1];
      body[d + 2] = pixels[s];
    }
  }
  return Buffer.concat([header, body]);
}

function imagePackets(model, keyIndex, bytes) {
  if (model.split) {
    const mid = Math.floor(bytes.length / 2);
    return [0x01, 0x02].map((part, i) => {
      const packet = Buffer.alloc(model.packet);
      const slice = bytes.subarray(i === 0 ? 0 : mid, i === 0 ? mid : bytes.length);
      packet[0] = 0x02;
      packet[1] = 0x01;
      packet[2] = part;
      packet[4] = i === 1 ? 1 : 0;
      packet[5] = keyIndex + 1;
      slice.copy(packet, 16);
      return packet;
    });
  }
  const header = model.gen === 1 ? 16 : 8;
  const payload = model.packet - header;
  const packets = [];
  for (let part = 0, offset = 0; offset < bytes.length; part++) {
    const chunk = bytes.subarray(offset, offset + payload);
    const packet = Buffer.alloc(model.packet);
    if (model.gen === 1) {
      packet[0] = 0x02;
      packet[1] = 0x01;
      packet[2] = part;
      packet[4] = offset + chunk.length >= bytes.length ? 1 : 0;
      packet[5] = keyIndex + 1;
    } else {
      packet[0] = 0x02;
      packet[1] = 0x07;
      packet[2] = keyIndex;
      packet[3] = offset + chunk.length >= bytes.length ? 1 : 0;
      packet.writeUInt16LE(chunk.length, 4);
      packet.writeUInt16LE(part, 6);
    }
    chunk.copy(packet, header);
    packets.push(packet);
    offset += chunk.length;
  }
  return packets;
}

const pace = new Int32Array(new SharedArrayBuffer(4));

function writeReport(fd, packet) {
  fs.writeSync(fd, packet);
  Atomics.wait(pace, 0, 0, 1);
}

export function startStreamDeck({ engine, hostDev }) {
  let current = null;
  let missingLogged = false;
  const ui = { view: "home", slot: null, mini: 0, more: 0 };
  const root = hostDev || "/host-dev";

  function snapshot() {
    return engine.publicState(true);
  }

  // Encoding a key image is the expensive part and the same pictures come back constantly
  // (meter steps, on/off states), so encoded images are kept and reused.
  const encodedCache = new Map();
  function sendBitmap(raw) {
    const cacheKey = `${current.product}|${createHash("md5").update(raw).digest("hex")}`;
    let encoded = encodedCache.get(cacheKey);
    if (!encoded) {
      const flipped = transform(raw, current.model.icon, current.model);
      encoded = current.model.gen === 1 ? bmpBytes(flipped, current.model.icon) : jpegBytes(flipped, current.model.icon);
      if (encodedCache.size > 600) encodedCache.clear();
      encodedCache.set(cacheKey, encoded);
    }
    for (const packet of imagePackets(current.model, current.fillIndex, encoded)) writeReport(current.fd, packet);
  }

  function paint() {
    if (!current) return;
    const state = snapshot();
    const keys = keysFor(current.model, ui);
    current.keys = keys;
    let changed = 0;
    const size = current.model.icon;
    try {
      if (!current.cleared) {
        const black = canvas(size, [0, 0, 0]);
        for (let i = 0; i < current.model.keys; i++) {
          current.fillIndex = i;
          sendBitmap(black);
        }
        current.cleared = true;
        console.log(`Stream Deck eski rasmlar tozalandi, ${current.model.keys} kalit`);
      }
      const dir = path.join(process.env.DATA_DIR || "/app/data", "deck-keys");
      if (!current.dirMade) {
        fs.mkdirSync(dir, { recursive: true });
        current.dirMade = true;
      }
      const now = Date.now();
      for (let i = 0; i < current.model.keys; i++) {
        const raw = paintKey(size, keys[i] || blank(), state, ui);
        if (current.shown[i] && current.shown[i].equals(raw)) continue;
        current.shown[i] = raw;
        changed += 1;
        // Meter keys change many times a second; keep their debug PNG to one write every 2 s.
        const meterKey = keys[i]?.action === "trk";
        if (!meterKey || now - (current.pngAt[i] || 0) > 2000) {
          current.pngAt[i] = now;
          writePng(path.join(dir, `key-${String(i).padStart(2, "0")}.png`), raw, size);
        }
        current.fillIndex = i;
        sendBitmap(raw);
      }
    } catch (err) {
      console.error(`Stream Deck yozilmadi: ${err.message}`);
      detach();
      return;
    }
    if (changed < current.model.keys) return;
    const page = current.model.keys === 15 ? "flat" : ui.view === "in" ? `folder ${ui.slot}` : "home";
    console.log(
      `DECK_PAINTED model=${current.model.name} product=${current.product.toString(16)} serial=${current.serial || "-"} keys=${current.model.keys} path=${current.path} page=${page} kalit=0-${current.model.keys - 1}`,
    );
  }

  function show() {
    paint();
  }

  function act(key) {
    if (!key || key.action === "blank") return;
    const state = snapshot();
    if (key.action === "open") {
      ui.view = "in";
      ui.slot = key.slot;
      ui.more = 0;
      show();
      return;
    }
    if (key.action === "back") {
      ui.view = "home";
      ui.more = 0;
      show();
      return;
    }
    if (key.action === "mini") {
      ui.view = "home";
      ui.mini = key.page || 0;
      show();
      return;
    }
    if (key.action === "more") {
      ui.more = key.page || 0;
      show();
      return;
    }
    if (key.action === "slot") {
      const slot = state.slots.find((item) => item.id === key.slot);
      if (!slot || !slot.enabled) return;
      if (state.monitorSlot !== key.slot) {
        const track = state.monitorSlot ? state.monitorTrack || 0 : ui.last?.monitorTrack || 0;
        const next = { monitorSlot: key.slot, monitorTrack: track };
        if (state.fullscreen && state.fullscreen !== key.slot) next.fullscreen = key.slot;
        engine.updateSettings(next);
        return;
      }
      engine.updateSettings({ fullscreen: state.fullscreen === key.slot ? null : key.slot });
      return;
    }
    if (key.action === "trk") {
      if (!state.monitorSlot) {
        // Muted: a track key brings the last source (or the first live one) back on that track.
        const back = ui.last?.monitorSlot || (state.slots.find((item) => item.status === "live") || {}).id;
        if (back) engine.updateSettings({ monitorSlot: back, monitorTrack: key.track });
        return;
      }
      engine.updateSettings({ monitorSlot: state.monitorSlot, monitorTrack: state.monitorTrack === key.track ? 0 : key.track });
      return;
    }
    if (key.action === "jim") {
      if (state.monitorSlot) {
        ui.last = { monitorSlot: state.monitorSlot, monitorTrack: state.monitorTrack || 0 };
        engine.updateSettings({ monitorSlot: null, monitorTrack: 0 });
      } else if (ui.last) {
        engine.updateSettings(ui.last);
      }
      return;
    }
    if (key.action === "listen") {
      const same = state.monitorSlot === key.slot && !state.monitorTrack;
      engine.updateSettings(same ? { monitorSlot: null, monitorTrack: 0 } : { monitorSlot: key.slot, monitorTrack: 0 });
      return;
    }
    if (key.action === "track") {
      const same = state.monitorSlot === key.slot && state.monitorTrack === key.track;
      engine.updateSettings(same ? { monitorSlot: null, monitorTrack: 0 } : { monitorSlot: key.slot, monitorTrack: key.track });
      return;
    }
    if (key.action === "mute") {
      engine.updateSettings({ monitorSlot: null, monitorTrack: 0 });
      return;
    }
    if (key.action === "vol") {
      const next = Math.min(1, Math.max(0, Number(state.volume) + key.delta));
      engine.updateSettings({ volume: Math.round(next * 100) / 100 });
      return;
    }
    if (key.action === "fullscreen") {
      engine.updateSettings({ fullscreen: state.fullscreen === key.slot ? null : key.slot });
      return;
    }
    if (key.action === "video") {
      const slot = state.slots.find((item) => item.id === key.slot);
      if (!slot) return;
      engine.updateSlot(slot.id, {
        name: slot.name,
        host: slot.host,
        port: slot.port,
        enabled: !slot.enabled,
        latency: slot.latency,
        streamId: slot.streamId,
      });
    }
  }

  const holdable = (key) => key?.action === "slot" || key?.action === "jim" || (key?.action === "vol" && key.delta < 0);

  // Holding a source key for one second switches that source on or off.
  function hold(key) {
    if (key.action === "vol") {
      screen.setDark(true); // holding "minus" switches the wall dark; any key wakes it
      return;
    }
    if (key.action === "jim") {
      const steps = [2, 4, 6, 8];
      const now = Number(snapshot().layout);
      const next = steps[(steps.indexOf(now) + 1) % steps.length] || 2;
      engine.updateSettings({ layout: next, fullscreen: null });
      return;
    }
    const slot = snapshot().slots.find((item) => item.id === key.slot);
    if (!slot) return;
    engine.updateSlot(slot.id, {
      name: slot.name,
      host: slot.host,
      port: slot.port,
      enabled: !slot.enabled,
      latency: slot.latency,
      streamId: slot.streamId,
    });
  }

  function onKeys(states) {
    const keys = current.keys || [];
    const deck = current;
    for (let i = 0; i < states.length; i++) {
      const down = states[i];
      const was = deck.down[i];
      deck.down[i] = down;
      if (down && !was) {
        deck.downAt[i] = Date.now();
        if (screen.dark) {
          // The first press only wakes the wall; it must not also act.
          screen.setDark(false);
          deck.held[i] = true;
          clearTimeout(deck.holdTimers[i]);
          continue;
        }
        if (holdable(keys[i])) {
          deck.held[i] = false;
          clearTimeout(deck.holdTimers[i]);
          // Layout (JIM) answers after 0.8 s; switching a source off needs a deliberate 1.5 s.
          deck.holdTimers[i] = setTimeout(() => {
            if (current !== deck || !deck.down[i]) return;
            deck.held[i] = true;
            hold(keys[i]);
          }, keys[i].action === "slot" ? 1500 : 800);
        }
      }
      if (!down && was) {
        clearTimeout(deck.holdTimers[i]);
        const pressed = Date.now() - (deck.downAt[i] || 0);
        if (deck.held[i]) deck.held[i] = false;
        else if (holdable(keys[i]) && pressed > 450) {
          /* an abandoned hold: do nothing */
        } else act(keys[i]);
      }
    }
  }

  function readLoop() {
    if (!current) return;
    const buf = Buffer.alloc(1024);
    fs.read(current.fd, buf, 0, buf.length, null, (err, bytes) => {
      if (!current) return;
      if (err) {
        console.error(`Stream Deck o'qilmadi: ${err.message}`);
        detach();
        return;
      }
      let data = buf.subarray(0, bytes);
      if (data[0] === 0x01) data = data.subarray(1);
      if (current.model.gen === 2 && data[0] !== 0) {
        readLoop();
        return;
      }
      const states = [];
      for (let i = 0; i < current.model.keys; i++) {
        const hid = current.model.rtl ? flipIndex(current.model.cols, i) : i;
        states.push(Boolean(data[current.model.keyOffset + hid]));
      }
      onKeys(states);
      readLoop();
    });
  }

  function detach() {
    if (!current) return;
    console.log(`Stream Deck uzildi: ${current.model.name}`);
    try {
      fs.closeSync(current.fd);
    } catch {
      /* already closed */
    }
    current = null;
    ui.view = "home";
    ui.slot = null;
    ui.more = 0;
  }

  function findDeck() {
    let names = [];
    try {
      names = fs.readdirSync(root).filter((name) => name.startsWith("hidraw"));
    } catch {
      return null;
    }
    for (const name of names) {
      const sys = `/sys/class/hidraw/${name}/device/uevent`;
      let text = "";
      try {
        text = fs.readFileSync(sys, "utf8");
      } catch {
        continue;
      }
      const match = text.match(/HID_ID=\w+:[0-9a-fA-F]+:([0-9a-fA-F]+)/);
      if (!match) continue;
      const product = Number.parseInt(match[1], 16);
      const vendorMatch = text.match(/HID_ID=\w+:([0-9a-fA-F]+):/);
      const vendor = vendorMatch ? Number.parseInt(vendorMatch[1], 16) : 0;
      if (vendor !== VENDOR || !MODELS[product]) continue;
      const serial = (text.match(/HID_UNIQ=(.*)/) || [])[1] || "";
      return { path: path.join(root, name), model: MODELS[product], product, serial: serial.trim() };
    }
    return null;
  }

  function attach(found) {
    let fd;
    try {
      fd = fs.openSync(found.path, "r+");
    } catch (err) {
      console.error(`Stream Deck ochilmadi (${found.path}): ${err.message}`);
      return;
    }
    current = { ...found, fd, down: new Array(found.model.keys).fill(false), held: new Array(found.model.keys).fill(false), holdTimers: [], downAt: [], shown: [], pngAt: [], cleared: false, keys: [] };
    ui.view = "home";
    ui.slot = null;
    ui.more = 0;
    missingLogged = false;
    try {
      const fw = execFileSync("hidfeature", [found.path, "100"], { encoding: "utf8" }).trim();
      console.log(`Stream Deck ulandi: ${found.model.name} ${found.path} yorug'lik 100${fw ? ` firmware ${fw}` : ""}`);
    } catch (err) {
      console.log(`Stream Deck ulandi: ${found.model.name} ${found.path}`);
      console.error(`Stream Deck yorug'lik o'rnatilmadi: ${err.stderr || err.message}`);
    }
    paint();
    readLoop();
  }

  function scan() {
    const found = findDeck();
    if (!found) {
      if (current) detach();
      if (!missingLogged) {
        missingLogged = true;
        console.log("Stream Deck ulanmagan");
      }
      return;
    }
    if (current && current.path === found.path) return;
    if (current) detach();
    attach(found);
  }

  engine.on(() => {
    if (current) paint();
  });
  scan();
  const timer = setInterval(scan, 2000);
  // Track keys show the level twice a second. Each key image costs a JPEG encode and a USB
  // write on the main thread, so a faster rate here starves the video loop.
  const meterTimer = setInterval(() => {
    if (!current || current.model.keys !== 15 || !current.cleared) return;
    const keys = current.keys || [];
    const size = current.model.icon;
    let state = null;
    try {
      for (let i = 0; i < keys.length; i++) {
        if (keys[i]?.action !== "trk") continue;
        if (!state) state = snapshot();
        const raw = paintKey(size, keys[i], state, ui);
        if (current.shown[i] && current.shown[i].equals(raw)) continue;
        current.shown[i] = raw;
        current.fillIndex = i;
        sendBitmap(raw);
      }
    } catch (err) {
      console.error(`Stream Deck yozilmadi: ${err.message}`);
      detach();
    }
  }, 500);
  return () => {
    clearInterval(timer);
    clearInterval(meterTimer);
    detach();
  };
}
