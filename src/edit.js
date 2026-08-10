import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ffmpeg, probe } from "./ffmpeg.js";
import { buildAudioFilters, buildVideoFilters } from "./filters.js";
import { normalizeTexts } from "./text.js";
import { resolveInput, resolveOutput, toRelative } from "./workspace.js";

/** 動画の長さに対してテキストの区間とフェード秒数が矛盾していないか確かめる。 */
function validateSpans({ normalized, fadeIn, fadeOut, duration }) {
  if (fadeIn + fadeOut > duration && duration > 0) {
    throw new Error(`fadeIn + fadeOut (${fadeIn + fadeOut}s) が動画の長さ ${duration}s を超えています`);
  }
  for (const t of normalized) {
    if (t.end > duration + 0.01) {
      throw new Error(`テキスト「${t.text}」の end (${t.end}s) が動画の長さ ${duration}s を超えています`);
    }
  }
}

/**
 * 編集内容を1フレームだけ焼いて JPEG で返す。書き出さずに仕上がりを確かめるためのもの。
 * 本番の書き出しと同じフィルタを使うので、見た目は最終結果と一致する。
 */
export async function renderPreviewFrame({
  input,
  time = 0,
  texts = [],
  fadeIn = 0,
  fadeOut = 0,
  fadeColor = "black",
  width = 640,
}) {
  const inAbs = resolveInput(input);
  const info = await probe(inAbs);
  if (!info.hasVideo) throw new Error(`映像トラックがありません: ${input}`);
  const duration = info.duration ?? 0;
  const at = Math.min(Math.max(0, time), Math.max(0, duration - 0.05));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-frame-"));
  try {
    const normalized = normalizeTexts(texts, duration, tmpDir);
    validateSpans({ normalized, fadeIn, fadeOut, duration });

    // フィルタの時刻式は動画先頭を 0 とするので、seek 後も t が合うよう setpts で time を復元する
    const filters = [
      `setpts=PTS+${Number(at.toFixed(3))}/TB`,
      ...buildVideoFilters({ texts: normalized, fadeIn, fadeOut, fadeColor, duration }),
      `scale=${width}:-2`,
    ];

    const outPath = path.join(tmpDir, "frame.jpg");
    await ffmpeg([
      "-hide_banner", "-nostdin", "-y",
      "-ss", String(at),
      "-i", inAbs,
      "-frames:v", "1",
      "-vf", filters.join(","),
      "-q:v", "4",
      outPath,
    ]);

    return { time: Number(at.toFixed(3)), duration, jpeg: fs.readFileSync(outPath) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * テキストとフェードを1パスで焼き込む。Sukima の中核。
 */
export async function renderEdit({
  input,
  output,
  texts = [],
  fadeIn = 0,
  fadeOut = 0,
  fadeColor = "black",
  audioFade = true,
  crf = 20,
  preset = "medium",
  overwrite = false,
}) {
  const inAbs = resolveInput(input);
  const outAbs = resolveOutput(output, { overwrite });
  if (inAbs === outAbs) throw new Error("input と output が同じファイルです。別名を指定してください。");

  const info = await probe(inAbs);
  if (!info.hasVideo) throw new Error(`映像トラックがありません: ${input}`);
  const duration = info.duration ?? 0;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-"));
  try {
    const normalized = normalizeTexts(texts, duration, tmpDir);
    validateSpans({ normalized, fadeIn, fadeOut, duration });

    const vf = buildVideoFilters({ texts: normalized, fadeIn, fadeOut, fadeColor, duration });
    const af = info.hasAudio && audioFade ? buildAudioFilters({ fadeIn, fadeOut, duration }) : [];

    if (vf.length === 0 && af.length === 0) {
      throw new Error("テキストもフェードも指定されていません。何か1つは指定してください。");
    }

    const args = ["-hide_banner", "-nostdin", "-y", "-i", inAbs];
    if (vf.length) args.push("-vf", vf.join(","));
    if (af.length) args.push("-af", af.join(","));
    args.push(
      "-c:v", "libx264",
      "-preset", preset,
      "-crf", String(crf),
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart"
    );
    if (info.hasAudio) {
      args.push("-c:a", af.length ? "aac" : "copy");
    } else {
      args.push("-an");
    }
    args.push(outAbs);

    await ffmpeg(args);

    const result = await probe(outAbs);
    return {
      output: toRelative(outAbs),
      duration: result.duration,
      resolution: result.width ? `${result.width}x${result.height}` : null,
      sizeBytes: result.size,
      appliedTexts: normalized.map((t) => ({
        text: t.text,
        start: t.start,
        end: t.end,
        position: t.position,
        font: path.basename(t.fontFile),
      })),
      fadeIn,
      fadeOut,
      audioFaded: af.length > 0,
      command: `ffmpeg ${args.join(" ")}`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
