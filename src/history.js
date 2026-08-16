/**
 * プロジェクトの履歴。
 *
 * 保存のたびに SAVE_DIR（プロジェクトの保存先）の中の git へ記録する。
 * 素材フォルダが git 管理下かどうかとは無関係の、独立したリポジトリ。
 * 動画は入れない（履歴に数百 MB を積むため）。JSON だけを追う。
 *
 * git が無い環境でも編集は続けられるべきなので、
 * ここでの失敗は握りつぶして保存自体は通す。履歴が使えないだけ。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { projectDir } from "./store.js";

/** 連打を1つの版にまとめる猶予。UI は編集のたびに自動保存するので、これが無いと版が溢れる。 */
const SQUASH_MS = 15_000;

const IGNORE = [
  "# 動画は履歴に入れない（すぐ数百 MB になる）",
  "*.mp4",
  "*.mov",
  "*.mkv",
  "*.webm",
  "*.avi",
  "*.m4v",
  "*.jpg",
  "*.json.json",
  "",
  "# 下見の書き出しと、その鍵",
  "preview/",
  "",
  "# 1つ前に戻すための控え（履歴とは別の仕組み）",
  "backup/",
  "",
].join("\n");

/** git を叩く。呼び出し側で握りつぶせるよう、失敗はそのまま投げる。 */
function git(args, { cwd = projectDir() } = {}) {
  return execFileSync(
    "git",
    [
      "-C", cwd,
      // 保存はアプリの操作なので、利用者の名前ではなくアプリ名で記録する
      "-c", "user.name=Sukima",
      "-c", "user.email=sukima@localhost",
      "-c", "core.quotepath=false",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

export function isAvailable() {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** SAVE_DIR を独立した git リポジトリにする。既にあれば何もしない。 */
function ensureRepo() {
  const dir = projectDir();
  fs.mkdirSync(dir, { recursive: true });

  const ignoreFile = path.join(dir, ".gitignore");
  if (!fs.existsSync(ignoreFile)) fs.writeFileSync(ignoreFile, IGNORE, "utf8");

  if (fs.existsSync(path.join(dir, ".git"))) return dir;
  git(["init", "-q", "-b", "main"], { cwd: dir });
  return dir;
}

/** 直近の版が同じプロジェクトの、ごく最近のものなら true（＝まとめてよい）。 */
function shouldSquash(name) {
  try {
    const out = git(["log", "-1", "--format=%ct%x09%s", "--", `${name}.json`]).trim();
    if (!out) return false;
    const [ct, subject] = out.split("\t");
    if (subject !== name) return false;
    return Date.now() - Number(ct) * 1000 < SQUASH_MS;
  } catch {
    return false;
  }
}

/**
 * いまのプロジェクトを1つの版として記録する。
 * 記録できたら版の情報、できなければ null（保存自体は止めない）。
 *
 * force: true は「人が保存を押した」場合。直前にまとめず、必ず新しい版を作る
 * （区切りとして残したくて押しているはずなので）。
 */
export function commitProject(name, { force = false } = {}) {
  try {
    ensureRepo();
    git(["add", "--", `${name}.json`, ".gitignore"]);

    // 中身が変わっていなければ版を作らない
    try {
      git(["diff", "--cached", "--quiet"]);
      return null;
    } catch {
      // 差分あり。続ける
    }

    const squash = !force && shouldSquash(name);
    git(["commit", "-q", ...(squash ? ["--amend"] : []), "-m", name]);

    const [version, at] = git(["log", "-1", "--format=%H%x09%cI"]).trim().split("\t");
    return { version, at, squashed: squash };
  } catch {
    return null;
  }
}

/** 新しい順の版一覧。git が無ければ空。 */
export function listVersions(name, { limit = 50 } = {}) {
  try {
    if (!fs.existsSync(path.join(projectDir(), ".git"))) return [];
    const out = git([
      "log",
      `-${limit}`,
      "--format=%H%x09%cI%x09%s",
      "--",
      `${name}.json`,
    ]).trim();
    if (!out) return [];
    return out.split("\n").map((line, i) => {
      const [version, at, subject] = line.split("\t");
      return { version, short: version.slice(0, 8), at, subject, current: i === 0 };
    });
  } catch {
    return [];
  }
}

/** 指定した版の中身を読む。無ければ null。 */
export function readVersion(name, version) {
  try {
    return JSON.parse(git(["show", `${version}:${name}.json`]));
  } catch {
    return null;
  }
}

/**
 * 1つ前の版を読む。version を渡せばその「1つ前」。
 * 戻り先が無ければ null。
 */
export function readPreviousVersion(name, from) {
  const versions = listVersions(name);
  const index = from ? versions.findIndex((v) => v.version.startsWith(from)) : 0;
  const target = versions[index + 1];
  return target ? { ...target, project: readVersion(name, target.version) } : null;
}
