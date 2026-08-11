/** プロジェクトの部分更新。 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { applyPatch } from "../src/patch.js";

const base = () => ({
  fadeIn: 0.5,
  layers: [
    { name: "ベース", clips: [{ type: "video", source: "a.mp4", start: 0, duration: 5 }] },
    {
      name: "テロップ",
      clips: [
        { type: "text", text: "1行目", start: 0, end: 2, fontSize: 48 },
        { type: "text", text: "2行目", start: 2, end: 5 },
      ],
    },
  ],
});

test("クリップの一部だけを書き換える", () => {
  const { project } = applyPatch(base(), [
    { op: "set_clip", layer: "テロップ", index: 0, values: { text: "直した文言", position: "top" } },
  ]);
  assert.deepEqual(project.layers[1].clips[0], {
    type: "text", text: "直した文言", start: 0, end: 2, fontSize: 48, position: "top",
  });
  // 触っていないところは元のまま
  assert.deepEqual(project.layers[1].clips[1], base().layers[1].clips[1]);
  assert.deepEqual(project.layers[0], base().layers[0]);
});

test("元のプロジェクトは変更しない", () => {
  const original = base();
  applyPatch(original, [{ op: "set_clip", layer: 0, index: 0, values: { duration: 99 } }]);
  assert.equal(original.layers[0].clips[0].duration, 5);
});

test("null を渡した項目は消える", () => {
  const { project } = applyPatch(base(), [
    { op: "set_clip", layer: "テロップ", index: 0, values: { fontSize: null } },
  ]);
  assert.ok(!("fontSize" in project.layers[1].clips[0]));
});

test("レイヤーは名前でも番号でも指せる", () => {
  const byName = applyPatch(base(), [{ op: "set_clip", layer: "ベース", index: 0, values: { start: 1 } }]);
  const byIndex = applyPatch(base(), [{ op: "set_clip", layer: 0, index: 0, values: { start: 1 } }]);
  assert.deepEqual(byName.project, byIndex.project);
});

test("クリップを足す・消す・動かす", () => {
  const added = applyPatch(base(), [
    { op: "add_clip", layer: "テロップ", clip: { type: "text", text: "割り込み", start: 1, end: 2 }, index: 1 },
  ]);
  assert.deepEqual(added.project.layers[1].clips.map((c) => c.text), ["1行目", "割り込み", "2行目"]);

  const removed = applyPatch(base(), [{ op: "remove_clip", layer: "テロップ", index: 0 }]);
  assert.deepEqual(removed.project.layers[1].clips.map((c) => c.text), ["2行目"]);

  const moved = applyPatch(base(), [{ op: "move_clip", layer: "テロップ", index: 0, toLayer: "ベース" }]);
  assert.equal(moved.project.layers[1].clips.length, 1);
  assert.equal(moved.project.layers[0].clips[1].text, "1行目");
});

test("レイヤーを足す・消す・改名する", () => {
  const { project } = applyPatch(base(), [
    { op: "add_layer", name: "ワイプ", index: 1 },
    { op: "rename_layer", layer: 0, name: "背景" },
    { op: "remove_layer", layer: "テロップ" },
  ]);
  assert.deepEqual(project.layers.map((l) => l.name), ["背景", "ワイプ"]);
});

test("プロジェクト全体の設定も変えられる", () => {
  const { project } = applyPatch(base(), [{ op: "set_project", values: { fadeOut: 1, fadeIn: null } }]);
  assert.equal(project.fadeOut, 1);
  assert.ok(!("fadeIn" in project));
  assert.equal(project.layers.length, 2); // layers は set_project では触れない
});

test("何を変えたか説明が返る", () => {
  const { applied } = applyPatch(base(), [
    { op: "set_clip", layer: "テロップ", index: 0, values: { text: "新" } },
  ]);
  assert.equal(applied.length, 1);
  assert.match(applied[0], /テロップ/);
});

test("範囲外や不明な指定は分かるエラーにする", () => {
  assert.throws(() => applyPatch(base(), [{ op: "set_clip", layer: "無い", index: 0, values: {} }]), /という名前のレイヤーがありません/);
  assert.throws(() => applyPatch(base(), [{ op: "set_clip", layer: 9, index: 0, values: {} }]), /番号が範囲外/);
  assert.throws(() => applyPatch(base(), [{ op: "set_clip", layer: 0, index: 5, values: {} }]), /クリップの番号が範囲外/);
  assert.throws(() => applyPatch(base(), [{ op: "何か", layer: 0 }]), /op が不明/);
  assert.throws(() => applyPatch(base(), []), /1つ以上/);
  assert.throws(() => applyPatch({ foo: 1 }, [{ op: "set_project", values: {} }]), /layers がありません/);
});

test("途中で失敗したら何も変更しない", () => {
  const original = base();
  assert.throws(() =>
    applyPatch(original, [
      { op: "set_clip", layer: "テロップ", index: 0, values: { text: "通る" } },
      { op: "set_clip", layer: "無い", index: 0, values: {} }, // ここで失敗
    ])
  );
  assert.equal(original.layers[1].clips[0].text, "1行目");
});
