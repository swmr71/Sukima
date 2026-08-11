/**
 * Sukima の Web UI。
 * 画面の状態はそのまま「プロジェクト」（MCP の render_project に渡す形）なので、
 * ここで組んだものを JSON でコピーして AI に渡す、といった行き来ができる。
 */

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, children = []) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of [].concat(children)) node.append(c);
  return node;
};

const LANE_LABEL_WIDTH = 164;

const state = {
  sources: [], // {path, sizeBytes}
  infoCache: new Map(), // path -> probe 結果
  positions: [],
  fitModes: [],
  project: {
    width: null,
    height: null,
    fps: null,
    background: "black",
    fadeIn: 0,
    fadeOut: 0,
    layers: [{ name: "レイヤー1", clips: [] }],
  },
  selected: null, // {layer, clip}
  activeLayer: null, // クリップの追加先。レーンをクリックすると切り替わる
  playhead: 0,
  mode: "preview",
};

const fmt = (s) => {
  const m = Math.floor(Math.max(0, s) / 60);
  const rest = Math.max(0, s) - m * 60;
  return `${m}:${rest < 10 ? "0" : ""}${rest.toFixed(1)}`;
};

/** 数値を丸める。壊れた計算結果がプロジェクトに入り込まないよう非有限値は弾く。 */
const round = (v, digits = 3) => (Number.isFinite(Number(v)) ? Number(Number(v).toFixed(digits)) : 0);

/** クリップの終了時刻。動画は start+duration、テキストは end。 */
const clipEnd = (clip) => (clip.type === "video" ? clip.start + clip.duration : clip.end);

/** 全体の長さ。一番遅く終わるクリップに合わせる（最低 1 秒）。 */
function projectDuration() {
  const ends = state.project.layers.flatMap((l) => l.clips.map(clipEnd));
  return ends.length ? Math.max(...ends, 1) : 0;
}

const allClips = () => state.project.layers.flatMap((l) => l.clips);

/** クリップの追加先レイヤー。明示的に選ばれていなければ一番上を使う。 */
function activeLayer() {
  const layers = state.project.layers;
  if (state.activeLayer && layers.includes(state.activeLayer)) return state.activeLayer;
  return layers[layers.length - 1];
}

// ---- サーバーとのやりとり ----

async function api(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `${res.status} ${res.statusText}`);
  }
  return res;
}

const postJson = (path, body) =>
  api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function probeSource(path) {
  if (state.infoCache.has(path)) return state.infoCache.get(path);
  const info = await (await api(`/api/probe?input=${encodeURIComponent(path)}`)).json();
  state.infoCache.set(path, info);
  return info;
}

// ---- プロジェクトの組み立て ----

/** サーバーに渡す形。null（自動）の項目は落とす。 */
function buildProject() {
  const p = state.project;
  const project = { background: p.background, fadeIn: p.fadeIn, fadeOut: p.fadeOut, layers: [] };
  for (const key of ["width", "height", "fps"]) {
    if (p[key]) project[key] = Number(p[key]);
  }
  project.layers = p.layers.map((layer) => ({
    name: layer.name,
    clips: layer.clips.map((c) => ({ ...c })),
  }));
  return project;
}

async function addVideoClip(source) {
  const info = await probeSource(source);
  const layer = activeLayer();
  // 同じレイヤーに既にクリップがあれば、その後ろに繋げる（重ねたいなら後からドラッグで動かす）
  const laneEnd = layer.clips.length ? Math.max(...layer.clips.map(clipEnd)) : 0;
  const clip = {
    type: "video",
    source,
    start: round(Math.max(state.playhead, laneEnd)),
    in: 0,
    duration: round(info.duration),
    fit: "contain",
    opacity: 1,
    fadeIn: 0,
    fadeOut: 0,
    volume: 1,
    mute: false,
  };
  layer.clips.push(clip);
  // 最初の素材で出力サイズが決まる。UI にも実際の数値を出しておく。
  if (!state.project.width && info.width) {
    state.project.width = info.width;
    state.project.height = info.height;
    state.project.fps = info.fps;
    syncOutputInputs();
  }
  select(layer, clip);
  render();
}

function addTextClip() {
  const layer = activeLayer();
  const duration = projectDuration() || 5;
  const start = round(Math.min(state.playhead, Math.max(0, duration - 1)));
  const clip = {
    type: "text",
    text: "テキスト",
    start,
    end: round(Math.min(start + 3, Math.max(start + 1, duration))),
    fontSize: 48,
    color: "white",
    position: "bottom",
    margin: 40,
    borderWidth: 2,
    borderColor: "black",
    box: false,
    boxOpacity: 0.5,
    fadeIn: 0,
    fadeOut: 0,
  };
  layer.clips.push(clip);
  select(layer, clip);
  render();
}

function select(layer, clip) {
  state.selected = layer && clip ? { layer, clip } : null;
}

function removeSelected({ ripple = false } = {}) {
  if (!state.selected) return;
  const { layer, clip } = state.selected;
  const gap = clipEnd(clip) - clip.start;
  const from = clip.start;
  layer.clips.splice(layer.clips.indexOf(clip), 1);

  // 「詰める」なら、同じレイヤーで後ろにいたクリップを削除ぶんだけ前へ寄せる
  if (ripple) {
    for (const other of layer.clips) {
      if (other.start >= from) {
        other.start = round(Math.max(0, other.start - gap));
        if (other.type === "text") other.end = round(Math.max(other.start + 0.1, other.end - gap));
      }
    }
  }
  state.selected = null;
  render();
}

/**
 * 選択中のクリップを再生ヘッドの位置で2つに割る。
 * 動画は「同じ素材を in 違いで2つ置く」だけなので、合成の仕組みはそのまま使える。
 */
function splitSelected() {
  if (!state.selected) return false;
  const { layer, clip } = state.selected;
  const t = state.playhead;
  // 端すぎる位置では割らない（長さ 0 のクリップができてしまう）
  if (t <= clip.start + 0.05 || t >= clipEnd(clip) - 0.05) return false;

  const right = { ...clip };
  if (clip.type === "video") {
    const leftDuration = round(t - clip.start);
    right.in = round(clip.in + leftDuration);
    right.duration = round(clip.duration - leftDuration);
    clip.duration = leftDuration;
  } else {
    right.end = clip.end;
    clip.end = round(t);
  }
  right.start = round(t);

  // フェードは分割点で二重にかからないよう、前半は出だし・後半は終わりだけ残す
  right.fadeIn = 0;
  clip.fadeOut = 0;

  layer.clips.splice(layer.clips.indexOf(clip) + 1, 0, right);
  select(layer, right);
  render();
  return true;
}

// ---- タイムライン描画 ----

function laneWidth() {
  const lane = document.querySelector(".track-lane");
  return lane ? lane.clientWidth : 0;
}

const timeToX = (t, width, duration) => (duration > 0 ? (t / duration) * width : 0);
const xToTime = (x, width, duration) => (width > 0 ? (x / width) * duration : 0);

function renderTracks() {
  const tracks = $("tracks");
  const duration = projectDuration();
  tracks.replaceChildren();

  // 画面では上のレイヤー（後ろの要素）を上に出す
  const ordered = [...state.project.layers].reverse();

  for (const layer of ordered) {
    const index = state.project.layers.indexOf(layer);
    const lane = el("div", { className: "track-lane" });
    lane.dataset.layer = String(index);

    const head = el("div", { className: `track-head${layer === activeLayer() ? " active" : ""}` }, [
      el("span", { className: "name", textContent: layer.name, title: "クリックで名前を変更" }),
    ]);
    head.querySelector(".name").addEventListener("click", () => {
      const name = prompt("レイヤー名", layer.name);
      if (name) {
        layer.name = name;
        render();
      }
    });

    const up = el("button", { type: "button", textContent: "▲", title: "上のレイヤーと入れ替え" });
    const down = el("button", { type: "button", textContent: "▼", title: "下のレイヤーと入れ替え" });
    const del = el("button", { type: "button", textContent: "✕", title: "このレイヤーを削除" });
    up.disabled = index === state.project.layers.length - 1;
    down.disabled = index === 0;
    up.addEventListener("click", () => swapLayer(index, index + 1));
    down.addEventListener("click", () => swapLayer(index, index - 1));
    del.addEventListener("click", () => {
      if (state.project.layers.length === 1) return;
      if (layer.clips.length && !confirm(`「${layer.name}」を中身ごと削除しますか？`)) return;
      state.project.layers.splice(index, 1);
      if (state.selected?.layer === layer) state.selected = null;
      render();
    });
    head.append(up, down, del);

    for (const clip of layer.clips) {
      lane.append(buildClipNode(layer, clip, duration));
    }

    lane.addEventListener("pointerdown", (ev) => {
      if (ev.target !== lane) return;
      state.activeLayer = layer;
      seekTo(xToTime(ev.offsetX, lane.clientWidth, duration));
      render();
    });

    tracks.append(el("div", { className: "track" }, [head, lane]));
  }

  tracks.append(el("div", { className: "playhead", id: "playhead" }));
  // 位置決めはレーンが DOM に入って実寸が確定してから。先に計算すると幅がずれる。
  layoutClips(duration);
  renderRuler(duration);
  updatePlayhead();
}

/** 各クリップを実際のレーン幅に合わせて配置する。 */
function layoutClips(duration) {
  const width = laneWidth();
  if (width <= 0 || duration <= 0) return;
  for (const node of document.querySelectorAll(".clip")) {
    const clip = node.clipRef;
    node.style.left = `${timeToX(clip.start, width, duration)}px`;
    node.style.width = `${Math.max(14, timeToX(clipEnd(clip) - clip.start, width, duration))}px`;
  }
}

function buildClipNode(layer, clip, duration) {
  const label = clip.type === "video" ? clip.source.split("/").pop() : clip.text;
  const node = el("div", {
    className: `clip ${clip.type}${state.selected?.clip === clip ? " selected" : ""}`,
    title: `${label}\n${fmt(clip.start)} 〜 ${fmt(clipEnd(clip))}`,
  });
  node.clipRef = clip;

  if (clip.type === "video") {
    const thumb = el("img", { className: "thumb", alt: "" });
    // in を省いたクリップは頭から。undefined のまま送ると 400 で返ってサムネイルが出ない
    thumb.src = `/api/thumb?input=${encodeURIComponent(clip.source)}&time=${clip.in ?? 0}&width=160`;
    node.append(thumb);
  }
  node.append(el("span", { className: "label", textContent: label }));
  node.append(el("div", { className: "handle left" }), el("div", { className: "handle right" }));

  node.addEventListener("pointerdown", (ev) => startDrag(ev, layer, clip, duration));
  return node;
}

function swapLayer(a, b) {
  const layers = state.project.layers;
  [layers[a], layers[b]] = [layers[b], layers[a]];
  render();
}

function renderRuler(duration) {
  const ruler = $("ruler");
  ruler.replaceChildren();
  if (duration <= 0) return;
  const width = laneWidth();
  const steps = Math.min(10, Math.max(2, Math.round(duration)));
  for (let i = 0; i <= steps; i += 1) {
    const t = (duration * i) / steps;
    const span = el("span", { textContent: fmt(t) });
    span.style.left = `${timeToX(t, width, duration)}px`;
    ruler.append(span);
  }
}

function updatePlayhead() {
  const head = $("playhead");
  if (!head) return;
  const duration = projectDuration();
  const width = laneWidth();
  if (duration <= 0 || width <= 0) {
    head.hidden = true;
    return;
  }
  head.hidden = false;
  head.style.left = `${LANE_LABEL_WIDTH + timeToX(state.playhead, width, duration)}px`;
  $("playhead-label").textContent = fmt(state.playhead);
}

// ---- クリップのドラッグ ----

function startDrag(ev, layer, clip, duration) {
  ev.preventDefault();
  ev.stopPropagation();

  // 再描画するとこのノードは作り直されるので、寸法は先に測っておく
  const width = ev.currentTarget.parentElement.clientWidth;
  const mode = ev.target.classList.contains("left")
    ? "trim-start"
    : ev.target.classList.contains("right")
      ? "trim-end"
      : "move";

  select(layer, clip);
  state.activeLayer = layer;
  renderTracks();
  renderInspector();

  if (!(width > 0) || !(duration > 0)) return;

  const startX = ev.clientX;
  const origin = { ...clip };
  const perPixel = duration / width;

  const onMove = (e) => {
    const delta = (e.clientX - startX) * perPixel;

    if (mode === "move") {
      clip.start = round(Math.max(0, origin.start + delta));
      if (clip.type === "text") clip.end = round(clip.start + (origin.end - origin.start));
    } else if (mode === "trim-end") {
      if (clip.type === "video") {
        const max = state.infoCache.get(clip.source)?.duration ?? Infinity;
        clip.duration = round(Math.min(Math.max(0.1, origin.duration + delta), max - clip.in));
      } else {
        clip.end = round(Math.max(clip.start + 0.1, origin.end + delta));
      }
    } else if (clip.type === "video") {
      // 左端は素材の頭出し位置ごと動かす（尻の位置は変えない）
      const shift = Math.min(Math.max(delta, -origin.in), origin.duration - 0.1);
      clip.in = round(origin.in + shift);
      clip.start = round(Math.max(0, origin.start + shift));
      clip.duration = round(origin.duration - shift);
    } else {
      clip.start = round(Math.min(Math.max(0, origin.start + delta), origin.end - 0.1));
    }

    // 別のレーンの上ならそちらへ移す
    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest(".track-lane");
    document.querySelectorAll(".track-lane").forEach((l) => l.classList.toggle("drop-target", l === over && mode === "move"));

    renderTracks();
    renderInspectorValues();
  };

  const onUp = (e) => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    document.querySelectorAll(".track-lane").forEach((l) => l.classList.remove("drop-target"));

    if (mode === "move") {
      const over = document.elementFromPoint(e.clientX, e.clientY)?.closest(".track-lane");
      const targetIndex = over ? Number(over.dataset.layer) : -1;
      const target = state.project.layers[targetIndex];
      if (target && target !== layer) {
        layer.clips.splice(layer.clips.indexOf(clip), 1);
        target.clips.push(clip);
        select(target, clip);
      }
    }
    render();
    schedulePreview();
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

/**
 * 目盛りをスクラブ領域にする。
 * レーンはクリップで埋まってしまうことがあるので、頭出しはここからいつでもできるようにする。
 */
function bindRulerScrub() {
  const ruler = $("ruler");
  const seekAt = (clientX) => {
    const rect = ruler.getBoundingClientRect();
    seekTo(xToTime(clientX - rect.left, rect.width, projectDuration()));
  };

  ruler.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    seekAt(ev.clientX);
    const onMove = (e) => seekAt(e.clientX);
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });
}

function seekTo(t) {
  state.playhead = round(Math.max(0, Math.min(t, Math.max(0, projectDuration() - 0.05))));
  updatePlayhead();
  schedulePreview();
}

// ---- インスペクタ ----

function field(labelText, input) {
  return el("label", { textContent: labelText }, [input]);
}

/**
 * 数値入力。auto: true にすると空欄を「自動」として扱い、キー自体を消す。
 * 未指定の枠サイズに 0 が入って書き出しが落ちるのを防ぐため。
 */
function numberInput(clip, key, opts = {}) {
  const { auto = false, ...attrs } = opts;
  const input = el("input", {
    type: "number",
    value: clip[key] ?? (auto ? "" : 0),
    step: attrs.step ?? "0.1",
    placeholder: auto ? "自動" : "",
    ...attrs,
  });
  input.dataset.key = key;
  input.addEventListener("change", () => {
    if (auto && input.value === "") delete clip[key];
    else clip[key] = Number(input.value);
    render();
    schedulePreview();
  });
  return input;
}

function textInput(clip, key) {
  const input = el("input", { type: "text", value: clip[key] ?? "" });
  input.dataset.key = key;
  input.addEventListener("change", () => {
    clip[key] = input.value;
    render();
    schedulePreview();
  });
  return input;
}

function selectInput(clip, key, options) {
  const input = el(
    "select",
    {},
    options.map((o) => el("option", { value: o, textContent: o, selected: clip[key] === o }))
  );
  input.addEventListener("change", () => {
    clip[key] = input.value;
    render();
    schedulePreview();
  });
  return input;
}

function checkInput(clip, key, labelText) {
  const input = el("input", { type: "checkbox", checked: Boolean(clip[key]) });
  input.addEventListener("change", () => {
    clip[key] = input.checked;
    render();
    schedulePreview();
  });
  return el("label", { className: "check" }, [input, labelText]);
}

function renderInspector() {
  const box = $("inspector");
  box.replaceChildren();
  if (!state.selected) {
    box.append(el("p", { className: "muted", textContent: "タイムラインのクリップを選んでください。" }));
    return;
  }

  const { clip } = state.selected;
  const grid = el("div", { className: "grid2" });

  if (clip.type === "video") {
    const info = state.infoCache.get(clip.source);
    grid.append(
      el("p", { className: "muted full", textContent: `${clip.source}${info ? `（${info.width}x${info.height} / ${info.duration}s）` : ""}` }),
      field("開始位置（秒）", numberInput(clip, "start")),
      field("素材の頭出し in（秒）", numberInput(clip, "in")),
      field("長さ（秒）", numberInput(clip, "duration")),
      field("収め方 fit", selectInput(clip, "fit", state.fitModes)),
      field("X", numberInput(clip, "x", { step: "1", auto: true })),
      field("Y", numberInput(clip, "y", { step: "1", auto: true })),
      field("枠の幅", numberInput(clip, "width", { step: "2", auto: true })),
      field("枠の高さ", numberInput(clip, "height", { step: "2", auto: true })),
      field("不透明度 0〜1", numberInput(clip, "opacity", { step: "0.05", min: "0.05", max: "1" })),
      field("音量", numberInput(clip, "volume", { step: "0.1", min: "0" })),
      field("フェードイン", numberInput(clip, "fadeIn")),
      field("フェードアウト", numberInput(clip, "fadeOut")),
      checkInput(clip, "mute", "音を使わない")
    );
  } else {
    const textarea = el("textarea", { value: clip.text });
    textarea.addEventListener("change", () => {
      clip.text = textarea.value;
      render();
      schedulePreview();
    });
    grid.append(
      el("label", { className: "full", textContent: "本文" }, [textarea]),
      field("開始（秒）", numberInput(clip, "start")),
      field("終了（秒）", numberInput(clip, "end")),
      field("文字サイズ", numberInput(clip, "fontSize", { step: "1" })),
      field("色", textInput(clip, "color")),
      field("位置", selectInput(clip, "position", state.positions)),
      field("余白", numberInput(clip, "margin", { step: "1" })),
      field("縁取りの太さ", numberInput(clip, "borderWidth", { step: "1" })),
      field("縁取りの色", textInput(clip, "borderColor")),
      field("フェードイン", numberInput(clip, "fadeIn")),
      field("フェードアウト", numberInput(clip, "fadeOut")),
      checkInput(clip, "box", "背景に帯を敷く"),
      field("帯の濃さ 0〜1", numberInput(clip, "boxOpacity", { step: "0.05", min: "0", max: "1" }))
    );
  }

  const split = el("button", { type: "button", textContent: "✂ 再生ヘッドで分割" });
  split.addEventListener("click", () => {
    if (!splitSelected()) $("preview-status").textContent = "再生ヘッドをクリップの内側に置いてください";
  });

  const remove = el("button", { className: "danger", type: "button", textContent: "削除" });
  remove.addEventListener("click", () => {
    removeSelected();
    schedulePreview();
  });

  const rippleRemove = el("button", { className: "danger", type: "button", textContent: "削除して詰める" });
  rippleRemove.addEventListener("click", () => {
    removeSelected({ ripple: true });
    schedulePreview();
  });

  box.append(grid, el("div", { className: "row" }, [split]), el("div", { className: "row" }, [remove, rippleRemove]));
}

/** ドラッグ中は作り直さず値だけ差し替える（入力欄のフォーカスを保つため）。 */
function renderInspectorValues() {
  if (!state.selected) return;
  const { clip } = state.selected;
  for (const input of $("inspector").querySelectorAll("input[data-key]")) {
    const key = input.dataset.key;
    if (key in clip && document.activeElement !== input) input.value = clip[key];
  }
}

// ---- 作業フォルダ ----
//
// ここで選んだフォルダは、サーバー側で「人が許可した場所」として扱われる。
// AI（MCP）が自分で移れるのは、この許可済みフォルダとその中だけ。

let browsing = null; // フォルダ選択ダイアログでいま見ている場所

async function showFolders(dir) {
  const error = $("folder-error");
  try {
    const data = await (await api(`/api/folders?path=${encodeURIComponent(dir)}`)).json();
    browsing = data.path;
    $("folder-input").value = data.path;
    error.textContent = "";

    const list = $("folder-list");
    list.replaceChildren();
    if (data.parent) {
      const up = el("button", { type: "button", className: "up", textContent: "‥ 上のフォルダへ" });
      up.addEventListener("click", () => showFolders(data.parent));
      list.append(el("li", {}, [up]));
    }
    for (const folder of data.folders) {
      const btn = el("button", { type: "button", textContent: `📁 ${folder.name}` });
      btn.addEventListener("click", () => showFolders(folder.path));
      list.append(el("li", {}, [btn]));
    }
    if (data.folders.length === 0 && !data.parent) {
      list.append(el("li", {}, [el("span", { className: "muted", textContent: "サブフォルダはありません" })]));
    }
  } catch (err) {
    error.textContent = err.message;
  }
}

async function openFolderDialog() {
  const { workspace, roots } = await (await api("/api/workspace")).json();

  const rootsBox = $("folder-roots");
  rootsBox.replaceChildren();
  for (const root of roots) {
    const btn = el("button", { type: "button", textContent: root });
    btn.addEventListener("click", () => showFolders(root));
    rootsBox.append(btn);
  }

  await showFolders(workspace);
  $("folder-dialog").showModal();
}

/**
 * フォルダが変われば素材もプロジェクトも別物になるので、丸ごと読み直す。
 * 人が選んだときと、AI が set_workspace で移ったときの両方から呼ばれる。
 */
async function adoptWorkspace(workspace) {
  $("workspace").textContent = workspace;
  $("workspace").title = workspace;

  await loadSources();
  await refreshProjectList();
  if (!(await loadProject().catch(() => false))) {
    // 移った先に何も無いだけなので、空の状態を保存し返してはいけない
    withoutSaving(() => {
      state.project = { width: null, height: null, fps: null, background: "black", fadeIn: 0, fadeOut: 0, layers: [{ name: "レイヤー1", clips: [] }] };
      state.selected = null;
      state.activeLayer = null;
      state.infoCache.clear();
      lastSavedJson = null;
      syncOutputInputs();
      render();
    });
    $("preview").hidden = true;
    $("viewer-empty").hidden = false;
  }
}

async function applyFolder() {
  const target = $("folder-input").value.trim() || browsing;
  try {
    const data = await (await postJson("/api/workspace", { path: target })).json();
    $("folder-dialog").close();
    await adoptWorkspace(data.workspace);
    // 保存表示はすぐ自動保存に上書きされるので、お知らせ欄の方に出す
    $("preview-status").textContent = `作業フォルダを ${data.workspace} にしました`;
  } catch (err) {
    $("folder-error").textContent = err.message;
  }
}

// ---- 保存と同期 ----
//
// プロジェクトはワークスペースの .sukima/ にファイルとして置かれる。
// MCP サーバーも同じファイルを読み書きするので、AI の編集がここに流れてくる。

let saveTimer = null;
let lastSavedJson = null;

const projectName = () => $("project-name").value.trim() || "current";

/**
 * 読み込みやフォルダ移動での再描画を「編集」と数えないための目印。
 *
 * render() は必ず scheduleSave() を通るので、これが無いと
 * 「空のプロジェクトを描いた」だけで保存が走り、
 * AI が保存した内容を空で塗り潰してしまう。
 */
let applying = 0;

function withoutSaving(fn) {
  applying++;
  try {
    return fn();
  } finally {
    applying--;
  }
}

/** 編集のたびに保存する。ブラウザを閉じても続きから再開できるように。 */
function scheduleSave() {
  if (applying > 0) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 700);
}

async function saveNow({ quiet = true } = {}) {
  const project = buildProject();
  const json = JSON.stringify(project);
  if (quiet && json === lastSavedJson) return;
  try {
    // 人が押した保存は履歴の区切りにする（自動保存は直前の版にまとまる）
    await postJson("/api/project", { name: projectName(), project, newVersion: !quiet });
    lastSavedJson = json;
    $("save-status").textContent = `保存済み ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    $("save-status").textContent = `保存できません: ${err.message}`;
  }
}

/** 保存されているプロジェクトを画面に流し込む。 */
function applyProject(project) {
  if (!project || !Array.isArray(project.layers) || project.layers.length === 0) return false;
  return withoutSaving(() => applyProjectNow(project));
}

function applyProjectNow(project) {
  state.project = {
    width: project.width ?? null,
    height: project.height ?? null,
    fps: project.fps ?? null,
    background: project.background ?? "black",
    fadeIn: project.fadeIn ?? 0,
    fadeOut: project.fadeOut ?? 0,
    layers: project.layers.map((l) => ({ name: l.name ?? "レイヤー", clips: (l.clips ?? []).map((c) => ({ ...c })) })),
  };
  state.selected = null;
  state.activeLayer = null;
  syncOutputInputs();
  $("background").value = state.project.background;
  $("fade-in").value = state.project.fadeIn;
  $("fade-out").value = state.project.fadeOut;
  render();
  // 素材の情報はインスペクタの表示とトリムの上限に要るので、先に集めておく
  Promise.all([...new Set(allClips().filter((c) => c.type === "video").map((c) => c.source))].map(probeSource))
    .then(() => renderInspector())
    .catch(() => {});
  return true;
}

async function loadProject(name = projectName()) {
  const { project } = await (await api(`/api/project?name=${encodeURIComponent(name)}`)).json();
  if (!applyProject(project)) return false;
  lastSavedJson = JSON.stringify(buildProject());
  $("project-name").value = name;
  schedulePreview();
  return true;
}

async function refreshProjectList() {
  const { projects } = await (await api("/api/projects")).json();
  $("project-select").replaceChildren(
    el("option", { value: "", textContent: "保存済み…" }),
    ...projects.map((p) => el("option", { value: p.name, textContent: p.name }))
  );
}

// ---- 履歴（.sukima の中の git） ----

/** 1つ前の保存に戻す。戻した状態も版として残るので、戻しすぎても進み直せる。 */
async function undoProject(version) {
  try {
    const res = await postJson("/api/restore", { name: projectName(), version });
    const { project } = await res.json();
    applyProject(project);
    lastSavedJson = JSON.stringify(buildProject());
    $("save-status").textContent = version ? "選んだ版に戻しました" : "1つ前に戻しました";
    schedulePreview();
  } catch (err) {
    $("save-status").textContent = `戻せません: ${err.message}`;
  }
}

const timeLabel = (iso) => new Date(iso).toLocaleString();

async function openHistory() {
  const list = $("history-list");
  $("history-error").textContent = "";
  list.replaceChildren(el("li", { className: "muted", textContent: "読み込み中…" }));
  $("history-dialog").showModal();

  try {
    const { versions } = await (await api(`/api/versions?name=${encodeURIComponent(projectName())}`)).json();
    if (versions.length === 0) {
      list.replaceChildren(
        el("li", { className: "muted", textContent: "履歴がありません（git が使えないか、まだ保存していません）" })
      );
      return;
    }
    list.replaceChildren(
      ...versions.map((v) => {
        const btn = el("button", {
          type: "button",
          textContent: `${timeLabel(v.at)}${v.current ? "（いま）" : ""}  ${v.short}`,
          disabled: v.current,
        });
        btn.addEventListener("click", async () => {
          $("history-dialog").close();
          await undoProject(v.version);
        });
        return el("li", {}, btn);
      })
    );
  } catch (err) {
    $("history-error").textContent = err.message;
  }
}

/**
 * サーバーからの通知で、AI（MCP）側の編集を取り込む。
 * 自分が保存した内容と同じなら、書き戻しの反響なので何もしない。
 */
function connectEvents() {
  const source = new EventSource("/api/events");
  source.addEventListener("project", async (ev) => {
    const { name } = JSON.parse(ev.data);
    if (name !== projectName()) {
      refreshProjectList();
      return;
    }
    const { project } = await (await api(`/api/project?name=${encodeURIComponent(name)}`)).json();
    if (!project || JSON.stringify(project) === lastSavedJson) return;

    applyProject(project);
    lastSavedJson = JSON.stringify(buildProject());
    $("save-status").textContent = `AI が更新しました ${new Date().toLocaleTimeString()}`;
    $("tracks").classList.remove("synced");
    void $("tracks").offsetWidth; // アニメーションを再生し直すため
    $("tracks").classList.add("synced");
    schedulePreview();
    refreshProjectList();
  });

  // AI が作業フォルダを移したら、画面も一緒に移る（追いかけないと編集が見えなくなる）
  source.addEventListener("workspace", async (ev) => {
    const { workspace } = JSON.parse(ev.data);
    if ($("workspace").textContent === workspace) return;
    await adoptWorkspace(workspace);
    $("preview-status").textContent = `AI が作業フォルダを ${workspace} にしました`;
  });
}

// ---- プレビュー ----

let previewTimer = null;
let previewToken = 0;

function schedulePreview() {
  if (state.mode !== "preview") return;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(updatePreview, 350);
}

async function updatePreview() {
  if (state.mode !== "preview" || allClips().length === 0) return;
  if (!allClips().some((c) => c.type === "video")) return;

  const token = ++previewToken;
  const status = $("preview-status");
  status.textContent = "合成中…";
  try {
    const res = await postJson("/api/preview", {
      project: buildProject(),
      time: state.playhead,
      width: 960,
    });
    const blob = await res.blob();
    if (token !== previewToken) return; // 新しい要求に追い越されたら捨てる
    const img = $("preview");
    if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src);
    img.src = URL.createObjectURL(blob);
    img.hidden = false;
    $("viewer-empty").hidden = true;
    status.textContent = "";
  } catch (err) {
    if (token === previewToken) status.textContent = err.message;
  }
}

function setMode(mode) {
  state.mode = mode;
  for (const m of ["preview", "draft", "result"]) {
    $(`mode-${m}`).classList.toggle("active", mode === m);
  }
  $("preview").hidden = mode !== "preview" || !$("preview").src;
  $("draft-video").hidden = mode !== "draft";
  $("result-video").hidden = mode !== "result";
  if (mode === "preview") schedulePreview();
  if (mode === "draft") updateDraft();
}

/**
 * 低画質・低 fps で仮に書き出して再生する。
 * 静止画では分からないフェードの効き具合やテロップの出入りを、
 * 本番の書き出しを待たずに確かめるため。
 */
let draftToken = 0;

async function updateDraft() {
  const project = buildProject();
  if (allClips().filter((c) => c.type === "video").length === 0) {
    $("preview-status").textContent = "動画クリップを置いてください";
    return;
  }

  const token = ++draftToken;
  $("preview-status").textContent = "下見を作っています…";
  try {
    const res = await postJson("/api/draft", { project, fps: 12, width: 480 });
    const draft = await res.json();
    if (token !== draftToken) return; // 追い越された

    const video = $("draft-video");
    video.src = `/api/video?input=${encodeURIComponent(draft.output)}&t=${Date.now()}`;
    video.hidden = state.mode !== "draft";
    $("viewer-empty").hidden = true;
    $("preview-status").textContent = draft.cached
      ? `下見 ${draft.resolution} / ${draft.fps}fps（変更が無いので前回のもの）`
      : `下見 ${draft.resolution} / ${draft.fps}fps（${(draft.elapsedMs / 1000).toFixed(1)}秒で作成）`;
  } catch (err) {
    if (token !== draftToken) return;
    $("preview-status").textContent = `下見を作れません: ${err.message}`;
  }
}

// ---- 書き出し ----

async function renderProject() {
  const status = $("render-status");
  status.className = "status";
  status.textContent = "書き出し中…（長い動画では時間がかかります）";
  $("render").disabled = true;
  try {
    const res = await postJson("/api/render", {
      project: buildProject(),
      output: $("output").value,
      crf: Number($("crf").value),
      preset: $("preset").value,
      overwrite: $("overwrite").checked,
    });
    const result = await res.json();
    status.className = "status ok";
    status.textContent = `完成: ${result.output}（${result.duration}s / ${result.resolution}）`;

    const video = $("result-video");
    video.src = `/api/video?input=${encodeURIComponent(result.output)}`;
    $("mode-result").disabled = false;
    setMode("result");
    await loadSources();
  } catch (err) {
    status.className = "status error";
    status.textContent = err.message;
  } finally {
    $("render").disabled = false;
  }
}

// ---- 画面全体 ----

function render() {
  renderTracks();
  renderInspector();
  // どの操作も最後に render() を通るので、保存の起点はここ1か所で足りる
  scheduleSave();
  const d = projectDuration();
  $("duration-label").textContent = d ? `全体 ${fmt(d)}` : "";
  const p = state.project;
  $("project-info").textContent = p.width
    ? [`${p.width}x${p.height}`, p.fps ? `${p.fps}fps` : null].filter(Boolean).join(" / ")
    : "";
}

function syncOutputInputs() {
  $("width").value = state.project.width ?? "";
  $("height").value = state.project.height ?? "";
  $("fps").value = state.project.fps ?? "";
}

async function loadSources() {
  const data = await (await api("/api/state")).json();
  state.sources = data.files;
  state.positions = data.positions;
  state.fitModes = data.fitModes;
  $("workspace").textContent = data.workspace;
  $("workspace").title = data.workspace;
  $("source-select").replaceChildren(
    el("option", { value: "", textContent: "素材を選ぶ…" }),
    ...data.files.map((f) => el("option", { value: f.path, textContent: f.path }))
  );
}

function bindOutputInputs() {
  for (const key of ["width", "height", "fps"]) {
    $(key).addEventListener("change", () => {
      state.project[key] = $(key).value ? Number($(key).value) : null;
      render();
      schedulePreview();
    });
  }
  for (const key of ["background"]) {
    $(key).addEventListener("change", () => {
      state.project[key] = $(key).value;
      schedulePreview();
    });
  }
  for (const [key, id] of [["fadeIn", "fade-in"], ["fadeOut", "fade-out"]]) {
    $(id).addEventListener("change", () => {
      state.project[key] = Number($(id).value);
      schedulePreview();
    });
  }
}

function bindShortcuts() {
  window.addEventListener("keydown", (ev) => {
    const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(ev.target.tagName);
    if (typing) return;
    if (ev.key === "Delete" || ev.key === "Backspace") {
      ev.preventDefault();
      removeSelected({ ripple: ev.shiftKey });
      schedulePreview();
    }
    if (ev.key === "s" || ev.key === "S") {
      ev.preventDefault();
      splitSelected();
    }
    if (ev.key === "ArrowRight") seekTo(state.playhead + (ev.shiftKey ? 1 : 0.1));
    if (ev.key === "ArrowLeft") seekTo(state.playhead - (ev.shiftKey ? 1 : 0.1));
  });
}

async function main() {
  await loadSources();
  bindOutputInputs();
  bindShortcuts();
  bindRulerScrub();

  $("add-video").addEventListener("click", async () => {
    const source = $("source-select").value;
    if (!source) {
      $("preview-status").textContent = "先に素材を選んでください";
      return;
    }
    await addVideoClip(source);
    schedulePreview();
  });

  $("add-text").addEventListener("click", () => {
    if (!allClips().some((c) => c.type === "video")) {
      $("preview-status").textContent = "先に動画を1つ置いてください";
      return;
    }
    addTextClip();
    schedulePreview();
  });

  $("add-layer").addEventListener("click", () => {
    const added = { name: `レイヤー${state.project.layers.length + 1}`, clips: [] };
    state.project.layers.push(added);
    state.activeLayer = added;
    render();
  });

  $("split").addEventListener("click", () => {
    if (!state.selected) {
      $("preview-status").textContent = "先に分割したいクリップを選んでください";
      return;
    }
    if (!splitSelected()) $("preview-status").textContent = "再生ヘッドをクリップの内側に置いてください";
  });

  $("workspace").addEventListener("click", openFolderDialog);
  $("folder-apply").addEventListener("click", applyFolder);
  $("folder-cancel").addEventListener("click", () => $("folder-dialog").close());
  $("folder-go").addEventListener("click", () => showFolders($("folder-input").value.trim()));
  $("folder-input").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") showFolders($("folder-input").value.trim());
  });

  $("save-project").addEventListener("click", async () => {
    await saveNow({ quiet: false });
    await refreshProjectList();
  });

  $("project-select").addEventListener("change", async (ev) => {
    const name = ev.target.value;
    if (!name) return;
    await loadProject(name);
    $("save-status").textContent = `「${name}」を読み込みました`;
  });

  $("undo-project").addEventListener("click", () => undoProject());
  $("history-open").addEventListener("click", openHistory);
  $("history-close").addEventListener("click", () => $("history-dialog").close());

  $("copy-json").addEventListener("click", async () => {
    await navigator.clipboard.writeText(JSON.stringify(buildProject(), null, 2));
    $("preview-status").textContent = "プロジェクトJSONをコピーしました";
  });

  $("mode-preview").addEventListener("click", () => setMode("preview"));
  $("mode-draft").addEventListener("click", () => setMode("draft"));
  $("mode-result").addEventListener("click", () => setMode("result"));
  $("render").addEventListener("click", renderProject);

  // 幅を測り直すだけなので、編集ではない
  window.addEventListener("resize", () => withoutSaving(() => render()));

  await refreshProjectList();
  connectEvents();

  // 前回の続きがあれば復元する（ブラウザを閉じても消えない）
  const restored = await loadProject().catch(() => false);
  if (restored) {
    $("save-status").textContent = "前回の続きを開きました";
  } else {
    // まだ何も作っていない。開いただけで空のファイルを置きにいかない
    withoutSaving(() => render());
  }
}

main();
