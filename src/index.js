#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { renderProject, renderProjectDraft } from "./compose.js";
import { renderEdit } from "./edit.js";
import { probe } from "./ffmpeg.js";
import { listVersions, readPreviousVersion, readVersion } from "./history.js";
import { hasMediaIndex, mergeScenes, readMediaIndex, sceneTimes, writeMediaIndex } from "./mediaIndex.js";
import { searchMedia } from "./mediaSearch.js";
import { applyPatch } from "./patch.js";
import { buildSceneSheet, buildTimeline, previewFrames } from "./preview.js";
import { FIT_MODES } from "./project.js";
import { DEFAULT_PROJECT, listProjects, readProject, restoreProject, writeProject } from "./store.js";
import { isAvailable as isTranscribeAvailable, transcribe } from "./transcribe.js";
import { listFontFiles, resolveFont } from "./fonts.js";
import { POSITION_NAMES } from "./filters.js";
import { getWorkspace, listRoots, resolveInput, resolveInWorkspace, setWorkspace, toRelative } from "./workspace.js";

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
  preview: z
    .boolean()
    .optional()
    .describe("出力結果のタイムライン画像を返して目視確認できるようにする。既定 true"),
  crf: z.number().int().min(0).max(51).optional().describe("画質 0〜51（小さいほど高画質・大容量）。既定 20"),
  preset: z
    .enum(["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"])
    .optional()
    .describe("エンコード速度と圧縮率のバランス。既定 medium"),
  overwrite: z.boolean().optional().describe("output が既にある場合に上書きする。既定 false"),
};

const server = new McpServer({ name: "sukima", version: "0.1.0" });

const image = (base64) => ({ type: "image", data: base64, mimeType: "image/jpeg" });

/**
 * ハンドラは普通のオブジェクトを返す。画像を見せたいときは
 * { images: [base64...], ...そのほか } の形にすると画像ブロックとして添付する。
 *
 * 音声（type: "audio"）も試したが、このクライアントでは
 * 「ファイルとして保存された」というテキストになるだけで AI には聞こえなかった。
 * MCP のスキーマ上は存在しても、聞かせる用途にはまだ使えない。
 */
function ok(result) {
  const { images = [], ...data } = result ?? {};
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }, ...images.map(image)],
  };
}

const fail = (err) => ({ isError: true, content: [{ type: "text", text: `エラー: ${err.message}` }] });

const tool = (name, config, handler) =>
  server.registerTool(name, config, async (args) => {
    try {
      return ok(await handler(args ?? {}));
    } catch (err) {
      return fail(err);
    }
  });

/** 編集結果をそのまま目視確認できるよう、出力のタイムラインを添えて返す。 */
async function renderWithPreview({ preview = true, ...args }) {
  const result = await renderEdit(args);
  if (!preview) return result;

  const sheet = await buildTimeline({ input: result.output, count: 6, columns: 3, thumbWidth: 220 });
  return {
    ...result,
    preview: { grid: sheet.grid, times: sheet.times, note: "上の画像は出力結果を等間隔に抜き出したもの" },
    images: [sheet.base64],
  };
}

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
        const rel = toRelative(full);
        return { path: rel, sizeBytes: fs.statSync(full).size, indexed: hasMediaIndex(rel) };
      });
    return { workspace: getWorkspace(), dir, count: files.length, files };
  }
);

tool(
  "get_workspace",
  {
    title: "いまの作業フォルダ",
    description:
      "編集の対象になっているフォルダと、切り替え先に選べるフォルダを返す。指定された動画が見つからないときは、まずこれで場所を確認する。",
    inputSchema: {},
  },
  () => ({
    workspace: getWorkspace(),
    allowedRoots: listRoots(),
    note: "allowedRoots とその中のフォルダにだけ切り替えられます",
  })
);

tool(
  "set_workspace",
  {
    title: "作業フォルダを切り替える",
    description:
      "編集対象のフォルダを切り替える。切り替えられるのは、起動時に許可されたフォルダ（get_workspace の allowedRoots）とその中だけ。それ以外の場所を使いたい場合は、利用者に Web UI から選んでもらうか SUKIMA_WORKSPACE への追加を頼むこと。",
    inputSchema: {
      path: z.string().describe("切り替え先のフォルダ（絶対パス、または今のワークスペースからの相対パス）"),
    },
  },
  ({ path: dir }) => ({ workspace: setWorkspace(dir), allowedRoots: listRoots() })
);

tool(
  "probe_media",
  {
    title: "動画情報の取得",
    description:
      "動画の長さ・解像度・fps・音声の有無を調べる。テキストの表示時間やフェード秒数を決める前に必ず確認する。",
    inputSchema: { input: z.string().describe("動画ファイルパス（許可フォルダの中なら、いまのワークスペースの外でもよい）") },
  },
  async ({ input }) => ({ input, ...(await probe(resolveInput(input))) })
);

tool(
  "index_media",
  {
    title: "素材の索引を作る（ナレーション準備・ライブラリ登録）",
    description:
      "ナレーション原稿を書く前に、素材の中身を索引にしておく。" +
      "interval 秒ごとに区切った画面をコンタクトシートで返すので、見た内容を save_media_notes で書き添える。" +
      "音声の文字起こしモデルが用意されていれば（SUKIMA_WHISPER_MODEL）自動でここに入る。" +
      "既に索引があれば、書いた説明とタグを保持したまま作り直す。" +
      "索引は素材のあるフォルダ（いまのワークスペースとは限らない）の .sukima/media/ に保存され、" +
      "search_media で横断検索できるようになる。input は許可されているフォルダなら現在のワークスペースの外でもよい。",
    inputSchema: {
      input: z.string().describe("動画ファイルパス（許可フォルダの中なら、いまのワークスペースの外でもよい）"),
      interval: z.number().positive().max(300).optional().describe("画面を区切る間隔（秒）。既定 15"),
      transcribe: z.boolean().optional().describe("音声の文字起こしを試みるか。既定 true（モデルが無ければ自動でスキップ）"),
      language: z.string().optional().describe("文字起こしの言語。既定 ja（auto で自動検出）"),
    },
  },
  async ({ input, interval = 15, transcribe: wantTranscribe = true, language = "ja" }) => {
    const inAbs = resolveInput(input);
    const info = await probe(inAbs);
    if (!info.hasVideo) throw new Error(`映像トラックがありません: ${input}`);

    const previous = readMediaIndex(input);
    const times = sceneTimes(info.duration ?? 0, interval);
    const scenes = mergeScenes(times, previous?.scenes);

    let transcript = previous?.transcript ?? null;
    let transcriptNote;
    if (wantTranscribe && info.hasAudio) {
      if (isTranscribeAvailable()) {
        transcript = await transcribe(inAbs, { language });
      } else {
        transcriptNote =
          "文字起こしモデルが見つかりません（SUKIMA_WHISPER_MODEL で ggml 形式のモデルを指定してください）。" +
          "画面の説明だけで索引を作りました。";
      }
    }

    const index = {
      source: input,
      indexedAt: new Date().toISOString(),
      duration: info.duration,
      resolution: info.width ? `${info.width}x${info.height}` : null,
      hasAudio: info.hasAudio,
      interval,
      tags: previous?.tags ?? [],
      scenes,
      transcript,
    };
    const saved = writeMediaIndex(input, index);

    const sheet = await buildSceneSheet({ input, times, columns: Math.min(4, times.length), thumbWidth: 220 });
    return {
      ...index,
      root: saved.root,
      path: saved.path,
      note:
        transcriptNote ??
        "コンタクトシートの各コマが scenes の time に対応する。見た内容を save_media_notes で書き添えてください。",
      images: [sheet.base64],
    };
  }
);

tool(
  "save_media_notes",
  {
    title: "素材の索引に書き込む",
    description:
      "index_media で作った索引に、画面の説明・タグ・文字起こしの手直しを書き込む。" +
      "scenes は time が一致するものだけ更新する（無い time を渡すとエラーになる）。" +
      "tags は search_media で横断検索するときの手がかりになる（「海」「インタビュー」など自由に付けてよい）。",
    inputSchema: {
      input: z.string().describe("動画ファイルパス（許可フォルダの中なら、いまのワークスペースの外でもよい）"),
      scenes: z
        .array(z.object({ time: z.number(), description: z.string() }))
        .optional()
        .describe('[{"time":15,"description":"海辺を歩く後ろ姿、逆光"}]'),
      tags: z.array(z.string()).optional().describe('タグを丸ごと置き換える。例: ["海","インタビュー","逆光"]'),
      transcript: z
        .object({ text: z.string(), segments: z.array(z.object({ start: z.number(), end: z.number(), text: z.string() })).optional() })
        .optional()
        .describe("文字起こしを手直しした場合に上書きする"),
    },
  },
  ({ input, scenes, tags, transcript }) => {
    const index = readMediaIndex(input);
    if (!index) throw new Error(`索引がありません: ${input}（先に index_media を呼んでください）`);

    if (scenes) {
      const byTime = new Map(index.scenes.map((s) => [s.time, s]));
      for (const { time, description } of scenes) {
        const target = byTime.get(time);
        if (!target) {
          throw new Error(
            `time=${time} は索引にありません（あるのは ${index.scenes.map((s) => s.time).join(", ")}）`
          );
        }
        target.description = description;
      }
    }
    if (tags) index.tags = tags;
    if (transcript) index.transcript = { ...index.transcript, ...transcript };

    const saved = writeMediaIndex(input, index);
    return { ...index, root: saved.root, path: saved.path };
  }
);

tool(
  "get_media_notes",
  {
    title: "素材の索引を読む",
    description: "index_media で作った索引（画面の説明・タグ・文字起こし）を画像なしで読む。ナレーションを書くときに使う。",
    inputSchema: { input: z.string().describe("動画ファイルパス（許可フォルダの中なら、いまのワークスペースの外でもよい）") },
  },
  ({ input }) => {
    const index = readMediaIndex(input);
    if (!index) throw new Error(`索引がありません: ${input}（先に index_media を呼んでください）`);
    return index;
  }
);

tool(
  "search_media",
  {
    title: "素材をキーワードで横断検索する（メディアライブラリ）",
    description:
      "許可されているフォルダ全体から、ファイル名・タグ・画面の説明・文字起こしをキーワードで探す。" +
      "「海のカット」のように内容で探したいときに使う。プロジェクト（いまのワークスペース）を跨いで探せる。" +
      "query は空白区切りで AND 検索する。query も tags も省略すると、索引のある素材（内容が分かっている素材）を一覧する。" +
      "内容まで検索できるのは index_media で索引を作った素材だけ。索引が無い素材はファイル名だけで一致する。" +
      "見つけたら、その root と path から絶対パスを組み立ててプロジェクトの source にそのまま使える。",
    inputSchema: {
      query: z.string().optional().describe("キーワード（空白区切りで AND）。例: 海 夕方"),
      tags: z.array(z.string()).optional().describe("このタグを全部持つものだけに絞り込む"),
      root: z.string().optional().describe("特定の許可フォルダだけに絞る（絶対パス）。省略で全部の許可フォルダを探す"),
    },
  },
  ({ query, tags, root }) => {
    const results = searchMedia({ query, tags, root });
    return { query, tags, count: results.length, results };
  }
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
      input: z.string().describe("入力動画（許可フォルダの中なら、いまのワークスペースの外でもよい）"),
      output: z.string().describe("出力動画（ワークスペース内の相対パス）"),
      texts: z.array(textSchema).min(1).describe("載せるテキストのリスト"),
      ...encodeSchema,
    },
  },
  (args) => renderWithPreview(args)
);

tool(
  "add_fade",
  {
    title: "フェードイン/アウト",
    description:
      "動画の頭と尻にフェードを付ける。音声トラックがあれば音も一緒にフェードする（audioFade: false で映像だけ）。",
    inputSchema: {
      input: z.string().describe("入力動画（許可フォルダの中なら、いまのワークスペースの外でもよい）"),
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
    return renderWithPreview(args);
  }
);

tool(
  "edit_video",
  {
    title: "テキスト＋フェードをまとめて適用",
    description:
      "テキストの焼き込みと全体のフェードを1回のエンコードで適用する。両方やりたいときは add_text と add_fade を続けて呼ぶより、こちらの方が速く画質も落ちない。",
    inputSchema: {
      input: z.string().describe("入力動画（許可フォルダの中なら、いまのワークスペースの外でもよい）"),
      output: z.string().describe("出力動画（ワークスペース内の相対パス）"),
      texts: z.array(textSchema).optional().describe("載せるテキストのリスト（省略可）"),
      fadeIn: z.number().min(0).optional().describe("冒頭のフェードイン秒数。既定 0"),
      fadeOut: z.number().min(0).optional().describe("末尾のフェードアウト秒数。既定 0"),
      fadeColor: z.string().optional().describe("フェードの色。既定 black"),
      audioFade: z.boolean().optional().describe("音声も一緒にフェードする。既定 true"),
      ...encodeSchema,
    },
  },
  (args) => renderWithPreview(args)
);

const videoClipSchema = z.object({
  type: z.literal("video"),
  source: z
    .string()
    .describe(
      "素材の動画ファイル。ワークスペース内の相対パスの他、許可フォルダの中なら絶対パスでもよい" +
        "（search_media で見つけた root+path から組み立てれば、プロジェクトの外にある素材をそのまま使える）"
    ),
  start: z.number().min(0).optional().describe("完成品の中でこのクリップが始まる時刻（秒）。既定 0"),
  in: z.number().min(0).optional().describe("素材のどこから使うか（秒）。既定 0"),
  duration: z.number().positive().optional().describe("使う長さ（秒）。既定は素材の残り全部"),
  x: z.number().optional().describe("配置する枠の左上 X。既定 0"),
  y: z.number().optional().describe("配置する枠の左上 Y。既定 0"),
  width: z.number().positive().optional().describe("枠の幅。既定は出力の幅いっぱい"),
  height: z.number().positive().optional().describe("枠の高さ。既定は出力の高さいっぱい"),
  fit: z
    .enum(FIT_MODES)
    .optional()
    .describe("枠への収め方。contain=全体を収める（既定）/ cover=枠を埋めて切り取る / stretch=引き伸ばす"),
  opacity: z.number().min(0).max(1).optional().describe("不透明度 0〜1。既定 1"),
  fadeIn: z.number().min(0).optional().describe("このクリップが透明から現れる秒数。既定 0"),
  fadeOut: z.number().min(0).optional().describe("このクリップが透明に消える秒数。既定 0"),
  volume: z.number().min(0).optional().describe("音量の倍率。既定 1"),
  mute: z.boolean().optional().describe("このクリップの音を使わない。既定 false"),
});

const textClipSchema = textSchema.extend({ type: z.literal("text") });

const projectSchema = z.object({
  width: z.number().int().positive().optional().describe("出力の幅。既定は最初の素材に合わせる"),
  height: z.number().int().positive().optional().describe("出力の高さ。既定は最初の素材に合わせる"),
  fps: z.number().positive().optional().describe("出力の fps。既定は最初の素材に合わせる"),
  background: z.string().optional().describe("下地の色。既定 black"),
  duration: z.number().positive().optional().describe("全体の長さ（秒）。既定は一番遅く終わるクリップに合わせる"),
  fadeIn: z.number().min(0).optional().describe("完成品全体のフェードイン秒数。既定 0"),
  fadeOut: z.number().min(0).optional().describe("完成品全体のフェードアウト秒数。既定 0"),
  fadeColor: z.string().optional().describe("全体フェードの色。既定 black"),
  layers: z
    .array(
      z.object({
        name: z.string().optional().describe("レイヤー名（表示用）"),
        clips: z.array(z.union([videoClipSchema, textClipSchema])).describe("このレイヤーに置くクリップ"),
      })
    )
    .min(1)
    .describe("下から順に重なるレイヤー。配列の先頭が一番下"),
});

tool(
  "render_project",
  {
    title: "複数ソースを合成して書き出す",
    description:
      "複数の動画とテキストをレイヤーに重ねて1本に合成する。動画を時間軸に並べればカット繋ぎ、小さい枠で上のレイヤーに置けばワイプ（PiP）になる。1つの素材にテキストを載せるだけなら edit_video の方が速い。",
    inputSchema: {
      project: projectSchema.optional().describe("合成の設計図。name を指定する場合は省略できる"),
      name: z.string().optional().describe("保存済みプロジェクトの名前（project の代わりに使う）"),
      output: z.string().describe("出力動画（ワークスペース内の相対パス）"),
      ...encodeSchema,
    },
  },
  async ({ preview = true, name, ...args }) => {
    // project を省いて name だけ渡せば、保存済みのプロジェクトをそのまま書き出せる
    if (!args.project && name) {
      const saved = readProject(name);
      if (!saved) throw new Error(`プロジェクト「${name}」が見つかりません`);
      args.project = saved;
    }
    if (!args.project) throw new Error("project か name のどちらかを指定してください");

    const result = await renderProject(args);
    if (!preview) return result;
    const sheet = await buildTimeline({ input: result.output, count: 8, columns: 4, thumbWidth: 220 });
    return {
      ...result,
      preview: { grid: sheet.grid, times: sheet.times, note: "上の画像は合成結果を等間隔に抜き出したもの" },
      images: [sheet.base64],
    };
  }
);

tool(
  "save_project",
  {
    title: "プロジェクトを保存",
    description:
      "編集中のプロジェクトをワークスペースに保存する。Web UI（npm run ui）を開いていれば、保存した内容がその場で画面に反映される。書き出す前の下組みを人間に見せたいときや、続きを後で編集したいときに使う。",
    inputSchema: {
      project: projectSchema.describe("保存する設計図"),
      name: z
        .string()
        .optional()
        .describe(`プロジェクト名。既定 "${DEFAULT_PROJECT}"（UI が最初に開くのはこの名前）`),
    },
  },
  async ({ project, name = DEFAULT_PROJECT }) => ({
    ...writeProject(name, project),
    note: "Web UI を開いていれば自動で反映されます",
  })
);

tool(
  "load_project",
  {
    title: "プロジェクトを読み込む",
    description:
      "保存済みのプロジェクトを読み込む。人間が UI で組んだ続きを引き継いで編集したいときに使う。",
    inputSchema: {
      name: z.string().optional().describe(`プロジェクト名。既定 "${DEFAULT_PROJECT}"`),
    },
  },
  ({ name = DEFAULT_PROJECT }) => {
    const project = readProject(name);
    if (!project) throw new Error(`プロジェクト「${name}」が見つかりません`);
    return { name, project };
  }
);

tool(
  "patch_project",
  {
    title: "プロジェクトを部分的に直す",
    description:
      "保存済みプロジェクトの一部だけを書き換える。テロップを1行直すのに全体を送り直すと、" +
      "関係ない部分を写し間違えるので、変えたいところが決まっているならこちらを使う。" +
      "レイヤーは名前でも番号でも指定できる。values に null を入れるとその項目を消す（既定に戻る）。" +
      "1つでも失敗したら何も変更しない。",
    inputSchema: {
      name: z.string().optional().describe(`プロジェクト名。既定 "${DEFAULT_PROJECT}"`),
      ops: z
        .array(z.record(z.any()))
        .min(1)
        .describe(
          "変更内容の配列。" +
            '{"op":"set_clip","layer":"テロップ","index":0,"values":{"text":"新しい文言","y":"h-200"}} / ' +
            '{"op":"add_clip","layer":"ベース","clip":{...},"index":2} / ' +
            '{"op":"remove_clip","layer":0,"index":1} / ' +
            '{"op":"move_clip","layer":"ベース","index":0,"toLayer":"ワイプ"} / ' +
            '{"op":"set_project","values":{"fadeOut":1}} / ' +
            '{"op":"add_layer","name":"字幕"} / {"op":"remove_layer","layer":"字幕"} / ' +
            '{"op":"rename_layer","layer":0,"name":"ベース"}'
        ),
    },
  },
  ({ name = DEFAULT_PROJECT, ops }) => {
    const current = readProject(name);
    if (!current) throw new Error(`プロジェクト「${name}」が見つかりません`);
    const { project, applied } = applyPatch(current, ops);
    const saved = writeProject(name, project);
    return { ...saved, applied, project };
  }
);

tool(
  "preview_project",
  {
    title: "組んだ結果を見る",
    description:
      "保存済みプロジェクトを低画質で仮に書き出し、等間隔に抜いたコマを1枚の画像で返す。" +
      "**書き出す前に、自分が組んだ合成が意図どおりか自分の目で確かめるために使う。**" +
      "テロップが被写体に被っていないか、テロップの位置や尺が合っているかはここで分かる。" +
      "preview_frame は素材1本を見る道具なので、合成結果を見たいときはこちらを使う。" +
      "低画質・低 fps なので本番の書き出しよりずっと速い。",
    inputSchema: {
      name: z.string().optional().describe(`プロジェクト名。既定 "${DEFAULT_PROJECT}"`),
      count: z.number().int().min(1).max(24).optional().describe("抜き出すコマ数。既定 6"),
      columns: z.number().int().min(1).max(6).optional().describe("横に並べる数。既定 3"),
      fps: z.number().min(1).max(30).optional().describe("下見の fps。既定 12。下げるほど速い"),
      width: z.number().int().min(160).max(1920).optional().describe("下見の横幅。既定 480"),
    },
  },
  async ({ name = DEFAULT_PROJECT, count = 6, columns = 3, fps = 12, width = 480 }) => {
    const project = readProject(name);
    if (!project) throw new Error(`プロジェクト「${name}」が見つかりません`);

    const draft = await renderProjectDraft({ project, fps, width });
    const sheet = await buildTimeline({ input: draft.output, count, columns, thumbWidth: 220 });
    return {
      name,
      draft,
      preview: {
        grid: sheet.grid,
        times: sheet.times,
        note: "上の画像は下見の書き出しを等間隔に抜いたもの。本番より低画質なので、粗さは判断材料にしない",
      },
      images: [sheet.base64],
    };
  }
);

tool(
  "restore_project",
  {
    title: "プロジェクトを1つ前に戻す",
    description:
      "上書きされる直前の内容に戻す。AI と人が同じプロジェクトを触るので、" +
      "取り違えて保存してしまったときの復旧に使う。" +
      "version を省くと1つ前の版に戻る。list_versions で見た版を指定すればそこまで戻れる。" +
      "戻した状態も新しい版として記録されるので、戻しすぎても進み直せる。",
    inputSchema: {
      name: z.string().optional().describe(`プロジェクト名。既定 "${DEFAULT_PROJECT}"`),
      version: z.string().optional().describe("戻したい版（list_versions の version）。省略で1つ前"),
    },
  },
  ({ name = DEFAULT_PROJECT, version }) => {
    // 版が指定されていれば git の履歴から、無ければ1つ前へ
    if (version) {
      const project = readVersion(name, version);
      if (!project) throw new Error(`版が見つかりません: ${version}（list_versions で確認してください）`);
      // 戻したこと自体を版として残す（戻しすぎても進み直せるように）
      writeProject(name, project, { newVersion: true });
      return { name, project, restored: version };
    }

    const previous = readPreviousVersion(name);
    if (previous?.project) {
      writeProject(name, previous.project, { newVersion: true });
      return { name, project: previous.project, restored: previous.short, at: previous.at };
    }

    // git が使えない環境では、上書き直前の控えに頼る
    const project = restoreProject(name);
    if (!project) throw new Error(`プロジェクト「${name}」に戻せる版がありません`);
    return { name, project, restored: "backup" };
  }
);

tool(
  "list_versions",
  {
    title: "プロジェクトの履歴",
    description:
      "保存のたびに記録された版を新しい順に一覧する。restore_project に version を渡せばその時点に戻せる。" +
      "短い間隔の保存は1つの版にまとまる。",
    inputSchema: {
      name: z.string().optional().describe(`プロジェクト名。既定 "${DEFAULT_PROJECT}"`),
      limit: z.number().int().min(1).max(200).optional().describe("最大件数。既定 50"),
    },
  },
  ({ name = DEFAULT_PROJECT, limit = 50 }) => {
    const versions = listVersions(name, { limit });
    return {
      name,
      versions,
      note: versions.length === 0 ? "履歴がありません（git が使えないか、まだ保存していません）" : undefined,
    };
  }
);

tool(
  "list_projects",
  {
    title: "保存済みプロジェクト一覧",
    description: "ワークスペースに保存されているプロジェクトを新しい順に一覧する。",
    inputSchema: {},
  },
  () => ({ projects: listProjects() })
);

tool(
  "preview_timeline",
  {
    title: "簡易タイムライン",
    description:
      "動画全体を等間隔に抜き出した1枚のコンタクトシート（簡易タイムライン）を画像で返す。どの時間に何が写っているかを掴んでから、テキストの表示区間やフェード秒数を決めるために使う。",
    inputSchema: {
      input: z.string().describe("入力動画（許可フォルダの中なら、いまのワークスペースの外でもよい）"),
      count: z.number().int().min(2).max(24).optional().describe("抜き出すコマ数。既定 8"),
      columns: z.number().int().min(1).max(8).optional().describe("横に並べる数。既定 4"),
      thumbWidth: z.number().int().min(80).max(640).optional().describe("1コマの幅 px。既定 240"),
      save: z.string().optional().describe("画像をワークスペースに保存する場合のパス（例 timeline.jpg）"),
    },
  },
  async (args) => {
    const { base64, ...rest } = await buildTimeline(args);
    return { ...rest, images: [base64] };
  }
);

tool(
  "preview_frame",
  {
    title: "フレームを見る",
    description:
      "指定した時刻のフレームを画像で返す。テキストの位置や色、フェードの効き具合を実際に目で確認して、必要なら数値を直すために使う。",
    inputSchema: {
      input: z.string().describe("入力動画（許可フォルダの中なら、いまのワークスペースの外でもよい）"),
      times: z.array(z.number().min(0)).min(1).max(6).optional().describe("見たい時刻（秒）のリスト。既定は真ん中1枚"),
      width: z.number().int().min(160).max(1280).optional().describe("画像の幅 px。既定 480"),
      save: z.string().optional().describe("画像をワークスペースに保存する場合のパス（例 check.jpg）"),
    },
  },
  async (args) => {
    const { frames, ...rest } = await previewFrames(args);
    return {
      ...rest,
      frames: frames.map((f) => ({ time: f.time })),
      images: frames.map((f) => f.base64),
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`sukima MCP server 起動。ワークスペース: ${getWorkspace()}`);
