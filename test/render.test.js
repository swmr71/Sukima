/**
 * 実際に FFmpeg を回す結合テスト。
 * ワークスペースを一時ディレクトリに向けるため、環境変数を先に立ててから src を読み込む。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-test-"));
const saveDir = path.join(workspace, ".save");
process.env.SUKIMA_WORKSPACE = workspace;
process.env.SUKIMA_STATE_DIR = path.join(workspace, ".state"); // 実際の ~/.sukima を汚さない
process.env.SUKIMA_SAVE_DIR = saveDir; // 保存先も素材フォルダとは別に隔離する

const { ffmpeg, probe } = await import("../src/ffmpeg.js");
const { renderEdit } = await import("../src/edit.js");

before(async () => {
  // 5秒・音声付きのテスト素材を作る
  await ffmpeg([
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=5",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=5",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest",
    path.join(workspace, "sample.mp4"),
  ]);
});

after(() => fs.rmSync(workspace, { recursive: true, force: true }));

test("テキストとフェードを1パスで焼き込める", async () => {
  const result = await renderEdit({
    input: "sample.mp4",
    output: "out/edited.mp4",
    texts: [
      { text: "こんにちは、世界！", start: 0.5, end: 3, position: "center", fadeIn: 0.5, fadeOut: 0.5 },
      { text: "記号テスト: 100% 'quoted' \\ [x]", start: 3, end: 5, position: "bottom", box: true },
    ],
    fadeIn: 0.5,
    fadeOut: 1,
    preset: "ultrafast",
  });

  assert.equal(result.output, "out/edited.mp4");
  assert.equal(result.appliedTexts.length, 2);
  assert.equal(result.audioFaded, true);
  assert.ok(Math.abs(result.duration - 5) < 0.3, `長さが変わっている: ${result.duration}`);
  assert.equal(result.resolution, "320x240");

  const info = await probe(path.join(saveDir, "out/edited.mp4"));
  assert.equal(info.hasAudio, true);
});

test("既存ファイルは overwrite なしでは上書きしない", async () => {
  const args = { input: "sample.mp4", output: "guard.mp4", fadeIn: 0.2, preset: "ultrafast" };
  await renderEdit(args);
  await assert.rejects(() => renderEdit(args), /既に存在します/);
  await renderEdit({ ...args, overwrite: true });
});

test("保存先フォルダの外へは書き出せない", async () => {
  await assert.rejects(
    () => renderEdit({ input: "sample.mp4", output: "../escape.mp4", fadeIn: 0.2 }),
    /保存先フォルダの外/
  );
});

test("動画より長いテキストは弾く", async () => {
  await assert.rejects(
    () => renderEdit({ input: "sample.mp4", output: "bad.mp4", texts: [{ text: "はみ出し", start: 4, end: 30 }] }),
    /動画の長さ/
  );
});

test("フェードが動画より長い場合は弾く", async () => {
  await assert.rejects(
    () => renderEdit({ input: "sample.mp4", output: "bad2.mp4", fadeIn: 4, fadeOut: 4 }),
    /動画の長さ/
  );
});
