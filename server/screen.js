// Panel backlight: lets the wall be switched dark (from the Stream Deck) without
// stopping anything. Decoding and audio carry on, so the picture is there on wake.
import fs from "node:fs";

let dark = false;

function write(value) {
  try {
    fs.writeFileSync("/backlight/brightness", `${value}\n`);
    return true;
  } catch {
    return false; // no controllable backlight on this machine
  }
}

export const screen = {
  get dark() {
    return dark;
  },
  // Full brightness, unless the wall was deliberately switched dark.
  keepLit() {
    if (dark) return;
    try {
      write(fs.readFileSync("/backlight/max_brightness", "utf8").trim());
    } catch {
      /* backlight sysfs may be absent */
    }
  },
  setDark(on) {
    if (on) {
      if (!write(0)) return false;
      dark = true;
      return true;
    }
    dark = false;
    this.keepLit();
    return true;
  },
};
