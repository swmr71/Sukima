import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FONT_EXT = new Set([".ttf", ".otf", ".ttc", ".otc"]);

function fontDirs() {
  const dirs = [];
  if (process.platform === "win32") {
    dirs.push(path.join(process.env.SystemRoot || "C:\\Windows", "Fonts"));
    if (process.env.LOCALAPPDATA) {
      dirs.push(path.join(process.env.LOCALAPPDATA, "Microsoft", "Windows", "Fonts"));
    }
  } else if (process.platform === "darwin") {
    dirs.push("/System/Library/Fonts", "/Library/Fonts", path.join(os.homedir(), "Library/Fonts"));
  } else {
    dirs.push("/usr/share/fonts", "/usr/local/share/fonts", path.join(os.homedir(), ".fonts"));
  }
  if (process.env.SUKIMA_FONT_DIR) dirs.unshift(process.env.SUKIMA_FONT_DIR);
  return dirs.filter((d) => fs.existsSync(d));
}

function walk(dir, out, depth = 0) {
  if (depth > 4) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out, depth + 1);
    else if (FONT_EXT.has(path.extname(e.name).toLowerCase())) out.push(full);
  }
}

let cache = null;

/** システムにあるフォントファイル一覧（絶対パス）。 */
export function listFontFiles() {
  if (cache) return cache;
  const out = [];
  for (const dir of fontDirs()) walk(dir, out);
  cache = out.sort();
  return cache;
}

/** 日本語が出せる可能性の高い順の既定フォント候補。 */
const DEFAULT_CANDIDATES = [
  "YuGothM.ttc", "YuGothR.ttc", "yugothm.ttc", "meiryo.ttc", "msgothic.ttc", "YuGothic",
  "NotoSansCJK", "NotoSansJP", "SourceHanSans", "ヒラギノ", "HiraginoSans", "Hiragino",
  "ipag.ttf", "ipaexg.ttf", "DejaVuSans.ttf", "Arial.ttf", "arial.ttf",
];

/**
 * フォント指定を実ファイルに解決する。
 * - パスっぽい文字列 → そのまま（存在チェックのみ）
 * - 名前 → ファイル名の部分一致で探す
 * - 未指定 → 日本語の出せる既定フォント
 */
export function resolveFont(spec) {
  const files = listFontFiles();

  if (spec) {
    if (spec.includes("/") || spec.includes("\\") || FONT_EXT.has(path.extname(spec).toLowerCase())) {
      const abs = path.resolve(spec);
      if (fs.existsSync(abs)) return abs;
      // ファイル名だけ指定されたケースに備えて名前検索へ落とす
    }
    const needle = spec.toLowerCase().replace(/\s+/g, "");
    const hit =
      files.find((f) => path.basename(f, path.extname(f)).toLowerCase().replace(/\s+/g, "") === needle) ||
      files.find((f) => path.basename(f).toLowerCase().replace(/\s+/g, "").includes(needle));
    if (hit) return hit;
    throw new Error(
      `フォントが見つかりません: ${spec}\nlist_fonts ツールで利用可能なフォントを確認してください。`
    );
  }

  for (const cand of DEFAULT_CANDIDATES) {
    const needle = cand.toLowerCase();
    const hit = files.find((f) => path.basename(f).toLowerCase().includes(needle));
    if (hit) return hit;
  }
  if (files.length > 0) return files[0];
  throw new Error(
    "利用可能なフォントが見つかりませんでした。font にフォントファイルのパスを指定するか、環境変数 SUKIMA_FONT_DIR を設定してください。"
  );
}
