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
 *
 * いまどこを見ているかは MCP サーバーと Web UI で共有する。
 * 別々に持つと、AI がサブフォルダへ移った途端に UI が別のフォルダを見張り続け、
 * AI の編集が画面に出てこなくなる。ただし追随するのは起動時の許可フォルダの中だけで、
 * 前回の残りに引きずられて見当違いのフォルダへ飛ぶことはない。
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
const STATE_DIR = process.env.SUKIMA_STATE_DIR || path.join(os.homedir(), ".sukima");
const GRANTED_FILE = path.join(STATE_DIR, "granted-folders.json");

/** いま見ているフォルダ。プロセスをまたいで共有する（→ AI の移動に UI が追随する）。 */
const CURRENT_FILE = path.join(STATE_DIR, "current-workspace.json");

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

let sharedCache = { mtimeMs: -1, workspace: null };

function readShared() {
  let stat;
  try {
    stat = fs.statSync(CURRENT_FILE);
  } catch {
    return null;
  }
  if (stat.mtimeMs !== sharedCache.mtimeMs) {
    let workspace = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(CURRENT_FILE, "utf8"));
      if (typeof parsed?.workspace === "string" && parsed.workspace.trim()) {
        workspace = path.resolve(parsed.workspace);
      }
    } catch {
      workspace = null;
    }
    sharedCache = { mtimeMs: stat.mtimeMs, workspace };
  }
  return sharedCache.workspace;
}

function writeShared(abs) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(CURRENT_FILE, JSON.stringify({ workspace: abs }, null, 2), "utf8");
    sharedCache = { mtimeMs: fs.statSync(CURRENT_FILE).mtimeMs, workspace: abs };
  } catch {
    // 共有できなくても、このプロセスの中では動き続けてよい
  }
}

/**
 * いまのワークスペース。
 * 他のプロセスが移動していれば、起動時の許可フォルダの中である限りそれに合わせる。
 */
export function getWorkspace() {
  const shared = readShared();
  if (shared && shared !== current && !isProjectStore(shared) && isInsideEnvRoots(shared) && isDirectory(shared)) {
    current = shared;
  }
  return current;
}

/** 起動時に許可されたフォルダ ＋ 人がこれまでに選んだフォルダ。 */
export const listRoots = () => [...new Set([...envRoots, ...readGranted()])];

/** abs が base と同じか、その中にあるか。 */
function isInside(base, abs) {
  const rel = path.relative(base, abs);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 他プロセスの移動に付いていってよい範囲。
 * granted まで含めると、無関係な前回の作業フォルダに引っ張られることがあるので
 * 起動時に渡された SUKIMA_WORKSPACE の中だけに絞る。
 */
const isInsideEnvRoots = (abs) => envRoots.some((root) => isInside(root, abs));

/**
 * プロジェクトの保管場所（ワークスペース内の .sukima）自身をワークスペースにさせない。
 * 中に入ってしまうと .sukima/.sukima ができ、UI と AI が別の場所を読み書きする。
 */
const isProjectStore = (abs) => abs.split(path.sep).includes(".sukima");

const isDirectory = (abs) => {
  try {
    return fs.statSync(abs).isDirectory();
  } catch {
    return false;
  }
};

/**
 * 共有されたワークスペースの変更を監視する（Web UI が張り替えに使う）。
 * 呼び出し側には「変わった後のフォルダ」を渡す。
 */
export function watchWorkspace(onChange, { debounceMs = 120 } = {}) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  let timer = null;
  const watcher = fs.watch(STATE_DIR, (_event, filename) => {
    if (filename && filename !== path.basename(CURRENT_FILE)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const before = current;
      const after = getWorkspace();
      if (after !== before) onChange(after);
    }, debounceMs);
  });
  return () => {
    clearTimeout(timer);
    watcher.close();
  };
}

/** 許可フォルダのどれかの中か。 */
export const isAllowed = (abs) => listRoots().some((root) => isInside(root, path.resolve(abs)));

/** abs を含んでいる許可フォルダそのもの（無ければ null）。素材の索引をどこに置くか決めるのに使う。 */
export const rootOf = (abs) => listRoots().find((root) => isInside(root, path.resolve(abs))) ?? null;

/**
 * ワークスペースを切り替える。
 * trusted: true は「人が UI で選んだ」場合。許可フォルダの外でも受け付け、以後の許可に加える。
 */
export function setWorkspace(dir, { trusted = false } = {}) {
  if (typeof dir !== "string" || dir.trim() === "") throw new Error("フォルダのパスが空です");
  // 相対パスは「いまのワークスペースから見て」解釈する（プロセスの cwd ではない）
  const abs = path.resolve(getWorkspace(), dir);

  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error(`フォルダが見つかりません: ${dir}`);
  }
  if (isProjectStore(abs)) {
    throw new Error(
      `.sukima はプロジェクトの保管場所なので、作業フォルダにはできません: ${dir}\n` +
        "素材が置いてある側のフォルダを指定してください。"
    );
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
  writeShared(abs); // もう一方のプロセス（UI / MCP）にも移動を伝える
  return current;
}

/** ワークスペース内の絶対パスに解決する。外に出ようとしたら弾く。 */
export function resolveInWorkspace(p, { label = "path" } = {}) {
  if (typeof p !== "string" || p.trim() === "") {
    throw new Error(`${label} が空です`);
  }
  const workspace = getWorkspace();
  const abs = path.resolve(workspace, p);
  if (!isInside(workspace, abs)) {
    throw new Error(
      `${label} がワークスペースの外を指しています: ${p}\n` +
        `ワークスペース: ${workspace}（set_workspace か Web UI で切り替えられます）`
    );
  }
  return abs;
}

/**
 * 読み取り用の素材を解決する。存在しなければエラー。
 *
 * プロジェクト（いまのワークスペース）と素材の置き場所を分けられるように、
 * 読み取りは「いまのワークスペースの中」に閉じない。相対パスはいまのワークスペースから見て
 * 解決するが、`..` を含んでいても、絶対パスであっても、行き着く先が
 * 許可フォルダ（listRoots）のどれかの中であれば読める。
 *
 * 書き込み（resolveOutput/resolveInWorkspace）はこれまで通りいまのワークスペースだけに絞ったまま。
 * プロジェクトの操作で素材フォルダ側を書き換えてしまわないようにするための非対称。
 */
export function resolveInput(p) {
  if (typeof p !== "string" || p.trim() === "") throw new Error("input が空です");
  const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(getWorkspace(), p);
  if (!isAllowed(abs)) {
    throw new Error(
      `input が許可フォルダの外を指しています: ${p}\n` +
        `使えるのは次のフォルダとその中だけです:\n  ${listRoots().join("\n  ")}`
    );
  }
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

/** 表示用にワークスペース相対パスへ戻す。出力（常にワークスペースの中）の表示に使う。 */
export function toRelative(abs) {
  const rel = path.relative(getWorkspace(), abs);
  return rel === "" ? "." : rel.split(path.sep).join("/");
}

/**
 * プロジェクトの clip.source に書き戻す用のパス。
 *
 * いまのワークスペースの中ならこれまで通り相対パス（既存プロジェクトと互換）。
 * 外（別の許可フォルダにある素材）は絶対パスのまま返す — 相対にすると `..` を含んでしまい、
 * 別のワークスペースでプロジェクトを開いたときに意味が変わる・resolveInput で拾えなくなるため。
 */
export function toSourcePath(abs) {
  const workspace = getWorkspace();
  const rel = path.relative(workspace, abs);
  if (rel === "") return ".";
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) return rel.split(path.sep).join("/");
  return abs;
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
