/** Web UI サーバーの API を実際に HTTP で叩く。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-server-"));
const saveDir = path.join(workspace, ".save");
process.env.SUKIMA_WORKSPACE = workspace;
process.env.SUKIMA_STATE_DIR = path.join(workspace, ".state"); // 実際の ~/.sukima を汚さない
process.env.SUKIMA_SAVE_DIR = saveDir; // 保存先も素材フォルダとは別に隔離する
process.env.SUKIMA_PORT = "0"; // 空きポートを OS に選ばせる

const { ffmpeg } = await import("../src/ffmpeg.js");
const { server } = await import("../src/server.js");

let base;

before(async () => {
  await ffmpeg([
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=4",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    path.join(workspace, "sample.mp4"),
  ]);
  if (!server.listening) await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

const post = (p, body) =>
  fetch(`${base}${p}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

test("GET / が UI を返す", async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  assert.match(await res.text(), /Sukima/);
});

test("GET /api/state が許可フォルダと保存先を返す", async () => {
  const data = await (await fetch(`${base}/api/state`)).json();
  assert.deepEqual(data.roots, [workspace]);
  assert.equal(data.saveDir, saveDir);
  assert.ok(data.positions.includes("center"));
  assert.ok(data.fonts.length > 0);
});

test("GET /api/folders が素材フォルダの中身（サブフォルダとファイル）を返す", async () => {
  const data = await (await fetch(`${base}/api/folders?path=${encodeURIComponent(workspace)}`)).json();
  assert.equal(data.allowed, true);
  assert.deepEqual(data.files.map((f) => f.name), ["sample.mp4"]);
});

test("GET /api/video が Range に応える", async () => {
  const res = await fetch(`${base}/api/video?input=sample.mp4`, { headers: { Range: "bytes=0-99" } });
  assert.equal(res.status, 206);
  assert.match(res.headers.get("content-range"), /^bytes 0-99\//);
  assert.equal((await res.arrayBuffer()).byteLength, 100);
});

test("GET /api/thumb が JPEG を返す", async () => {
  const res = await fetch(`${base}/api/thumb?input=sample.mp4&time=1&width=120`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/jpeg");
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.subarray(0, 2).toString("hex"), "ffd8");
});

/** UI が組み立てるのと同じ形のプロジェクト。 */
const uiProject = {
  fadeIn: 0.3,
  layers: [
    { name: "ベース", clips: [{ type: "video", source: "sample.mp4", start: 0, duration: 3 }] },
    {
      name: "ワイプ",
      clips: [
        { type: "video", source: "sample.mp4", start: 1, in: 2, duration: 2, x: 200, y: 10, width: 100, height: 60, fit: "cover" },
      ],
    },
    { name: "テロップ", clips: [{ type: "text", text: "プレビュー", start: 0.5, end: 3, position: "center" }] },
  ],
};

test("POST /api/preview が合成を反映した1コマを返す", async () => {
  const res = await post("/api/preview", { project: uiProject, time: 2, width: 320 });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/jpeg");
  assert.ok((await res.arrayBuffer()).byteLength > 1000);
});

test("POST /api/render が書き出して結果を返す。出力は保存先フォルダに落ちる", async () => {
  const res = await post("/api/render", {
    project: uiProject,
    output: "ui-out.mp4",
    preset: "ultrafast",
  });
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.equal(result.output, "ui-out.mp4");
  assert.equal(result.layers.length, 3);
  assert.ok(fs.existsSync(path.join(saveDir, "ui-out.mp4")));
  assert.ok(!fs.existsSync(path.join(workspace, "ui-out.mp4")));
});

test("GET /api/output で書き出し結果を再生できる", async () => {
  const res = await fetch(`${base}/api/output?path=ui-out.mp4`, { headers: { Range: "bytes=0-9" } });
  assert.equal(res.status, 206);
});

test("POST /api/draft が下見を低画質で書き出す", async () => {
  const res = await post("/api/draft", { project: uiProject, fps: 8, width: 240 });
  assert.equal(res.status, 200);
  const draft = await res.json();
  assert.equal(draft.draft, true);
  assert.equal(draft.resolution, "240x180");
  assert.equal(draft.output, "preview/draft.mp4");
  assert.ok(fs.existsSync(path.join(saveDir, "preview/draft.mp4")));
});

test("壊れたプロジェクトは 400 とメッセージを返す", async () => {
  const res = await post("/api/render", {
    project: { layers: [{ clips: [{ type: "text", text: "字だけ", start: 0, end: 2 }] }] },
    output: "bad.mp4",
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /映像クリップが1つもありません/);
});

test("許可フォルダの外への入力は 400 とメッセージを返す", async () => {
  const res = await fetch(`${base}/api/probe?input=../secret.mp4`);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /許可フォルダの外/);
});

test("public の外は取れない", async () => {
  const res = await fetch(`${base}/../src/server.js`);
  assert.equal(res.status, 404);
});

// ---- 素材フォルダの開放 ----

test("POST /api/roots で新しいフォルダを許可できる", async () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-server-other-"));
  const res = await post("/api/roots", { path: other });
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.equal(result.alreadyAllowed, false);
  assert.ok(result.roots.includes(other));

  const state = await (await fetch(`${base}/api/state`)).json();
  assert.ok(state.roots.includes(other));
  fs.rmSync(other, { recursive: true, force: true });
});

test("POST /api/roots は保存先フォルダを拒否する", async () => {
  const res = await post("/api/roots", { path: saveDir });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /プロジェクトの保存先/);
});

// ---- プロジェクトの保存と同期 ----

test("プロジェクトを保存して読み戻せる", async () => {
  const project = { layers: [{ name: "ベース", clips: [{ type: "video", source: "sample.mp4" }] }] };
  const saved = await (await post("/api/project", { name: "ui-test", project })).json();
  assert.equal(saved.path, "ui-test.json");

  const loaded = await (await fetch(`${base}/api/project?name=ui-test`)).json();
  assert.deepEqual(loaded.project, project);

  const { projects } = await (await fetch(`${base}/api/projects`)).json();
  assert.ok(projects.some((p) => p.name === "ui-test"));
});

test("未保存の名前を読んでも 200 で null が返る", async () => {
  const res = await fetch(`${base}/api/project?name=まだ無い`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).project, null);
});

test("MCP 側の保存が SSE でブラウザに届く", async () => {
  const { writeProject } = await import("../src/store.js");

  const res = await fetch(`${base}/api/events`);
  assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const reader = res.body.getReader();
  await reader.read(); // 最初の retry 行

  // AI が別プロセスから保存した想定
  setTimeout(() => writeProject("同期テスト", { layers: [] }), 100);

  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    if (buffer.includes("同期テスト")) break;
  }
  await reader.cancel();

  assert.match(buffer, /event: project/);
  assert.match(buffer, /同期テスト/);
});

test("履歴から1つ前に戻せる", async () => {
  const v1 = { layers: [{ name: "テロップ", clips: [{ type: "text", text: "古い", start: 0, end: 2 }] }] };
  const v2 = { layers: [{ name: "テロップ", clips: [{ type: "text", text: "新しい", start: 0, end: 2 }] }] };
  await post("/api/project", { name: "履歴テスト", project: v1, newVersion: true });
  await post("/api/project", { name: "履歴テスト", project: v2, newVersion: true });

  const { versions } = await (await fetch(`${base}/api/versions?name=履歴テスト`)).json();
  if (versions.length === 0) return; // git が無い環境

  assert.equal(versions.length, 2);
  assert.equal(versions[0].current, true);

  const restored = await (await post("/api/restore", { name: "履歴テスト" })).json();
  assert.equal(restored.project.layers[0].clips[0].text, "古い");

  // 戻した状態も版として残るので、進み直せる
  const { versions: after } = await (await fetch(`${base}/api/versions?name=履歴テスト`)).json();
  assert.equal(after.length, 3);
});

test("戻れないときは 400 とメッセージを返す", async () => {
  const res = await post("/api/restore", { name: "履歴の無い名前", version: "deadbeef" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /版が見つかりません/);
});

test("プロジェクトを削除できる", async () => {
  await post("/api/project", { name: "消す対象", project: { layers: [] } });
  const res = await fetch(`${base}/api/project?name=消す対象`, { method: "DELETE" });
  assert.equal((await res.json()).deleted, true);
});
