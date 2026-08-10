import fs from "node:fs";
import path from "node:path";

import { resolveFont } from "./fonts.js";

export const TEXT_DEFAULTS = {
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

/**
 * テキスト指定にデフォルトを埋め、時間とフォントを確定させる。
 * 単一ソースの編集（edit.js）と複数ソースの合成（compose.js）の両方から使う。
 */
export function normalizeTexts(texts, duration, tmpDir, { label = "texts", offset = 0 } = {}) {
  return texts.map((raw, i) => {
    const t = { ...TEXT_DEFAULTS, ...raw };
    if (!t.text || String(t.text).trim() === "") {
      throw new Error(`${label}[${i}].text が空です`);
    }

    const start = t.start ?? 0;
    const end = t.end ?? duration;
    if (end <= start) {
      throw new Error(`${label}[${i}]: end (${end}) は start (${start}) より後にしてください`);
    }
    if (start < 0) throw new Error(`${label}[${i}].start が負の値です`);

    const span = end - start;
    if (t.fadeIn + t.fadeOut > span) {
      throw new Error(
        `${label}[${i}]: fadeIn + fadeOut (${t.fadeIn + t.fadeOut}s) が表示時間 ${span.toFixed(2)}s を超えています`
      );
    }

    // 本文はファイル渡し。これで : や ' や % のエスケープ事故が起きない。
    const textFile = path.join(tmpDir, `text-${offset + i}.txt`);
    fs.writeFileSync(textFile, String(t.text), "utf8");

    return { ...t, start, end, textFile, fontFile: resolveFont(t.font) };
  });
}
