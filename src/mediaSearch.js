/**
 * 許可フォルダ全体を横断した素材検索。「メディアライブラリ」の実体。
 *
 * プロジェクトと素材を分けても、素材がどこにあるか分からなければ探しようがない。
 * ここでは「いまのワークスペース」に縛られず、許可されているフォルダ（listRoots）
 * すべてから、ファイル名・タグ・画面の説明・文字起こしをキーワードで探せるようにする。
 * 触れるのは既に許可されているフォルダの中だけで、検索のために新しく
 * 何かへのアクセスを広げることはしない。
 */
import fs from "node:fs";
import path from "node:path";

import { readMediaIndexAt } from "./mediaIndex.js";
import { isAllowed, listRoots } from "./workspace.js";

const MEDIA_EXT = new Set([".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".mp3", ".wav", ".m4a", ".aac"]);
const MAX_DEPTH = 4;

function walk(dir, depth) {
  if (depth > MAX_DEPTH) return [];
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
    if (e.isDirectory()) out.push(...walk(full, depth + 1));
    else if (MEDIA_EXT.has(path.extname(e.name).toLowerCase())) out.push(full);
  }
  return out;
}

/** 索引の中身を検索用の1つの文字列にまとめる。 */
function haystackOf(index) {
  if (!index) return "";
  const parts = [
    ...(index.tags ?? []),
    ...(index.scenes ?? []).map((s) => s.description ?? ""),
    index.transcript?.text ?? "",
  ];
  return parts.join(" ").toLowerCase();
}

/** 一致した理由が分かるよう、キーワードを含む説明・文字起こしの一部を添える。 */
function snippetOf(index, terms) {
  const candidates = [
    ...(index?.scenes ?? []).map((s) => s.description).filter(Boolean),
    index?.transcript?.text,
  ].filter(Boolean);
  return candidates.find((c) => terms.every((t) => c.toLowerCase().includes(t))) ?? candidates[0] ?? null;
}

/**
 * 索引の有無に関わらず、フォルダの中の素材をそのまま一覧する。
 * Web UI の「＋ 動画」ダイアログが、いま見ているフォルダの中身を見せるのに使う
 * （search_media の無条件検索は索引のあるものだけに絞ってしまうため、これとは別に用意する）。
 */
export function listMediaIn(dir) {
  const abs = path.resolve(dir);
  if (!isAllowed(abs)) throw new Error(`dir が許可フォルダの外を指しています: ${dir}`);
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch (err) {
    throw new Error(`フォルダを開けません: ${dir}（${err.code ?? err.message}）`);
  }
  return entries
    .filter((e) => e.isFile() && !e.name.startsWith(".") && MEDIA_EXT.has(path.extname(e.name).toLowerCase()))
    .map((e) => {
      const full = path.join(abs, e.name);
      return { path: full, name: e.name, sizeBytes: fs.statSync(full).size, indexed: Boolean(readMediaIndexAt(abs, e.name)) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * query はスペース区切りのキーワードを AND 検索する（ファイル名・タグ・画面の説明・
 * 文字起こしのどこかに全部含まれていればよい、同じ項目に揃っている必要はない）。
 * tags は「これを全部持っていること」で絞り込む。
 * 両方省略すると、索引がある素材（＝内容が分かっている素材）を一覧する。
 */
export function searchMedia({ query, tags, root } = {}) {
  let roots;
  if (root) {
    const abs = path.resolve(root);
    if (!isAllowed(abs)) throw new Error(`root が許可フォルダの外を指しています: ${root}`);
    roots = [abs];
  } else {
    roots = listRoots();
  }

  const terms = (query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const wantTags = (tags ?? []).map((t) => t.toLowerCase());

  const results = [];
  for (const rootAbs of roots) {
    for (const fileAbs of walk(rootAbs, 0)) {
      const rel = path.relative(rootAbs, fileAbs).split(path.sep).join("/");
      const index = readMediaIndexAt(rootAbs, rel);
      const fileTags = (index?.tags ?? []).map((t) => t.toLowerCase());

      if (wantTags.length > 0 && !wantTags.every((t) => fileTags.includes(t))) continue;

      if (terms.length > 0) {
        const haystack = `${rel.toLowerCase()} ${haystackOf(index)}`;
        if (!terms.every((t) => haystack.includes(t))) continue;
      } else if (wantTags.length === 0 && !index) {
        continue; // 条件無しなら、内容が分かっている（索引がある）ものだけを一覧する
      }

      results.push({
        root: rootAbs,
        path: rel,
        tags: index?.tags ?? [],
        indexed: Boolean(index),
        snippet: terms.length > 0 ? snippetOf(index, terms) : null,
      });
    }
  }
  return results;
}
