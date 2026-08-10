/**
 * 手元確認用。MCP クライアントとして繋いで、AI が編集した状況を再現する。
 * ブラウザで UI を開いたまま実行すると、画面がその場で更新される。
 *
 *   node test/manual-ai-edit.mjs
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";

const workspace = process.env.SUKIMA_WORKSPACE ?? process.cwd();
const serverPath = fileURLToPath(new URL("../src/index.js", import.meta.url));

const client = new Client({ name: "manual-ai-edit", version: "0.1.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...process.env, SUKIMA_WORKSPACE: workspace },
  })
);

const project = {
  width: 640,
  height: 360,
  fadeIn: 0.5,
  fadeOut: 0.5,
  layers: [
    {
      name: "ベース",
      clips: [
        { type: "video", source: "src-a.mp4", start: 0, duration: 3 },
        { type: "video", source: "src-b.mp4", start: 3, in: 1, duration: 3, fadeIn: 0.5 },
      ],
    },
    {
      name: "ワイプ",
      clips: [
        {
          type: "video", source: "src-b.mp4", start: 0.5, duration: 2,
          x: 380, y: 20, width: 240, height: 135, fit: "cover",
          fadeIn: 0.3, fadeOut: 0.3, mute: true,
        },
      ],
    },
    {
      name: "テロップ",
      clips: [{ type: "text", text: "AI が組みました", start: 0.5, end: 3, fadeIn: 0.4, fadeOut: 0.4 }],
    },
  ],
};

const res = await client.callTool({ name: "save_project", arguments: { project } });
console.log(res.content[0].text);
await client.close();
