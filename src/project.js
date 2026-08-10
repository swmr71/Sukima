/**
 * 複数ソース・複数レイヤーの「プロジェクト」を検証して正規化する。
 *
 * プロジェクトはこういう形をしている:
 *
 *   {
 *     width, height, fps, background, duration,   // 省略時は素材から決める
 *     fadeIn, fadeOut, fadeColor,                 // 完成品全体のフェード
 *     layers: [                                   // 配列の順に下から重なる
 *       { name, clips: [ {type:"video", source, start, in, duration, x, y, width, height, fit, opacity, fadeIn, fadeOut, volume, mute} ] },
 *       { name, clips: [ {type:"text", text, start, end, ...テキストの指定} ] }
 *     ]
 *   }
 */
import { probe } from "./ffmpeg.js";
import { resolveInput, toRelative } from "./workspace.js";

export const FIT_MODES = ["contain", "cover", "stretch"];

const FALLBACK = { width: 1280, height: 720, fps: 30 };

const num = (v, fallback) => (v === undefined || v === null ? fallback : Number(v));

const VIDEO_DEFAULTS = {
  start: 0,
  in: 0,
  fit: "contain",
  opacity: 1,
  fadeIn: 0,
  fadeOut: 0,
  volume: 1,
  mute: false,
};

/** 素材を1回だけ probe して使い回す。同じ動画を何度も置いても probe は1回。 */
async function collectSources(layers) {
  const byPath = new Map();
  for (const layer of layers) {
    for (const clip of layer.clips ?? []) {
      if (clip.type !== "video" || byPath.has(clip.source)) continue;
      const abs = resolveInput(clip.source);
      const info = await probe(abs);
      if (!info.hasVideo) throw new Error(`映像トラックがありません: ${clip.source}`);
      byPath.set(clip.source, { index: byPath.size, path: toRelative(abs), abs, info });
    }
  }
  return byPath;
}

function normalizeVideoClip(raw, { sources, canvas, where }) {
  const c = { ...VIDEO_DEFAULTS, ...raw };
  const src = sources.get(raw.source);
  if (!src) throw new Error(`${where}: source が指定されていません`);

  const inPoint = num(c.in, 0);
  if (inPoint < 0) throw new Error(`${where}: in が負の値です`);
  if (inPoint >= src.info.duration) {
    throw new Error(`${where}: in (${inPoint}s) が素材の長さ ${src.info.duration}s 以上です`);
  }

  const maxDuration = Number((src.info.duration - inPoint).toFixed(3));
  const duration = num(c.duration, maxDuration);
  if (!(duration > 0)) throw new Error(`${where}: duration は 0 より大きくしてください`);
  if (duration > maxDuration + 0.01) {
    throw new Error(`${where}: duration (${duration}s) が素材の残り ${maxDuration}s を超えています`);
  }

  const start = num(c.start, 0);
  if (start < 0) throw new Error(`${where}: start が負の値です`);

  if (!FIT_MODES.includes(c.fit)) {
    throw new Error(`${where}: fit が不正です: ${c.fit}（使えるのは ${FIT_MODES.join(", ")}）`);
  }
  const opacity = num(c.opacity, 1);
  if (opacity <= 0 || opacity > 1) throw new Error(`${where}: opacity は 0 より大きく 1 以下にしてください`);

  if (c.fadeIn + c.fadeOut > duration) {
    throw new Error(`${where}: fadeIn + fadeOut (${c.fadeIn + c.fadeOut}s) がクリップの長さ ${duration}s を超えています`);
  }

  return {
    type: "video",
    sourceIndex: src.index,
    source: src.path,
    start: Number(start.toFixed(3)),
    end: Number((start + duration).toFixed(3)),
    in: Number(inPoint.toFixed(3)),
    duration: Number(duration.toFixed(3)),
    x: num(c.x, 0),
    y: num(c.y, 0),
    width: num(c.width, canvas.width),
    height: num(c.height, canvas.height),
    fit: c.fit,
    opacity,
    fadeIn: num(c.fadeIn, 0),
    fadeOut: num(c.fadeOut, 0),
    volume: num(c.volume, 1),
    mute: Boolean(c.mute) || !src.info.hasAudio,
    hasAudio: src.info.hasAudio,
  };
}

/**
 * プロジェクトを検証して、レンダリングに必要な情報が全部埋まった形にする。
 * 素材の probe が要るので非同期。
 */
export async function normalizeProject(project = {}) {
  const layers = project.layers ?? [];
  if (!Array.isArray(layers) || layers.length === 0) throw new Error("layers が空です");

  const sources = await collectSources(layers);
  const first = [...sources.values()][0];

  const canvas = {
    width: Math.round(num(project.width, first?.info.width ?? FALLBACK.width)),
    height: Math.round(num(project.height, first?.info.height ?? FALLBACK.height)),
    fps: num(project.fps, first?.info.fps ?? FALLBACK.fps),
    background: project.background ?? "black",
  };
  if (canvas.width % 2 || canvas.height % 2) {
    throw new Error(`出力サイズは偶数にしてください: ${canvas.width}x${canvas.height}`);
  }

  const normalizedLayers = layers.map((layer, li) => ({
    name: layer.name ?? `レイヤー${li + 1}`,
    clips: (layer.clips ?? []).map((clip, ci) => {
      const where = `layers[${li}].clips[${ci}]`;
      if (clip.type === "video") return normalizeVideoClip(clip, { sources, canvas, where });
      if (clip.type === "text") return { ...clip, type: "text", where };
      throw new Error(`${where}: type は "video" か "text" にしてください（${clip.type}）`);
    }),
  }));

  const allClips = normalizedLayers.flatMap((l) => l.clips);
  if (allClips.length === 0) throw new Error("クリップが1つもありません");
  if (!allClips.some((c) => c.type === "video")) {
    throw new Error("映像クリップが1つもありません。動画を1つ以上置いてください。");
  }

  // 全体の長さは、指定がなければ一番遅く終わるクリップに合わせる
  const autoDuration = Math.max(
    ...allClips.map((c) => (c.type === "video" ? c.end : Number(c.end ?? 0)))
  );
  const duration = Number(num(project.duration, autoDuration).toFixed(3));
  if (!(duration > 0)) throw new Error("duration は 0 より大きくしてください");

  const fadeIn = num(project.fadeIn, 0);
  const fadeOut = num(project.fadeOut, 0);
  if (fadeIn + fadeOut > duration) {
    throw new Error(`fadeIn + fadeOut (${fadeIn + fadeOut}s) が全体の長さ ${duration}s を超えています`);
  }

  // テキストの end は全体の長さで埋める（normalizeTexts に渡す前に確定させておく）
  for (const layer of normalizedLayers) {
    for (const clip of layer.clips) {
      if (clip.type === "text") clip.end = num(clip.end, duration);
    }
  }

  return {
    canvas: { ...canvas, duration },
    fadeIn,
    fadeOut,
    fadeColor: project.fadeColor ?? "black",
    sources: [...sources.values()].map(({ index, path: p, abs, info }) => ({ index, path: p, abs, info })),
    layers: normalizedLayers,
  };
}
