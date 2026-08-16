import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 「どこを読めるか」と「どこに書けるか」を分けて考える。
 *
 *   - 読み取り（素材）: 許可フォルダ（roots）の中ならどこでもよい。
 *     roots は起動時の SUKIMA_WORKSPACE（`;` 区切りで複数可、既定はカレントディレクトリ）と、
 *     人が Web UI で追加したフォルダの合計。AI がこの一覧を自分で広げることはできない
 *     （フォルダを開放するかどうかは常に人が決める）。
 *   - 書き込み（プロジェクトの保存・書き出し・履歴・下見キャッシュ）: 常に1つの
 *     保存先フォルダ（SUKIMA_SAVE_DIR、既定 ~/.sukima/projects）に集約する。
 *
 * 以前は「作業フォルダ」を実行中に切り替える仕組みだったが、
 * 素材の読み取りが許可フォルダ全体に開いた今は、切り替える意味がなくなった
 * （どこにいても同じものが読めるし、保存先は動かない）。
 * プロジェクトを1つの場所に集約したことで、複数の制作物は保存名で区別する。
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

/** 相対パスの基準になる「主となる」フォルダ。複数指定した場合は1つ目。 */
const primaryRoot = envRoots[0];

const STATE_DIR = process.env.SUKIMA_STATE_DIR || path.join(os.homedir(), ".sukima");
const GRANTED_FILE = path.join(STATE_DIR, "granted-folders.json");

/** プロジェクト・出力・履歴の保存先。素材の置き場所とは完全に別。 */
export const SAVE_DIR = process.env.SUKIMA_SAVE_DIR
  ? path.resolve(process.env.SUKIMA_SAVE_DIR)
  : path.join(os.homedir(), ".sukima", "projects");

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

/** 起動時に許可されたフォルダ ＋ 人がこれまでに選んだフォルダ。 */
export const listRoots = () => [...new Set([...envRoots, ...readGranted()])];

/** abs が base と同じか、その中にあるか。 */
function isInside(base, abs) {
  const rel = path.relative(base, abs);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 許可フォルダのどれかの中か。 */
export const isAllowed = (abs) => listRoots().some((root) => isInside(root, path.resolve(abs)));

/** abs を含んでいる許可フォルダそのもの（無ければ null）。素材の索引をどこに置くか決めるのに使う。 */
export const rootOf = (abs) => listRoots().find((root) => isInside(root, path.resolve(abs))) ?? null;

/** SAVE_DIR（プロジェクトの保管場所）自身は素材フォルダにできない。中身が混ざって事故るため。 */
const isSaveDir = (abs) => isInside(SAVE_DIR, abs);

/**
 * 人が Web UI で新しいフォルダを素材として開放する。AI からは呼べない
 * （呼べてしまうと、素材のファイル名やコメントに紛れた指示で勝手に別の場所を読みに行けてしまう）。
 */
export function grantRoot(dir) {
  if (typeof dir !== "string" || dir.trim() === "") throw new Error("フォルダのパスが空です");
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error(`フォルダが見つかりません: ${dir}`);
  }
  if (isSaveDir(abs)) {
    throw new Error(
      `そこはプロジェクトの保存先なので、素材フォルダにはできません: ${dir}\n` +
        "素材が置いてある側のフォルダを指定してください。"
    );
  }
  if (isAllowed(abs)) return { root: abs, roots: listRoots(), alreadyAllowed: true };

  const folders = [...new Set([...readGranted(), abs])];
  fs.mkdirSync(path.dirname(GRANTED_FILE), { recursive: true });
  fs.writeFileSync(GRANTED_FILE, JSON.stringify({ folders }, null, 2), "utf8");
  grantedCache = { mtimeMs: fs.statSync(GRANTED_FILE).mtimeMs, folders };
  return { root: abs, roots: listRoots(), alreadyAllowed: false };
}

/**
 * 読み取り用の素材を解決する。存在しなければエラー。
 *
 * 相対パスは主フォルダ（SUKIMA_WORKSPACE の1つ目）から見て解決する。
 * 絶対パスは、行き着く先が許可フォルダ（listRoots）のどれかの中であれば読める
 * ——つまりプロジェクトの保存先とは無関係に、許可された場所ならどこでも読める。
 */
export function resolveInput(p) {
  if (typeof p !== "string" || p.trim() === "") throw new Error("input が空です");
  const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(primaryRoot, p);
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

/** 許可フォルダの中でディレクトリを解決する（一覧・ブラウズ用）。root を省くと主フォルダになる。 */
export function resolveInRoot(root, p, { label = "path" } = {}) {
  const rootAbs = path.resolve(root ?? primaryRoot);
  if (!isAllowed(rootAbs)) throw new Error(`root が許可フォルダの外を指しています: ${root}`);
  const abs = path.resolve(rootAbs, p ?? ".");
  if (!isInside(rootAbs, abs)) {
    throw new Error(`${label} が指定したフォルダの外を指しています: ${p}`);
  }
  return abs;
}

/**
 * 保存先（SAVE_DIR）内のパスに解決する。外に出ようとしたら弾く。
 * プロジェクトの JSON・履歴・下見キャッシュなど、Sukima 自身が書くものはすべてここを通る。
 */
export function resolveInSaveDir(p, { label = "path" } = {}) {
  if (typeof p !== "string" || p.trim() === "") {
    throw new Error(`${label} が空です`);
  }
  const abs = path.resolve(SAVE_DIR, p);
  if (!isInside(SAVE_DIR, abs)) {
    throw new Error(`${label} が保存先フォルダの外を指しています: ${p}\n保存先: ${SAVE_DIR}`);
  }
  return abs;
}

/** 出力ファイル。上書きは overwrite=true のときだけ許す。親ディレクトリは作る。 */
export function resolveOutput(p, { overwrite = false } = {}) {
  const abs = resolveInSaveDir(p, { label: "output" });
  if (fs.existsSync(abs) && !overwrite) {
    throw new Error(`出力先が既に存在します: ${p}（上書きするなら overwrite: true を指定してください）`);
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  return abs;
}

/** 表示用に保存先（SAVE_DIR）相対パスへ戻す。出力の表示に使う。 */
export function toRelative(abs) {
  const rel = path.relative(SAVE_DIR, abs);
  return rel === "" ? "." : rel.split(path.sep).join("/");
}

/**
 * プロジェクトの clip.source に書き戻す用のパス。
 *
 * 主フォルダ（SUKIMA_WORKSPACE の1つ目）の中ならこれまで通り相対パス。
 * それ以外（他の許可フォルダにある素材）は絶対パスのまま返す
 * —— 相対にすると `..` を含んでしまい、意味が変わったり resolveInput で拾えなくなるため。
 */
export function toSourcePath(abs) {
  const rel = path.relative(primaryRoot, abs);
  if (rel === "") return ".";
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) return rel.split(path.sep).join("/");
  return abs;
}

/** フォルダの中のサブフォルダ一覧（素材を探すダイアログ用）。ブラウザ操作は本人がしているので、どこでも辿れる。 */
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
      .map((e) => ({ name: e.name, path: path.join(abs, e.name), allowed: isAllowed(path.join(abs, e.name)) })),
  };
}
