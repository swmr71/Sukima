/** プロジェクトの保存と、変更の通知。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-store-test-"));
process.env.SUKIMA_WORKSPACE = workspace;
process.env.SUKIMA_STATE_DIR = path.join(workspace, ".state"); // 実際の ~/.sukima を汚さない
process.env.SUKIMA_SAVE_DIR = path.join(workspace, ".save"); // 保存先も素材フォルダとは別に隔離する

const store = await import("../src/store.js");

after(() => fs.rmSync(workspace, { recursive: true, force: true }));

const sample = (name = "テスト") => ({
  layers: [{ name, clips: [{ type: "video", source: "a.mp4", start: 0, duration: 2 }] }],
});

test("保存して読み戻せる", () => {
  const result = store.writeProject("current", sample());
  assert.equal(result.name, "current");
  assert.equal(result.path, "current.json");
  assert.deepEqual(store.readProject("current"), sample());
});

test("未保存のプロジェクトは null（例外にしない）", () => {
  assert.equal(store.readProject("まだ無い"), null);
  assert.equal(store.projectExists("まだ無い"), false);
});

test("編集途中の空プロジェクトも保存できる", () => {
  store.writeProject("空", { layers: [] });
  assert.deepEqual(store.readProject("空"), { layers: [] });
});

test("layers が無いものは弾く", () => {
  assert.throws(() => store.writeProject("だめ", { foo: 1 }), /layers がありません/);
  assert.throws(() => store.writeProject("だめ", null), /オブジェクトで渡して/);
});

test("パス区切りを含む名前は弾く", () => {
  for (const bad of ["../escape", "a/b", "a\\b", ".", ""]) {
    assert.throws(() => store.writeProject(bad, sample()), /プロジェクト名/);
  }
});

test("一覧は新しい順", async () => {
  store.writeProject("古い", sample());
  await new Promise((r) => setTimeout(r, 1100)); // mtime は秒単位のことがある
  store.writeProject("新しい", sample());
  const names = store.listProjects().map((p) => p.name);
  assert.ok(names.indexOf("新しい") < names.indexOf("古い"), names.join(", "));
});

test("削除できる", () => {
  store.writeProject("消す", sample());
  assert.equal(store.deleteProject("消す"), true);
  assert.equal(store.deleteProject("消す"), false);
});

test("上書きされても1つ前に戻せる", () => {
  store.writeProject("戻す", sample("元の版"));
  store.writeProject("戻す", { layers: [] }); // 空で塗り潰してしまった
  assert.deepEqual(store.readProject("戻す"), { layers: [] });

  assert.deepEqual(store.restoreProject("戻す"), sample("元の版"));
  assert.deepEqual(store.readProject("戻す"), sample("元の版"));

  // 戻した操作自体も控えが残るので、戻しすぎたら戻し返せる
  assert.deepEqual(store.restoreProject("戻す"), { layers: [] });
});

test("控えが無ければ null", () => {
  assert.equal(store.restoreProject("控えなし"), null);
});

test("同じ内容の保存では控えを上書きしない", () => {
  store.writeProject("据え置き", sample("大事な版"));
  store.writeProject("据え置き", { layers: [] });
  store.writeProject("据え置き", { layers: [] }); // 空を2回保存しても
  assert.deepEqual(store.restoreProject("据え置き"), sample("大事な版")); // 大事な版は残る
});

test("控えは一覧に混ざらない", () => {
  store.writeProject("控え確認", sample());
  store.writeProject("控え確認", { layers: [] });
  const names = store.listProjects().map((p) => p.name);
  assert.ok(!names.includes("backup"), names.join(", "));
});

test("保存すると監視側に名前が届く", async () => {
  const seen = [];
  const stop = store.watchProjects((name) => seen.push(name), { debounceMs: 30 });
  try {
    store.writeProject("通知", sample("更新"));
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(seen.includes("通知"), `届いたのは: ${seen.join(", ") || "(なし)"}`);
  } finally {
    stop();
  }
});
