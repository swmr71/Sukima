/**
 * FFmpeg のフィルタグラフを組み立てる純粋関数群。
 * ここでは副作用を持たない（ファイルもプロセスも触らない）ので、そのままテストできる。
 */

/**
 * フィルタ値をシングルクォートで囲む。
 * クォートはフィルタグラフ層で剥がされ、その後さらに各フィルタがオプションを ':' で分割する。
 * つまりクォートだけでは ':' を守れないので、バックスラッシュでも保護しておく。
 */
export function quote(value) {
  const escaped = String(value)
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "'\\''");
  return `'${escaped}'`;
}

/** パスは区切りを / に統一しておくと Windows でも filtergraph が通る。 */
export function quotePath(p) {
  return quote(String(p).replace(/\\/g, "/"));
}

const n = (v) => String(Number(v));

const POSITIONS = {
  center: { x: "(w-text_w)/2", y: "(h-text_h)/2" },
  top: { x: "(w-text_w)/2", y: "M" },
  bottom: { x: "(w-text_w)/2", y: "h-text_h-M" },
  left: { x: "M", y: "(h-text_h)/2" },
  right: { x: "w-text_w-M", y: "(h-text_h)/2" },
  "top-left": { x: "M", y: "M" },
  "top-right": { x: "w-text_w-M", y: "M" },
  "bottom-left": { x: "M", y: "h-text_h-M" },
  "bottom-right": { x: "w-text_w-M", y: "h-text_h-M" },
};

export const POSITION_NAMES = Object.keys(POSITIONS);

/** テキストの表示位置を x/y の式に変換する。 */
export function positionExpr({ position = "bottom", x, y, margin = 40 }) {
  const base = POSITIONS[position];
  if (!base) throw new Error(`position が不正です: ${position}（使えるのは ${POSITION_NAMES.join(", ")}）`);
  const sub = (expr) => expr.replaceAll("M", n(margin));
  return {
    x: x !== undefined && x !== null ? String(x) : sub(base.x),
    y: y !== undefined && y !== null ? String(y) : sub(base.y),
  };
}

/**
 * テキスト自身のフェード（不透明度）の式。
 * start〜end の間で fadeIn 秒かけて現れ、fadeOut 秒かけて消える。
 */
export function alphaExpr({ start, end, fadeIn = 0, fadeOut = 0 }) {
  if (!fadeIn && !fadeOut) return null;
  const s = n(start);
  const e = n(end);
  const fi = Number(fadeIn);
  const fo = Number(fadeOut);
  const rise = fi > 0 ? `if(lt(t,${n(start + fi)}),(t-${s})/${n(fi)},` : "if(0,0,";
  const fall = fo > 0 ? `if(lt(t,${n(end - fo)}),1,if(lt(t,${e}),(${e}-t)/${n(fo)},0))` : "1";
  return `if(lt(t,${s}),0,${rise}${fall}))`;
}

/**
 * drawtext フィルタを1つ組み立てる。
 * テキスト本文は textfile 経由で渡すので、記号や日本語のエスケープを気にしなくてよい。
 */
export function buildDrawText(t) {
  const { x, y } = positionExpr(t);
  const opts = [
    `fontfile=${quotePath(t.fontFile)}`,
    `textfile=${quotePath(t.textFile)}`,
    "expansion=none",
    `fontsize=${n(t.fontSize)}`,
    `fontcolor=${quote(t.color)}`,
    `x=${quote(x)}`,
    `y=${quote(y)}`,
  ];

  if (t.borderWidth > 0) {
    opts.push(`borderw=${n(t.borderWidth)}`, `bordercolor=${quote(t.borderColor)}`);
  }
  if (t.shadow) {
    opts.push("shadowx=2", "shadowy=2", `shadowcolor=${quote("black@0.5")}`);
  }
  if (t.box) {
    opts.push("box=1", `boxcolor=${quote(`${t.boxColor}@${t.boxOpacity}`)}`, `boxborderw=${n(t.boxBorderWidth)}`);
  }

  const alpha = alphaExpr(t);
  if (alpha) opts.push(`alpha=${quote(alpha)}`);
  opts.push(`enable=${quote(`between(t,${n(t.start)},${n(t.end)})`)}`);

  return `drawtext=${opts.join(":")}`;
}

/**
 * 映像フィルタ列を組み立てる（テキスト → 全体フェードの順）。
 * duration は fade out の開始位置の計算に使う。
 */
export function buildVideoFilters({ texts = [], fadeIn = 0, fadeOut = 0, fadeColor = "black", duration }) {
  const filters = texts.map(buildDrawText);
  if (fadeIn > 0) {
    filters.push(`fade=t=in:st=0:d=${n(fadeIn)}:color=${fadeColor}`);
  }
  if (fadeOut > 0) {
    const st = Math.max(0, duration - fadeOut);
    filters.push(`fade=t=out:st=${n(Number(st.toFixed(3)))}:d=${n(fadeOut)}:color=${fadeColor}`);
  }
  return filters;
}

/** 音声フィルタ列（映像のフェードに合わせて音もフェードさせる）。 */
export function buildAudioFilters({ fadeIn = 0, fadeOut = 0, duration }) {
  const filters = [];
  if (fadeIn > 0) filters.push(`afade=t=in:st=0:d=${n(fadeIn)}`);
  if (fadeOut > 0) {
    const st = Math.max(0, duration - fadeOut);
    filters.push(`afade=t=out:st=${n(Number(st.toFixed(3)))}:d=${n(fadeOut)}`);
  }
  return filters;
}
