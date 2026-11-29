// Anti-aliased text from a prebuilt glyph atlas (tools/mkatlas.py -> fonts/).
// Colours are written in the caller's byte order: BGR for the framebuffer, RGB for deck keys.
import fs from "node:fs";

const dir = new URL("./fonts/", import.meta.url);
const meta = JSON.parse(fs.readFileSync(new URL("fonts.json", dir), "utf8"));
const bin = fs.readFileSync(new URL("fonts.bin", dir));

export function fontHeight(name) {
  return meta[name].height;
}

export function measure(name, text, spacing = 0) {
  const glyphs = meta[name].glyphs;
  let w = 0;
  let n = 0;
  for (const ch of String(text)) {
    const g = glyphs[ch];
    if (!g) continue;
    w += g[2];
    n += 1;
  }
  return n > 1 ? w + spacing * (n - 1) : w;
}

// (x, y) is the top-left of the line box. Returns the x after the last glyph.
export function drawText(buf, stride, bw, bh, x, y, text, name, color, spacing = 0) {
  const font = meta[name];
  const glyphs = font.glyphs;
  const gh = font.height;
  const c0 = color[0];
  const c1 = color[1];
  const c2 = color[2];
  let cx = Math.round(x);
  const top = Math.round(y);
  for (const ch of String(text)) {
    const g = glyphs[ch];
    if (!g) continue;
    const off = g[0];
    const gw = g[1];
    const gx = cx + g[3];
    for (let row = 0; row < gh; row++) {
      const py = top + row;
      if (py < 0 || py >= bh) continue;
      const src = off + row * gw;
      const dst = py * stride;
      for (let col = 0; col < gw; col++) {
        const a = bin[src + col];
        if (!a) continue;
        const px = gx + col;
        if (px < 0 || px >= bw) continue;
        const o = dst + px * 4;
        if (a === 255) {
          buf[o] = c0;
          buf[o + 1] = c1;
          buf[o + 2] = c2;
        } else {
          buf[o] += ((c0 - buf[o]) * a) >> 8;
          buf[o + 1] += ((c1 - buf[o + 1]) * a) >> 8;
          buf[o + 2] += ((c2 - buf[o + 2]) * a) >> 8;
        }
      }
    }
    cx += g[2] + spacing;
  }
  return cx;
}

export function drawTextRight(buf, stride, bw, bh, right, y, text, name, color, spacing = 0) {
  const x = right - measure(name, text, spacing);
  drawText(buf, stride, bw, bh, x, y, text, name, color, spacing);
  return x;
}

export function drawTextCenter(buf, stride, bw, bh, cx, y, text, name, color, spacing = 0) {
  const x = Math.round(cx - measure(name, text, spacing) / 2);
  drawText(buf, stride, bw, bh, x, y, text, name, color, spacing);
  return x;
}
