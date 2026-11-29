export const LAYOUTS = [1, 2, 4, 6, 8];
export const HEADER = 44;
const GAP = 8;

export function layoutNeeded(id) {
  const n = Number(id);
  if (n <= 1) return 1;
  if (n <= 2) return 2;
  if (n <= 4) return 4;
  if (n <= 6) return 6;
  return 8;
}

// Split one cell into a true 16:9 picture and an info panel. The panel goes under
// the picture, or beside it when that leaves a clearly larger picture.
function split(x, y, w, h) {
  const fullH = Math.floor((w * 9) / 16);
  const bottomH = Math.min(h - 150, fullH);
  const bottomW = bottomH === fullH ? w : Math.floor((bottomH * 16) / 9);
  const sideAvail = w - 260;
  const sideH = Math.min(h, Math.floor((sideAvail * 9) / 16));
  const sideW = Math.floor((sideH * 16) / 9);
  if (sideW > 0 && sideW * sideH > bottomW * bottomH * 1.15) {
    return {
      mode: "side",
      pic: { x, y: y + Math.floor((h - sideH) / 2), w: sideW, h: sideH },
      panel: { x: x + sideW, y, w: w - sideW, h },
    };
  }
  return {
    mode: "bottom",
    pic: { x: x + Math.floor((w - bottomW) / 2), y, w: bottomW, h: bottomH },
    panel: { x, y: y + bottomH, w, h: h - bottomH },
  };
}

export function tileGrid(layout, width, height) {
  const n = LAYOUTS.includes(layout) ? layout : 8;
  const cols = n === 1 ? 1 : n === 2 ? 2 : n === 6 ? 3 : n === 8 ? 4 : 2;
  const rows = n <= 2 ? 1 : 2;
  const areaH = height - HEADER;
  const tw = Math.floor((width - GAP * (cols + 1)) / cols) & ~1;
  const th = Math.floor((areaH - GAP * (rows + 1)) / rows) & ~1;
  const tiles = [];
  for (let i = 0; i < n; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    const x = GAP + c * (tw + GAP);
    const y = HEADER + GAP + r * (th + GAP);
    tiles.push({ index: i, id: String(i + 1), x, y, w: tw, h: th, ...split(x, y, tw, th) });
  }
  return { cols, rows, tiles, header: HEADER };
}

// One large 16:9 picture, a strip of the other sources under it and a monitoring rail on the right.
export function fullscreenTile(width, height) {
  const railW = 312;
  const stripH = 121;
  const x = GAP;
  const y = HEADER + GAP;
  const maxW = width - GAP * 3 - railW;
  const maxH = height - y - GAP * 2 - stripH;
  const h = Math.min(maxH, Math.floor((maxW * 9) / 16));
  const w = Math.min(maxW, Math.floor((h * 16) / 9));
  return {
    x,
    y,
    w,
    h,
    strip: { x, y: y + h + GAP, w, h: height - (y + h + GAP) - GAP },
    panel: { x: x + w + GAP, y, w: width - (x + w + GAP) - GAP, h: height - y - GAP },
  };
}
