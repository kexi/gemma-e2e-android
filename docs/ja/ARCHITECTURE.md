# アーキテクチャ

このプロジェクトの構成 — 何をモデル化し、どんなループを回し、各判断がどこに
書かれているか。

各判断(何を選んだか・なぜか・何を採らなかったか)は
[Open Knowledge Format](https://github.com/GoogleCloudPlatform/knowledge-catalog/tree/main/okf)
v0.2 に従い、[knowledge/](knowledge/index.md) 以下に 1 ファイル 1 件で置いています。
このページは概観と図だけを持ち、理由は再掲しません(二重管理を作らないため)。

English: [../ARCHITECTURE.md](../ARCHITECTURE.md)

## ドメイン: シナリオはテストケースの束

**テストケース**は 1 つの判定を得る自然言語のゴール、**シナリオ**は対象
(target)と、多くの場合モデルを共有するケースの束です。

```text
   Scenario (scenarios/login.yaml)
   ├─ id, title, target?, model?
   └─ cases: TestCase[]            (1 つ以上・宣言順に実行)
      ├─ TestCase { id (slug), title?, prompt, model?, target?, expect?, maxSteps=20 }
      └─ TestCase { … }

   Target = { platform: "android", package, activity? }
          | { platform: "web", url, viewport? }

   シナリオ 1 回の実行:

   Run  { id, scenarioId, title, status, verdictReason, startedAt, finishedAt }
   └─ CaseRun { caseId, order, title, prompt, model, status, verdictReason,
      │          videoPath, checks?, … }
      └─ Step { index, action, uiText, screenshotPath, note, createdAt }
```

判定の単位がケースである理由、逐次実行する理由、
`case.model ?? scenario.model ?? LLM_MODEL` の解決順序:
[knowledge/scenarios-bundle-cases.md](knowledge/scenarios-bundle-cases.md)。

## E2E ループ

各ケースが、知覚 → 判断 → 操作 → 判定のループを、ゴール達成かステップ上限まで
繰り返します。

```text
                  ┌──────────────────────────────────────────┐
                  │                                          │
   ┌──────────────▼───────────────┐                          │
   │ Android 実機/エミュ | Chrome │                          │
   └──────────────┬───────────────┘                          │
                  │ uiautomator dump | CDP の DOM 走査       │
                  ▼                                          │
   ┌──────────────────────────────┐                          │
   │ UiNode ツリー → テキスト     │                          │
   │ (どちらでも同じ変換)         │                          │
   └──────────────┬───────────────┘                          │
                  │ prompt: ゴール + UI ツリー + 履歴        │
                  ▼                                          │
   ┌──────────────────────────────┐                          │
   │ Gemma 4(LM Studio 経由)     │                          │
   │ Genkit + Zod 構造化出力      │                          │
   └──────────────┬───────────────┘                          │
                  │ {action: tap|type|swipe|back|assert, …}  │
                  ▼                                          │
   ┌──────────────────────────────┐   adb input | CDP input  │
   │ 操作実行(Driver 経由)        │──────────────────────────┘
   └──────────────┬───────────────┘
                  │ ステップログ + スクショパス + 判定
                  ▼
   ┌──────────────────────────────┐      ┌────────────────────┐
   │ Firestore 実行履歴           │◄─────┤ Hono サーバ + SSE  │
   │ runs/{id}/cases/{id}/steps   │      └─────────┬──────────┘
   └──────────────────────────────┘                │
                                         ┌─────────▼──────────┐
                                         │ Web ダッシュボード │
                                         │ Vite + React + MUI │
                                         └────────────────────┘

   ライブビュー(別経路・同じサーバ):

   ┌──────────────────┐  gRPC streamScreenshot  ┌────────────────────┐
   │ Emulator -grpc   │────────────────────────►│ Hono フレーム中継  │
   └──────────────────┘        (PNG frames)     └─────────┬──────────┘
                                                          │ WebSocket
                                                ┌─────────▼──────────┐
                                                │ ワークベンチ本体   │
                                                └────────────────────┘
```

## リポジトリ構成

```text
apps/example-shared    Kexi Coffee Shop のドメインデータ(両フィクスチャで共有)
apps/example-android   Expo ビルド。adb で駆動
apps/example-web       ブラウザビルド。CDP で駆動
apps/web               Vite + React ダッシュボード
packages/*             エージェント本体・adb / cdp クライアント・LLM クライアント(ビルドレス TS)
```

## 2 つのプラットフォームと 3 つの Adapter

ループが知っているのは「操作する」「観測する」「記録する」の 3 つだけで、各
プラットフォームがそれぞれの片側を提供します。ループ内はこれ以外に分岐しません。

| 概念 | Android | Web |
| --- | --- | --- |
| `Driver`(操作) | `AdbClient` を包む `AndroidDriver` | `CdpClient` を包む `WebDriver` |
| `UiNode`(観測) | `parseUiDump`(uiautomator XML) | DOM walker(`Runtime.evaluate`) |
| `Recorder`(記録) | `ScrcpyRecorder` | `CdpRecorder`(screencast → ffmpeg) |

ページがデバイスと同じ `UiNode` ツリーとして届くため、シリアライザ・ref の
採番・`Action` の語彙・システムプロンプトはいずれも実装 1 本です。詳細は
[knowledge/cdp-web-driver.md](knowledge/cdp-web-driver.md)。

## 各判断

[knowledge/](knowledge/index.md) 以下に 1 ファイル 1 件。

### ドメイン

| 判断 | ファイル |
| --- | --- |
| ドメイン: シナリオはテストケースの束 | [scenarios-bundle-cases.md](knowledge/scenarios-bundle-cases.md) |
| シナリオ: ファイル管理 + ad-hoc 実行 | [scenarios-files-and-ad-hoc.md](knowledge/scenarios-files-and-ad-hoc.md) |

### エージェントループ

| 判断 | ファイル |
| --- | --- |
| UI 取得: `adb shell uiautomator dump` | [ui-capture-uiautomator-dump.md](knowledge/ui-capture-uiautomator-dump.md) |
| Web ドライバ: CDP を直接叩く(Puppeteer 不使用) | [cdp-web-driver.md](knowledge/cdp-web-driver.md) |
| モデル入力: UI ツリーのテキストのみ | [model-input-ui-tree-text.md](knowledge/model-input-ui-tree-text.md) |
| LM Studio + Gemma 4 / Genkit + Zod | [lm-studio-genkit-zod.md](knowledge/lm-studio-genkit-zod.md) |

### 永続化

| 判断 | ファイル |
| --- | --- |
| 実行履歴: Firestore + ファイル | [run-history-firestore.md](knowledge/run-history-firestore.md) |
| 汎用 Zod コンバータ: 双方向で検証する | [zod-firestore-converter.md](knowledge/zod-firestore-converter.md) |

### ダッシュボード

| 判断 | ファイル |
| --- | --- |
| Web ダッシュボード: Vite + React + Hono + MUI | [web-dashboard-stack.md](knowledge/web-dashboard-stack.md) |
| SSE は維持し、Firestore リスナーは将来の選択肢 | [sse-over-firestore-listeners.md](knowledge/sse-over-firestore-listeners.md) |
| デバイスのライブビュー: gRPC `streamScreenshot` の中継 | [live-device-view.md](knowledge/live-device-view.md) |
| ケース単位の画面録画: `scrcpy --no-playback --record` | [per-case-screen-recording.md](knowledge/per-case-screen-recording.md) |
| Web の録画: `Page.startScreencast` を ffmpeg で mux | [cdp-screencast-recording.md](knowledge/cdp-screencast-recording.md) |
| 対象ブラウザ: 最新 Chrome / Baseline Newly available / ポリフィルなし | [latest-chrome-baseline-newly.md](knowledge/latest-chrome-baseline-newly.md) |

### プラットフォームとツール

| 判断 | ファイル |
| --- | --- |
| Expo prebuild(CNG) | [expo-prebuild-cng.md](knowledge/expo-prebuild-cng.md) |
| Bun への全面統一 | [bun-everywhere.md](knowledge/bun-everywhere.md) |
| TypeScript strict・ビルドレス | [typescript-strict-buildless.md](knowledge/typescript-strict-buildless.md) |
| oxlint / oxfmt | [oxlint-oxfmt.md](knowledge/oxlint-oxfmt.md) |
| 構造化ログ: stderr への NDJSON を Zod で検証 | [structured-logs-ndjson.md](knowledge/structured-logs-ndjson.md) |
| 供給網対策: 公開後 1 日ルールを 3 層で揃える | [supply-chain-release-age.md](knowledge/supply-chain-release-age.md) |
| ツールとプロセス | [tooling-and-process.md](knowledge/tooling-and-process.md) |
