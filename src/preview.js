import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ffmpeg, probe } from "./ffmpeg.js";
import { quote, quotePath } from "./filters.js";
import { resolveFont } from "./fonts.js";
import { resolveInput, resolveOutput, toRelative } from "./workspace.js";

/** 秒数を 0:03.5 のような読みやすい表記にする。 */
export function formatTime(seconds) {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${m}:${rest < 10 ? "0" : ""}${rest.toFixed(1)}`;
}

/** サムネイルの隅に時刻を焼く drawtext。中身は時刻文字列だけなので直接埋めてよい。 */
function timeLabelFilter(label, fontFile, thumbWidth) {
  const fontSize = Math.max(11, Math.round(thumbWidth / 16));
  return [
    `drawtext=fontfile=${quotePath(fontFile)}`,
    `text=${quote(label)}`,
    "expansion=none",
    `fontsize=${fontSize}`,
    `fontcolor=${quote("white")}`,
    // 字幕は下に置かれることが多いので、時刻は左上に逃がす
    "x=6",
    "y=6",
    "box=1",
    `boxcolor=${quote("black@0.6")}`,
    "boxborderw=4",
  ].join(":");
}

/** 動画全体に均等な time の配列を作る（各コマの中央を狙う）。 */
export function sampleTimes(duration, count) {
  if (!(duration > 0)) return [0];
  return Array.from({ length: count }, (_, i) =>
    Number(Math.min(duration - 0.05, ((i + 0.5) * duration) / count).toFixed(3))
  );
}

/** 指定時刻のフレームを1枚 JPEG で切り出す。label があれば時刻を焼き込む。 */
async function grabFrame({ inAbs, time, width, outPath, label, fontFile }) {
  const filters = [`scale=${width}:-2`];
  if (label) filters.push(timeLabelFilter(label, fontFile, width));
  await ffmpeg([
    "-hide_banner", "-nostdin", "-y",
    "-ss", String(time),
    "-i", inAbs,
    "-frames:v", "1",
    "-vf", filters.join(","),
    "-q:v", "4",
    outPath,
  ]);
}

const toBase64 = (p) => fs.readFileSync(p).toString("base64");

/**
 * 指定した時刻のフレームを取り出す。AI がそのまま見られるよう base64 で返す。
 */
export async function previewFrames({ input, times, width = 480, save }) {
  const inAbs = resolveInput(input);
  const info = await probe(inAbs);
  if (!info.hasVideo) throw new Error(`映像トラックがありません: ${input}`);
  const duration = info.duration ?? 0;

  const wanted = times?.length ? times : [duration / 2];
  const clamped = wanted.map((t) => {
    if (t < 0) throw new Error(`time が負の値です: ${t}`);
    if (t > duration + 0.01) throw new Error(`time (${t}s) が動画の長さ ${duration}s を超えています`);
    return Number(Math.min(t, Math.max(0, duration - 0.05)).toFixed(3));
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-preview-"));
  try {
    const frames = [];
    for (const [i, time] of clamped.entries()) {
      const outPath = path.join(tmpDir, `frame-${i}.jpg`);
      await grabFrame({ inAbs, time, width, outPath });
      frames.push({ time, base64: toBase64(outPath), tmpPath: outPath });
    }

    let saved = null;
    if (save) {
      // 複数枚のときは save-0.jpg, save-1.jpg ... と連番にする
      saved = clamped.map((_, i) => {
        const target = frames.length === 1 ? save : addSuffix(save, `-${i}`);
        const abs = resolveOutput(target, { overwrite: true });
        fs.copyFileSync(frames[i].tmpPath, abs);
        return toRelative(abs);
      });
    }

    return {
      input,
      duration,
      resolution: info.width ? `${info.width}x${info.height}` : null,
      frames: frames.map(({ time, base64 }) => ({ time, base64 })),
      saved,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function addSuffix(p, suffix) {
  const ext = path.extname(p);
  return `${p.slice(0, p.length - ext.length)}${suffix}${ext || ".jpg"}`;
}

/**
 * 指定した時刻の並びを1枚のコンタクトシートにする。
 * buildTimeline（等間隔サンプリング）と buildSceneSheet（15秒ごとなど任意の時刻）が共用する。
 */
async function tileFrames({ inAbs, times, columns, thumbWidth, save, info, input, duration }) {
  const cols = Math.min(columns, times.length);
  const rows = Math.ceil(times.length / cols);
  const fontFile = resolveFont();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-timeline-"));
  try {
    for (const [i, time] of times.entries()) {
      await grabFrame({
        inAbs,
        time,
        width: thumbWidth,
        label: formatTime(time),
        fontFile,
        outPath: path.join(tmpDir, `tile-${String(i).padStart(3, "0")}.jpg`),
      });
    }

    // 足りないマスは tile が黒で埋めてくれないので、最後のコマを複製して埋める
    for (let i = times.length; i < cols * rows; i += 1) {
      fs.copyFileSync(
        path.join(tmpDir, `tile-${String(times.length - 1).padStart(3, "0")}.jpg`),
        path.join(tmpDir, `tile-${String(i).padStart(3, "0")}.jpg`)
      );
    }

    const sheet = path.join(tmpDir, "timeline.jpg");
    await ffmpeg([
      "-hide_banner", "-nostdin", "-y",
      "-i", path.join(tmpDir, "tile-%03d.jpg"),
      "-vf", `tile=${cols}x${rows}:margin=6:padding=6:color=${quote("0x1a1a1a")}`,
      "-frames:v", "1",
      "-q:v", "4",
      sheet,
    ]);

    let saved = null;
    if (save) {
      const abs = resolveOutput(save, { overwrite: true });
      fs.copyFileSync(sheet, abs);
      saved = toRelative(abs);
    }

    return {
      input,
      duration,
      resolution: info.width ? `${info.width}x${info.height}` : null,
      hasAudio: info.hasAudio,
      grid: `${cols}x${rows}`,
      times,
      base64: toBase64(sheet),
      saved,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * 動画全体を等間隔にサンプリングして1枚のコンタクトシートにする。簡易タイムライン。
 */
export async function buildTimeline({ input, inAbs: givenAbs, count = 8, columns = 4, thumbWidth = 240, save }) {
  // inAbs を渡せば resolveInput（許可フォルダ側）を経由しない。
  // 書き出した直後の結果を自分で見返すときに使う——出力は SAVE_DIR にあり、
  // 素材の許可フォルダとは別なので、resolveInput では読めないため。
  const inAbs = givenAbs ?? resolveInput(input);
  const info = await probe(inAbs);
  if (!info.hasVideo) throw new Error(`映像トラックがありません: ${input}`);
  const duration = info.duration ?? 0;

  const times = sampleTimes(duration, count);
  return tileFrames({ inAbs, times, columns, thumbWidth, save, info, input, duration });
}

/**
 * 指定した時刻の並びを1枚のコンタクトシートにする。
 * index_media が interval 秒ごとの画面を AI に見せるときに使う
 * （等間隔サンプリングの buildTimeline と違い、時刻を外から渡す）。
 */
export async function buildSceneSheet({ input, times, columns = 4, thumbWidth = 240 }) {
  const inAbs = resolveInput(input);
  const info = await probe(inAbs);
  if (!info.hasVideo) throw new Error(`映像トラックがありません: ${input}`);
  const duration = info.duration ?? 0;
  return tileFrames({ inAbs, times, columns, thumbWidth, save: null, info, input, duration });
}
