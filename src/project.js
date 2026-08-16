/**
 * 複数ソース・複数レイヤーの「プロジェクト」を検証して正規化する。
 *
 * プロジェクトはこういう形をしている:
 *
 *   {
 *     width, height, fps, background, duration,   // 省略時は素材から決める
 *     fadeIn, fadeOut, fadeColor,                 // 完成品全体のフェード
 *     layers: [                                   // 配列の順に下から重なる
 *       { name, clips: [ {type:"video", source, start, in, duration, x, y, width, height, fit, opacity, fadeIn, fadeOut, transition, volume, mute} ] },
 *       { name, clips: [ {type:"text", text, start, end, ...テキストの指定} ] }
 *     ]
 *   }
 *
 * start を省くと、同じレイヤーの1つ前のクリップの終わりに繋がる。
 * transition を付けると、その秒数だけ手前に食い込ませて重ね、
 * 重なった分をフェードインさせる（＝クロスフェード）。
 * 位置を計算で出すので、尺を変えても以降のクリップが勝手に付いてくる。
 *
 * source はいまのワークスペースの外（別の許可フォルダ）にある素材も指せる。
 * プロジェクトの置き場所と素材の置き場所を分けたいので、読み取りはワークスペースに閉じない
 * （resolveInput 参照）。ワークスペース内なら相対パス、外なら絶対パスとして保存される。
 */
import { probe } from "./ffmpeg.js";
import { resolveInput, toSourcePath } from "./workspace.js";

export const FIT_MODES = ["contain", "cover", "stretch"];

const FALLBACK = { width: 1280, height: 720, fps: 30 };

const num = (v, fallback) => (v === undefined || v === null ? fallback : Number(v));

const VIDEO_DEFAULTS = {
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
      byPath.set(clip.source, { index: byPath.size, path: toSourcePath(abs), abs, info });
    }
  }
  return byPath;
}

/**
 * クロスフェード（ディゾルブ）の秒数を読む。
 *
 * 繋ぎ目で前のクリップに「重ねながら」出てくるので、
 * 隣に並べて fadeOut と fadeIn を突き合わせたときのように黒へ落ちない。
 * 数値でも { type: "crossfade", duration: 0.5 } でも書ける。
 */
function transitionDuration(raw, where) {
  const t = raw.transition;
  if (t === undefined || t === null) return 0;

  if (typeof t === "object") {
    const type = t.type ?? "crossfade";
    if (type !== "crossfade") {
      throw new Error(`${where}: transition.type は "crossfade" だけ対応しています（${type}）`);
    }
  }
  const d = Number(typeof t === "object" ? t.duration : t);
  if (!(d > 0)) throw new Error(`${where}: transition の秒数は 0 より大きくしてください`);
  return d;
}

/**
 * prev は同じレイヤーの1つ前の映像クリップ（無ければ null）。
 * start を省くと prev の終わりに繋ぐので、素材が増えても足し算をしなくてよい。
 */
function normalizeVideoClip(raw, { sources, canvas, where, prev = null }) {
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

  const xfade = transitionDuration(raw, where);
  if (xfade > 0) {
    if (!prev) {
      throw new Error(`${where}: transition は2番目以降のクリップに指定してください（重ねる相手がいません）`);
    }
    if (xfade > duration) {
      throw new Error(`${where}: transition (${xfade}s) がこのクリップの長さ ${duration}s より長いです`);
    }
    if (xfade > prev.duration) {
      throw new Error(`${where}: transition (${xfade}s) が前のクリップの長さ ${prev.duration}s より長いです`);
    }
  }

  // start 省略で前のクリップの終わりに繋ぐ。transition があるぶんだけ手前に食い込ませる。
  const autoStart = prev ? Number((prev.end - xfade).toFixed(3)) : 0;
  const start = raw.start === undefined || raw.start === null ? autoStart : num(raw.start, 0);
  if (start < 0) throw new Error(`${where}: start が負の値です`);

  // 重なった分ちょうどをかけて出てくれば、下の絵から溶けて見える
  const fadeIn = xfade > 0 ? num(raw.fadeIn, xfade) : num(c.fadeIn, 0);
  const fadeOut = num(c.fadeOut, 0);
  if (fadeIn + fadeOut > duration) {
    throw new Error(`${where}: fadeIn + fadeOut (${fadeIn + fadeOut}s) がクリップの長さ ${duration}s を超えています`);
  }

  if (!FIT_MODES.includes(c.fit)) {
    throw new Error(`${where}: fit が不正です: ${c.fit}（使えるのは ${FIT_MODES.join(", ")}）`);
  }
  const opacity = num(c.opacity, 1);
  if (opacity <= 0 || opacity > 1) throw new Error(`${where}: opacity は 0 より大きく 1 以下にしてください`);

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
    fadeIn,
    fadeOut,
    transition: xfade,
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

  const normalizedLayers = layers.map((layer, li) => {
    // 同じレイヤーの1つ前の映像クリップを覚えておく（start 省略と transition の基準）
    let prev = null;
    return {
      name: layer.name ?? `レイヤー${li + 1}`,
      clips: (layer.clips ?? []).map((clip, ci) => {
        const where = `layers[${li}].clips[${ci}]`;
        if (clip.type === "video") {
          prev = normalizeVideoClip(clip, { sources, canvas, where, prev });
          return prev;
        }
        if (clip.type === "text") return { ...clip, type: "text", where };
        throw new Error(`${where}: type は "video" か "text" にしてください（${clip.type}）`);
      }),
    };
  });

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
