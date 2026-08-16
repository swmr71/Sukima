/** 作業フォルダの切り替えと、その境界。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-ws-test-"));
const allowed = path.join(base, "許可");
const inner = path.join(allowed, "中");
const outside = path.join(base, "外");
for (const dir of [allowed, inner, outside]) fs.mkdirSync(dir, { recursive: true });

process.env.SUKIMA_WORKSPACE = allowed;
process.env.SUKIMA_STATE_DIR = path.join(base, "state"); // 許可リストの保存先もテスト用に隔離する
const ws = await import("../src/workspace.js");

after(() => fs.rmSync(base, { recursive: true, force: true }));

test("既定は SUKIMA_WORKSPACE の先頭", () => {
  assert.equal(ws.getWorkspace(), allowed);
  assert.deepEqual(ws.listRoots(), [allowed]);
});

test("許可フォルダの中には移れる", () => {
  assert.equal(ws.setWorkspace(inner), inner);
  assert.equal(ws.getWorkspace(), inner);
  ws.setWorkspace(allowed);
});

test("AI からは許可フォルダの外へ移れない", () => {
  assert.throws(() => ws.setWorkspace(outside), /許可されていません/);
  assert.equal(ws.getWorkspace(), allowed);
});

test("人が UI で選んだフォルダは許可に加わる", () => {
  assert.equal(ws.setWorkspace(outside, { trusted: true }), outside);
  assert.ok(ws.listRoots().includes(outside));
  // 一度開放されたので、以後は AI からも切り替えられる
  ws.setWorkspace(allowed);
  assert.equal(ws.setWorkspace(outside), outside);
  ws.setWorkspace(allowed);
});

test(".sukima 自身は作業フォルダにできない", () => {
  // 入ってしまうと .sukima/.sukima ができ、UI と AI が別の場所を読み書きする
  const store = path.join(allowed, ".sukima");
  fs.mkdirSync(store, { recursive: true });
  assert.throws(() => ws.setWorkspace(".sukima"), /プロジェクトの保管場所/);
  assert.throws(() => ws.setWorkspace(store, { trusted: true }), /プロジェクトの保管場所/);
  assert.equal(ws.getWorkspace(), allowed);
});

test("無いフォルダは弾く", () => {
  assert.throws(() => ws.setWorkspace(path.join(base, "無い"), { trusted: true }), /見つかりません/);
  assert.throws(() => ws.setWorkspace(""), /空です/);
});

test("切り替えると相対パスの基準も移る", () => {
  fs.writeFileSync(path.join(inner, "a.mp4"), "x");
  ws.setWorkspace(inner);
  assert.equal(ws.toRelative(path.join(inner, "a.mp4")), "a.mp4");
  assert.equal(ws.resolveInput("a.mp4"), path.join(inner, "a.mp4"));

  ws.setWorkspace(allowed);
  assert.equal(ws.toRelative(path.join(inner, "a.mp4")), "中/a.mp4");
  assert.throws(() => ws.resolveInput("a.mp4"), /見つかりません/);
});

test("許可フォルダの中でなら、ワークスペースの外にある素材も読める", () => {
  // プロジェクト（ワークスペース）と素材の置き場所を分けられるように、
  // 許可フォルダの中であれば .. をまたいだ先も読める（書き込みは resolveOutput 側で従来通り縛る）
  fs.writeFileSync(path.join(allowed, "共通素材.mp4"), "x");
  ws.setWorkspace(inner);
  assert.equal(ws.resolveInput("../共通素材.mp4"), path.join(allowed, "共通素材.mp4"));
  ws.setWorkspace(allowed);
});

test("許可フォルダそのものの外は読めない", () => {
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-elsewhere-"));
  fs.writeFileSync(path.join(elsewhere, "x.mp4"), "x");
  ws.setWorkspace(inner);
  assert.throws(() => ws.resolveInput(path.join(elsewhere, "x.mp4")), /許可フォルダの外/);
  ws.setWorkspace(allowed);
  fs.rmSync(elsewhere, { recursive: true, force: true });
});

test("toSourcePath はワークスペースの外なら絶対パスのまま返す", () => {
  ws.setWorkspace(inner);
  assert.equal(ws.toSourcePath(path.join(inner, "a.mp4")), "a.mp4");
  assert.equal(ws.toSourcePath(path.join(allowed, "共通素材.mp4")), path.join(allowed, "共通素材.mp4"));
  ws.setWorkspace(allowed);
});

test("rootOf は含んでいる許可フォルダを返す", () => {
  assert.equal(ws.rootOf(path.join(inner, "a.mp4")), allowed);
  assert.equal(ws.rootOf(path.join(os.tmpdir(), "どこか.mp4")), null);
});

test("人が選んだフォルダは別プロセスにも伝わる", async () => {
  // UI プロセスが許可した想定（このプロセスの trusted 切り替えで記録済み）
  const { execFileSync } = await import("node:child_process");
  const script = `
    const ws = await import(${JSON.stringify(new URL("../src/workspace.js", import.meta.url).href)});
    // MCP サーバー側は allowed しか渡されていないが、人が選んだ outside にも移れる
    console.log(ws.setWorkspace(process.argv[1]));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script, outside], {
    env: { ...process.env, SUKIMA_WORKSPACE: allowed },
    encoding: "utf8",
  });
  assert.equal(out.trim(), outside);
});

test("SUKIMA_WORKSPACE は ; 区切りで複数指定できる", async () => {
  // モジュールは1回しか読み込まれないので、別プロセスで確かめる
  const { execFileSync } = await import("node:child_process");
  const script = `
    const ws = await import(${JSON.stringify(new URL("../src/workspace.js", import.meta.url).href)});
    console.log(JSON.stringify(ws.listRoots()));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, SUKIMA_WORKSPACE: `${allowed};${outside}` },
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(out), [allowed, outside]);
});

test("別プロセスの移動に追随する", async () => {
  // AI（MCP）がサブフォルダへ移ると、UI 側のプロセスもそこを見るようになる。
  // これが無いと UI は元のフォルダの .sukima を見張り続け、AI の編集が画面に出ない。
  const { execFileSync } = await import("node:child_process");
  const script = `
    const ws = await import(${JSON.stringify(new URL("../src/workspace.js", import.meta.url).href)});
    ws.setWorkspace(process.argv[1]);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script, inner], {
    env: { ...process.env, SUKIMA_WORKSPACE: allowed },
    encoding: "utf8",
  });
  assert.equal(ws.getWorkspace(), inner);

  ws.setWorkspace(allowed);
});

test("起動時の許可フォルダの外へは引きずられない", async () => {
  // 別プロセスが outside（人が開放済み）へ移っても、
  // SUKIMA_WORKSPACE が allowed だけのプロセスは付いていかない。
  const { execFileSync } = await import("node:child_process");
  const script = `
    const ws = await import(${JSON.stringify(new URL("../src/workspace.js", import.meta.url).href)});
    ws.setWorkspace(process.argv[1]);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script, outside], {
    env: { ...process.env, SUKIMA_WORKSPACE: `${allowed};${outside}` },
    encoding: "utf8",
  });
  assert.equal(ws.getWorkspace(), allowed);

  ws.setWorkspace(allowed);
});

test("サブフォルダを一覧できる", () => {
  const result = ws.listFolders(allowed);
  assert.deepEqual(result.folders.map((f) => f.name), ["中"]);
  assert.equal(result.parent, base);
});
