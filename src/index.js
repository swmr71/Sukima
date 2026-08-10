#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { renderEdit } from "./edit.js";
import { probe } from "./ffmpeg.js";
import { listFontFiles, resolveFont } from "./fonts.js";
import { POSITION_NAMES } from "./filters.js";
import { WORKSPACE, resolveInput, resolveInWorkspace, toRelative } from "./workspace.js";

const MEDIA_EXT = new Set([".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".mp3", ".wav", ".m4a", ".aac"]);

const textSchema = z.object({
  text: z.string().describe("表示する文字列（改行可、日本語可）"),
  start: z.number().min(0).optional().describe("表示開始（秒）。既定 0"),
  end: z.number().min(0).optional().describe("表示終了（秒）。既定は動画の終わり"),
  fontSize: z.number().int().positive().optional().describe("文字サイズ px。既定 48"),
  color: z.string().optional().describe("文字色。例 white / #ffcc00 / red@0.8"),
  font: z.string().optional().describe("フォント名かフォントファイルのパス。未指定なら日本語対応フォントを自動選択"),
  position: z.enum(POSITION_NAMES).optional().describe("表示位置。既定 bottom"),
  x: z.union([z.number(), z.string()]).optional().describe("X座標（position より優先。FFmpeg式も可）"),
  y: z.union([z.number(), z.string()]).optional().describe("Y座標（position より優先。FFmpeg式も可）"),
  margin: z.number().optional().describe("画面端からの余白 px。既定 40"),
  borderWidth: z.number().min(0).optional().describe("縁取りの太さ px。既定 2"),
  borderColor: z.string().optional().describe("縁取りの色。既定 black"),
  shadow: z.boolean().optional().describe("影を付ける。既定 false"),
  box: z.boolean().optional().describe("文字の背景に帯を敷く。既定 false"),
  boxColor: z.string().optional().describe("帯の色。既定 black"),
  boxOpacity: z.number().min(0).max(1).optional().describe("帯の不透明度 0〜1。既定 0.5"),
  boxBorderWidth: z.number().min(0).optional().describe("帯の内側余白 px。既定 12"),
  fadeIn: z.number().min(0).optional().describe("このテキストがふわっと現れる秒数。既定 0"),
  fadeOut: z.number().min(0).optional().describe("このテキストがふわっと消える秒数。既定 0"),
});

const encodeSchema = {
  crf: z.number().int().min(0).max(51).optional().describe("画質 0〜51（小さいほど高画質・大容量）。既定 20"),
  preset: z
    .enum(["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"])
    .optional()
    .describe("エンコード速度と圧縮率のバランス。既定 medium"),
  overwrite: z.boolean().optional().describe("output が既にある場合に上書きする。既定 false"),
};

const server = new McpServer({ name: "sukima", version: "0.1.0" });

const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (err) => ({ isError: true, content: [{ type: "text", text: `エラー: ${err.message}` }] });

const tool = (name, config, handler) =>
  server.registerTool(name, config, async (args) => {
    try {
      return ok(await handler(args ?? {}));
    } catch (err) {
      return fail(err);
    }
  });

tool(
  "list_media",
  {
    title: "動画ファイル一覧",
    description:
      "ワークスペース内の動画・音声ファイルを一覧する。編集を始める前に、何が編集できるかを把握するために使う。",
    inputSchema: {
      dir: z.string().optional().describe("ワークスペース内のサブディレクトリ。既定はルート"),
    },
  },
  async ({ dir = "." }) => {
    const abs = resolveInWorkspace(dir, { label: "dir" });
    if (!fs.existsSync(abs)) throw new Error(`ディレクトリが見つかりません: ${dir}`);
    const files = fs
      .readdirSync(abs, { withFileTypes: true })
      .filter((e) => e.isFile() && MEDIA_EXT.has(path.extname(e.name).toLowerCase()))
      .map((e) => {
        const full = path.join(abs, e.name);
        return { path: toRelative(full), sizeBytes: fs.statSync(full).size };
      });
    return { workspace: WORKSPACE, dir, count: files.length, files };
  }
);

tool(
  "probe_media",
  {
    title: "動画情報の取得",
    description:
      "動画の長さ・解像度・fps・音声の有無を調べる。テキストの表示時間やフェード秒数を決める前に必ず確認する。",
    inputSchema: { input: z.string().describe("ワークスペース内の動画ファイルパス") },
  },
  async ({ input }) => ({ input, ...(await probe(resolveInput(input))) })
);

tool(
  "list_fonts",
  {
    title: "フォント一覧",
    description: "システムで使えるフォントを一覧する。テキストのフォントを指定したいときに使う。",
    inputSchema: {
      query: z.string().optional().describe("フォント名の部分一致で絞り込む（例: gothic, meiryo）"),
      limit: z.number().int().positive().max(200).optional().describe("最大件数。既定 50"),
    },
  },
  async ({ query, limit = 50 }) => {
    const all = listFontFiles().map((f) => ({ name: path.basename(f), path: f }));
    const q = query?.toLowerCase();
    const filtered = q ? all.filter((f) => f.name.toLowerCase().includes(q)) : all;
    return {
      default: path.basename(resolveFont()),
      total: filtered.length,
      fonts: filtered.slice(0, limit),
    };
  }
);

tool(
  "add_text",
  {
    title: "テキストを載せる",
    description:
      "動画にテキストを焼き込む。複数のテキストを別々の時間・位置に置ける。各テキスト単位のふわっとしたフェードにも対応。",
    inputSchema: {
      input: z.string().describe("入力動画（ワークスペース内の相対パス）"),
      output: z.string().describe("出力動画（ワークスペース内の相対パス）"),
      texts: z.array(textSchema).min(1).describe("載せるテキストのリスト"),
      ...encodeSchema,
    },
  },
  (args) => renderEdit(args)
);

tool(
  "add_fade",
  {
    title: "フェードイン/アウト",
    description:
      "動画の頭と尻にフェードを付ける。音声トラックがあれば音も一緒にフェードする（audioFade: false で映像だけ）。",
    inputSchema: {
      input: z.string().describe("入力動画（ワークスペース内の相対パス）"),
      output: z.string().describe("出力動画（ワークスペース内の相対パス）"),
      fadeIn: z.number().min(0).optional().describe("冒頭のフェードイン秒数。既定 0"),
      fadeOut: z.number().min(0).optional().describe("末尾のフェードアウト秒数。既定 0"),
      fadeColor: z.string().optional().describe("フェードの色。既定 black（white なども可）"),
      audioFade: z.boolean().optional().describe("音声も一緒にフェードする。既定 true"),
      ...encodeSchema,
    },
  },
  (args) => {
    if (!args.fadeIn && !args.fadeOut) throw new Error("fadeIn か fadeOut のどちらかを指定してください");
    return renderEdit(args);
  }
);

tool(
  "edit_video",
  {
    title: "テキスト＋フェードをまとめて適用",
    description:
      "テキストの焼き込みと全体のフェードを1回のエンコードで適用する。両方やりたいときは add_text と add_fade を続けて呼ぶより、こちらの方が速く画質も落ちない。",
    inputSchema: {
      input: z.string().describe("入力動画（ワークスペース内の相対パス）"),
      output: z.string().describe("出力動画（ワークスペース内の相対パス）"),
      texts: z.array(textSchema).optional().describe("載せるテキストのリスト（省略可）"),
      fadeIn: z.number().min(0).optional().describe("冒頭のフェードイン秒数。既定 0"),
      fadeOut: z.number().min(0).optional().describe("末尾のフェードアウト秒数。既定 0"),
      fadeColor: z.string().optional().describe("フェードの色。既定 black"),
      audioFade: z.boolean().optional().describe("音声も一緒にフェードする。既定 true"),
      ...encodeSchema,
    },
  },
  (args) => renderEdit(args)
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`sukima MCP server 起動。ワークスペース: ${WORKSPACE}`);
