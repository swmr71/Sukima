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

import { renderProject, renderProjectFrame } from "./compose.js";
import { renderPreviewFrame } from "./edit.js";
import { probe } from "./ffmpeg.js";
import { listFontFiles, resolveFont } from "./fonts.js";
import { POSITION_NAMES } from "./filters.js";
import { FIT_MODES } from "./project.js";
import { WORKSPACE, resolveInput, toRelative } from "./workspace.js";

const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const MEDIA_EXT = new Set([".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"]);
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

/** ワークスペース内の動画を再帰的に探す（深さは控えめに）。 */
function findMedia(dir = WORKSPACE, depth = 0) {
  if (depth > 2) return [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...findMedia(full, depth + 1));
    else if (MEDIA_EXT.has(path.extname(e.name).toLowerCase())) {
      out.push({ path: toRelative(full), sizeBytes: fs.statSync(full).size });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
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
      workspace: WORKSPACE,
      files: findMedia(),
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

  if (req.method === "GET") {
    serveStatic(res, url.pathname);
    return;
  }

  sendJson(res, 404, { error: "not found" });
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

server.listen(port, host, () => {
  console.log(`Sukima UI: http://${host}:${port}`);
  console.log(`ワークスペース: ${WORKSPACE}`);
});

export { server };
