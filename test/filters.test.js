import assert from "node:assert/strict";
import { test } from "node:test";

import { alphaExpr, buildAudioFilters, buildDrawText, buildVideoFilters, positionExpr, quote, quotePath } from "../src/filters.js";

test("quote はシングルクォートとコロンを壊さずに埋め込む", () => {
  assert.equal(quote("abc"), "'abc'");
  assert.equal(quote("it's"), "'it'\\''s'");
  assert.equal(quote("a:b"), "'a\\:b'");
});

test("quotePath は Windows のパス区切りを / に直す", () => {
  assert.equal(quotePath("C:\\Windows\\Fonts\\meiryo.ttc"), "'C\\:/Windows/Fonts/meiryo.ttc'");
});

test("positionExpr は名前付き位置を式に変換する", () => {
  assert.deepEqual(positionExpr({ position: "center" }), { x: "(w-text_w)/2", y: "(h-text_h)/2" });
  assert.deepEqual(positionExpr({ position: "bottom-right", margin: 10 }), {
    x: "w-text_w-10",
    y: "h-text_h-10",
  });
  assert.deepEqual(positionExpr({ position: "center", x: 5, y: "h/3" }), { x: "5", y: "h/3" });
  assert.throws(() => positionExpr({ position: "nowhere" }), /position が不正/);
});

test("alphaExpr はフェード無しなら null", () => {
  assert.equal(alphaExpr({ start: 0, end: 5 }), null);
});

test("alphaExpr の括弧が閉じている", () => {
  for (const [fadeIn, fadeOut] of [[1, 1], [1, 0], [0, 1]]) {
    const expr = alphaExpr({ start: 2, end: 6, fadeIn, fadeOut });
    const open = [...expr].filter((c) => c === "(").length;
    const close = [...expr].filter((c) => c === ")").length;
    assert.equal(open, close, `括弧が不一致: ${expr}`);
  }
});

test("buildDrawText は必須オプションを含む", () => {
  const f = buildDrawText({
    text: "テスト",
    textFile: "/tmp/t.txt",
    fontFile: "C:\\Windows\\Fonts\\meiryo.ttc",
    fontSize: 48,
    color: "white",
    position: "bottom",
    margin: 40,
    borderWidth: 2,
    borderColor: "black",
    start: 1,
    end: 3,
  });
  assert.match(f, /^drawtext=/);
  assert.match(f, /textfile='\/tmp\/t\.txt'/);
  assert.match(f, /fontfile='C\\:\/Windows\/Fonts\/meiryo\.ttc'/);
  assert.match(f, /expansion=none/);
  assert.match(f, /enable='between\(t,1,3\)'/);
});

test("buildVideoFilters はテキストの後にフェードを置く", () => {
  const filters = buildVideoFilters({ texts: [], fadeIn: 1, fadeOut: 2, fadeColor: "black", duration: 10 });
  assert.deepEqual(filters, ["fade=t=in:st=0:d=1:color=black", "fade=t=out:st=8:d=2:color=black"]);
});

test("buildAudioFilters はフェードアウト開始位置を長さから逆算する", () => {
  assert.deepEqual(buildAudioFilters({ fadeIn: 0.5, fadeOut: 1.5, duration: 12 }), [
    "afade=t=in:st=0:d=0.5",
    "afade=t=out:st=10.5:d=1.5",
  ]);
});
