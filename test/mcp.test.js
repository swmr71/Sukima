/** MCP サーバーを実際に stdio で起動して、ツールが呼べるところまで確認する。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { ffmpeg } from "../src/ffmpeg.js";

const serverPath = fileURLToPath(new URL("../src/index.js", import.meta.url));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-mcp-"));
const saveDir = path.join(workspace, ".save");
let client;

const parse = (res) => JSON.parse(res.content[0].text);

before(async () => {
  await ffmpeg([
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=3",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    path.join(workspace, "demo.mp4"),
  ]);

  client = new Client({ name: "sukima-test", version: "0.1.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      env: {
        ...process.env,
        SUKIMA_WORKSPACE: workspace,
        SUKIMA_STATE_DIR: path.join(workspace, ".state"),
        SUKIMA_SAVE_DIR: saveDir,
      },
    })
  );
});

after(async () => {
  await client?.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

test("ツールが一通り公開されている", async () => {
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "add_fade",
    "add_text",
    "edit_video",
    "get_config",
    "get_media_notes",
    "index_media",
    "list_fonts",
    "list_media",
    "list_projects",
    "list_versions",
    "load_project",
    "patch_project",
    "preview_frame",
    "preview_project",
    "preview_timeline",
    "probe_media",
    "render_project",
    "restore_project",
    "save_media_notes",
    "save_project",
    "search_media",
  ]);
});

test("list_media が既定の許可フォルダの動画を返す", async () => {
  const result = parse(await client.callTool({ name: "list_media", arguments: {} }));
  assert.deepEqual(result.files.map((f) => f.path), [path.join(workspace, "demo.mp4")]);
  assert.equal(result.files[0].indexed, false);
});

test("edit_video でテキストとフェードが焼き込める", async () => {
  const res = await client.callTool({
    name: "edit_video",
    arguments: {
      input: "demo.mp4",
      output: "edited.mp4",
      texts: [{ text: "スキマ", start: 0, end: 3, position: "center", fadeIn: 0.5 }],
      fadeIn: 0.5,
      fadeOut: 0.5,
      preset: "ultrafast",
    },
  });
  assert.notEqual(res.isError, true, res.content[0].text);
  const result = parse(res);
  assert.equal(result.output, "edited.mp4");
  assert.ok(fs.existsSync(path.join(saveDir, "edited.mp4")));

  // 出力を目で確かめられるよう、結果には画像が添えられている
  const img = res.content.find((c) => c.type === "image");
  assert.ok(img, "プレビュー画像が添付されていない");
  assert.equal(img.mimeType, "image/jpeg");
});

test("preview_timeline が画像ブロックを返す", async () => {
  const res = await client.callTool({
    name: "preview_timeline",
    arguments: { input: "demo.mp4", count: 4, columns: 2, thumbWidth: 120 },
  });
  assert.notEqual(res.isError, true, res.content[0].text);
  assert.equal(parse(res).grid, "2x2");
  assert.equal(res.content.filter((c) => c.type === "image").length, 1);
});

test("preview_frame は指定した枚数だけ画像を返す", async () => {
  const res = await client.callTool({
    name: "preview_frame",
    arguments: { input: "demo.mp4", times: [0.5, 2], width: 160 },
  });
  assert.notEqual(res.isError, true, res.content[0].text);
  assert.equal(res.content.filter((c) => c.type === "image").length, 2);
});

test("preview: false ならプレビュー画像を付けない", async () => {
  const res = await client.callTool({
    name: "add_fade",
    arguments: { input: "demo.mp4", output: "nopreview.mp4", fadeIn: 0.3, preset: "ultrafast", preview: false },
  });
  assert.notEqual(res.isError, true, res.content[0].text);
  assert.equal(res.content.filter((c) => c.type === "image").length, 0);
});

test("許可フォルダの外へのアクセスはエラーとして返る", async () => {
  // 読み取りはワークスペースに閉じないが、許可フォルダの外は今まで通り拒否する
  const res = await client.callTool({ name: "probe_media", arguments: { input: "../../secret.mp4" } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /許可フォルダの外/);
});

test("render_project が複数ソースを合成する", async () => {
  await ffmpeg([
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "color=c=navy:size=320x240:rate=15:duration=3",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    path.join(workspace, "second.mp4"),
  ]);

  const res = await client.callTool({
    name: "render_project",
    arguments: {
      output: "project.mp4",
      preset: "ultrafast",
      project: {
        width: 320,
        height: 240,
        layers: [
          {
            name: "ベース",
            clips: [
              { type: "video", source: "demo.mp4", start: 0, duration: 2 },
              { type: "video", source: "second.mp4", start: 2, duration: 2 },
            ],
          },
          { name: "ワイプ", clips: [{ type: "video", source: "second.mp4", start: 0, duration: 1, x: 200, y: 10, width: 100, height: 75 }] },
          { name: "テロップ", clips: [{ type: "text", text: "合成", start: 0, end: 4 }] },
        ],
      },
    },
  });

  assert.notEqual(res.isError, true, res.content[0].text);
  const result = parse(res);
  assert.deepEqual(result.sources, ["demo.mp4", "second.mp4"]);
  assert.equal(result.resolution, "320x240");
  assert.equal(result.layers.length, 3);
  assert.ok(res.content.some((c) => c.type === "image"), "プレビュー画像が添付されていない");
});

test("save_project で保存したものを load_project で読み戻せる", async () => {
  const project = {
    layers: [{ name: "ベース", clips: [{ type: "video", source: "demo.mp4", start: 0, duration: 2 }] }],
  };
  const saved = await client.callTool({ name: "save_project", arguments: { project, name: "mcp-test" } });
  assert.notEqual(saved.isError, true, saved.content[0].text);
  assert.equal(parse(saved).path, "mcp-test.json");

  const loaded = await client.callTool({ name: "load_project", arguments: { name: "mcp-test" } });
  assert.deepEqual(parse(loaded).project.layers[0].clips[0].source, "demo.mp4");

  const list = await client.callTool({ name: "list_projects", arguments: {} });
  assert.ok(parse(list).projects.some((p) => p.name === "mcp-test"));
});

test("保存済みプロジェクトを名前だけで書き出せる", async () => {
  const res = await client.callTool({
    name: "render_project",
    arguments: { name: "mcp-test", output: "from-name.mp4", preset: "ultrafast", preview: false },
  });
  assert.notEqual(res.isError, true, res.content[0].text);
  assert.equal(parse(res).output, "from-name.mp4");
});

test("無い名前を指定したらエラーになる", async () => {
  const res = await client.callTool({
    name: "render_project",
    arguments: { name: "存在しない", output: "x.mp4" },
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /見つかりません/);
});

test("patch_project で一部だけ直せる", async () => {
  await client.callTool({
    name: "save_project",
    arguments: {
      name: "patch-test",
      project: {
        layers: [
          { name: "ベース", clips: [{ type: "video", source: "demo.mp4", start: 0, duration: 2 }] },
          { name: "テロップ", clips: [{ type: "text", text: "仮の文言", start: 0, end: 2 }] },
        ],
      },
    },
  });

  const res = await client.callTool({
    name: "patch_project",
    arguments: {
      name: "patch-test",
      ops: [{ op: "set_clip", layer: "テロップ", index: 0, values: { text: "決定稿", position: "top" } }],
    },
  });
  assert.notEqual(res.isError, true, res.content[0].text);

  const result = parse(res);
  assert.equal(result.project.layers[1].clips[0].text, "決定稿");
  assert.equal(result.project.layers[1].clips[0].position, "top");
  // 触っていない側はそのまま
  assert.equal(result.project.layers[0].clips[0].source, "demo.mp4");
  assert.equal(result.applied.length, 1);

  // 保存もされている
  const loaded = parse(await client.callTool({ name: "load_project", arguments: { name: "patch-test" } }));
  assert.equal(loaded.project.layers[1].clips[0].text, "決定稿");
});

test("patch_project の失敗は保存まで届かない", async () => {
  const res = await client.callTool({
    name: "patch_project",
    arguments: { name: "patch-test", ops: [{ op: "set_clip", layer: "無いレイヤー", index: 0, values: {} }] },
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /という名前のレイヤーがありません/);

  const loaded = parse(await client.callTool({ name: "load_project", arguments: { name: "patch-test" } }));
  assert.equal(loaded.project.layers[1].clips[0].text, "決定稿");
});

test("preview_project が合成結果を画像で返す", async () => {
  const res = await client.callTool({
    name: "preview_project",
    arguments: { name: "patch-test", count: 4, columns: 2, fps: 6, width: 240 },
  });
  assert.notEqual(res.isError, true, res.content[0].text);
  assert.ok(res.content.some((c) => c.type === "image"), "プレビュー画像が添付されていない");

  const result = parse(res);
  assert.equal(result.preview.times.length, 4);
  assert.equal(result.preview.grid, "2x2");
  assert.equal(result.draft.draft, true);
});

test("index_media が画面のコマと索引を作る", async () => {
  const res = await client.callTool({
    name: "index_media",
    arguments: { input: "demo.mp4", interval: 1 },
  });
  assert.notEqual(res.isError, true, res.content[0].text);
  assert.ok(res.content.some((c) => c.type === "image"), "コンタクトシート画像が添付されていない");

  const result = parse(res);
  assert.equal(result.source, "demo.mp4");
  assert.ok(result.scenes.length >= 2, `1秒素材で interval=1 なら複数コマのはず: ${result.scenes.length}`);
  assert.ok(result.scenes.every((s) => s.description === null));
  assert.equal(result.path, ".sukima/media/demo.mp4.json");

  // 一覧にも索引ありと出る
  const media = parse(await client.callTool({ name: "list_media", arguments: {} }));
  assert.equal(media.files.find((f) => f.path === path.join(workspace, "demo.mp4")).indexed, true);
});

test("save_media_notes で画面の説明を書き込める", async () => {
  const before = parse(await client.callTool({ name: "get_media_notes", arguments: { input: "demo.mp4" } }));
  const time = before.scenes[0].time;

  const res = await client.callTool({
    name: "save_media_notes",
    arguments: { input: "demo.mp4", scenes: [{ time, description: "カラーバーが表示されている" }] },
  });
  assert.notEqual(res.isError, true, res.content[0].text);

  const after = parse(await client.callTool({ name: "get_media_notes", arguments: { input: "demo.mp4" } }));
  assert.equal(after.scenes[0].description, "カラーバーが表示されている");
  // 触っていないコマはそのまま
  assert.equal(after.scenes.length, before.scenes.length);
});

test("無い time を指定するとエラーになる", async () => {
  const res = await client.callTool({
    name: "save_media_notes",
    arguments: { input: "demo.mp4", scenes: [{ time: 9999, description: "x" }] },
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /索引にありません/);
});

test("index_media をやり直しても書いた説明は保持される", async () => {
  await client.callTool({ name: "index_media", arguments: { input: "demo.mp4", interval: 1 } });
  const after = parse(await client.callTool({ name: "get_media_notes", arguments: { input: "demo.mp4" } }));
  assert.equal(after.scenes[0].description, "カラーバーが表示されている");
});

test("索引の無い素材で get_media_notes を呼ぶとエラーになる", async () => {
  const res = await client.callTool({ name: "get_media_notes", arguments: { input: "second.mp4" } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /索引がありません/);
});

test("index_media は音声があってモデルが無ければ案内して画面の索引だけ作る", async () => {
  if (process.env.SUKIMA_WHISPER_MODEL) return; // モデルがある環境では別の結果になる

  await ffmpeg([
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest",
    path.join(workspace, "with-audio.mp4"),
  ]);

  const res = await client.callTool({ name: "index_media", arguments: { input: "with-audio.mp4", interval: 1 } });
  const result = parse(res);
  assert.equal(result.transcript, null);
  assert.match(result.note, /文字起こしモデルが見つかりません/);
});

test("get_config が許可フォルダと保存先を返す", async () => {
  const result = parse(await client.callTool({ name: "get_config", arguments: {} }));
  assert.deepEqual(result.readRoots, [fs.realpathSync(workspace)]);
  assert.equal(result.saveDir, fs.realpathSync(saveDir));
});

test("list_media は root+dir でサブフォルダも見られる（作業フォルダの切り替えは不要）", async () => {
  const sub = path.join(workspace, "sub");
  fs.mkdirSync(sub, { recursive: true });
  fs.copyFileSync(path.join(workspace, "demo.mp4"), path.join(sub, "inner.mp4"));

  const result = parse(await client.callTool({ name: "list_media", arguments: { dir: "sub" } }));
  assert.deepEqual(result.files.map((f) => f.path), [path.join(workspace, "sub", "inner.mp4")]);
});

test("許可されていないフォルダを root に指定するとエラーになる", async () => {
  const res = await client.callTool({ name: "list_media", arguments: { root: os.tmpdir() } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /許可フォルダの外/);
});
