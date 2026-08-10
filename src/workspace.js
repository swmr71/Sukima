import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * すべてのファイル操作は「ワークスペース」の中に閉じ込める。
 *
 * ワークスペースは実行中に切り替えられるが、どこへでも移れるわけではない。
 *
 *   - 許可フォルダ（roots）: 起動時の SUKIMA_WORKSPACE（`;` 区切りで複数可）。既定はカレントディレクトリ。
 *   - AI（MCP）から切り替えられるのは、許可フォルダとその中だけ。
 *   - 人が UI で選んだフォルダは許可フォルダに加わる（＝そのフォルダは以後 AI も使える）。
 *
 * 「人が明示的に選んだ場所だけを AI に開放する」ための仕切りなので、
 * MCP からの切り替えでは roots を増やさない。
 */

function parseRoots(value) {
  if (!value) return [path.resolve(process.cwd())];
  return value
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(s));
}

const envRoots = parseRoots(process.env.SUKIMA_WORKSPACE);
let current = envRoots[0];

/**
 * 人が UI で選んだフォルダの記録。
 * MCP サーバーと Web UI は別プロセスなので、メモリに持つと片方にしか伝わらない。
 * ホーム直下のファイルに残して、どちらのプロセスからも同じ許可リストが見えるようにする。
 */
const GRANTED_FILE = path.join(
  process.env.SUKIMA_STATE_DIR || path.join(os.homedir(), ".sukima"),
  "granted-folders.json"
);

let grantedCache = { mtimeMs: -1, folders: [] };

function readGranted() {
  let stat;
  try {
    stat = fs.statSync(GRANTED_FILE);
  } catch {
    return [];
  }
  if (stat.mtimeMs !== grantedCache.mtimeMs) {
    try {
      const parsed = JSON.parse(fs.readFileSync(GRANTED_FILE, "utf8"));
      const folders = Array.isArray(parsed?.folders) ? parsed.folders.filter((f) => typeof f === "string") : [];
      grantedCache = { mtimeMs: stat.mtimeMs, folders: folders.map((f) => path.resolve(f)) };
    } catch {
      grantedCache = { mtimeMs: stat.mtimeMs, folders: [] };
    }
  }
  return grantedCache.folders;
}

function grantFolder(abs) {
  const folders = [...new Set([...readGranted(), abs])];
  fs.mkdirSync(path.dirname(GRANTED_FILE), { recursive: true });
  fs.writeFileSync(GRANTED_FILE, JSON.stringify({ folders }, null, 2), "utf8");
  grantedCache = { mtimeMs: fs.statSync(GRANTED_FILE).mtimeMs, folders };
}

export const getWorkspace = () => current;

/** 起動時に許可されたフォルダ ＋ 人がこれまでに選んだフォルダ。 */
export const listRoots = () => [...new Set([...envRoots, ...readGranted()])];

/** abs が base と同じか、その中にあるか。 */
function isInside(base, abs) {
  const rel = path.relative(base, abs);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 許可フォルダのどれかの中か。 */
export const isAllowed = (abs) => listRoots().some((root) => isInside(root, path.resolve(abs)));

/**
 * ワークスペースを切り替える。
 * trusted: true は「人が UI で選んだ」場合。許可フォルダの外でも受け付け、以後の許可に加える。
 */
export function setWorkspace(dir, { trusted = false } = {}) {
  if (typeof dir !== "string" || dir.trim() === "") throw new Error("フォルダのパスが空です");
  // 相対パスは「いまのワークスペースから見て」解釈する（プロセスの cwd ではない）
  const abs = path.resolve(current, dir);

  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error(`フォルダが見つかりません: ${dir}`);
  }
  if (!isAllowed(abs)) {
    if (!trusted) {
      throw new Error(
        `そのフォルダは許可されていません: ${dir}\n` +
          `使えるのは次のフォルダとその中だけです:\n  ${listRoots().join("\n  ")}\n` +
          "別の場所を使うなら、Web UI から選ぶか SUKIMA_WORKSPACE に追加してください。"
      );
    }
    grantFolder(abs);
  }

  current = abs;
  return current;
}

/** ワークスペース内の絶対パスに解決する。外に出ようとしたら弾く。 */
export function resolveInWorkspace(p, { label = "path" } = {}) {
  if (typeof p !== "string" || p.trim() === "") {
    throw new Error(`${label} が空です`);
  }
  const abs = path.resolve(current, p);
  if (!isInside(current, abs)) {
    throw new Error(
      `${label} がワークスペースの外を指しています: ${p}\n` +
        `ワークスペース: ${current}（set_workspace か Web UI で切り替えられます）`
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
  const rel = path.relative(current, abs);
  return rel === "" ? "." : rel.split(path.sep).join("/");
}

/** フォルダの中のサブフォルダ一覧（UI のフォルダ選択用）。 */
export function listFolders(dir) {
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error(`フォルダが見つかりません: ${dir}`);
  }
  let entries = [];
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch (err) {
    throw new Error(`フォルダを開けません: ${dir}（${err.code ?? err.message}）`);
  }
  const parent = path.dirname(abs);
  return {
    path: abs,
    parent: parent === abs ? null : parent,
    folders: entries
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => ({ name: e.name, path: path.join(abs, e.name) })),
  };
}
