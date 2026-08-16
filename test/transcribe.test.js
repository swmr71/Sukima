/** 文字起こし（whisper.cpp フィルタ）。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

const { isAvailable, modelPath, transcribe } = await import("../src/transcribe.js");

// 他のテストが SUKIMA_WHISPER_MODEL を消したり書き換えたりするので、先に控えておく
const REAL_MODEL = process.env.SUKIMA_WHISPER_MODEL;

test("モデルが無ければ isAvailable は false", () => {
  delete process.env.SUKIMA_WHISPER_MODEL;
  assert.equal(isAvailable(), false);
  assert.equal(modelPath(), null);
});

test("モデルが無ければ transcribe は null を返す（エラーにしない）", async () => {
  delete process.env.SUKIMA_WHISPER_MODEL;
  assert.equal(await transcribe("dummy.wav"), null);
});

test("指定したパスが無ければモデル無し扱い", () => {
  process.env.SUKIMA_WHISPER_MODEL = "存在しないモデル.bin";
  assert.equal(isAvailable(), false);
  delete process.env.SUKIMA_WHISPER_MODEL;
});

// モデルが用意されているときだけ実際に文字起こしまで通す
const modelReady = REAL_MODEL && fs.existsSync(REAL_MODEL);

test(
  "モデルがあれば実際に文字起こしできる",
  { skip: modelReady ? false : "SUKIMA_WHISPER_MODEL が未設定です" },
  async () => {
    process.env.SUKIMA_WHISPER_MODEL = REAL_MODEL;
    const os = await import("node:os");
    const path = await import("node:path");
    const { ffmpeg } = await import("../src/ffmpeg.js");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-transcribe-"));
    const wav = path.join(tmp, "voice.wav");
    await ffmpeg([
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      wav,
    ]);

    const result = await transcribe(wav, { language: "ja" });
    assert.equal(result.engine, "whisper.cpp");
    assert.ok(Array.isArray(result.segments));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
);
