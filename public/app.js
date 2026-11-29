const rows = document.querySelector("#rows");
const banner = document.querySelector("#banner");
let state = null;
let built = false;

const STATUS = {
  off: ["O'chiq", ""],
  hidden: ["Yashirin", ""],
  connecting: ["Ulanmoqda", "wait"],
  live: ["Jonli", "live"],
  offline: ["Ulanmagan", "bad"],
  error: ["Xato", "bad"],
};

function showBanner(text) {
  banner.hidden = !text;
  banner.textContent = text || "";
}

async function send(url, body) {
  const res = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Saqlanmadi");
  return data;
}

function listenLabel() {
  const line = document.querySelector("#listen-state");
  if (!state?.monitorSlot) {
    line.textContent = "Kuzatuv yoqilmagan";
    return;
  }
  const slot = state.slots.find((item) => item.id === state.monitorSlot);
  const name = slot ? slot.name : state.monitorSlot;
  line.textContent = state.monitorTrack
    ? `${name}, trek ${state.monitorTrack}`
    : `${name}, barcha trek`;
}

function setListen(slotId, track) {
  const same = state.monitorSlot === slotId && (state.monitorTrack || 0) === track;
  const body = same
    ? { monitorSlot: null, monitorTrack: 0 }
    : { monitorSlot: slotId, monitorTrack: track };
  send("/api/settings", body).then(applyState).catch((err) => showBanner(err.message));
}

function fmtRate(mbps) {
  const n = Number(mbps);
  if (!Number.isFinite(n) || n <= 0) return "--";
  if (n >= 1) return `${n.toFixed(2)} Mbps`;
  return `${Math.round(n * 1000)} kbps`;
}

function fmtTime(ms) {
  const s = Math.max(0, Math.floor(Number(ms) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${p(h)}:${p(m)}:${p(ss)}` : `${p(m)}:${p(ss)}`;
}

function statsText(slot) {
  const s = slot.srt;
  if (!s?.endpoint) return "";
  if (!s.live) return `${s.endpoint}   caller`;
  const res = s.width ? `${s.width}x${s.height}` : "--";
  const fps = Number(s.fps) > 0 ? `${Math.round(Number(s.fps))} fps` : "--";
  const listen = s.monitor ? s.monitor : "ovoz yoqilmagan";
  return [
    `${s.endpoint}   caller`,
    `${res}   ${fps}   video ${fmtRate(s.videoMbps)}   audio ${fmtRate(s.audioMbps)}`,
    `RTT ${Number(s.rttMs).toFixed(1)} ms   loss ${s.lost}   drop ${s.drop}   recv ${s.recv}   rexmit ${s.retrans}`,
    `bandwidth ${fmtRate(s.bandwidthMbps)}   vaqt ${fmtTime(s.timeMs)}   ${listen}`,
  ].join("\n");
}

const sparks = new Map();

function noteSpark(slot) {
  const s = slot.srt;
  if (!s?.live) return;
  const key = `${s.videoMbps}|${s.rttMs}|${s.timeMs}`;
  const rec = sparks.get(slot.id) || { key: "", rate: [], rtt: [] };
  if (rec.key === key) return;
  rec.key = key;
  rec.rate.push(Number(s.videoMbps) || 0);
  rec.rtt.push(Number(s.rttMs) || 0);
  if (rec.rate.length > 48) rec.rate.shift();
  if (rec.rtt.length > 48) rec.rtt.shift();
  sparks.set(slot.id, rec);
}

function drawSpark(canvas, slot) {
  const rec = sparks.get(slot.id);
  if (!canvas || !rec) return;
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#0c0f14";
  ctx.fillRect(0, 0, w, h);
  const line = (values, color) => {
    if (values.length < 2) return;
    const max = Math.max(0.001, ...values);
    ctx.strokeStyle = color;
    ctx.beginPath();
    values.forEach((value, i) => {
      const x = (i / (values.length - 1)) * (w - 2) + 1;
      const y = h - 2 - (Math.max(0, value) / max) * (h - 4);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  };
  line(rec.rate, "#3cba7a");
  line(rec.rtt, "#e8a317");
}

function paintSlot(slot) {
  const row = rows.querySelector(`[data-id="${slot.id}"]`);
  if (!row) return;
  const [label, kind] = STATUS[slot.status] || [slot.status, ""];
  const st = row.querySelector(".st");
  st.textContent = slot.error && slot.status !== "live" ? `${label}` : label;
  st.className = `st ${kind}`;
  st.title = slot.error || "";
  row.querySelector(".listen-in").classList.toggle("on", state.monitorSlot === slot.id && !state.monitorTrack);
  const levels = slot.levels || [0, 0, 0, 0];
  row.querySelectorAll(".tr").forEach((tr, index) => {
    const pct = Math.round(Math.min(1, levels[index] || 0) * 100);
    const fill = tr.querySelector("i");
    fill.style.height = `${pct}%`;
    fill.className = pct > 90 ? "clip" : pct > 70 ? "hot" : "";
    tr.querySelector("button").classList.toggle("on", state.monitorSlot === slot.id && state.monitorTrack === index + 1);
  });
  const stats = row.querySelector(".stats");
  if (stats) stats.textContent = statsText(slot);
  const en = row.querySelector(".en");
  if (document.activeElement !== en) en.checked = slot.enabled;
  row.querySelector(".fs").classList.toggle("on", state.fullscreen === slot.id);
  noteSpark(slot);
  drawSpark(row.querySelector(".spark"), slot);
}

function build() {
  const template = document.querySelector("#slot-row");
  rows.replaceChildren();
  for (const slot of state.slots) {
    const row = document.createElement("div");
    row.className = "row";
    row.dataset.id = slot.id;
    row.appendChild(template.content.cloneNode(true));
    row.querySelector(".n").textContent = slot.id;
    row.querySelector(".en").checked = slot.enabled;
    row.querySelector(".en").setAttribute("aria-label", `Ekran ${slot.id} video`);
    row.querySelector(".host").value = slot.host;
    row.querySelector(".port").value = slot.port;
    const pass = row.querySelector(".pass");
    if (slot.hasPassphrase) {
      pass.dataset.keep = "1";
      pass.placeholder = "saqlangan";
    }
    pass.addEventListener("input", () => {
      pass.dataset.keep = "0";
    });
    const sid = row.querySelector(".sid");
    sid.value = slot.streamId || "";
    const tracks = row.querySelector(".tracks");
    for (let t = 1; t <= 4; t++) {
      const tr = document.createElement("div");
      tr.className = "tr";
      tr.innerHTML = `<span class="meter" aria-hidden="true"><i></i></span><button type="button" aria-label="Trek ${t} ni eshitish">T${t}</button>`;
      tr.querySelector("button").addEventListener("click", () => setListen(slot.id, t));
      tracks.appendChild(tr);
    }
    row.querySelector(".listen-in").addEventListener("click", () => setListen(slot.id, 0));
    row.querySelector(".fs").addEventListener("click", () => {
      send("/api/settings", { fullscreen: state.fullscreen === slot.id ? null : slot.id }).then(applyState).catch((err) => showBanner(err.message));
    });
    row.querySelector(".en").addEventListener("change", (event) => saveRow(slot.id, { enabled: event.target.checked }));
    row.querySelector(".host").addEventListener("change", (event) => saveRow(slot.id, { host: event.target.value.trim() }));
    row.querySelector(".port").addEventListener("change", (event) => saveRow(slot.id, { port: Number(event.target.value) }));
    pass.addEventListener("change", () => saveRow(slot.id, {}));
    sid.addEventListener("change", () => saveRow(slot.id, {}));
    rows.appendChild(row);
    paintSlot(slot);
  }
  built = true;
}

function saveRow(id, patch) {
  const slot = state.slots.find((item) => item.id === id);
  const row = rows.querySelector(`[data-id="${id}"]`);
  const pass = row.querySelector(".pass");
  const body = {
    name: slot.name,
    host: patch.host != null ? patch.host : row.querySelector(".host").value.trim(),
    port: patch.port != null ? patch.port : Number(row.querySelector(".port").value),
    enabled: patch.enabled != null ? patch.enabled : row.querySelector(".en").checked,
    latency: slot.latency,
    streamId: row.querySelector(".sid").value,
  };
  if (!(pass.dataset.keep === "1" && pass.value === "")) body.passphrase = pass.value;
  send(`/api/slots/${id}`, body).then(applyState).catch((err) => showBanner(err.message));
}

function applyState(next) {
  state = next;
  const url = `http://${next.serverIp}:${next.port}`;
  const link = document.querySelector("#open-url");
  link.textContent = url;
  link.href = url;
  const vol = document.querySelector("#volume");
  if (document.activeElement !== vol) {
    vol.value = String(Math.round(next.volume * 100));
    document.querySelector("#volume-val").textContent = String(Math.round(next.volume * 100));
  }
  const pill = document.querySelector("#audio-pill");
  pill.textContent = next.audioOk ? "Dinamik tayyor" : "Dinamik ochilmadi";
  pill.className = next.audioOk ? "on" : "";
  listenLabel();
  if (!built) build();
  else next.slots.forEach(paintSlot);
}

function applyTick(msg) {
  if (!state) return;
  state.audioOk = msg.audioOk;
  state.monitorSlot = msg.monitorSlot;
  state.monitorTrack = msg.monitorTrack || 0;
  if ("fullscreen" in msg) state.fullscreen = msg.fullscreen;
  const pill = document.querySelector("#audio-pill");
  pill.textContent = msg.audioOk ? "Dinamik tayyor" : "Dinamik ochilmadi";
  pill.className = msg.audioOk ? "on" : "";
  listenLabel();
  for (const slot of msg.slots) {
    const local = state.slots.find((item) => item.id === slot.id);
    if (local) Object.assign(local, slot);
    paintSlot(local || slot);
  }
}

let volumeTimer = 0;
document.querySelector("#volume").addEventListener("input", (event) => {
  const value = Number(event.target.value);
  document.querySelector("#volume-val").textContent = String(value);
  clearTimeout(volumeTimer);
  volumeTimer = setTimeout(() => {
    send("/api/settings", { volume: value / 100 }).then(applyState).catch((err) => showBanner(err.message));
  }, 120);
});

document.querySelector("#multi").addEventListener("click", () => {
  send("/api/settings", { fullscreen: null }).then(applyState).catch((err) => showBanner(err.message));
});

fetch("/api/state")
  .then((res) => res.json())
  .then(applyState)
  .catch(() => showBanner("Boshqaruv ulanmadi"));

const events = new EventSource("/api/events");
events.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.type === "state") applyState(msg);
  if (msg.type === "tick") applyTick(msg);
};
events.onerror = () => showBanner("Boshqaruv uzildi");
events.onopen = () => showBanner("");

// Live still of the wall, refreshed once a second while the tab is visible.
const wallImg = document.querySelector("#wall");
function refreshWall() {
  if (!wallImg || document.hidden) return;
  const next = new Image();
  next.onload = () => {
    wallImg.src = next.src;
  };
  next.src = `/api/wall.jpg?t=${Date.now()}`;
}
setInterval(refreshWall, 1000);
refreshWall();

// Layout chooser: only the first N sources decode; the rest are stopped by the server.
const layoutButtons = [...document.querySelectorAll("#layouts button")];
function markLayout() {
  if (!state) return;
  for (const button of layoutButtons) button.classList.toggle("on", Number(button.dataset.layout) === Number(state.layout));
}
for (const button of layoutButtons) {
  button.addEventListener("click", () => {
    send("/api/settings", { layout: Number(button.dataset.layout), fullscreen: null })
      .then(applyState)
      .then(markLayout)
      .catch((err) => showBanner(err.message));
  });
}
setInterval(markLayout, 500);

// Today's matches from the league sheet and how they map onto the sources.
const schedBody = document.querySelector("#sched-table tbody");
function renderSchedule() {
  const sc = state && state.schedule;
  if (!sc) return;
  document.querySelector("#sched-date").textContent = sc.date || "";
  const note = document.querySelector("#sched-note");
  if (sc.today.length) note.textContent = `Bugun ${sc.today.length} ta o'yin`;
  else note.textContent = sc.next ? `Bugun o'yin yo'q. Keyingisi: ${sc.next.date} (${sc.next.count} ta)` : "Bugun o'yin yo'q";
  const auto = document.querySelector("#sched-auto");
  if (document.activeElement !== auto) auto.checked = Boolean(sc.auto);
  const offset = document.querySelector("#sched-offset");
  if (document.activeElement !== offset) offset.value = String(sc.portOffset);
  const table = document.querySelector("#sched-table");
  table.hidden = !sc.today.length;
  schedBody.textContent = "";
  for (const m of sc.today) {
    const tr = document.createElement("tr");
    const cells = [
      [m.time || "—", "num"],
      [m.title, ""],
      [m.round, ""],
      [m.listenPort ? String(m.listenPort) : "port yo'q", "num"],
      [m.listenPort ? `${m.host}:${m.port}` : "—", "num"],
      [m.slot || "—", "num"],
    ];
    for (const [text, cls] of cells) {
      const td = document.createElement("td");
      td.textContent = text;
      if (cls) td.className = cls;
      tr.append(td);
    }
    schedBody.append(tr);
  }
  const status = document.querySelector("#sched-status");
  const when = sc.fetchedAt ? new Date(sc.fetchedAt).toLocaleTimeString() : "";
  const from = sc.source === "sheet" ? `Jadval o'qildi ${when}, ${sc.total} ta o'yin` : sc.source === "cache" ? `Saqlangan nusxa ishlatilmoqda, ${sc.total} ta o'yin` : "Jadval hali o'qilmagan";
  status.textContent = sc.error ? `${from}. Xato: ${sc.error}` : from;
  status.classList.toggle("bad", Boolean(sc.error));
}
document.querySelector("#sched-auto").addEventListener("change", (ev) => {
  send("/api/settings", { auto: ev.target.checked }).then(applyState).then(renderSchedule).catch((err) => showBanner(err.message));
});
document.querySelector("#sched-offset").addEventListener("change", (ev) => {
  send("/api/settings", { portOffset: Number(ev.target.value) }).then(applyState).then(renderSchedule).catch((err) => showBanner(err.message));
});
document.querySelector("#sched-refresh").addEventListener("click", () => {
  fetch("/api/schedule/refresh", { method: "POST" })
    .then((res) => res.json())
    .then(applyState)
    .then(renderSchedule)
    .catch((err) => showBanner(err.message));
});
setInterval(renderSchedule, 1000);
