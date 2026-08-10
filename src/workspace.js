import fs from "node:fs";
import path from "node:path";

/**
 * すべてのファイル操作は「ワークスペース」の中に閉じ込める。
 * 既定はカレントディレクトリ。SUKIMA_WORKSPACE で変更できる。
 */
export const WORKSPACE = path.resolve(process.env.SUKIMA_WORKSPACE || process.cwd());

/** ワークスペース内の絶対パスに解決する。外に出ようとしたら弾く。 */
export function resolveInWorkspace(p, { label = "path" } = {}) {
  if (typeof p !== "string" || p.trim() === "") {
    throw new Error(`${label} が空です`);
  }
  const abs = path.resolve(WORKSPACE, p);
  const rel = path.relative(WORKSPACE, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `${label} がワークスペースの外を指しています: ${p}\n` +
        `ワークスペース: ${WORKSPACE}（環境変数 SUKIMA_WORKSPACE で変更できます）`
    );
  }
  return abs;
}

/** 入力ファイル。存在しなければエラー。 */
export function resolveInput(p) {
  const abs = resolveInWorkspace(p, { label: "input" });
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new Error(`入力ファイルが見つかりません: ${p}`);
  }
  return abs;
}

/** 出力ファイル。上書きは overwrite=true のときだけ許す。親ディレクトリは作る。 */
export function resolveOutput(p, { overwrite = false } = {}) {
  const abs = resolveInWorkspace(p, { label: "output" });
  if (fs.existsSync(abs) && !overwrite) {
    throw new Error(`出力先が既に存在します: ${p}（上書きするなら overwrite: true を指定してください）`);
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  return abs;
}

/** 表示用にワークスペース相対パスへ戻す。 */
export function toRelative(abs) {
  const rel = path.relative(WORKSPACE, abs);
  return rel === "" ? "." : rel.split(path.sep).join("/");
}
