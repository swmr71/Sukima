#!/usr/bin/env node
/**
 * ローカル Web UI のサーバー。
 * MCP と同じ編集ロジック（edit.js / preview.js）をそのまま HTTP に載せただけで、
 * 編集の実体はどちらから呼んでも同じ。
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { renderProject, renderProjectDraft, renderProjectFrame } from "./compose.js";
import { renderPreviewFrame } from "./edit.js";
import { probe } from "./ffmpeg.js";
import { listFontFiles, resolveFont } from "./fonts.js";
import { POSITION_NAMES } from "./filters.js";
import { FIT_MODES } from "./project.js";
import { listVersions, readPreviousVersion, readVersion } from "./history.js";
import { listMediaIn, searchMedia } from "./mediaSearch.js";
import { DEFAULT_PROJECT, deleteProject, listProjects, readProject, watchProjects, writeProject } from "./store.js";
import { SAVE_DIR, grantRoot, isAllowed, listFolders, listRoots, resolveInSaveDir, resolveInput } from "./workspace.js";

const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const MAX_BODY = 1024 * 1024;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".m4v": "video/mp4",
};

const sendJson = (res, status, data) => {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length });
  res.end(body);
};

const sendBuffer = (res, buf, type, extraHeaders = {}) => {
  res.writeHead(200, { "Content-Type": type, "Content-Length": buf.length, ...extraHeaders });
  res.end(buf);
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("リクエストが大きすぎます"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new Error("JSON として読めませんでした"));
      }
    });
    req.on("error", reject);
  });
}

/** 動画を Range 対応で流す。これがないとブラウザでシークできない。 */
function streamVideo(req, res, absPath) {
  const stat = fs.statSync(absPath);
  const type = MIME[path.extname(absPath).toLowerCase()] || "application/octet-stream";
  const range = req.headers.range;

  if (!range) {
    res.writeHead(200, { "Content-Type": type, "Content-Length": stat.size, "Accept-Ranges": "bytes" });
    fs.createReadStream(absPath).pipe(res);
    return;
  }

  const match = /bytes=(\d*)-(\d*)/.exec(range);
  const start = match?.[1] ? Number(match[1]) : 0;
  const end = match?.[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
  if (!(start >= 0 && start <= end && end < stat.size)) {
    res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
    res.end();
    return;
  }

  res.writeHead(206, {
    "Content-Type": type,
    "Content-Length": end - start + 1,
    "Content-Range": `bytes ${start}-${end}/${stat.size}`,
    "Accept-Ranges": "bytes",
  });
  fs.createReadStream(absPath, { start, end }).pipe(res);
}

function serveStatic(res, urlPath) {
  const name = urlPath === "/" ? "index.html" : urlPath.slice(1);
  const abs = path.join(PUBLIC_DIR, name);
  if (!abs.startsWith(PUBLIC_DIR) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  sendBuffer(res, fs.readFileSync(abs), MIME[path.extname(abs).toLowerCase()] || "application/octet-stream");
}

async function handle(req, res, url) {
  const q = url.searchParams;

  if (req.method === "GET" && url.pathname === "/api/state") {
    sendJson(res, 200, {
      saveDir: SAVE_DIR,
      roots: listRoots(),
      positions: POSITION_NAMES,
      fitModes: FIT_MODES,
      defaultFont: path.basename(resolveFont()),
      fonts: listFontFiles().map((f) => path.basename(f)),
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/probe") {
    sendJson(res, 200, await probe(resolveInput(q.get("input"))));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/video") {
    streamVideo(req, res, resolveInput(q.get("input")));
    return;
  }

  // 書き出し結果・下見は SAVE_DIR 側にあるので、素材用の /api/video とは別の経路で読む。
  if (req.method === "GET" && url.pathname === "/api/output") {
    streamVideo(req, res, resolveInSaveDir(q.get("path"), { label: "path" }));
    return;
  }

  // タイムラインの1コマ。素材そのままなので長くキャッシュしてよい。
  if (req.method === "GET" && url.pathname === "/api/thumb") {
    const { jpeg } = await renderPreviewFrame({
      input: q.get("input"),
      time: Number(q.get("time") || 0),
      width: Number(q.get("width") || 160),
    });
    sendBuffer(res, jpeg, "image/jpeg", { "Cache-Control": "public, max-age=3600" });
    return;
  }

  // 合成結果の1フレーム。書き出さずに仕上がりを見るためのもの。
  if (req.method === "POST" && url.pathname === "/api/preview") {
    const { project, time, width } = await readBody(req);
    const { jpeg } = await renderProjectFrame({ project, time, width });
    sendBuffer(res, jpeg, "image/jpeg", { "Cache-Control": "no-store" });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/render") {
    sendJson(res, 200, await renderProject(await readBody(req)));
    return;
  }

  // 動きの確認用。低画質・低 fps なので、本番の書き出しを待たずに再生できる。
  if (req.method === "POST" && url.pathname === "/api/draft") {
    const { project, fps, width, audio } = await readBody(req);
    sendJson(res, 200, await renderProjectDraft({ project, fps, width, audio }));
    return;
  }

  // ---- プロジェクトの保存（MCP と共有する） ----

  if (req.method === "GET" && url.pathname === "/api/projects") {
    sendJson(res, 200, { projects: listProjects() });
    return;
  }

  // 履歴（.sukima の中の git）
  if (req.method === "GET" && url.pathname === "/api/versions") {
    const name = q.get("name") || DEFAULT_PROJECT;
    sendJson(res, 200, { name, versions: listVersions(name, { limit: 50 }) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/restore") {
    const { name = DEFAULT_PROJECT, version } = await readBody(req);
    const project = version ? readVersion(name, version) : readPreviousVersion(name)?.project;
    if (!project) {
      sendJson(res, 400, { error: version ? `版が見つかりません: ${version}` : "これ以上戻せません" });
      return;
    }
    // 戻したこと自体を版として残す（戻しすぎても進み直せるように）
    writeProject(name, project, { newVersion: true });
    sendJson(res, 200, { name, project });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/project") {
    const name = q.get("name") || DEFAULT_PROJECT;
    sendJson(res, 200, { name, project: readProject(name) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/project") {
    // 自動保存は直前の版にまとめ、人が押した「保存」は区切りとして版を分ける
    const { name = DEFAULT_PROJECT, project, newVersion = false } = await readBody(req);
    sendJson(res, 200, writeProject(name, project, { newVersion }));
    return;
  }

  if (req.method === "DELETE" && url.pathname === "/api/project") {
    sendJson(res, 200, { deleted: deleteProject(q.get("name")) });
    return;
  }

  // ---- 素材を探す ----

  // フォルダを選ぶための一覧。ブラウザを触っているのは本人なので、どこでも辿れてよい。
  // 中の動画・音声ファイルも一緒に返すので、「＋ 動画」のダイアログはこれ1本で足りる。
  if (req.method === "GET" && url.pathname === "/api/folders") {
    const dir = q.get("path") || listRoots()[0];
    const data = listFolders(dir);
    const allowed = isAllowed(dir);
    const files = allowed ? listMediaIn(dir) : [];
    sendJson(res, 200, { ...data, allowed, files });
    return;
  }

  // 新しいフォルダを素材として開放する（人がブラウザで操作している前提）。
  // 以後 AI にも開放される。「作業フォルダに切り替える」という概念はもう無い。
  if (req.method === "POST" && url.pathname === "/api/roots") {
    const { path: dir } = await readBody(req);
    const result = grantRoot(dir);
    sendJson(res, 200, result);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/search") {
    sendJson(res, 200, {
      results: searchMedia({ query: q.get("query") || undefined, root: q.get("root") || undefined }),
    });
    return;
  }

  // 保存フォルダの変更をブラウザへ流す。AI が書き換えたらその場で画面に反映される。
  if (req.method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 2000\n\n");
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }

  if (req.method === "GET") {
    serveStatic(res, url.pathname);
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

/** SSE で繋がっているブラウザ。 */
const clients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
    }
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  handle(req, res, url).catch((err) => {
    if (!res.headersSent) sendJson(res, 400, { error: err.message });
    else res.end();
  });
});

const port = Number(process.env.SUKIMA_PORT || 5173);
const host = process.env.SUKIMA_HOST || "127.0.0.1";

// 保存先（SAVE_DIR）は起動後に変わらないので、監視は1回張るだけでよい
// （以前は「作業フォルダの切り替え」に合わせて張り直していたが、その概念自体が無くなった）。
const stopWatching = watchProjects((name) => broadcast("project", { name }));

server.listen(port, host, () => {
  console.log(`Sukima UI: http://${host}:${port}`);
  console.log(`保存先: ${SAVE_DIR}`);
  console.log(`素材の許可フォルダ: ${listRoots().join(", ")}`);
});

server.on("close", () => {
  stopWatching();
  for (const res of clients) res.end();
  clients.clear();
});

export { server };
