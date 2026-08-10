/**
 * Sukima Web UI。
 * 編集の実体はサーバー側（MCP と共通の edit.js）にあるので、ここは
 * 「状態を持ってタイムラインを描き、API を叩く」だけに徹する。
 */

const $ = (id) => document.getElementById(id);

const state = {
  workspace: "",
  positions: [],
  fonts: [],
  input: null,
  duration: 0,
  texts: [],
  selected: null,
  playhead: 0,
  nextId: 1,
};

const el = {
  fileSelect: $("file-select"),
  mediaInfo: $("media-info"),
  workspace: $("workspace"),
  video: $("video"),
  preview: $("preview"),
  viewerEmpty: $("viewer-empty"),
  previewBadge: $("preview-badge"),
  previewToggle: $("preview-toggle"),
  previewRefresh: $("preview-refresh"),
  previewStatus: $("preview-status"),
  timeline: $("timeline"),
  thumbs: $("thumbs"),
  clips: $("clips"),
  playhead: $("playhead"),
  playheadLabel: $("playhead-label"),
  ruler: $("ruler"),
  fadeInRegion: $("fade-in-region"),
  fadeOutRegion: $("fade-out-region"),
  addText: $("add-text"),
  inspector: $("inspector"),
  clipCount: $("clip-count"),
  fadeIn: $("fade-in"),
  fadeOut: $("fade-out"),
  fadeColor: $("fade-color"),
  audioFade: $("audio-fade"),
  output: $("output"),
  crf: $("crf"),
  preset: $("preset"),
  overwrite: $("overwrite"),
  render: $("render"),
  renderStatus: $("render-status"),
};

const fmt = (s) => {
  const m = Math.floor(Math.max(0, s) / 60);
  const rest = Math.max(0, s) - m * 60;
  return `${m}:${rest < 10 ? "0" : ""}${rest.toFixed(1)}`;
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v) => Number(v.toFixed(2));

async function api(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error || "リクエストに失敗しました");
  }
  return res;
}

// ---- 起動 ----

async function boot() {
  const data = await (await api("/api/state")).json();
  state.workspace = data.workspace;
  state.positions = data.positions;
  state.fonts = data.fonts;
  el.workspace.textContent = data.workspace;

  for (const f of data.files) {
    const opt = document.createElement("option");
    opt.value = f.path;
    opt.textContent = f.path;
    el.fileSelect.append(opt);
  }
  if (!data.files.length) {
    el.viewerEmpty.textContent = "ワークスペースに動画が見つかりません";
  }
}

async function loadVideo(input) {
  state.input = input;
  state.texts = [];
  state.selected = null;
  state.playhead = 0;

  const info = await (await api(`/api/probe?input=${encodeURIComponent(input)}`)).json();
  state.duration = info.duration || 0;
  el.mediaInfo.textContent = `${info.width}x${info.height} / ${fmt(state.duration)} / ${info.fps}fps / 音声${
    info.hasAudio ? "あり" : "なし"
  }`;

  el.video.src = `/api/video?input=${encodeURIComponent(input)}`;
  el.video.hidden = false;
  el.viewerEmpty.hidden = true;

  const base = input.replace(/\.[^.]+$/, "");
  el.output.value = `${base}-edited.mp4`;

  buildThumbs();
  buildRuler();
  render();
}

function buildThumbs() {
  el.thumbs.replaceChildren();
  const count = 10;
  for (let i = 0; i < count; i += 1) {
    const time = ((i + 0.5) * state.duration) / count;
    const img = document.createElement("img");
    img.loading = "lazy";
    img.alt = "";
    img.src = `/api/thumb?input=${encodeURIComponent(state.input)}&time=${time.toFixed(2)}&width=160`;
    el.thumbs.append(img);
  }
}

function buildRuler() {
  el.ruler.replaceChildren();
  const ticks = 6;
  for (let i = 0; i <= ticks; i += 1) {
    const t = (state.duration * i) / ticks;
    const span = document.createElement("span");
    span.textContent = fmt(t);
    span.style.left = `${(i / ticks) * 100}%`;
    el.ruler.append(span);
  }
}

// ---- タイムライン描画 ----

const pct = (t) => `${(t / Math.max(state.duration, 0.001)) * 100}%`;

function render() {
  renderClips();
  renderFades();
  renderPlayhead();
  renderInspector();
  el.clipCount.textContent = state.texts.length ? `（${state.texts.length}）` : "";
}

function renderClips() {
  el.clips.replaceChildren();
  state.texts.forEach((t, i) => {
    const div = document.createElement("div");
    div.className = `clip${state.selected === t.id ? " selected" : ""}`;
    div.style.left = pct(t.start);
    div.style.width = pct(t.end - t.start);
    div.style.top = `${8 + (i % 3) * 30}px`;
    div.textContent = t.text.split("\n")[0] || "(空)";
    div.title = `${fmt(t.start)} 〜 ${fmt(t.end)}`;
    div.dataset.id = t.id;

    for (const side of ["left", "right"]) {
      const h = document.createElement("div");
      h.className = `handle ${side}`;
      h.dataset.side = side;
      div.append(h);
    }

    div.addEventListener("pointerdown", (e) => startClipDrag(e, t));
    el.clips.append(div);
  });
}

function renderFades() {
  const fi = Number(el.fadeIn.value) || 0;
  const fo = Number(el.fadeOut.value) || 0;
  el.fadeInRegion.hidden = fi <= 0;
  el.fadeInRegion.style.width = pct(fi);
  el.fadeOutRegion.hidden = fo <= 0;
  el.fadeOutRegion.style.width = pct(fo);
}

function renderPlayhead() {
  el.playhead.style.left = pct(state.playhead);
  el.playheadLabel.textContent = fmt(state.playhead);
}

// ---- タイムライン操作 ----

const timeAt = (clientX) => {
  const rect = el.timeline.getBoundingClientRect();
  return clamp(((clientX - rect.left) / rect.width) * state.duration, 0, state.duration);
};

el.timeline.addEventListener("pointerdown", (e) => {
  if (e.target.closest(".clip")) return;
  seek(timeAt(e.clientX));
});

function seek(time) {
  state.playhead = round(time);
  if (!el.video.hidden) el.video.currentTime = state.playhead;
  renderPlayhead();
  schedulePreview();
}

/** クリップの移動とリサイズ。掴んだ場所で挙動を切り替える。 */
function startClipDrag(e, text) {
  e.preventDefault();
  select(text.id);

  const side = e.target.dataset.side;
  const startX = e.clientX;
  const origin = { start: text.start, end: text.end };
  const perPx = state.duration / el.timeline.getBoundingClientRect().width;
  const MIN = 0.2;

  const onMove = (ev) => {
    const delta = (ev.clientX - startX) * perPx;
    if (side === "left") {
      text.start = round(clamp(origin.start + delta, 0, origin.end - MIN));
    } else if (side === "right") {
      text.end = round(clamp(origin.end + delta, origin.start + MIN, state.duration));
    } else {
      const span = origin.end - origin.start;
      text.start = round(clamp(origin.start + delta, 0, state.duration - span));
      text.end = round(text.start + span);
    }
    renderClips();
    renderInspectorTimes();
  };

  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    schedulePreview();
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

// ---- テキスト ----

function addText() {
  if (!state.input) return;
  const start = round(clamp(state.playhead, 0, Math.max(0, state.duration - 1)));
  const text = {
    id: state.nextId++,
    text: "テキスト",
    start,
    end: round(Math.min(start + 3, state.duration)),
    fontSize: 48,
    color: "#ffffff",
    font: "",
    position: "bottom",
    margin: 40,
    borderWidth: 2,
    borderColor: "#000000",
    box: false,
    boxColor: "#000000",
    boxOpacity: 0.5,
    fadeIn: 0,
    fadeOut: 0,
  };
  state.texts.push(text);
  select(text.id);
  render();
  schedulePreview();
}

function select(id) {
  state.selected = id;
  renderClips();
  renderInspector();
}

const field = (label, input) => `<label>${label}${input}</label>`;

function renderInspector() {
  const t = state.texts.find((x) => x.id === state.selected);
  if (!t) {
    el.inspector.innerHTML = '<p class="muted">タイムラインのテキストを選ぶか、「＋ テキスト」で追加してください。</p>';
    return;
  }

  const positions = state.positions
    .map((p) => `<option${p === t.position ? " selected" : ""}>${p}</option>`)
    .join("");
  const fonts = ['<option value="">自動（日本語対応）</option>']
    .concat(state.fonts.map((f) => `<option${f === t.font ? " selected" : ""}>${f}</option>`))
    .join("");

  el.inspector.innerHTML = `
    <div class="grid1">
      ${field("本文", `<textarea data-k="text">${escapeHtml(t.text)}</textarea>`)}
    </div>
    <div class="grid2">
      ${field("開始（秒）", `<input type="number" step="0.1" min="0" data-k="start" value="${t.start}">`)}
      ${field("終了（秒）", `<input type="number" step="0.1" min="0" data-k="end" value="${t.end}">`)}
      ${field("文字サイズ", `<input type="number" min="8" data-k="fontSize" value="${t.fontSize}">`)}
      ${field("文字色", `<input type="color" data-k="color" value="${t.color}">`)}
      ${field("位置", `<select data-k="position">${positions}</select>`)}
      ${field("余白", `<input type="number" min="0" data-k="margin" value="${t.margin}">`)}
      ${field("縁取り", `<input type="number" min="0" step="0.5" data-k="borderWidth" value="${t.borderWidth}">`)}
      ${field("縁の色", `<input type="color" data-k="borderColor" value="${t.borderColor}">`)}
      ${field("出現（秒）", `<input type="number" min="0" step="0.1" data-k="fadeIn" value="${t.fadeIn}">`)}
      ${field("消失（秒）", `<input type="number" min="0" step="0.1" data-k="fadeOut" value="${t.fadeOut}">`)}
      <label class="check full"><input type="checkbox" data-k="box"${t.box ? " checked" : ""}>背景に帯を敷く</label>
      ${field("帯の色", `<input type="color" data-k="boxColor" value="${t.boxColor}">`)}
      ${field("帯の濃さ", `<input type="number" min="0" max="1" step="0.1" data-k="boxOpacity" value="${t.boxOpacity}">`)}
      <label class="full">フォント<select data-k="font">${fonts}</select></label>
    </div>
    <div class="row">
      <button class="ghost" type="button" data-act="seek">開始位置へ</button>
      <button class="ghost danger" type="button" data-act="delete">削除</button>
    </div>`;

  el.inspector.querySelectorAll("[data-k]").forEach((input) => {
    input.addEventListener("input", () => {
      const key = input.dataset.k;
      t[key] = input.type === "checkbox" ? input.checked : input.type === "number" ? Number(input.value) : input.value;
      renderClips();
      renderFades();
      schedulePreview();
    });
  });

  el.inspector.querySelector('[data-act="seek"]').addEventListener("click", () => seek(t.start));
  el.inspector.querySelector('[data-act="delete"]').addEventListener("click", () => {
    state.texts = state.texts.filter((x) => x.id !== t.id);
    state.selected = null;
    render();
    schedulePreview();
  });
}

/** ドラッグ中は入れ替えず、数値だけ書き戻す（フォーカスを奪わないため）。 */
function renderInspectorTimes() {
  const t = state.texts.find((x) => x.id === state.selected);
  if (!t) return;
  const start = el.inspector.querySelector('[data-k="start"]');
  const end = el.inspector.querySelector('[data-k="end"]');
  if (start) start.value = t.start;
  if (end) end.value = t.end;
}

const escapeHtml = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ---- プレビュー ----

function editPayload() {
  return {
    input: state.input,
    texts: state.texts.map((t) => ({
      text: t.text,
      start: t.start,
      end: t.end,
      fontSize: t.fontSize,
      color: t.color,
      font: t.font || undefined,
      position: t.position,
      margin: t.margin,
      borderWidth: t.borderWidth,
      borderColor: t.borderColor,
      box: t.box,
      boxColor: t.boxColor,
      boxOpacity: t.boxOpacity,
      fadeIn: t.fadeIn,
      fadeOut: t.fadeOut,
    })),
    fadeIn: Number(el.fadeIn.value) || 0,
    fadeOut: Number(el.fadeOut.value) || 0,
    fadeColor: el.fadeColor.value || "black",
    audioFade: el.audioFade.checked,
  };
}

let previewTimer = null;
let previewUrl = null;
let previewSeq = 0;

function schedulePreview() {
  if (!el.previewToggle.checked) return;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(updatePreview, 250);
}

async function updatePreview() {
  if (!state.input || !el.previewToggle.checked) return;
  const seq = ++previewSeq;
  el.previewStatus.textContent = "描画中…";
  try {
    const res = await api("/api/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...editPayload(), time: state.playhead, width: 960 }),
    });
    const blob = await res.blob();
    if (seq !== previewSeq) return; // 追い越された結果は捨てる
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(blob);
    el.preview.src = previewUrl;
    el.preview.hidden = false;
    el.previewStatus.textContent = `${fmt(state.playhead)} の仕上がり`;
  } catch (err) {
    if (seq === previewSeq) el.previewStatus.textContent = err.message;
  }
}

function setPreviewMode(on) {
  el.previewBadge.hidden = !on;
  el.video.style.visibility = on ? "hidden" : "visible";
  if (on) updatePreview();
  else {
    el.preview.hidden = true;
    el.previewStatus.textContent = "";
  }
}

// ---- 書き出し ----

/** サーバー（MCP と共通）のメッセージは API 前提の言い回しなので、UI の言葉に置き換える。 */
function humanize(message) {
  return message
    .replace("overwrite: true を指定してください", "「既存ファイルを上書きする」にチェックを入れてください")
    .replace("input と output が同じファイルです", "出力ファイル名を入力と別の名前にしてください");
}

async function doRender() {
  if (!state.input) return;
  el.render.disabled = true;
  el.renderStatus.className = "status";
  el.renderStatus.textContent = "書き出し中…（動画の長さによっては時間がかかります）";
  try {
    const res = await api("/api/render", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...editPayload(),
        output: el.output.value,
        crf: Number(el.crf.value),
        preset: el.preset.value,
        overwrite: el.overwrite.checked,
      }),
    });
    const result = await res.json();
    el.renderStatus.className = "status ok";
    el.renderStatus.textContent = `完了: ${result.output}（${fmt(result.duration)}）`;
    addFileOption(result.output);
  } catch (err) {
    el.renderStatus.className = "status error";
    el.renderStatus.textContent = humanize(err.message);
  } finally {
    el.render.disabled = false;
  }
}

function addFileOption(p) {
  if ([...el.fileSelect.options].some((o) => o.value === p)) return;
  const opt = document.createElement("option");
  opt.value = p;
  opt.textContent = p;
  el.fileSelect.append(opt);
}

// ---- イベント ----

el.fileSelect.addEventListener("change", (e) => {
  if (e.target.value) loadVideo(e.target.value).catch((err) => (el.mediaInfo.textContent = err.message));
});
el.video.addEventListener("timeupdate", () => {
  if (el.previewToggle.checked) return;
  state.playhead = round(el.video.currentTime);
  renderPlayhead();
});
el.addText.addEventListener("click", addText);
el.previewToggle.addEventListener("change", (e) => setPreviewMode(e.target.checked));
el.previewRefresh.addEventListener("click", () => {
  el.previewToggle.checked = true;
  setPreviewMode(true);
});
for (const input of [el.fadeIn, el.fadeOut, el.fadeColor]) {
  input.addEventListener("input", () => {
    renderFades();
    schedulePreview();
  });
}
el.render.addEventListener("click", doRender);
window.addEventListener("resize", render);

boot().catch((err) => {
  el.viewerEmpty.textContent = err.message;
});
