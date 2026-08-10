# Sukima

AI（Claude等）での操作を前提とした簡易編集ソフトだよ

MCPサーバーとして動き、AIが自然言語の指示から FFmpeg を叩いて動画を編集します。
人間が自分で触るためのローカル Web UI も付いています。
できることは **テキストの焼き込み**、**フェードイン/アウト**、
**複数ソースをレイヤーに重ねる合成** の3つに絞っています。

## 必要なもの

- Node.js 20 以上
- FFmpeg / ffprobe（PATH が通っていること）

```bash
ffmpeg -version
```

## セットアップ

```bash
npm install
```

## Web UI で使う

PowerShell:

```bash
$env:SUKIMA_WORKSPACE = "C:\path\to\videos"; npm run ui
```

bash / zsh:

```bash
SUKIMA_WORKSPACE=/path/to/videos npm run ui
```

`http://127.0.0.1:5173` を開くと編集画面が出ます。

`SUKIMA_WORKSPACE` を省くと**カレントディレクトリ**がワークスペースになります。
リポジトリ直下で起動するとソースコードの隣に動画が出力されるので、動画用のフォルダを指定するのがおすすめです。

- **レイヤー式タイムライン** — レイヤーごとに横一列のトラックが並びます。
  素材を選んで「＋ 動画」で置き、ドラッグで移動、左右の端をドラッグでトリム。
  **上下にドラッグすると別のレイヤーへ移せます**。レイヤー名の左のバーが、いま追加先になっているレイヤーです。
- **合成プレビュー** — 再生位置の1コマを**実際に合成した状態**で表示します。
  書き出しと同じフィルタを通すので見た目は最終結果と一致します。設定をいじると自動で描き直します。
- **書き出し結果** — 書き出した動画はそのまま再生できます（合成中の動画はブラウザでは再生できないので、
  タイムラインの確認はプレビュー、通し確認は書き出し後、という使い分けです）。
- **プロジェクトJSONをコピー** — 画面の状態は `render_project` に渡す形そのものです。
  UI で大枠を組んで JSON を AI に渡す、逆に AI が組んだものを UI で微調整する、という行き来ができます。

編集の実体は MCP と同じ `compose.js` です。
待ち受けは既定で `127.0.0.1` のみです（`SUKIMA_HOST` / `SUKIMA_PORT` で変更可）。

## MCPサーバーとして登録する

Claude Code の場合:

```bash
claude mcp add sukima -e SUKIMA_WORKSPACE=C:/path/to/videos -- node C:/path/to/Sukima/src/index.js
```

設定ファイル（`.mcp.json` など）に直接書く場合:

```json
{
  "mcpServers": {
    "sukima": {
      "command": "node",
      "args": ["C:/path/to/Sukima/src/index.js"],
      "env": { "SUKIMA_WORKSPACE": "C:/path/to/videos" }
    }
  }
}
```

登録したら、あとは普通に話しかけるだけです。

> sample.mp4 の真ん中に「はじめまして」を0〜3秒で出して、最初と最後に1秒ずつフェードをかけて edited.mp4 に書き出して

## ツール一覧

| ツール | 役割 |
| --- | --- |
| `list_media` | ワークスペース内の動画・音声を一覧する |
| `probe_media` | 長さ・解像度・fps・音声の有無を調べる |
| `preview_timeline` | 動画全体を等間隔に抜き出した簡易タイムラインを**画像で**返す |
| `preview_frame` | 指定した時刻のフレームを**画像で**返す |
| `list_fonts` | 使えるフォントを一覧する |
| `add_text` | テキストを焼き込む |
| `add_fade` | 頭と尻にフェードをかける（音声も追従） |
| `edit_video` | テキストとフェードを1パスでまとめて適用する（単一ソースならこれ） |
| `render_project` | **複数の動画とテキストをレイヤーに重ねて1本に合成する** |

テキストとフェードを両方かけたいときは、`add_text` → `add_fade` と2回エンコードするより
`edit_video` を1回呼ぶ方が速く、再エンコードによる劣化も1回で済みます。

## AIが結果を見る仕組み

画面はありませんが、AIは編集結果を**画像として直接見られます**。

- `preview_timeline` は動画を等間隔に切り出し、各コマに時刻を焼いた1枚のコンタクトシートを返します。
  どの時間に何が写っているかが一目で分かるので、テキストの表示区間やフェード秒数を決めるのに使えます。
- `preview_frame` は狙った時刻のフレームを返します。文字が見切れていないか、色が背景に埋もれていないかの確認用。
- `add_text` / `add_fade` / `edit_video` は書き出し後に**出力のタイムラインを自動で添付**します。
  AIはそれを見て「文字が右にはみ出している」「フェードが早すぎる」と気づき、自分で数値を直せます。
  不要なら `preview: false` を渡してください。

```
┌─────────┬─────────┬─────────┬─────────┐
│ 0:00.3  │ 0:00.8  │ 0:01.3  │ 0:01.8  │  ← フェードイン中は暗い
├─────────┼─────────┼─────────┼─────────┤
│ 0:02.3  │ 0:02.8  │ 0:03.3  │ 0:03.8  │  ← 末尾はフェードアウトで暗い
└─────────┴─────────┴─────────┴─────────┘
```

`save` を渡せば画像をワークスペースにも保存できるので、人間が確認することもできます。

## 複数ソースとレイヤー

`render_project` は「下から順に重なるレイヤー」に動画とテキストを置いて1本に合成します。
**動画を時間軸に並べればカット繋ぎ、小さい枠で上のレイヤーに置けばワイプ（PiP）**になります。

```jsonc
{
  "width": 1280, "height": 720, "fps": 30,
  "fadeIn": 0.5, "fadeOut": 0.5,
  "layers": [
    {
      "name": "ベース",
      "clips": [
        { "type": "video", "source": "a.mp4", "start": 0, "duration": 4 },
        { "type": "video", "source": "b.mp4", "start": 4, "in": 1, "duration": 4, "fadeIn": 0.5 }
      ]
    },
    {
      "name": "ワイプ",
      "clips": [
        { "type": "video", "source": "b.mp4", "start": 1, "duration": 3,
          "x": 940, "y": 60, "width": 320, "height": 180, "fit": "cover",
          "opacity": 0.9, "fadeIn": 0.3, "fadeOut": 0.3, "mute": true }
      ]
    },
    { "name": "テロップ", "clips": [{ "type": "text", "text": "タイトル", "start": 0.5, "end": 3.5 }] }
  ]
}
```

- `start` は**完成品の中での位置**、`in` は**素材のどこから使うか**。この2つを分けているので、
  同じ素材の別の場所を何度でも置けます（`-i` は素材ごとに1回にまとめられます）。
- `fit` は枠への収め方。`contain`（全体を収める・既定）/ `cover`（枠を埋めて切り取る）/ `stretch`（引き伸ばす）。
- クリップ単体の `fadeIn` / `fadeOut` は黒ではなく**透明に抜ける**ので、下のレイヤーが透けて見えます。
- 音声は各クリップをタイムライン位置に置いてから合成します。`volume` と `mute` で個別に調整できます。
- 全体の長さは、指定がなければ一番遅く終わるクリップに合わせます。

映像が1つも無いプロジェクト、素材の長さを超える指定、奇数の出力サイズはエラーで弾きます。

なお、**クリップ間のクロスフェード（ディゾルブ）は未対応**です。
上下のレイヤーに重ねて置き、片方の `fadeOut` ともう片方の `fadeIn` を重ねると近いことはできます。

### テキストの指定項目

```jsonc
{
  "text": "こんにちは",   // 改行・記号・日本語そのままでOK
  "start": 0, "end": 3,     // 表示区間（秒）。end 省略で動画の最後まで
  "fontSize": 48,
  "color": "white",          // white / #ffcc00 / red@0.8
  "font": "meiryo",          // 名前 or フォントファイルのパス。省略時は日本語対応フォントを自動選択
  "position": "bottom",      // center, top, bottom, left, right, top-left, top-right, bottom-left, bottom-right
  "x": 100, "y": "h/3",     // position より優先。FFmpeg の式も書ける
  "margin": 40,
  "borderWidth": 2, "borderColor": "black",
  "shadow": false,
  "box": true, "boxColor": "black", "boxOpacity": 0.5, "boxBorderWidth": 12,
  "fadeIn": 0.5, "fadeOut": 0.5  // このテキストだけをふわっと出し入れする
}
```

動画全体のフェードは `fadeIn` / `fadeOut` / `fadeColor` /`audioFade` で指定します。
音声トラックがあれば既定で音も一緒にフェードします。

### 出力設定

`crf`（0〜51、既定 20）と `preset`（既定 `medium`）で画質と速度を調整できます。
出力は H.264 + AAC / `yuv420p` / `+faststart` 固定です。

## 環境変数

| 変数 | 既定値 | 説明 |
| --- | --- | --- |
| `SUKIMA_WORKSPACE` | カレントディレクトリ | 読み書きを許可するディレクトリ |
| `SUKIMA_FFMPEG` | `ffmpeg` | ffmpeg のパス |
| `SUKIMA_FFPROBE` | `ffprobe` | ffprobe のパス |
| `SUKIMA_FONT_DIR` | - | フォント検索先を追加する |
| `SUKIMA_HOST` | `127.0.0.1` | Web UI の待ち受けアドレス |
| `SUKIMA_PORT` | `5173` | Web UI のポート |

## 安全のための制約

- 入出力は **ワークスペースの中だけ**。`../` で外に出ようとすると弾きます。
- 既存ファイルの上書きは `overwrite: true` を明示したときだけ。
- 入力と出力が同じファイルなら拒否します。
- テキスト本文はコマンドラインではなく一時ファイル経由で FFmpeg に渡すので、
  `:` `%` `'` `\` のような記号を含んでも壊れません。

## テスト

```bash
npm test
```

フィルタ組み立てのユニットテストに加えて、実際に FFmpeg を回す結合テストと
MCPサーバーを stdio で起動する疎通テストが走ります。

## 構成

```
src/
  index.js      MCPサーバー（ツール定義）
  server.js     Web UI のサーバー（同じ編集ロジックを HTTP に載せただけ）
  project.js    プロジェクト（複数ソース・レイヤー）の検証と正規化
  compose.js    レイヤー合成（filter_complex の組み立てと書き出し）
  edit.js       単一ソースの編集（入力検証 → FFmpeg 呼び出し）
  text.js       テキスト指定の正規化（単一ソースと合成で共用）
  preview.js    タイムライン／フレームの切り出し（AIに見せる画像）
  filters.js    フィルタグラフ組み立て（純粋関数）
  ffmpeg.js     ffmpeg / ffprobe の起動
  fonts.js      フォント探索
  workspace.js  パスの解決とワークスペース制限
public/         Web UI（依存ライブラリなしの素の HTML/CSS/JS）
```

MCP と Web UI は入口が違うだけで、編集の実体は共通です。どちらから操作しても同じ結果になります。

編集の経路は2つあります。単一ソース（`edit.js`）は元の解像度のまま1パスで焼き込むので速く、
複数ソース（`compose.js`）はキャンバスに再合成します。1つの動画にテキストを載せるだけなら前者が有利です。
