/** プロジェクトの履歴（.sukima の中の git）。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-history-"));
const saveDir = path.join(workspace, ".save");
process.env.SUKIMA_WORKSPACE = workspace;
process.env.SUKIMA_STATE_DIR = path.join(workspace, ".state"); // 実際の ~/.sukima を汚さない
process.env.SUKIMA_SAVE_DIR = saveDir; // 保存先も素材フォルダとは別に隔離する

const history = await import("../src/history.js");
const store = await import("../src/store.js");

after(() => fs.rmSync(workspace, { recursive: true, force: true }));

const sample = (text) => ({
  layers: [{ name: "テロップ", clips: [{ type: "text", text, start: 0, end: 2 }] }],
});

/** git が無い環境では履歴のテストは飛ばす（編集自体は動くべき、というのは別テストで見る）。 */
const hasGit = history.isAvailable();
const gitTest = (name, fn) => test(name, { skip: hasGit ? false : "git がありません" }, fn);

gitTest("保存すると版が積まれる", () => {
  store.writeProject("履歴", sample("1版目"));
  const versions = history.listVersions("履歴");
  assert.equal(versions.length, 1);
  assert.equal(versions[0].subject, "履歴");
  assert.equal(versions[0].current, true);
  assert.match(versions[0].at, /^\d{4}-\d{2}-\d{2}T/);
});

gitTest("連続した保存は1つの版にまとまる", () => {
  // UI は編集のたびに自動保存するので、これが無いと版が溢れる
  store.writeProject("まとめ", sample("あ"));
  store.writeProject("まとめ", sample("あい"));
  store.writeProject("まとめ", sample("あいう"));
  assert.equal(history.listVersions("まとめ").length, 1);

  // 最新の中身は最後の保存になっている
  const [latest] = history.listVersions("まとめ");
  assert.equal(history.readVersion("まとめ", latest.version).layers[0].clips[0].text, "あいう");
});

gitTest("中身が同じなら版を作らない", () => {
  store.writeProject("据え置き", sample("同じ"));
  const before = history.listVersions("据え置き").length;
  store.writeProject("据え置き", sample("同じ"));
  assert.equal(history.listVersions("据え置き").length, before);
});

gitTest("プロジェクトごとに履歴が分かれる", () => {
  store.writeProject("A", sample("Aの中身"));
  store.writeProject("B", sample("Bの中身"));
  assert.ok(history.listVersions("A").every((v) => v.subject === "A"));
  assert.ok(history.listVersions("B").every((v) => v.subject === "B"));
});

gitTest("明示的な保存は必ず新しい版になる", () => {
  store.writeProject("戻す", sample("古い"), { newVersion: true });
  store.writeProject("戻す", sample("新しい"), { newVersion: true });
  assert.equal(history.listVersions("戻す").length, 2);
});

gitTest("1つ前の版に戻せる", () => {
  const previous = history.readPreviousVersion("戻す");
  assert.equal(previous.project.layers[0].clips[0].text, "古い");
});

gitTest("版を指定して読める", () => {
  const versions = history.listVersions("戻す");
  const oldest = versions.at(-1);
  assert.equal(history.readVersion("戻す", oldest.version).layers[0].clips[0].text, "古い");
  assert.equal(history.readVersion("戻す", "見つからない版"), null);
});

gitTest("動画は履歴に入れない", () => {
  store.writeProject("除外確認", sample("x"));
  const ignore = fs.readFileSync(path.join(saveDir, ".gitignore"), "utf8");
  for (const pattern of ["*.mp4", "preview/", "backup/"]) {
    assert.ok(ignore.includes(pattern), `${pattern} が除外されていない`);
  }
});

gitTest("履歴は保存先フォルダの中だけで完結する", () => {
  // 素材フォルダ側に .git を作らない（利用者のリポジトリを巻き込まないため）
  assert.ok(fs.existsSync(path.join(saveDir, ".git")));
  assert.ok(!fs.existsSync(path.join(workspace, ".git")));
});

test("履歴が無くても保存はできる", () => {
  // git が使えない環境でも編集を止めない、という前提の確認
  const saved = store.writeProject("git無し想定", sample("保存できる"));
  assert.equal(saved.path, "git無し想定.json");
  assert.deepEqual(store.readProject("git無し想定"), sample("保存できる"));
});

test("無いプロジェクトの履歴は空", () => {
  assert.deepEqual(history.listVersions("存在しない"), []);
});
