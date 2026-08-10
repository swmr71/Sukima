/** Web UI サーバーの API を実際に HTTP で叩く。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-server-"));
process.env.SUKIMA_WORKSPACE = workspace;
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

test("POST /api/preview が編集を反映した1コマを返す", async () => {
  const res = await post("/api/preview", {
    input: "sample.mp4",
    time: 2,
    texts: [{ text: "プレビュー", start: 1, end: 3, position: "center" }],
    fadeIn: 0.5,
    width: 320,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/jpeg");
  assert.ok((await res.arrayBuffer()).byteLength > 1000);
});

test("POST /api/render が書き出して結果を返す", async () => {
  const res = await post("/api/render", {
    input: "sample.mp4",
    output: "ui-out.mp4",
    texts: [{ text: "書き出し", start: 0, end: 2 }],
    fadeIn: 0.3,
    fadeOut: 0.3,
    preset: "ultrafast",
  });
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.equal(result.output, "ui-out.mp4");
  assert.ok(fs.existsSync(path.join(workspace, "ui-out.mp4")));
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
