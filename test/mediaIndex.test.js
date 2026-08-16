/** 素材ごとの索引（.sukima/media/）。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-mediaindex-"));
process.env.SUKIMA_WORKSPACE = workspace;
process.env.SUKIMA_STATE_DIR = path.join(workspace, ".state"); // 実際の ~/.sukima を汚さない

fs.mkdirSync(path.join(workspace, "素材"), { recursive: true });
fs.writeFileSync(path.join(workspace, "素材", "a.mp4"), "x");
fs.writeFileSync(path.join(workspace, "素材", "b.mp4"), "x");

const { hasMediaIndex, mergeScenes, readMediaIndex, sceneTimes, writeMediaIndex } = await import(
  "../src/mediaIndex.js"
);

after(() => fs.rmSync(workspace, { recursive: true, force: true }));

test("sceneTimes は interval ごとに区切る", () => {
  assert.deepEqual(sceneTimes(40, 15), [0, 15, 30]);
  assert.deepEqual(sceneTimes(15, 15), [0]);
  assert.deepEqual(sceneTimes(0, 15), [0]);
});

test("mergeScenes は同じ time の説明を保持する", () => {
  const previous = [
    { time: 0, description: "海辺" },
    { time: 15, description: null },
  ];
  const merged = mergeScenes([0, 15, 30], previous);
  assert.deepEqual(merged, [
    { time: 0, description: "海辺" },
    { time: 15, description: null },
    { time: 30, description: null },
  ]);
});

test("mergeScenes は interval が変わって時刻がずれたら引き継がない", () => {
  const previous = [{ time: 0, description: "海辺" }];
  const merged = mergeScenes([0, 10, 20], previous);
  assert.equal(merged[0].description, "海辺"); // 0 は一致するので残る
  assert.equal(merged[1].description, null); // 10 は新規
});

test("保存して読み戻せる。パスはサブフォルダ構造を保つ", () => {
  const index = {
    source: "素材/a.mp4",
    duration: 40,
    scenes: [{ time: 0, description: null }],
    transcript: null,
  };
  const saved = writeMediaIndex("素材/a.mp4", index);
  assert.equal(saved.path, ".sukima/media/素材/a.mp4.json");
  assert.deepEqual(readMediaIndex("素材/a.mp4"), index);
});

test("索引が無ければ null", () => {
  assert.equal(readMediaIndex("素材/b.mp4"), null);
});

test("hasMediaIndex で有無だけ確認できる", () => {
  assert.equal(hasMediaIndex("素材/b.mp4"), false);
  writeMediaIndex("素材/b.mp4", { source: "素材/b.mp4", scenes: [], transcript: null });
  assert.equal(hasMediaIndex("素材/b.mp4"), true);
});

test("ワークスペースの外は索引にできない", () => {
  assert.throws(() => writeMediaIndex("../escape.mp4", {}), /ワークスペースの外/);
});
