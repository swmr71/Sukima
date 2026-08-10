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
      env: { ...process.env, SUKIMA_WORKSPACE: workspace },
    })
  );
});

after(async () => {
  await client?.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

test("ツールが一通り公開されている", async () => {
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["add_fade", "add_text", "edit_video", "list_fonts", "list_media", "probe_media"]);
});

test("list_media がワークスペースの動画を返す", async () => {
  const result = parse(await client.callTool({ name: "list_media", arguments: {} }));
  assert.deepEqual(result.files.map((f) => f.path), ["demo.mp4"]);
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
  assert.ok(fs.existsSync(path.join(workspace, "edited.mp4")));
});

test("ワークスペース外へのアクセスはエラーとして返る", async () => {
  const res = await client.callTool({ name: "probe_media", arguments: { input: "../../secret.mp4" } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /ワークスペースの外/);
});
