/**
 * 複数ソース・複数レイヤーを1本の filter_complex に組み立てて合成する。
 *
 * 考え方はシンプルで、
 *   1. 出力サイズの黒いキャンバスを1枚用意する
 *   2. レイヤーの順（配列の先頭が一番下）にクリップを overlay で重ねる
 *   3. テキストはその時点の合成結果に drawtext で焼く
 *   4. 最後に全体のフェードをかける
 * という流れ。音声は各クリップを adelay でタイムライン位置に置いてから amix する。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ffmpeg, probe } from "./ffmpeg.js";
import { buildDrawText, quote } from "./filters.js";
import { normalizeProject } from "./project.js";
import { normalizeTexts } from "./text.js";
import { resolveInput, resolveInWorkspace, resolveOutput, toRelative } from "./workspace.js";

const n = (v) => String(Number(Number(v).toFixed(4)));

/** クリップを指定の枠に収める scale（と必要なら crop）。 */
function fitFilters({ fit, width, height }) {
  if (fit === "cover") {
    return [`scale=${width}:${height}:force_original_aspect_ratio=increase`, `crop=${width}:${height}`];
  }
  if (fit === "stretch") return [`scale=${width}:${height}`];
  return [`scale=${width}:${height}:force_original_aspect_ratio=decrease`];
}

/** contain のときは実サイズが枠より小さくなるので、枠の中で中央に置く。 */
function overlayPosition(clip) {
  if (clip.fit === "contain") {
    return {
      x: `${n(clip.x)}+(${n(clip.width)}-overlay_w)/2`,
      y: `${n(clip.y)}+(${n(clip.height)}-overlay_h)/2`,
    };
  }
  return { x: n(clip.x), y: n(clip.y) };
}

/** クリップ単体のフェード。黒ではなく透明に抜くので、下のレイヤーが透けて見える。 */
function clipFades(clip) {
  const out = [];
  if (clip.fadeIn > 0) out.push(`fade=t=in:st=${n(clip.start)}:d=${n(clip.fadeIn)}:alpha=1`);
  if (clip.fadeOut > 0) {
    out.push(`fade=t=out:st=${n(clip.end - clip.fadeOut)}:d=${n(clip.fadeOut)}:alpha=1`);
  }
  return out;
}

/**
 * 正規化済みプロジェクトから filter_complex の文字列を作る。
 * テキストは事前に normalizeTexts を通し、clip.textFile が埋まっている前提。
 * audio: false にすると音声チェーンを組まない（1コマだけ欲しいときに使う）。
 */
export function buildComposeGraph(np, { audio = true } = {}) {
  const { canvas } = np;
  const chains = [];
  const audioLabels = [];
  let current = "canvas";
  let step = 0;

  chains.push(
    `color=c=${canvas.background}:s=${canvas.width}x${canvas.height}:r=${n(canvas.fps)}:d=${n(canvas.duration)}` +
      `,format=yuva420p[canvas]`
  );

  for (const layer of np.layers) {
    for (const clip of layer.clips) {
      const next = `s${step++}`;

      if (clip.type === "text") {
        chains.push(`[${current}]${buildDrawText(clip)}[${next}]`);
        current = next;
        continue;
      }

      const label = `v${step}`;
      const chain = [
        `trim=start=${n(clip.in)}:duration=${n(clip.duration)}`,
        // タイムライン上の位置へずらす。以降のフィルタの t はこの時刻で動く。
        `setpts=PTS-STARTPTS+${n(clip.start)}/TB`,
        ...fitFilters(clip),
        "setsar=1",
        "format=yuva420p",
        ...(clip.opacity < 1 ? [`colorchannelmixer=aa=${n(clip.opacity)}`] : []),
        ...clipFades(clip),
      ];
      chains.push(`[${clip.sourceIndex}:v]${chain.join(",")}[${label}]`);

      const pos = overlayPosition(clip);
      chains.push(
        `[${current}][${label}]overlay=x=${quote(pos.x)}:y=${quote(pos.y)}` +
          `:eof_action=pass:enable=${quote(`between(t,${n(clip.start)},${n(clip.end)})`)}[${next}]`
      );
      current = next;

      if (audio && !clip.mute) {
        const aLabel = `a${step}`;
        const aChain = [
          `atrim=start=${n(clip.in)}:duration=${n(clip.duration)}`,
          "asetpts=PTS-STARTPTS",
          `adelay=${Math.round(clip.start * 1000)}:all=1`,
          ...(clip.volume !== 1 ? [`volume=${n(clip.volume)}`] : []),
          ...(clip.fadeIn > 0 ? [`afade=t=in:st=${n(clip.start)}:d=${n(clip.fadeIn)}`] : []),
          ...(clip.fadeOut > 0
            ? [`afade=t=out:st=${n(clip.end - clip.fadeOut)}:d=${n(clip.fadeOut)}`]
            : []),
        ];
        chains.push(`[${clip.sourceIndex}:a]${aChain.join(",")}[${aLabel}]`);
        audioLabels.push(aLabel);
      }
    }
  }

  const tail = [];
  if (np.fadeIn > 0) tail.push(`fade=t=in:st=0:d=${n(np.fadeIn)}:color=${np.fadeColor}`);
  if (np.fadeOut > 0) {
    tail.push(`fade=t=out:st=${n(canvas.duration - np.fadeOut)}:d=${n(np.fadeOut)}:color=${np.fadeColor}`);
  }
  tail.push("format=yuv420p");
  chains.push(`[${current}]${tail.join(",")}[vout]`);

  if (audioLabels.length > 0) {
    const mix =
      audioLabels.length > 1
        ? `amix=inputs=${audioLabels.length}:normalize=0:dropout_transition=0`
        : "anull";
    const aTail = [mix];
    if (np.fadeIn > 0) aTail.push(`afade=t=in:st=0:d=${n(np.fadeIn)}`);
    if (np.fadeOut > 0) {
      aTail.push(`afade=t=out:st=${n(canvas.duration - np.fadeOut)}:d=${n(np.fadeOut)}`);
    }
    chains.push(`${audioLabels.map((l) => `[${l}]`).join("")}${aTail.join(",")}[aout]`);
  }

  return { graph: chains.join(";"), hasAudio: audioLabels.length > 0 };
}

/** テキストクリップに本文ファイルとフォントを用意する（drawtext を作れる状態にする）。 */
function prepareTexts(np, tmpDir) {
  let offset = 0;
  for (const layer of np.layers) {
    const texts = layer.clips.filter((c) => c.type === "text");
    if (texts.length === 0) continue;
    const normalized = normalizeTexts(texts, np.canvas.duration, tmpDir, {
      label: `${layer.name}のテキスト`,
      offset,
    });
    offset += texts.length;
    texts.forEach((clip, i) => Object.assign(clip, normalized[i]));
  }
}

function encodeArgs({ crf, preset, hasAudio }) {
  return [
    "-c:v", "libx264",
    "-preset", preset,
    "-crf", String(crf),
    "-pix_fmt", "yuv420p",
    "-movflags", "+faststart",
    ...(hasAudio ? ["-c:a", "aac"] : ["-an"]),
  ];
}

/** プロジェクトを書き出す。 */
export async function renderProject({
  project,
  output,
  crf = 20,
  preset = "medium",
  overwrite = false,
}) {
  const np = await normalizeProject(project);
  const outAbs = resolveOutput(output, { overwrite });
  if (np.sources.some((s) => s.abs === outAbs)) {
    throw new Error("素材と同じファイルには書き出せません。別名を指定してください。");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-compose-"));
  try {
    prepareTexts(np, tmpDir);
    const { graph, hasAudio } = buildComposeGraph(np);

    const args = [
      "-hide_banner", "-nostdin", "-y",
      ...np.sources.flatMap((s) => ["-i", s.abs]),
      "-filter_complex", graph,
      "-map", "[vout]",
      ...(hasAudio ? ["-map", "[aout]"] : []),
      "-t", n(np.canvas.duration),
      ...encodeArgs({ crf, preset, hasAudio }),
      outAbs,
    ];
    await ffmpeg(args);

    const result = await probe(outAbs);
    return {
      output: toRelative(outAbs),
      duration: result.duration,
      resolution: `${result.width}x${result.height}`,
      sizeBytes: result.size,
      sources: np.sources.map((s) => s.path),
      layers: np.layers.map((l) => ({
        name: l.name,
        clips: l.clips.map((c) =>
          c.type === "video"
            ? { type: "video", source: c.source, start: c.start, end: c.end, fit: c.fit }
            : { type: "text", text: c.text, start: c.start, end: c.end, position: c.position }
        ),
      })),
      hasAudio,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * 動きを確かめるための下見用の書き出し。
 *
 * 静止画では「フェードの効き具合」や「テロップの出入り」が分からないが、
 * 本番の書き出しは 2560 幅だと数分かかって試行錯誤に使えない。
 * キャンバスの fps を落とすとグラフ全体がその速さで動くので、
 * 解像度を下げるより効く。音は既定で切る。
 */
export async function renderProjectDraft({
  project,
  output = ".sukima/preview/draft.mp4",
  width = 480,
  fps = 12,
  crf = 34,
  preset = "ultrafast",
  audio = false,
  cache = true,
}) {
  const key = draftKey(project, { width, fps, crf, preset, audio });
  if (cache) {
    const hit = readDraftCache(output, key);
    if (hit) return hit;
  }

  const np = await normalizeProject(project);
  np.canvas.fps = Math.min(np.canvas.fps, Math.max(1, Number(fps)));

  const outAbs = resolveOutput(output, { overwrite: true });
  if (np.sources.some((s) => s.abs === outAbs)) {
    throw new Error("素材と同じファイルには書き出せません。別名を指定してください。");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-draft-"));
  const startedAt = Date.now();
  try {
    prepareTexts(np, tmpDir);
    const { graph, hasAudio } = buildComposeGraph(np, { audio });

    // 幅は偶数でないと yuv420p にできない
    const w = Math.max(2, Math.round(Number(width) / 2) * 2);
    const scaled = `${graph};[vout]scale=${w}:-2[dvout]`;

    await ffmpeg([
      "-hide_banner", "-nostdin", "-y",
      ...np.sources.flatMap((s) => ["-i", s.abs]),
      "-filter_complex", scaled,
      "-map", "[dvout]",
      ...(hasAudio ? ["-map", "[aout]"] : []),
      "-t", n(np.canvas.duration),
      ...encodeArgs({ crf, preset, hasAudio }),
      outAbs,
    ]);

    const result = await probe(outAbs);
    const info = {
      output: toRelative(outAbs),
      duration: result.duration,
      resolution: `${result.width}x${result.height}`,
      fps: np.canvas.fps,
      sizeBytes: result.size,
      elapsedMs: Date.now() - startedAt,
      draft: true,
      cached: false,
    };
    writeDraftCache(outAbs, key, info);
    return info;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---- 下見の使い回し ----
//
// 中身が変わっていないのに毎回焼き直すと、見るたびに待たされる。
// プロジェクトと素材の状態から鍵を作り、同じなら前回のファイルをそのまま返す。

const cachePath = (outAbs) => `${outAbs}.json`;

/** 素材が差し替わったら作り直したいので、パスだけでなく更新時刻と大きさも混ぜる。 */
function draftKey(project, options) {
  const sources = new Set();
  for (const layer of project?.layers ?? []) {
    for (const clip of layer.clips ?? []) {
      if (clip?.type === "video" && clip.source) sources.add(clip.source);
    }
  }
  const stats = [...sources].sort().map((p) => {
    try {
      const s = fs.statSync(resolveInput(p));
      return `${p}:${s.mtimeMs}:${s.size}`;
    } catch {
      return `${p}:なし`;
    }
  });
  return createHash("sha1").update(JSON.stringify({ project, options, stats })).digest("hex");
}

function readDraftCache(output, key) {
  try {
    const outAbs = resolveInWorkspace(output, { label: "output" });
    if (!fs.existsSync(outAbs)) return null;
    const saved = JSON.parse(fs.readFileSync(cachePath(outAbs), "utf8"));
    if (saved.key !== key) return null;
    return { ...saved.info, elapsedMs: 0, cached: true };
  } catch {
    return null;
  }
}

function writeDraftCache(outAbs, key, info) {
  try {
    fs.writeFileSync(cachePath(outAbs), JSON.stringify({ key, info }), "utf8");
  } catch {
    // 使い回せないだけなので、書けなくても止めない
  }
}

/**
 * 書き出さずに、指定時刻の合成結果を1枚の JPEG で返す。
 * 本番と同じグラフを通してから最後に trim するので、見た目は完成品と一致する。
 */
export async function renderProjectFrame({ project, time = 0, width = 960 }) {
  const np = await normalizeProject(project);
  const at = Math.min(Math.max(0, Number(time)), Math.max(0, np.canvas.duration - 0.05));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-compose-frame-"));
  try {
    prepareTexts(np, tmpDir);
    const { graph } = buildComposeGraph(np, { audio: false });
    const outPath = path.join(tmpDir, "frame.jpg");

    const trimmed =
      `${graph};[vout]trim=start=${n(at)},setpts=PTS-STARTPTS,scale=${Math.round(width)}:-2[frame]`;

    await ffmpeg([
      "-hide_banner", "-nostdin", "-y",
      ...np.sources.flatMap((s) => ["-i", s.abs]),
      "-filter_complex", trimmed,
      "-map", "[frame]",
      "-frames:v", "1",
      "-q:v", "4",
      outPath,
    ]);

    return { time: Number(at.toFixed(3)), duration: np.canvas.duration, jpeg: fs.readFileSync(outPath) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
