/** 読み取り（許可フォルダ）と書き込み（保存先）の境界。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-ws-test-"));
const allowed = path.join(base, "許可");
const inner = path.join(allowed, "中");
const outside = path.join(base, "外");
const saveDir = path.join(base, "保存先");
for (const dir of [allowed, inner, outside, saveDir]) fs.mkdirSync(dir, { recursive: true });

process.env.SUKIMA_WORKSPACE = allowed;
process.env.SUKIMA_STATE_DIR = path.join(base, "state"); // 許可リストの保存先もテスト用に隔離する
process.env.SUKIMA_SAVE_DIR = saveDir;
const ws = await import("../src/workspace.js");

after(() => fs.rmSync(base, { recursive: true, force: true }));

test("既定は SUKIMA_WORKSPACE の並び", () => {
  assert.deepEqual(ws.listRoots(), [allowed]);
});

test("SAVE_DIR は指定したフォルダ", () => {
  assert.equal(ws.SAVE_DIR, saveDir);
});

test("相対パスは主フォルダ（1つ目）から見て解決する", () => {
  fs.writeFileSync(path.join(allowed, "a.mp4"), "x");
  assert.equal(ws.resolveInput("a.mp4"), path.join(allowed, "a.mp4"));
});

test("許可フォルダの中なら、サブフォルダをまたいだ絶対パスでも読める", () => {
  fs.writeFileSync(path.join(inner, "b.mp4"), "x");
  assert.equal(ws.resolveInput(path.join(inner, "b.mp4")), path.join(inner, "b.mp4"));
});

test("許可フォルダの外は読めない", () => {
  fs.writeFileSync(path.join(outside, "c.mp4"), "x");
  assert.throws(() => ws.resolveInput(path.join(outside, "c.mp4")), /許可フォルダの外/);
});

test("無いファイルは弾く", () => {
  assert.throws(() => ws.resolveInput("無い.mp4"), /見つかりません/);
  assert.throws(() => ws.resolveInput(""), /空です/);
});

test("grantRoot で人が新しいフォルダを開放できる", () => {
  assert.ok(!ws.isAllowed(outside));
  const result = ws.grantRoot(outside);
  assert.equal(result.alreadyAllowed, false);
  assert.ok(ws.listRoots().includes(outside));
  assert.equal(ws.resolveInput(path.join(outside, "c.mp4")), path.join(outside, "c.mp4"));
});

test("grantRoot は SAVE_DIR 自身を拒否する", () => {
  assert.throws(() => ws.grantRoot(saveDir), /プロジェクトの保存先/);
});

test("grantRoot は無いフォルダを拒否する", () => {
  assert.throws(() => ws.grantRoot(path.join(base, "無い")), /見つかりません/);
});

test("resolveOutput は SAVE_DIR の中に閉じる", () => {
  const abs = ws.resolveOutput("out.mp4");
  assert.equal(abs, path.join(saveDir, "out.mp4"));
  assert.throws(() => ws.resolveOutput("../escape.mp4"), /保存先フォルダの外/);
});

test("resolveOutput は上書きを既定で拒否する", () => {
  fs.writeFileSync(path.join(saveDir, "exists.mp4"), "x");
  assert.throws(() => ws.resolveOutput("exists.mp4"), /既に存在します/);
  assert.equal(ws.resolveOutput("exists.mp4", { overwrite: true }), path.join(saveDir, "exists.mp4"));
});

test("toRelative は SAVE_DIR からの相対パスを返す", () => {
  assert.equal(ws.toRelative(path.join(saveDir, "sub", "x.mp4")), "sub/x.mp4");
  assert.equal(ws.toRelative(saveDir), ".");
});

test("toSourcePath は主フォルダの中なら相対、外なら絶対のまま", () => {
  assert.equal(ws.toSourcePath(path.join(allowed, "a.mp4")), "a.mp4");
  assert.equal(ws.toSourcePath(path.join(inner, "b.mp4")), "中/b.mp4");
  assert.equal(ws.toSourcePath(path.join(outside, "c.mp4")), path.join(outside, "c.mp4"));
});

test("rootOf は含んでいる許可フォルダを返す", () => {
  assert.equal(ws.rootOf(path.join(inner, "a.mp4")), allowed);
  assert.equal(ws.rootOf(path.join(os.tmpdir(), "どこか.mp4")), null);
});

test("resolveInRoot は指定したフォルダの中に閉じる", () => {
  assert.equal(ws.resolveInRoot(allowed, "中"), inner);
  assert.equal(ws.resolveInRoot(null, "中"), inner); // 省略で主フォルダ
  assert.throws(() => ws.resolveInRoot(allowed, "../外"), /外を指しています/);
  assert.throws(() => ws.resolveInRoot(path.join(base, "無許可"), "."), /許可フォルダの外/);
});

test("人が開放したフォルダは別プロセスにも伝わる", async () => {
  const { execFileSync } = await import("node:child_process");
  const script = `
    const ws = await import(${JSON.stringify(new URL("../src/workspace.js", import.meta.url).href)});
    console.log(JSON.stringify(ws.listRoots()));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, SUKIMA_WORKSPACE: allowed },
    encoding: "utf8",
  });
  assert.ok(JSON.parse(out).includes(outside));
});

test("SUKIMA_WORKSPACE は ; 区切りで複数指定できる", async () => {
  // モジュールは1回しか読み込まれないので、別プロセスで確かめる
  const { execFileSync } = await import("node:child_process");
  const script = `
    const ws = await import(${JSON.stringify(new URL("../src/workspace.js", import.meta.url).href)});
    console.log(JSON.stringify(ws.listRoots()));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, SUKIMA_WORKSPACE: `${allowed};${outside}`, SUKIMA_SAVE_DIR: saveDir },
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(out), [allowed, outside]);
});

test("SUKIMA_SAVE_DIR を省くとホーム直下の既定値になる", async () => {
  const { execFileSync } = await import("node:child_process");
  const script = `
    const ws = await import(${JSON.stringify(new URL("../src/workspace.js", import.meta.url).href)});
    console.log(ws.SAVE_DIR);
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, SUKIMA_WORKSPACE: allowed, SUKIMA_SAVE_DIR: "", SUKIMA_STATE_DIR: path.join(base, "state2") },
    encoding: "utf8",
  });
  assert.equal(out.trim(), path.join(os.homedir(), ".sukima", "projects"));
});

test("サブフォルダを一覧できる（許可の有無も添える）", () => {
  const result = ws.listFolders(allowed);
  const names = result.folders.map((f) => f.name).sort();
  assert.deepEqual(names, ["中"]);
  assert.equal(result.parent, base);
  assert.equal(result.folders[0].allowed, true);
});
