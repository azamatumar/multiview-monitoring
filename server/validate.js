const HOST_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}|[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)$/;

function badMode(value) {
  return /mode\s*=\s*(listener|rendezvous)/i.test(String(value || ""));
}

export function applySlotUpdate(prev, body) {
  if (!body || typeof body !== "object") return { error: "Noto'g'ri so'rov" };
  if (body.mode != null && String(body.mode).toLowerCase() !== "caller") {
    return { error: "Faqat caller rejimi qo'llaniladi" };
  }

  let host = String(body.host ?? prev.host ?? "").trim();
  let port = body.port != null ? Number(body.port) : Number(prev.port);
  let latency = body.latency != null ? Number(body.latency) : Number(prev.latency);
  let passphrase = prev.passphrase || "";
  let streamId = body.streamId != null ? String(body.streamId) : String(prev.streamId || "");
  let pbkeylen = body.pbkeylen != null ? Number(body.pbkeylen) : Number(prev.pbkeylen || 16);

  if (badMode(host) || badMode(streamId)) {
    return { error: "Faqat caller rejimi qo'llaniladi" };
  }

  if (host.toLowerCase().startsWith("srt://")) {
    let parsed;
    try {
      parsed = new URL(host);
    } catch {
      return { error: "SRT manzil noto'g'ri" };
    }
    const mode = (parsed.searchParams.get("mode") || "caller").toLowerCase();
    if (mode !== "caller") return { error: "Faqat caller rejimi qo'llaniladi" };
    host = parsed.hostname;
    if (parsed.port) port = Number(parsed.port);
    const lat = parsed.searchParams.get("latency");
    if (lat != null && lat !== "") {
      let n = Number(lat);
      if (Number.isFinite(n) && n > 8000) n = Math.round(n / 1000);
      latency = n;
    }
    const pw = parsed.searchParams.get("passphrase");
    if (pw) passphrase = pw;
    const sid = parsed.searchParams.get("streamid");
    if (sid) streamId = sid;
    const klen = parsed.searchParams.get("pbkeylen");
    if (klen) pbkeylen = Number(klen);
  }

  if (body.clearPassphrase) passphrase = "";
  else if (typeof body.passphrase === "string") {
    passphrase = body.passphrase;
    if (passphrase) pbkeylen = 16;
  }

  const name =
    String(body.name ?? prev.name ?? "")
      .replace(/[\r\n\t]/g, " ")
      .trim()
      .slice(0, 40) || prev.name;
  const enabled = Boolean(body.enabled);

  if (host !== "" && !HOST_RE.test(host)) return { error: "IP manzil noto'g'ri" };
  if (enabled && !host) return { error: "IP manzil kerak" };
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { error: "Port 1–65535 oralig'ida bo'lishi kerak" };
  }
  if (!Number.isInteger(latency) || latency < 20 || latency > 8000) {
    return { error: "Kechikish 20–8000 ms" };
  }
  if (passphrase && (passphrase.length < 10 || passphrase.length > 79)) {
    return { error: "SRT maxfiy so'z 10–79 belgi" };
  }
  if (![16, 24, 32].includes(pbkeylen)) return { error: "Kalit uzunligi 16, 24 yoki 32" };
  streamId = streamId.replace(/[\r\n]/g, "").slice(0, 512);

  return {
    slot: {
      id: prev.id,
      name,
      enabled,
      host,
      port,
      latency,
      passphrase,
      pbkeylen,
      streamId,
    },
  };
}

export function applySettings(body) {
  if (!body || typeof body !== "object") return { error: "Noto'g'ri so'rov" };
  const next = {};
  if (body.layout != null) {
    const layout = Number(body.layout);
    if (![1, 2, 4, 6, 8].includes(layout)) return { error: "Joylashuv 1, 2, 4, 6 yoki 8" };
    next.layout = layout;
  }
  if (body.volume != null) {
    const volume = Number(body.volume);
    if (!Number.isFinite(volume)) return { error: "Ovoz noto'g'ri" };
    next.volume = Math.min(1, Math.max(0, volume));
  }
  if ("monitorSlot" in body) {
    if (body.monitorSlot == null || body.monitorSlot === "") next.monitorSlot = null;
    else {
      const id = String(body.monitorSlot);
      if (!/^[1-8]$/.test(id)) return { error: "Noto'g'ri ekran" };
      next.monitorSlot = id;
    }
  }
  if ("fullscreen" in body) {
    if (body.fullscreen == null || body.fullscreen === "") next.fullscreen = null;
    else {
      const id = String(body.fullscreen);
      if (!/^[1-8]$/.test(id)) return { error: "Noto'g'ri ekran" };
      next.fullscreen = id;
    }
  }
  if ("monitorTrack" in body) {
    if (body.monitorTrack == null || body.monitorTrack === "" || Number(body.monitorTrack) === 0) {
      next.monitorTrack = 0;
    } else {
      const track = Number(body.monitorTrack);
      if (![1, 2, 3, 4].includes(track)) return { error: "Trek 1–4" };
      next.monitorTrack = track;
    }
  }
  if ("auto" in body) next.auto = Boolean(body.auto);
  if ("portOffset" in body) {
    const offset = Number(body.portOffset);
    if (![0, 1].includes(offset)) return { error: "Port siljishi 0 yoki 1" };
    next.portOffset = offset;
  }
  return { settings: next };
}
