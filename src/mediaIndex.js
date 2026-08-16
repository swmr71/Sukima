/**
 * 素材ごとの「索引」。
 *
 * ナレーションを書くとき、AI が動画を毎回頭から確認し直すのは高くつく。
 * 素材ごとに `<素材のあるフォルダ>/.sukima/media/<相対パス>.json` を作り、
 *   - 自由に付けられるタグ（横断検索用）
 *   - interval 秒ごとの画面の様子（AI が見て書く）
 *   - 音声の文字起こし（モデルがあればローカルの whisper.cpp で自動）
 * を1回だけ作って使い回す。
 *
 * 索引はプロジェクトの置き場所（ワークスペース）ではなく、素材そのものが
 * 入っている許可フォルダの中に置く。プロジェクトと素材を分けても、
 * 索引だけは常に素材の隣にあるので迷子にならない。
 *
 * プロジェクトの履歴とは別物なので、独立して保存する
 * （動画そのものは含まないので、サイズを心配せず git 管理にも乗る）。
 */
import fs from "node:fs";
import path from "node:path";

import { resolveInput, rootOf } from "./workspace.js";

function indexPathFor(rootAbs, relPath) {
  return path.join(rootAbs, ".sukima", "media", `${relPath}.json`);
}

/** input が実際に属している許可フォルダと、そこからの相対パスを求める。 */
function locate(input) {
  const abs = resolveInput(input);
  const root = rootOf(abs);
  // resolveInput が許可フォルダの中であることを既に確かめているので、ここは通常起きない
  if (!root) throw new Error(`許可フォルダの外です: ${input}`);
  const rel = path.relative(root, abs).split(path.sep).join("/");
  return { root, rel, file: indexPathFor(root, rel) };
}

export function readMediaIndex(input) {
  const { file } = locate(input);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`索引を読めませんでした: ${input}（${err.message}）`);
  }
}

export function writeMediaIndex(input, index) {
  const { root, rel, file } = locate(input);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(index, null, 2), "utf8");
  return { root, path: `.sukima/media/${rel}.json` };
}

/** 素材ごとに索引があるかどうか（list_media の一覧に添えるための軽い確認）。 */
export function hasMediaIndex(input) {
  try {
    return fs.existsSync(locate(input).file);
  } catch {
    return false;
  }
}

/**
 * rootAbs 直下の relPath（root からの相対パス）の索引を直接読む。
 * search_media が「いまのワークスペース」に関係なく、許可フォルダ全体を
 * 横断して読むために使う。壊れていたり無かったりしても検索全体を止めないよう null を返す。
 */
export function readMediaIndexAt(rootAbs, relPath) {
  const file = indexPathFor(rootAbs, relPath);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** interval 秒ごとの時刻を作る。0, interval, interval*2, ... で、最後は動画の長さで止める。 */
export function sceneTimes(duration, interval) {
  if (!(duration > 0) || !(interval > 0)) return [0];
  const times = [];
  for (let t = 0; t < duration; t += interval) times.push(Number(t.toFixed(3)));
  return times;
}

/**
 * 時刻の並びを作り直しつつ、前からある説明は保持する。
 * interval を変えて呼び直しても、同じ時刻の説明までは消さない。
 */
export function mergeScenes(times, previous = []) {
  const byTime = new Map(previous.map((s) => [s.time, s.description ?? null]));
  return times.map((time) => ({ time, description: byTime.get(time) ?? null }));
}
