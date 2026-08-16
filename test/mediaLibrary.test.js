/**
 * プロジェクトと素材を完全に分離できるかを、MCP 経由で通しで確かめる。
 *
 *   プロジェクト置き場（ワークスペース）: 空。動画は1本も無い。
 *   素材ライブラリ（別の許可フォルダ）: 実際の映像がここにある。
 *
 * ライブラリ側の素材を index_media で索引にし、search_media で見つけ、
 * その絶対パスをそのまま render_project の source に使って、
 * 出力だけをプロジェクト側に書き出す——という一連の流れが繋がるかを見る。
 */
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
const base = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-medialib-"));
const project = path.join(base, "プロジェクト");
const library = path.join(base, "素材ライブラリ");
fs.mkdirSync(path.join(project), { recursive: true });
fs.mkdirSync(path.join(library, "夏"), { recursive: true });

let client;
const parse = (res) => JSON.parse(res.content[0].text);
const libraryClip = path.join(library, "夏", "海.mp4");

before(async () => {
  await ffmpeg([
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=3",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    libraryClip,
  ]);

  client = new Client({ name: "sukima-medialib-test", version: "0.1.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      env: {
        ...process.env,
        SUKIMA_WORKSPACE: `${project};${library}`,
        SUKIMA_STATE_DIR: path.join(base, ".state"),
        // 保存先はプロジェクト側。素材ライブラリとは別に、出力だけがここに落ちる。
        SUKIMA_SAVE_DIR: project,
      },
    })
  );
});

after(async () => {
  await client?.close();
  fs.rmSync(base, { recursive: true, force: true });
});

test("プロジェクト側は空のまま", async () => {
  const result = parse(await client.callTool({ name: "list_media", arguments: {} }));
  assert.deepEqual(result.files, []);
});

test("ライブラリ側の素材を絶対パスで索引にできる", async () => {
  const res = await client.callTool({ name: "index_media", arguments: { input: libraryClip, interval: 1 } });
  assert.notEqual(res.isError, true, res.content[0].text);
  const result = parse(res);
  assert.equal(result.root, library);
  assert.equal(result.path, ".sukima/media/夏/海.mp4.json");

  // 索引は素材の隣（library 側）に置かれ、プロジェクト側は汚れない
  assert.ok(fs.existsSync(path.join(library, ".sukima/media/夏/海.mp4.json")));
  assert.ok(!fs.existsSync(path.join(project, ".sukima")));
});

test("タグを付けられる", async () => {
  const res = await client.callTool({
    name: "save_media_notes",
    arguments: { input: libraryClip, tags: ["海", "夏"] },
  });
  assert.notEqual(res.isError, true, res.content[0].text);
  assert.deepEqual(parse(res).tags, ["海", "夏"]);
});

test("search_media でプロジェクトの外にある素材が見つかる", async () => {
  const res = await client.callTool({ name: "search_media", arguments: { query: "海" } });
  const result = parse(res);
  assert.equal(result.count, 1);
  assert.equal(result.results[0].root, library);
  assert.equal(result.results[0].path, "夏/海.mp4");
});

test("見つけた絶対パスをそのままプロジェクトの source に使える", async () => {
  const res = await client.callTool({
    name: "render_project",
    arguments: {
      project: {
        width: 320,
        height: 240,
        layers: [{ name: "ベース", clips: [{ type: "video", source: libraryClip, duration: 2 }] }],
      },
      output: "出力.mp4",
      preset: "ultrafast",
      preview: false,
    },
  });
  assert.notEqual(res.isError, true, res.content[0].text);
  const result = parse(res);
  assert.equal(result.sources[0], libraryClip); // ワークスペースの外なので絶対パスのまま
  assert.ok(fs.existsSync(path.join(project, "出力.mp4"))); // 出力はプロジェクト側に落ちる
});

test("プロジェクトを保存しても、素材そのものはプロジェクト側に要らない", async () => {
  const proj = {
    layers: [{ name: "ベース", clips: [{ type: "video", source: libraryClip, duration: 2 }] }],
  };
  const saved = await client.callTool({ name: "save_project", arguments: { name: "分離テスト", project: proj } });
  assert.notEqual(saved.isError, true, saved.content[0].text);

  // 保存された JSON にはライブラリの絶対パスがそのまま入っている
  const raw = JSON.parse(fs.readFileSync(path.join(project, "分離テスト.json"), "utf8"));
  assert.equal(raw.layers[0].clips[0].source, libraryClip);
});
