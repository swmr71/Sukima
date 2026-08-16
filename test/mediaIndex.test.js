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

const { hasMediaIndex, mergeScenes, readMediaIndex, readMediaIndexAt, sceneTimes, writeMediaIndex } = await import(
  "../src/mediaIndex.js"
);
const { execFileSync } = await import("node:child_process");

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
  assert.equal(saved.root, workspace);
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

test("許可フォルダの外は索引にできない", () => {
  assert.throws(() => writeMediaIndex("../escape.mp4", {}), /許可フォルダの外/);
});

test("ワークスペースの外（別の許可フォルダ）にある素材も索引にできる", () => {
  // プロジェクト（いまのワークスペース）と素材を分けても、索引は素材の隣に付く
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-mediaindex-other-"));
  fs.writeFileSync(path.join(other, "海.mp4"), "x");
  process.env.SUKIMA_WORKSPACE = `${workspace};${other}`;
  // envRoots はプロセス起動時に1回だけ読まれるので、別プロセスで確かめる
  const script = `
    const mi = await import(${JSON.stringify(new URL("../src/mediaIndex.js", import.meta.url).href)});
    const saved = mi.writeMediaIndex(process.argv[1], { source: process.argv[1], scenes: [], transcript: null });
    console.log(JSON.stringify(saved));
    console.log(JSON.stringify(mi.readMediaIndex(process.argv[1])));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script, path.join(other, "海.mp4")], {
    env: { ...process.env, SUKIMA_WORKSPACE: `${workspace};${other}` },
    encoding: "utf8",
  }).trim().split("\n");

  const saved = JSON.parse(out[0]);
  assert.equal(saved.root, other);
  assert.equal(saved.path, ".sukima/media/海.mp4.json");
  assert.equal(JSON.parse(out[1]).source, path.join(other, "海.mp4"));

  // 索引は素材の隣（other 側）に置かれ、いまのワークスペース側には作られない
  assert.ok(fs.existsSync(path.join(other, ".sukima/media/海.mp4.json")));
  assert.ok(!fs.existsSync(path.join(workspace, ".sukima/media/海.mp4.json")));

  fs.rmSync(other, { recursive: true, force: true });
});

test("readMediaIndexAt はワークスペースに関係なく直接読める", () => {
  const abs = readMediaIndexAt(workspace, "素材/a.mp4");
  assert.equal(abs.source, "素材/a.mp4");
  assert.equal(readMediaIndexAt(workspace, "無い.mp4"), null);
});
