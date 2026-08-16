/**
 * 素材ごとの「索引」。
 *
 * ナレーションを書くとき、AI が動画を毎回頭から確認し直すのは高くつく。
 * 素材ごとに `.sukima/media/<相対パス>.json` を作り、
 *   - interval 秒ごとの画面の様子（AI が見て書く）
 *   - 音声の文字起こし（モデルがあればローカルの whisper.cpp で自動）
 * を1回だけ作って使い回す。
 *
 * プロジェクトの履歴とは別物なので、独立して保存する
 * （動画そのものは含まないので、サイズを心配せず git 管理にも乗る）。
 */
import fs from "node:fs";
import path from "node:path";

import { projectDir } from "./store.js";
import { resolveInput, toRelative } from "./workspace.js";

const mediaDir = () => path.join(projectDir(), "media");

/** 相対パスをそのままサブパスにする。素材フォルダの構造が索引にも映るので探しやすい。 */
function indexPath(input) {
  // index の対象はワークスペース内に実在する素材だけ
  const rel = toRelative(resolveInput(input));
  return path.join(mediaDir(), `${rel}.json`);
}

export function readMediaIndex(input) {
  const file = indexPath(input);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`索引を読めませんでした: ${input}（${err.message}）`);
  }
}

export function writeMediaIndex(input, index) {
  const file = indexPath(input);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(index, null, 2), "utf8");
  return { path: toRelative(file) };
}

/** 素材ごとに索引があるかどうか（list_media の一覧に添えるための軽い確認）。 */
export function hasMediaIndex(input) {
  try {
    return fs.existsSync(indexPath(input));
  } catch {
    return false;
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
