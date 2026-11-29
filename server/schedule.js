// Match schedule from the league's Google Sheet (CSV export).
// Columns: round, date (dd.mm.yyyy), match, local time (HH:MM), hostname, port, stream id.
// The sheet lists the port each match is delivered to (a listener for the incoming signal).
// The wall is caller-only, so it calls the matching local source instead:
//   ports 9960-9979 live on SOURCE_HOST_LOW, every other port on SOURCE_HOST_HIGH,
//   and the caller port is the listed port plus `portOffset`.
import fs from "node:fs";
import path from "node:path";

const HOST_LOW = process.env.SOURCE_HOST_LOW || "192.168.0.89";
const HOST_HIGH = process.env.SOURCE_HOST_HIGH || "192.168.0.214";
const EARLY_MIN = 45; // a port switches to its next match this long before kick-off

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export function toMatches(rows) {
  const out = [];
  for (const r of rows) {
    const date = String(r[1] || "").trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
    const time = String(r[3] || "").trim().match(/^(\d{1,2}):(\d{2})$/);
    const title = String(r[2] || "").replace(/\s+/g, " ").trim();
    if (!date || !title) continue;
    const port = Number(String(r[5] || "").trim());
    out.push({
      round: String(r[0] || "").replace(/\s+/g, " ").trim(),
      date: `${date[1].padStart(2, "0")}.${date[2].padStart(2, "0")}.${date[3]}`,
      sort: `${date[3]}${date[2].padStart(2, "0")}${date[1].padStart(2, "0")}`,
      title,
      time: time ? `${time[1].padStart(2, "0")}:${time[2]}` : "",
      minutes: time ? Number(time[1]) * 60 + Number(time[2]) : 0,
      listenPort: Number.isInteger(port) && port > 0 && port < 65536 ? port : 0,
      streamId: String(r[6] || "").trim(),
    });
  }
  return out;
}

export function sourceFor(listenPort, portOffset) {
  const host = listenPort >= 9960 && listenPort <= 9979 ? HOST_LOW : HOST_HIGH;
  return { host, port: listenPort + portOffset };
}

function dayKey(now) {
  const p = (n) => String(n).padStart(2, "0");
  return { date: `${p(now.getDate())}.${p(now.getMonth() + 1)}.${now.getFullYear()}`, sort: `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` };
}

// What the wall should show right now: one source per port used today, each labelled with
// the match that is on (or next on) that port.
export function viewFor(matches, now, portOffset) {
  const day = dayKey(now);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const today = matches.filter((m) => m.date === day.date).sort((a, b) => a.minutes - b.minutes);
  const byPort = new Map();
  for (const m of today) {
    if (!m.listenPort) continue;
    if (!byPort.has(m.listenPort)) byPort.set(m.listenPort, []);
    byPort.get(m.listenPort).push(m);
  }
  const plan = [...byPort.entries()].map(([listenPort, list]) => {
    let current = list[0];
    for (const m of list) if (m.minutes - EARLY_MIN <= nowMin) current = m;
    return { listenPort, ...sourceFor(listenPort, portOffset), current, matches: list };
  });
  const slotOf = new Map(plan.map((p, i) => [p.listenPort, String(i + 1)]));
  const later = matches.filter((m) => m.sort > day.sort).sort((a, b) => (a.sort === b.sort ? a.minutes - b.minutes : a.sort < b.sort ? -1 : 1));
  const nextDate = later.length ? later[0].date : "";
  return {
    date: day.date,
    plan: plan.slice(0, 8),
    today: today.map((m) => ({
      round: m.round,
      time: m.time,
      title: m.title,
      listenPort: m.listenPort,
      ...(m.listenPort ? sourceFor(m.listenPort, portOffset) : { host: "", port: 0 }),
      slot: slotOf.get(m.listenPort) || "",
    })),
    next: nextDate ? { date: nextDate, count: later.filter((m) => m.date === nextDate).length } : null,
  };
}

export function createSchedule({ dataDir, url }) {
  const cache = path.join(dataDir, "schedule.csv");
  let matches = [];
  const status = { source: "none", fetchedAt: 0, error: "", count: 0 };

  function adopt(text, source) {
    const found = toMatches(parseCsv(text));
    if (!found.length) throw new Error("jadvalda o'yin topilmadi");
    matches = found;
    status.source = source;
    status.count = found.length;
    return found.length;
  }

  function loadCache() {
    try {
      adopt(fs.readFileSync(cache, "utf8"), "cache");
    } catch (err) {
      if (err.code !== "ENOENT") status.error = err.message;
    }
  }

  async function refresh() {
    if (!url) {
      loadCache();
      return false;
    }
    try {
      const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(12000) });
      const type = res.headers.get("content-type") || "";
      if (res.status === 401 || res.status === 403 || /text\/html/i.test(type)) {
        throw new Error("jadval yopiq: uni havola orqali ko'rishga oching");
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      adopt(text, "sheet");
      status.fetchedAt = Date.now();
      status.error = "";
      try {
        const tmp = `${cache}.tmp`;
        fs.writeFileSync(tmp, text);
        fs.renameSync(tmp, cache);
      } catch {
        /* cache is best effort */
      }
      return true;
    } catch (err) {
      status.error = err.name === "TimeoutError" ? "jadval javob bermadi" : err.message;
      // Fall back to the saved copy; it may have been replaced by hand since start-up.
      const kept = status.error;
      loadCache();
      status.error = kept;
      return false;
    }
  }

  loadCache();
  return {
    refresh,
    loadCache,
    status: () => ({ ...status }),
    view: (now, portOffset) => viewFor(matches, now, portOffset),
  };
}
