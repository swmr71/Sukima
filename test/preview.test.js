import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-preview-test-"));
const saveDir = path.join(workspace, ".save");
process.env.SUKIMA_WORKSPACE = workspace;
process.env.SUKIMA_STATE_DIR = path.join(workspace, ".state"); // 実際の ~/.sukima を汚さない
process.env.SUKIMA_SAVE_DIR = saveDir; // 保存先も素材フォルダとは別に隔離する

const { ffmpeg } = await import("../src/ffmpeg.js");
const { buildTimeline, formatTime, previewFrames, sampleTimes } = await import("../src/preview.js");

before(async () => {
  await ffmpeg([
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=6",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    path.join(workspace, "sample.mp4"),
  ]);
});

after(() => fs.rmSync(workspace, { recursive: true, force: true }));

test("formatTime は分:秒.1 で返す", () => {
  assert.equal(formatTime(0), "0:00.0");
  assert.equal(formatTime(9.44), "0:09.4");
  assert.equal(formatTime(75.2), "1:15.2");
});

test("sampleTimes は各コマの中央を等間隔に取る", () => {
  assert.deepEqual(sampleTimes(8, 4), [1, 3, 5, 7]);
  assert.deepEqual(sampleTimes(0, 3), [0]);
});

test("preview_timeline がコンタクトシートを作る", async () => {
  const result = await buildTimeline({ input: "sample.mp4", count: 6, columns: 3, thumbWidth: 160 });
  assert.equal(result.grid, "3x2");
  assert.equal(result.times.length, 6);
  assert.ok(result.base64.length > 1000, "画像が空");
  // JPEG のマジックナンバー
  assert.equal(Buffer.from(result.base64, "base64").subarray(0, 2).toString("hex"), "ffd8");
});

test("コマ数が格子に足りなくてもタイムラインが作れる", async () => {
  const result = await buildTimeline({ input: "sample.mp4", count: 5, columns: 3, thumbWidth: 120 });
  assert.equal(result.grid, "3x2");
  assert.equal(result.times.length, 5);
  assert.ok(result.base64.length > 1000);
});

test("preview_frame は指定時刻の画像を返し、保存もできる", async () => {
  const result = await previewFrames({ input: "sample.mp4", times: [1, 4.5], width: 200, save: "shots/check.jpg" });
  assert.deepEqual(result.frames.map((f) => f.time), [1, 4.5]);
  assert.deepEqual(result.saved, ["shots/check-0.jpg", "shots/check-1.jpg"]);
  for (const f of result.frames) assert.ok(f.base64.length > 500);
  assert.ok(fs.existsSync(path.join(saveDir, "shots/check-1.jpg")));
});

test("preview_frame は時刻を省略すると真ん中を返す", async () => {
  const result = await previewFrames({ input: "sample.mp4" });
  assert.equal(result.frames.length, 1);
  assert.equal(result.frames[0].time, 3);
});

test("動画の長さを超えた時刻は弾く", async () => {
  await assert.rejects(() => previewFrames({ input: "sample.mp4", times: [99] }), /動画の長さ/);
});
