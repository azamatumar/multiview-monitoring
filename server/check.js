import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { applySettings, applySlotUpdate } from "./validate.js";
import { assertCallerArgs, buildCallerUrl, buildFfmpegArgs } from "./srt.js";
import { readFrames } from "./engine.js";

const prev = {
  id: "1",
  name: "Ekran 1",
  enabled: false,
  host: "",
  port: 9000,
  latency: 200,
  passphrase: "",
  pbkeylen: 16,
  streamId: "",
};

const denied = applySlotUpdate(prev, { mode: "listener", enabled: true, host: "10.0.0.5", port: 9000 });
assert.equal(denied.error, "Faqat caller rejimi qo'llaniladi");

const pasted = applySlotUpdate(prev, {
  enabled: true,
  host: "srt://10.1.1.8:4200?mode=listener&latency=200000",
});
assert.match(pasted.error, /caller/);

const ok = applySlotUpdate(prev, {
  enabled: true,
  name: "Kamera 1",
  host: "192.168.0.20",
  port: 9001,
  latency: 180,
  passphrase: "supersecret1",
  pbkeylen: 16,
  streamId: "live",
});
assert.equal(ok.error, undefined);
assert.equal(ok.slot.host, "192.168.0.20");
const url = buildCallerUrl(ok.slot);
assert.match(url, /^srt:\/\/192\.168\.0\.20:9001\?/);
assert.match(url, /mode=caller/);
assert.doesNotMatch(url, /listener|rendezvous/);
const args = buildFfmpegArgs({ url, width: 480, height: 516, tracks: [2, 1] });
assertCallerArgs(args, url);
assert.ok(!args.includes("libx264"));
assert.ok(!args.includes("aac"));
assert.ok(!args.includes("mpegts"));
assert.ok(!args.join(" ").includes("amix"));
assert.doesNotMatch(args.join(" "), /fps=\d+/);
assert.equal(args[args.indexOf("-thread_queue_size") + 1], "8");
assert.equal(args[args.indexOf("-analyzeduration") + 1], "20000");
assert.equal(args[args.indexOf("-max_interleave_delta") + 1], "0");
assert.match(url, /latency=180000/);
assert.doesNotMatch(args.join(" "), /(^|\s)-r\s+(?:[0-9]|1[0-9]|2[0-4])(?:\s|$)/);
assert.match(args.join("\n"), /\[0:a:0\]/);
assert.match(args.join("\n"), /\[0:a:1\]/);
assert.ok(args.includes("pipe:3"));
assert.ok(args.includes("pipe:4"));
assert.ok(args.includes("pipe:7"));
assert.deepEqual(
  args.filter((arg, i) => args[i - 1] === "-f"),
  ["rawvideo", "s16le", "s16le"],
);
const silent = buildFfmpegArgs({ url, width: 320, height: 180, tracks: [] });
assertCallerArgs(silent, url);
assert.deepEqual(
  silent.filter((arg, i) => silent[i - 1] === "-f"),
  ["rawvideo"],
);

const layout = applySettings({ layout: 3 });
assert.match(layout.error, /Joylashuv/);
const settings = applySettings({ layout: 8, volume: 2, monitorSlot: "3", monitorTrack: 2 });
assert.equal(settings.settings.layout, 8);
assert.equal(settings.settings.volume, 1);
assert.equal(settings.settings.monitorSlot, "3");
assert.equal(settings.settings.monitorTrack, 2);
assert.match(applySettings({ monitorTrack: 5 }).error, /Trek/);
const secret = applySlotUpdate(ok.slot, {
  enabled: true,
  host: ok.slot.host,
  port: ok.slot.port,
  passphrase: "supersecret1",
  streamId: "news",
});
const secretUrl = buildCallerUrl(secret.slot);
assert.match(secretUrl, /passphrase=supersecret1/);
assert.match(secretUrl, /pbkeylen=16/);
assert.match(secretUrl, /streamid=news/);
const cleared = applySlotUpdate(secret.slot, {
  enabled: true,
  host: ok.slot.host,
  port: ok.slot.port,
  passphrase: "",
  streamId: "",
});
assert.equal(cleared.slot.passphrase, "");
assert.equal(cleared.slot.streamId, "");
assert.doesNotMatch(buildCallerUrl(cleared.slot), /passphrase|streamid/);
assert.equal(applySettings({ fullscreen: "4" }).settings.fullscreen, "4");
assert.equal(applySettings({ fullscreen: null }).settings.fullscreen, null);

const frameBytes = 16;
const first = Buffer.from([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
const second = Buffer.from([2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2]);
const third = Buffer.alloc(frameBytes, 4);
const input = new PassThrough();
const got = [];
readFrames(input, frameBytes, (frame, count) => got.push([frame[0], count, frame.length]));
input.write(first.subarray(0, 7));
input.write(Buffer.concat([first.subarray(7), second, third.subarray(0, 4)]));
assert.deepEqual(got, [[2, 2, frameBytes]]);
input.write(third.subarray(4));
assert.deepEqual(got, [
  [2, 2, frameBytes],
  [4, 1, frameBytes],
]);
assert.equal(got[1][0], third[0]);

console.log("check ok");
