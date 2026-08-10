import { execFile } from "node:child_process";

const FFMPEG = process.env.SUKIMA_FFMPEG || "ffmpeg";
const FFPROBE = process.env.SUKIMA_FFPROBE || "ffprobe";

const MAX_BUFFER = 32 * 1024 * 1024;

function run(bin, args, { timeout = 30 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: MAX_BUFFER, timeout, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === "ENOENT") {
          reject(new Error(`${bin} が見つかりません。FFmpeg をインストールして PATH に通してください。`));
          return;
        }
        const tail = String(stderr || "").trim().split("\n").slice(-15).join("\n");
        reject(new Error(`${bin} が失敗しました (exit ${err.code ?? "?"})\n${tail}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export function ffmpeg(args, opts) {
  return run(FFMPEG, args, opts);
}

/** 動画/音声の情報を取り出す。 */
export async function probe(absPath) {
  const { stdout } = await run(FFPROBE, [
    "-v", "error",
    "-print_format", "json",
    "-show_format",
    "-show_streams",
    absPath,
  ]);
  const data = JSON.parse(stdout);
  const video = (data.streams || []).find((s) => s.codec_type === "video");
  const audio = (data.streams || []).find((s) => s.codec_type === "audio");
  const duration = Number(data.format?.duration ?? video?.duration ?? 0);

  return {
    duration: Number.isFinite(duration) ? Number(duration.toFixed(3)) : null,
    size: data.format?.size ? Number(data.format.size) : null,
    formatName: data.format?.format_name ?? null,
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
    width: video?.width ?? null,
    height: video?.height ?? null,
    fps: video ? parseFps(video.avg_frame_rate || video.r_frame_rate) : null,
    videoCodec: video?.codec_name ?? null,
    audioCodec: audio?.codec_name ?? null,
  };
}

function parseFps(rate) {
  if (!rate || typeof rate !== "string") return null;
  const [num, den] = rate.split("/").map(Number);
  if (!den) return null;
  const fps = num / den;
  return Number.isFinite(fps) ? Number(fps.toFixed(3)) : null;
}
