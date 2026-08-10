import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ffmpeg, probe } from "./ffmpeg.js";
import { resolveFont } from "./fonts.js";
import { buildAudioFilters, buildVideoFilters } from "./filters.js";
import { resolveInput, resolveOutput, toRelative } from "./workspace.js";

const TEXT_DEFAULTS = {
  fontSize: 48,
  color: "white",
  position: "bottom",
  margin: 40,
  borderWidth: 2,
  borderColor: "black",
  shadow: false,
  box: false,
  boxColor: "black",
  boxOpacity: 0.5,
  boxBorderWidth: 12,
  fadeIn: 0,
  fadeOut: 0,
};

/** テキスト指定にデフォルトを埋め、時間とフォントを確定させる。 */
function normalizeTexts(texts, duration, tmpDir) {
  return texts.map((raw, i) => {
    const t = { ...TEXT_DEFAULTS, ...raw };
    if (!t.text || String(t.text).trim() === "") {
      throw new Error(`texts[${i}].text が空です`);
    }

    const start = t.start ?? 0;
    const end = t.end ?? duration;
    if (end <= start) {
      throw new Error(`texts[${i}]: end (${end}) は start (${start}) より後にしてください`);
    }
    if (start < 0) throw new Error(`texts[${i}].start が負の値です`);

    const span = end - start;
    if (t.fadeIn + t.fadeOut > span) {
      throw new Error(
        `texts[${i}]: fadeIn + fadeOut (${t.fadeIn + t.fadeOut}s) が表示時間 ${span.toFixed(2)}s を超えています`
      );
    }

    // 本文はファイル渡し。これで : や ' や % のエスケープ事故が起きない。
    const textFile = path.join(tmpDir, `text-${i}.txt`);
    fs.writeFileSync(textFile, String(t.text), "utf8");

    return { ...t, start, end, textFile, fontFile: resolveFont(t.font) };
  });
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

  if (fadeIn + fadeOut > duration && duration > 0) {
    throw new Error(
      `fadeIn + fadeOut (${fadeIn + fadeOut}s) が動画の長さ ${duration}s を超えています`
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-"));
  try {
    const normalized = normalizeTexts(texts, duration, tmpDir);
    for (const t of normalized) {
      if (t.end > duration + 0.01) {
        throw new Error(`テキスト「${t.text}」の end (${t.end}s) が動画の長さ ${duration}s を超えています`);
      }
    }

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
