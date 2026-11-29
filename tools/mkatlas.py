# Renders the wall's glyph atlas. Run in a Debian container with
# python3-pil, fonts-inter and fonts-jetbrains-mono; writes fonts.json + fonts.bin.
import glob, json, sys
from PIL import Image, ImageDraw, ImageFont

out = sys.argv[1]
def find(pat):
    hits = sorted(glob.glob("/usr/share/fonts/**/" + pat, recursive=True))
    if not hits: raise SystemExit("font missing: " + pat)
    return hits[0]
INTER = {"m": find("Inter-Medium.*"), "s": find("Inter-SemiBold.*"), "b": find("Inter-Bold.*")}
MONO = {"r": find("JetBrainsMono-Regular.*"), "m": find("JetBrainsMono-Medium.*"), "b": find("JetBrainsMono-Bold.*")}
# Latin, Cyrillic (Russian + Uzbek Cyrillic) and the punctuation match titles use.
ASCII = (
    "".join(chr(c) for c in range(32, 127))
    + "\u00d7\u00b7\u2212"
    + "".join(chr(c) for c in range(0x0410, 0x0450))
    + "\u0401\u0451\u040e\u045e\u049a\u049b\u0492\u0493\u04b2\u04b3"
    + "\u2014\u2013\u2026\u00ab\u00bb\u2116\u02bb\u02bc\u2018\u2019"
)
DIGITS = "0123456789"
FONTS = {
  "ui10b": (INTER["b"], 10, ASCII), "ui11b": (INTER["b"], 11, ASCII), "ui12b": (INTER["b"], 12, ASCII),
  "ui13": (INTER["m"], 13, ASCII), "ui14": (INTER["m"], 14, ASCII), "ui14b": (INTER["s"], 14, ASCII),
  "ui15b": (INTER["b"], 15, ASCII), "ui20b": (INTER["s"], 20, ASCII), "ui22b": (INTER["b"], 22, ASCII),
  "ui24b": (INTER["s"], 24, ASCII), "ui28b": (INTER["b"], 28, ASCII), "ui34": (INTER["m"], 34, ASCII),
  "ui40b": (INTER["b"], 40, DIGITS), "ui44b": (INTER["b"], 44, DIGITS), "ui120b": (INTER["b"], 120, DIGITS),
  "mono11": (MONO["r"], 11, ASCII), "mono12": (MONO["r"], 12, ASCII), "mono13": (MONO["r"], 13, ASCII),
  "mono12b": (MONO["b"], 12, ASCII), "mono15b": (MONO["b"], 15, ASCII), "mono16": (MONO["r"], 16, ASCII),
  "mono18": (MONO["r"], 18, ASCII), "mono20": (MONO["m"], 20, ASCII), "mono24": (MONO["m"], 24, ASCII),
  "mono30": (MONO["m"], 30, ASCII),
}
blob = bytearray(); meta = {}
for name, (path, size, chars) in FONTS.items():
    font = ImageFont.truetype(path, size)
    ascent, descent = font.getmetrics()
    h = ascent + descent
    glyphs = {}
    for ch in chars:
        adv = int(round(font.getlength(ch)))
        x0, _, x1, _ = font.getbbox(ch)
        left = min(0, x0)
        w = max(adv, x1) - left
        if w <= 0: w = 1
        img = Image.new("L", (w, h), 0)
        ImageDraw.Draw(img).text((-left, 0), ch, font=font, fill=255)
        glyphs[ch] = [len(blob), w, adv, left]
        blob += img.tobytes()
    meta[name] = {"size": size, "height": h, "ascent": ascent, "glyphs": glyphs}
open(out + "/fonts.bin", "wb").write(bytes(blob))
json.dump(meta, open(out + "/fonts.json", "w"), ensure_ascii=True, separators=(",", ":"))
print("fonts", len(meta), "bytes", len(blob), INTER, MONO)
