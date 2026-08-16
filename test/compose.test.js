/** 複数ソース・複数レイヤーの合成。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sukima-compose-test-"));
const saveDir = path.join(workspace, ".save");
process.env.SUKIMA_WORKSPACE = workspace;
process.env.SUKIMA_STATE_DIR = path.join(workspace, ".state"); // 実際の ~/.sukima を汚さない
process.env.SUKIMA_SAVE_DIR = saveDir; // 保存先も素材フォルダとは別に隔離する

const { ffmpeg, probe } = await import("../src/ffmpeg.js");
const { normalizeProject } = await import("../src/project.js");
const { buildComposeGraph, renderProject, renderProjectDraft, renderProjectFrame } = await import("../src/compose.js");

/** 素材1: 6秒・音声あり。素材2: 4秒・音声なし。 */
before(async () => {
  await ffmpeg([
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "color=c=navy:size=640x360:rate=15:duration=6",
    "-f", "lavfi", "-i", "sine=frequency=330:duration=6",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    path.join(workspace, "a.mp4"),
  ]);
  await ffmpeg([
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=4",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    path.join(workspace, "b.mp4"),
  ]);
});

after(() => fs.rmSync(workspace, { recursive: true, force: true }));

const twoClips = {
  layers: [
    {
      name: "ベース",
      clips: [
        { type: "video", source: "a.mp4", start: 0, duration: 3 },
        { type: "video", source: "b.mp4", start: 3, duration: 2 },
      ],
    },
  ],
};

test("キャンバスと長さを素材から決める", async () => {
  const np = await normalizeProject(twoClips);
  assert.equal(np.canvas.width, 640);
  assert.equal(np.canvas.height, 360);
  assert.equal(np.canvas.duration, 5); // 3 + 2
  assert.equal(np.sources.length, 2);
});

test("同じ素材を何度置いても入力は1つにまとまる", async () => {
  const np = await normalizeProject({
    layers: [
      {
        clips: [
          { type: "video", source: "a.mp4", start: 0, duration: 2 },
          { type: "video", source: "a.mp4", start: 2, in: 3, duration: 2 },
        ],
      },
    ],
  });
  assert.equal(np.sources.length, 1);
  assert.equal(np.layers[0].clips[1].sourceIndex, 0);
});

test("クリップの duration 省略時は素材の残り全部", async () => {
  const np = await normalizeProject({
    layers: [{ clips: [{ type: "video", source: "a.mp4", in: 2 }] }],
  });
  assert.equal(np.layers[0].clips[0].duration, 4);
  assert.equal(np.layers[0].clips[0].end, 4);
});

test("素材の長さを超える指定は弾く", async () => {
  await assert.rejects(
    () => normalizeProject({ layers: [{ clips: [{ type: "video", source: "b.mp4", duration: 10 }] }] }),
    /素材の残り/
  );
  await assert.rejects(
    () => normalizeProject({ layers: [{ clips: [{ type: "video", source: "b.mp4", in: 9 }] }] }),
    /素材の長さ/
  );
});

test("映像クリップが無いプロジェクトは弾く", async () => {
  await assert.rejects(
    () => normalizeProject({ layers: [{ clips: [{ type: "text", text: "字だけ", start: 0, end: 2 }] }] }),
    /映像クリップが1つもありません/
  );
  await assert.rejects(() => normalizeProject({ layers: [] }), /layers が空です/);
});

test("出力サイズが奇数なら弾く", async () => {
  await assert.rejects(
    () => normalizeProject({ width: 641, height: 360, layers: [{ clips: [{ type: "video", source: "a.mp4" }] }] }),
    /偶数/
  );
});

test("グラフはレイヤー順に overlay を重ねる", async () => {
  const np = await normalizeProject({
    ...twoClips,
    layers: [
      ...twoClips.layers,
      { name: "ワイプ", clips: [{ type: "video", source: "b.mp4", start: 1, duration: 2, x: 400, y: 20, width: 200, height: 120 }] },
    ],
  });
  const { graph, hasAudio } = buildComposeGraph(np);
  assert.match(graph, /^color=c=black:s=640x360/);
  assert.equal((graph.match(/overlay=/g) || []).length, 3);
  assert.match(graph, /format=yuv420p\[vout\]/);
  assert.equal(hasAudio, true); // a.mp4 だけ音がある
  assert.ok(!graph.includes("amix"), "音源が1つなら amix は不要");
});

test("音源が複数あれば amix でまとめる", async () => {
  const np = await normalizeProject({
    layers: [
      {
        clips: [
          { type: "video", source: "a.mp4", start: 0, duration: 3 },
          { type: "video", source: "a.mp4", start: 1, duration: 3, opacity: 0.5 },
        ],
      },
    ],
  });
  const { graph } = buildComposeGraph(np);
  assert.match(graph, /amix=inputs=2/);
  assert.match(graph, /\[aout\]$/);
});

test("音声の無い素材だけなら音声トラックを作らない", async () => {
  const np = await normalizeProject({ layers: [{ clips: [{ type: "video", source: "b.mp4" }] }] });
  assert.equal(buildComposeGraph(np).hasAudio, false);
});

test("複数ソースを実際に合成できる", async () => {
  const result = await renderProject({
    project: {
      width: 640,
      height: 360,
      fadeIn: 0.3,
      fadeOut: 0.3,
      layers: [
        ...twoClips.layers,
        {
          name: "ワイプ",
          clips: [
            { type: "video", source: "b.mp4", start: 1, duration: 2, x: 400, y: 20, width: 200, height: 120, opacity: 0.8 },
          ],
        },
        { name: "テロップ", clips: [{ type: "text", text: "合成テスト 100%", start: 0.5, end: 4 }] },
      ],
    },
    output: "composed.mp4",
    preset: "ultrafast",
  });

  assert.equal(result.output, "composed.mp4");
  assert.equal(result.resolution, "640x360");
  assert.ok(Math.abs(result.duration - 5) < 0.3, `長さがおかしい: ${result.duration}`);
  assert.deepEqual(result.sources, ["a.mp4", "b.mp4"]);

  const info = await probe(path.join(saveDir, "composed.mp4"));
  assert.equal(info.hasAudio, true);
});

test("書き出さずに合成結果の1コマを取れる", async () => {
  const { jpeg, time } = await renderProjectFrame({ project: twoClips, time: 3.5, width: 320 });
  assert.equal(time, 3.5);
  assert.equal(jpeg.subarray(0, 2).toString("hex"), "ffd8");
});

test("start を省くと前のクリップの終わりに繋がる", async () => {
  const np = await normalizeProject({
    layers: [
      {
        name: "ベース",
        clips: [
          { type: "video", source: "a.mp4", duration: 2 },
          { type: "video", source: "b.mp4", duration: 3 },
          { type: "video", source: "a.mp4", duration: 1 },
        ],
      },
    ],
  });
  const clips = np.layers[0].clips;
  assert.deepEqual(clips.map((c) => c.start), [0, 2, 5]);
  assert.deepEqual(clips.map((c) => c.end), [2, 5, 6]);
  assert.equal(np.canvas.duration, 6);
});

test("transition で重ねると、その分だけ全体が縮む", async () => {
  const np = await normalizeProject({
    layers: [
      {
        name: "ベース",
        clips: [
          { type: "video", source: "a.mp4", duration: 3 },
          { type: "video", source: "b.mp4", duration: 3, transition: 0.5 },
        ],
      },
    ],
  });
  const [first, second] = np.layers[0].clips;
  assert.equal(first.end, 3);
  assert.equal(second.start, 2.5); // 0.5 秒だけ食い込む
  assert.equal(second.fadeIn, 0.5); // 重なった分ちょうどをかけて溶ける
  assert.equal(np.canvas.duration, 5.5); // 6 秒ではなく、重なった分だけ短い

  // 前のクリップは黒に落とさない（落とすと下地が見えてしまう）
  assert.equal(first.fadeOut, 0);
});

test("transition は { type, duration } でも書ける", async () => {
  const np = await normalizeProject({
    layers: [
      {
        clips: [
          { type: "video", source: "a.mp4", duration: 2 },
          { type: "video", source: "b.mp4", duration: 2, transition: { type: "crossfade", duration: 0.4 } },
        ],
      },
    ],
  });
  assert.equal(np.layers[0].clips[1].start, 1.6);
  assert.equal(np.layers[0].clips[1].fadeIn, 0.4);
});

test("無理な transition は弾く", async () => {
  const withTransition = (clips) => normalizeProject({ layers: [{ clips }] });

  await assert.rejects(
    () => withTransition([{ type: "video", source: "a.mp4", duration: 2, transition: 0.5 }]),
    /2番目以降のクリップに指定してください/
  );
  await assert.rejects(
    () =>
      withTransition([
        { type: "video", source: "a.mp4", duration: 2 },
        { type: "video", source: "b.mp4", duration: 0.3, transition: 0.5 },
      ]),
    /このクリップの長さ/
  );
  await assert.rejects(
    () =>
      withTransition([
        { type: "video", source: "a.mp4", duration: 0.3 },
        { type: "video", source: "b.mp4", duration: 2, transition: 0.5 },
      ]),
    /前のクリップの長さ/
  );
  await assert.rejects(
    () =>
      withTransition([
        { type: "video", source: "a.mp4", duration: 2 },
        { type: "video", source: "b.mp4", duration: 2, transition: { type: "wipe", duration: 0.5 } },
      ]),
    /だけ対応しています/
  );
});

test("クロスフェードを実際に書き出せる", async () => {
  const result = await renderProject({
    project: {
      width: 320, height: 240,
      layers: [
        {
          name: "ベース",
          clips: [
            { type: "video", source: "a.mp4", duration: 3 },
            { type: "video", source: "b.mp4", duration: 3, transition: 1 },
          ],
        },
      ],
    },
    output: "xfade.mp4",
    preset: "ultrafast",
  });
  assert.ok(Math.abs(result.duration - 5) < 0.3, `重なった分が反映されていない: ${result.duration}`);
});

test("下見は低画質・低 fps で書き出す", async () => {
  const result = await renderProjectDraft({ project: twoClips, width: 320, fps: 8 });
  assert.equal(result.output, "preview/draft.mp4");
  assert.equal(result.resolution, "320x180");
  assert.equal(result.fps, 8);
  assert.equal(result.draft, true);
  assert.ok(Math.abs(result.duration - 5) < 0.3, `長さが変わっている: ${result.duration}`);

  // 何度押しても上書きできる（毎回別名を作らない）
  await renderProjectDraft({ project: twoClips, width: 320, fps: 8 });
});

test("中身が変わらなければ下見を焼き直さない", async () => {
  const first = await renderProjectDraft({ project: twoClips, width: 240, fps: 8 });
  assert.equal(first.cached, false);

  const second = await renderProjectDraft({ project: twoClips, width: 240, fps: 8 });
  assert.equal(second.cached, true);
  assert.equal(second.resolution, first.resolution);

  // 設定が変われば作り直す
  const wider = await renderProjectDraft({ project: twoClips, width: 320, fps: 8 });
  assert.equal(wider.cached, false);

  // プロジェクトが変われば作り直す
  const edited = JSON.parse(JSON.stringify(twoClips));
  edited.layers[0].clips[0].duration = 1.5;
  assert.equal((await renderProjectDraft({ project: edited, width: 320, fps: 8 })).cached, false);

  // cache: false なら鍵が同じでも焼き直す
  assert.equal((await renderProjectDraft({ project: edited, width: 320, fps: 8, cache: false })).cached, false);
});

test("素材が差し替わったら下見を作り直す", async () => {
  await renderProjectDraft({ project: twoClips, width: 160, fps: 6 });
  assert.equal((await renderProjectDraft({ project: twoClips, width: 160, fps: 6 })).cached, true);

  // 中身は同じでも、素材のファイルが書き換わったら鍵が変わる
  const now = new Date();
  fs.utimesSync(path.join(workspace, "a.mp4"), now, now);
  assert.equal((await renderProjectDraft({ project: twoClips, width: 160, fps: 6 })).cached, false);
});

test("下見は素材の fps を超えない", async () => {
  const result = await renderProjectDraft({ project: twoClips, width: 160, fps: 60 });
  assert.ok(result.fps <= 30, `素材より速くなっている: ${result.fps}`);
});

test("素材への上書きは拒否する", async () => {
  // 保存先は素材フォルダとは別なので、通常は output で素材を踏むことはできない。
  // それでも保存先と素材フォルダが一致してしまった場合の保険として、ガード自体は残っている。
  // それを確かめるため、あえて両方を同じフォルダに向けた別プロセスで検証する。
  const { execFileSync } = await import("node:child_process");
  const script = `
    const { renderProject } = await import(${JSON.stringify(new URL("../src/compose.js", import.meta.url).href)});
    try {
      await renderProject({
        project: { layers: [{ clips: [{ type: "video", source: "a.mp4", start: 0, duration: 2 }] }] },
        output: "a.mp4",
        overwrite: true,
      });
      console.log("RESOLVED");
    } catch (err) {
      console.log(err.message);
    }
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, SUKIMA_WORKSPACE: workspace, SUKIMA_SAVE_DIR: workspace },
    encoding: "utf8",
  });
  assert.match(out, /素材と同じファイル/);
});
