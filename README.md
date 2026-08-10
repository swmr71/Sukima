# Sukima

AI（Claude等）での操作を前提とした簡易編集ソフトだよ

MCPサーバーとして動き、AIが自然言語の指示から FFmpeg を叩いて動画を編集します。
機能は **テキストの焼き込み** と **フェードイン/アウト** の2つに絞っています。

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
| `list_fonts` | 使えるフォントを一覧する |
| `add_text` | テキストを焼き込む |
| `add_fade` | 頭と尻にフェードをかける（音声も追従） |
| `edit_video` | テキストとフェードを1パスでまとめて適用する（推奨） |

テキストとフェードを両方かけたいときは、`add_text` → `add_fade` と2回エンコードするより
`edit_video` を1回呼ぶ方が速く、再エンコードによる劣化も1回で済みます。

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
  edit.js       編集の実行（入力検証 → FFmpeg 呼び出し）
  filters.js    フィルタグラフ組み立て（純粋関数）
  ffmpeg.js     ffmpeg / ffprobe の起動
  fonts.js      フォント探索
  workspace.js  パスの解決とワークスペース制限
```

## ライセンス

MIT
