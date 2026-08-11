/** Web UI サーバーの API を実際に HTTP で叩く。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-server-"));
process.env.SUKIMA_WORKSPACE = workspace;
process.env.SUKIMA_STATE_DIR = path.join(workspace, ".state"); // 実際の ~/.sukima を汚さない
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

test("GET /api/state がワークスペースの動画を返す", async () => {
  const data = await (await fetch(`${base}/api/state`)).json();
  assert.deepEqual(data.files.map((f) => f.path), ["sample.mp4"]);
  assert.ok(data.positions.includes("center"));
  assert.ok(data.fonts.length > 0);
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

test("POST /api/render が書き出して結果を返す", async () => {
  const res = await post("/api/render", {
    project: uiProject,
    output: "ui-out.mp4",
    preset: "ultrafast",
  });
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.equal(result.output, "ui-out.mp4");
  assert.equal(result.layers.length, 3);
  assert.ok(fs.existsSync(path.join(workspace, "ui-out.mp4")));
});

test("POST /api/draft が下見を低画質で書き出す", async () => {
  const res = await post("/api/draft", { project: uiProject, fps: 8, width: 240 });
  assert.equal(res.status, 200);
  const draft = await res.json();
  assert.equal(draft.draft, true);
  assert.equal(draft.resolution, "240x180");
  assert.equal(draft.output, ".sukima/preview/draft.mp4");
  assert.ok(fs.existsSync(path.join(workspace, ".sukima/preview/draft.mp4")));

  // 素材一覧には混ざらない（.sukima の中なので）
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.ok(!state.files.some((f) => f.path.includes(".sukima")), state.files.map((f) => f.path).join(", "));
});

test("壊れたプロジェクトは 400 とメッセージを返す", async () => {
  const res = await post("/api/render", {
    project: { layers: [{ clips: [{ type: "text", text: "字だけ", start: 0, end: 2 }] }] },
    output: "bad.mp4",
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /映像クリップが1つもありません/);
});

test("不正な入力は 400 とメッセージを返す", async () => {
  const res = await fetch(`${base}/api/probe?input=../secret.mp4`);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /ワークスペースの外/);
});

test("public の外は取れない", async () => {
  const res = await fetch(`${base}/../src/server.js`);
  assert.equal(res.status, 404);
});

// ---- プロジェクトの保存と同期 ----

test("プロジェクトを保存して読み戻せる", async () => {
  const project = { layers: [{ name: "ベース", clips: [{ type: "video", source: "sample.mp4" }] }] };
  const saved = await (await post("/api/project", { name: "ui-test", project })).json();
  assert.equal(saved.path, ".sukima/ui-test.json");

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

// ワークスペースを動かすので、これ以降にテストを足さない
test("AI が作業フォルダを移すとブラウザに伝わる", async () => {
  const sub = path.join(workspace, "サブ");
  fs.mkdirSync(sub, { recursive: true });

  const res = await fetch(`${base}/api/events`);
  const reader = res.body.getReader();
  await reader.read(); // 最初の retry 行

  // MCP サーバー（別プロセス）が set_workspace した想定
  const { execFileSync } = await import("node:child_process");
  const script = `
    const ws = await import(${JSON.stringify(new URL("../src/workspace.js", import.meta.url).href)});
    ws.setWorkspace(process.argv[1]);
  `;
  setTimeout(() => {
    execFileSync(process.execPath, ["--input-type=module", "-e", script, sub], { env: process.env });
  }, 100);

  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    if (buffer.includes("event: workspace")) break;
  }
  await reader.cancel();

  assert.match(buffer, /event: workspace/);
  assert.match(buffer, /サブ/);

  // 見張る先も移っているので、移動後のフォルダへの保存が届く
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.workspace, sub);
});
