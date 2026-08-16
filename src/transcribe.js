/**
 * 音声の文字起こし。
 *
 * この FFmpeg ビルドには whisper.cpp が組み込まれた `whisper` フィルタが入っているので、
 * 外部サービスに投げずローカルだけで完結する。ただし ggml 形式のモデルファイルが要る。
 * モデルの取得はネットワークからのダウンロードになるので、ここでは行わない
 * （SUKIMA_WHISPER_MODEL で用意してもらう）。モデルが無ければ null を返し、索引はスキップする。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ffmpeg } from "./ffmpeg.js";
import { quotePath } from "./filters.js";

export function modelPath() {
  const p = process.env.SUKIMA_WHISPER_MODEL;
  return p && fs.existsSync(p) ? path.resolve(p) : null;
}

export function isAvailable() {
  return modelPath() !== null;
}

/**
 * ffmpeg の whisper フィルタの JSON 出力を segments に変換する。
 *
 * ひとかたまりの JSON ではなく、区切りが進むたびに1行ずつ書き足される
 * `{"start":0,"end":5000,"text":"..."}` （ミリ秒）の並び（JSON Lines）。
 * 区間が前後で少し重なることがあるが、そのまま並べてもナレーション作成には支障がない。
 */
function parseWhisperJson(raw) {
  const segments = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((e) => ({
      start: Number(e.start ?? 0) / 1000,
      end: Number(e.end ?? 0) / 1000,
      text: String(e.text ?? "").trim(),
    }));
  return { segments, text: segments.map((s) => s.text).join(" ").trim() };
}

/**
 * 音声トラックを文字起こしする。モデルが無ければ null。
 * 戻り値: { engine, model, language, segments: [{start,end,text}], text }
 */
export async function transcribe(inAbs, { language = "ja" } = {}) {
  const model = modelPath();
  if (!model) return null;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-whisper-"));
  const outPath = path.join(tmpDir, "out.json");
  try {
    const filter = [
      `whisper=model=${quotePath(model)}`,
      `language=${language}`,
      "format=json",
      `destination=${quotePath(outPath)}`,
    ].join(":");

    await ffmpeg([
      "-hide_banner", "-nostdin", "-y",
      "-i", inAbs,
      "-vn",
      "-af", filter,
      "-f", "null", "-",
    ]);

    if (!fs.existsSync(outPath)) {
      throw new Error("whisper フィルタが出力ファイルを作りませんでした");
    }
    const raw = fs.readFileSync(outPath, "utf8");

    let parsed;
    try {
      parsed = parseWhisperJson(raw);
    } catch {
      // 想定と違う形で出てきても、生テキストとしてなら使える
      parsed = { segments: [], text: raw.trim() };
    }

    return {
      engine: "whisper.cpp",
      model: path.basename(model),
      language,
      ...parsed,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
