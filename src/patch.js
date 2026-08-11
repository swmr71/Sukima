/**
 * プロジェクトの部分更新。
 *
 * テロップを1行直すたびにプロジェクト全体を送り直すと、
 * 関係ない部分を写し間違える危険が編集のたびに乗る。
 * ここでは「どこを、どう変えるか」だけを受け取って、残りには触らない。
 *
 * 元のオブジェクトは変更せず、新しいプロジェクトを返す。
 */

/** レイヤーは番号でも名前でも指定できる（AI には名前の方が扱いやすい）。 */
function findLayer(project, layer, { label = "layer" } = {}) {
  const names = () => project.layers.map((l, i) => `${i}: ${l.name ?? "(無名)"}`).join(", ");

  if (typeof layer === "number") {
    if (!Number.isInteger(layer) || layer < 0 || layer >= project.layers.length) {
      throw new Error(`${label} の番号が範囲外です: ${layer}（いまあるのは ${names()}）`);
    }
    return layer;
  }
  if (typeof layer === "string") {
    const index = project.layers.findIndex((l) => l.name === layer);
    if (index < 0) throw new Error(`${label} という名前のレイヤーがありません: ${layer}（いまあるのは ${names()}）`);
    return index;
  }
  throw new Error(`${label} はレイヤー名か番号で指定してください`);
}

function checkClipIndex(clips, index, layerName) {
  if (!Number.isInteger(index) || index < 0 || index >= clips.length) {
    throw new Error(
      `クリップの番号が範囲外です: ${index}（レイヤー「${layerName}」のクリップは ${clips.length} 個）`
    );
  }
}

/**
 * values を重ねる。null を渡した項目は削除する
 * （「既定に戻す」と「0 にする」を区別できるようにするため）。
 */
function merge(target, values, { label }) {
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new Error(`${label} はオブジェクトで指定してください`);
  }
  const next = { ...target };
  for (const [key, value] of Object.entries(values)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

const clone = (project) => JSON.parse(JSON.stringify(project));

const OPS = new Set([
  "set_project",
  "set_clip",
  "add_clip",
  "remove_clip",
  "move_clip",
  "add_layer",
  "remove_layer",
  "rename_layer",
]);

/**
 * ops を順に適用する。途中で失敗したら何も変更しない
 * （半分だけ当たった状態が一番たちが悪いので、作業用のコピーに当ててから返す）。
 */
export function applyPatch(project, ops) {
  if (!project || typeof project !== "object" || !Array.isArray(project.layers)) {
    throw new Error("プロジェクトに layers がありません");
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error("ops に変更内容を1つ以上入れてください");
  }

  const next = clone(project);
  const applied = [];

  ops.forEach((op, i) => {
    const where = `ops[${i}]`;
    if (!op || typeof op !== "object") throw new Error(`${where} がオブジェクトではありません`);
    if (!OPS.has(op.op)) {
      throw new Error(`${where}.op が不明です: ${op.op}（使えるのは ${[...OPS].join(", ")}）`);
    }

    switch (op.op) {
      case "set_project": {
        const values = op.values;
        if (!values || typeof values !== "object" || Array.isArray(values)) {
          throw new Error(`${where}.values はオブジェクトで指定してください`);
        }
        if ("layers" in values) {
          throw new Error(`${where}.values で layers は変えられません（レイヤー用の op を使ってください）`);
        }
        // merge() と違って next 自身を書き換えるので、削除もそのまま効かせる
        for (const [key, value] of Object.entries(values)) {
          if (value === null) delete next[key];
          else next[key] = value;
        }
        applied.push(`プロジェクト設定を更新（${Object.keys(values).join(", ")}）`);
        break;
      }

      case "set_clip": {
        const li = findLayer(next, op.layer, { label: `${where}.layer` });
        const clips = next.layers[li].clips ?? [];
        checkClipIndex(clips, op.index, next.layers[li].name);
        clips[op.index] = merge(clips[op.index], op.values, { label: `${where}.values` });
        applied.push(`「${next.layers[li].name}」の ${op.index} 番を更新（${Object.keys(op.values).join(", ")}）`);
        break;
      }

      case "add_clip": {
        const li = findLayer(next, op.layer, { label: `${where}.layer` });
        if (!op.clip || typeof op.clip !== "object") throw new Error(`${where}.clip がありません`);
        const clips = (next.layers[li].clips ??= []);
        const at = op.index === undefined ? clips.length : op.index;
        if (!Number.isInteger(at) || at < 0 || at > clips.length) {
          throw new Error(`${where}.index が範囲外です: ${op.index}`);
        }
        clips.splice(at, 0, { ...op.clip });
        applied.push(`「${next.layers[li].name}」に ${at} 番として追加`);
        break;
      }

      case "remove_clip": {
        const li = findLayer(next, op.layer, { label: `${where}.layer` });
        const clips = next.layers[li].clips ?? [];
        checkClipIndex(clips, op.index, next.layers[li].name);
        clips.splice(op.index, 1);
        applied.push(`「${next.layers[li].name}」の ${op.index} 番を削除`);
        break;
      }

      case "move_clip": {
        const from = findLayer(next, op.layer, { label: `${where}.layer` });
        const to = findLayer(next, op.toLayer ?? op.layer, { label: `${where}.toLayer` });
        const clips = next.layers[from].clips ?? [];
        checkClipIndex(clips, op.index, next.layers[from].name);
        const [clip] = clips.splice(op.index, 1);
        const target = (next.layers[to].clips ??= []);
        const at = op.toIndex === undefined ? target.length : op.toIndex;
        if (!Number.isInteger(at) || at < 0 || at > target.length) {
          throw new Error(`${where}.toIndex が範囲外です: ${op.toIndex}`);
        }
        target.splice(at, 0, clip);
        applied.push(`「${next.layers[from].name}」の ${op.index} 番を「${next.layers[to].name}」へ移動`);
        break;
      }

      case "add_layer": {
        const layer = { name: op.name ?? `レイヤー${next.layers.length + 1}`, clips: op.clips ?? [] };
        const at = op.index === undefined ? next.layers.length : op.index;
        if (!Number.isInteger(at) || at < 0 || at > next.layers.length) {
          throw new Error(`${where}.index が範囲外です: ${op.index}`);
        }
        next.layers.splice(at, 0, layer);
        applied.push(`レイヤー「${layer.name}」を ${at} 番に追加`);
        break;
      }

      case "remove_layer": {
        const li = findLayer(next, op.layer, { label: `${where}.layer` });
        const [removed] = next.layers.splice(li, 1);
        applied.push(`レイヤー「${removed.name}」を削除`);
        break;
      }

      case "rename_layer": {
        const li = findLayer(next, op.layer, { label: `${where}.layer` });
        if (typeof op.name !== "string" || op.name.trim() === "") {
          throw new Error(`${where}.name が空です`);
        }
        const before = next.layers[li].name;
        next.layers[li].name = op.name;
        applied.push(`レイヤー「${before}」を「${op.name}」に改名`);
        break;
      }
    }
  });

  return { project: next, applied };
}
