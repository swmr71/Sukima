/**
 * プロジェクトの保存場所。
 *
 * MCP サーバーと Web UI は別プロセスなので、状態はメモリではなくファイルで共有する。
 * ワークスペース直下の `.sukima/` に `<名前>.json` として置き、
 * 変更は fs.watch で拾って UI に流す（→ AI の操作がそのまま画面に映る）。
 */
import fs from "node:fs";
import path from "node:path";

// history.js は projectDir() を使うので相互参照になるが、
// どちらも実行時にしか呼ばないので初期化順の問題は起きない。
import { commitProject } from "./history.js";
import { getWorkspace } from "./workspace.js";

/** 保存先はワークスペースの中。切り替えたらプロジェクトも一緒に切り替わる。 */
export const projectDir = () => path.join(getWorkspace(), ".sukima");
export const DEFAULT_PROJECT = "current";

/** 名前はファイル名に使うので、パス区切りや妙な文字を弾く。 */
export function assertProjectName(name) {
  if (typeof name !== "string" || name.trim() === "") throw new Error("プロジェクト名が空です");
  if (!/^[^\\/:*?"<>|]{1,64}$/.test(name) || name === "." || name === "..") {
    throw new Error(`プロジェクト名に使えない文字が含まれています: ${name}`);
  }
  return name;
}

const projectPath = (name) => path.join(projectDir(), `${assertProjectName(name)}.json`);

/** 上書き前の控え。一覧に混ざらないよう、サブフォルダに分けて置く。 */
const backupDir = () => path.join(projectDir(), "backup");
const backupPath = (name) => path.join(backupDir(), `${assertProjectName(name)}.json`);

/** 保存されているプロジェクト名の一覧（更新が新しい順）。 */
export function listProjects() {
  if (!fs.existsSync(projectDir())) return [];
  return fs
    .readdirSync(projectDir(), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".json"))
    .map((e) => {
      const full = path.join(projectDir(), e.name);
      return { name: e.name.slice(0, -5), updatedAt: fs.statSync(full).mtime.toISOString() };
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function projectExists(name = DEFAULT_PROJECT) {
  return fs.existsSync(projectPath(name));
}

/** 読み込み。無ければ null（「まだ作っていない」を例外にしない）。 */
export function readProject(name = DEFAULT_PROJECT) {
  const file = projectPath(name);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`プロジェクト「${name}」を読めませんでした: ${err.message}`);
  }
}

/**
 * 保存。編集途中の状態も保存できるよう、ここでは中身の妥当性までは見ない
 * （レイヤーの整合性は書き出すときに検証する）。
 */
export function writeProject(name = DEFAULT_PROJECT, project, { newVersion = false } = {}) {
  if (!project || typeof project !== "object" || Array.isArray(project)) {
    throw new Error("プロジェクトはオブジェクトで渡してください");
  }
  if (!Array.isArray(project.layers)) throw new Error("プロジェクトに layers がありません");

  fs.mkdirSync(projectDir(), { recursive: true });
  const json = JSON.stringify(project, null, 2);
  const file = projectPath(name);

  // AI と人が同じファイルを触るので、上書きの1つ前だけは残しておく。
  // 取り違えても restore_project で戻せる。
  let previous = null;
  try {
    previous = fs.readFileSync(file, "utf8");
  } catch {
    previous = null;
  }
  if (previous !== null && previous !== json) {
    fs.mkdirSync(backupDir(), { recursive: true });
    fs.writeFileSync(backupPath(name), previous, "utf8");
  }

  fs.writeFileSync(file, json, "utf8");

  // 履歴は git 側に任せる。使えなくても保存は通す。
  const version = commitProject(name, { force: newVersion });
  return { name, bytes: Buffer.byteLength(json), path: `.sukima/${name}.json`, version };
}

/** 直前の内容に戻す。戻せなければ null。 */
export function restoreProject(name = DEFAULT_PROJECT) {
  const backup = backupPath(name);
  if (!fs.existsSync(backup)) return null;
  const project = JSON.parse(fs.readFileSync(backup, "utf8"));
  writeProject(name, project); // いまの内容が次の「直前」になる
  return project;
}

export function deleteProject(name) {
  const file = projectPath(name);
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file);
  return true;
}

/**
 * 保存フォルダの変更を監視する。
 * fs.watch は1回の保存で何度も発火するので、少しまとめてから呼び出す。
 */
export function watchProjects(onChange, { debounceMs = 120 } = {}) {
  fs.mkdirSync(projectDir(), { recursive: true });
  const timers = new Map();

  const watcher = fs.watch(projectDir(), (_event, filename) => {
    if (!filename || !filename.endsWith(".json")) return;
    const name = filename.slice(0, -5);
    clearTimeout(timers.get(name));
    timers.set(
      name,
      setTimeout(() => {
        timers.delete(name);
        onChange(name);
      }, debounceMs)
    );
  });

  return () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    watcher.close();
  };
}
