/** 許可フォルダを横断した素材検索（メディアライブラリ）。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-mediasearch-"));
const projectRoot = path.join(base, "プロジェクト");
const libraryRoot = path.join(base, "素材ライブラリ");
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(path.join(libraryRoot, "夏"), { recursive: true });

process.env.SUKIMA_WORKSPACE = `${projectRoot};${libraryRoot}`;
process.env.SUKIMA_STATE_DIR = path.join(base, "state");
process.env.SUKIMA_SAVE_DIR = path.join(base, "save");

fs.writeFileSync(path.join(projectRoot, "手元.mp4"), "x");
fs.writeFileSync(path.join(libraryRoot, "夏", "海.mp4"), "x");
fs.writeFileSync(path.join(libraryRoot, "夏", "山.mp4"), "x");

const { writeMediaIndex } = await import("../src/mediaIndex.js");
const { searchMedia } = await import("../src/mediaSearch.js");
const ws = await import("../src/workspace.js");

after(() => fs.rmSync(base, { recursive: true, force: true }));

// 海.mp4 に索引を作る（タグと画面の説明を持つ）
writeMediaIndex(path.join(libraryRoot, "夏", "海.mp4"), {
  source: path.join(libraryRoot, "夏", "海.mp4"),
  duration: 12,
  tags: ["海", "夕方"],
  scenes: [{ time: 0, description: "波打ち際を歩く後ろ姿、逆光" }],
  transcript: { text: "今日は海に来ました", segments: [] },
});

test("query 無しなら索引のある素材だけを一覧する", () => {
  const results = searchMedia({});
  assert.deepEqual(results.map((r) => r.path).sort(), ["夏/海.mp4"]);
});

test("ファイル名でも一致する", () => {
  const results = searchMedia({ query: "山" });
  assert.deepEqual(results.map((r) => r.path), ["夏/山.mp4"]);
  assert.equal(results[0].indexed, false);
});

test("画面の説明・文字起こしの中身でも一致する", () => {
  const bySceneDesc = searchMedia({ query: "逆光" });
  assert.deepEqual(bySceneDesc.map((r) => r.path), ["夏/海.mp4"]);
  assert.ok(bySceneDesc[0].snippet.includes("逆光"));

  const byTranscript = searchMedia({ query: "来ました" });
  assert.deepEqual(byTranscript.map((r) => r.path), ["夏/海.mp4"]);
});

test("複数キーワードは AND", () => {
  assert.deepEqual(searchMedia({ query: "海 夕方" }).map((r) => r.path), ["夏/海.mp4"]);
  assert.deepEqual(searchMedia({ query: "海 冬" }).map((r) => r.path), []);
});

test("tags は全部持っているものだけに絞り込む", () => {
  assert.deepEqual(searchMedia({ tags: ["海"] }).map((r) => r.path), ["夏/海.mp4"]);
  assert.deepEqual(searchMedia({ tags: ["海", "無いタグ"] }).map((r) => r.path), []);
});

test("複数の許可フォルダを跨いで探せる", () => {
  // projectRoot と libraryRoot、両方が許可フォルダに入っているので両方から探せる
  assert.deepEqual(ws.listRoots(), [projectRoot, libraryRoot]);
  const results = searchMedia({ query: "海" });
  assert.equal(results[0].root, libraryRoot);
});

test("root を指定すればそこだけに絞れる", () => {
  const results = searchMedia({ root: libraryRoot });
  assert.deepEqual(results.map((r) => r.path).sort(), ["夏/海.mp4"]);

  const empty = searchMedia({ root: projectRoot });
  assert.deepEqual(empty, []);
});

test("許可されていない root は拒否する", () => {
  assert.throws(() => searchMedia({ root: os.tmpdir() }), /許可フォルダの外/);
});
