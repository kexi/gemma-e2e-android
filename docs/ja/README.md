# gemma-e2e-android

English: [../../README.md](../../README.md)

自然言語のプロンプトから、Android 端末または Chrome 上で E2E テストを実行します。
*「ユーザーがログインできることを確認」* のように書くと、ローカルの
[Gemma](https://ai.google.dev/gemma) モデルで動くエージェントがライブの UI ツリーを
読み、次にタップ・入力する対象を決めて実行し、ゴールを達成できたかを判定します。
すべて手元のマシンで動きます — LLM は LM Studio がローカルで提供するので、
スクリーンショットやアプリのデータがマシンの外へ出ることはありません。

テストケースはそれぞれ対象(target)を指定するため、1 つのシナリオで両
プラットフォームをカバーでき、プロンプトはどちらでも同じままです。

## 仕組み

```text
              ┌── adb uiautomator dump ──┐
scenario ─▶   │                          ├─▶ UI tree (text)
prompt        └── CDP DOM walk ──────────┘         │
                     ▲                      Gemma 4 (LM Studio)
                     │                             │
              tap / type / scroll ◀── structured Action
                     │
                     ▼
     Firestore history + screenshots + video ─▶ dashboard (live via SSE)
```

両プラットフォームが同じ `UiNode` ツリーを生成するため、モデルが読むシリアライザ、
モデルが答えるアクションの語彙、その背後のプロンプトはいずれも 2 本ではなく実装
1 本です。

## 合否をプログラムで確認する

通常、ケースはモデルが合格と報告すれば合格になります。ただしモデルは間違えることが
あります。そこで `expect:` に、最後の画面に表示されているべき内容を書けます。

```yaml
cases:
  - id: add-to-cart
    prompt: Add the "Yirgacheffe" bean to the cart and open the cart.
    expect:
      - id: cartTotal
        text: $18.00
      - pattern: ^Qty \d+
      - text: Your cart is empty
        absent: true
```

| キー | 意味 |
| --- | --- |
| `text` | 要素のテキストか説明(content description)に含まれる文字列。大文字と小文字を区別します |
| `pattern` | 同じ 2 つの文字列に対する JavaScript の正規表現 |
| `id` | 要素のリソース ID(Android。パッケージ部分は省略可)または DOM の id。完全一致 |
| `absent: true` | 一致する要素が画面に無いこと |

1 つの項目に書いた条件は、同じ要素がすべて満たす必要があります。項目もすべて満たす
必要があります。確認は、モデルが判定を出したときの画面に対して行います。

| モデル | チェック | ケース |
| --- | --- | --- |
| passed | すべて満たす | passed |
| passed | 1 つでも満たさない | **failed**(足りない内容を理由に表示) |
| failed | 結果によらず | failed |

チェックの内容はモデルに伝えません。要素を 1 つずつ見るため、ラベルと値が別の要素なら
項目を分けてください。画面に見えている内容だけが対象で、スクロールで隠れた部分は
含みません。`absent` は空白の画面でも満たされるので、表示されているべき内容と組み合わせて
ください。ステップ数の上限に達したときなど、判定が出ずに終わったケースは確認しません。

各チェックの結果は、実行ページと `gemma-e2e run get` に表示されます。シナリオエディタでは、
各ケースの **最終画面のチェック** で編集できます。

## ペルソナレビュー

ペルソナレビューは、各ステップのスクリーンショットを指定した人物の立場で見直し、
それぞれが困りそうな箇所を報告します。ペルソナは障害に限りません。漢字をまだ
読めない小さな子ども、アプリに慣れていない高齢の利用者、日本語を母語としない人も、
色覚の特性と同じように指定できます。

シナリオエディタの **ペルソナレビュー**(英語 UI では **Persona review**)でペルソナを
選びます。プリセットは、赤・緑または青・黄の色の見分けにくさ、老眼(近くの文字の
読みやすさ)、ロービジョン、漢字をまだ多く読めない低学年の子どもです。説明を編集
したり、独自のペルソナを追加したりもできます。各ケースは、独自のペルソナを選ばない
限りシナリオの選択を引き継ぎます。何も選ばなければレビューは無効です。既存の
シナリオは既定でレビュー無効のままです。

YAML のシナリオでは、`personaReview:` の下にペルソナを明示的に記述します:

```yaml
title: Login with persona review
target:
  platform: web
  url: http://localhost:5174
personaReview:
  personas:
    - id: presbyopia
      label: 老眼・近くの文字の読みづらさ
      description: 小さい文字や細い線、低コントラストによる読みにくさを確認する。
    - id: kanji-reading
      label: 漢字が読みにくい（低学年の子ども）
      description: ふりがなの無い漢字や難しい言い回しで理解できない箇所がないか確認する。
cases:
  - id: login
    prompt: Check that the user can log in.
  - id: functional-only
    prompt: Check that an incorrect password is rejected.
    personaReview:
      personas: []
```

この機能は当初「視覚的アクセシビリティレビュー」と呼ばれ、キーは `accessibility:`
でした。そのキーを使ったままのファイルも `personaReview:` と同じ意味でそのまま
読み込めます。同じ場所に両方のキーを書くとエラーです。ダッシュボードから保存すると、
ファイルは `personaReview:` だけで書き直されます。

Android でも Android 用の `target` で同じ設定を使います。ケースで選ぶモデルは画像
入力に対応している必要があります。各ステップでは、最初の画面とエージェントが終了
する画面も含め、**操作前**の PNG を別途取得します。Gemma は操作のあとで保存済みの
その画像をレビューするため、現在の UI ツリーから選ぶ操作が画像推論で遅れることは
ありません。選んだペルソナは 1 人ずつ別のリクエストで順番にレビューし、出力が不正な
場合は 1 回だけ再試行します。何を問題とするかはペルソナの説明で決まります。色だけに
よる区別、コントラスト、文字の大きさ、情報の詰め込みに加え、難しい漢字や言い回し
(`language`)、手順や意味の分かりにくさ(`comprehension`)も指摘の対象です。
run のタイムラインには、問題の可能性ごとに場所・理由・改善案が、レビューした画像への
リンクとともに表示されます。既存のステップのサムネイルは操作後の画像のままです。
ペルソナ定義とモデルはレビューと一緒に保存される(ステップの `personaReview`。
改名前に `accessibilityReview` として保存された run もそのまま表示されます)ので、
あとでシナリオを変更しても過去の結果の意味は変わりません。

レビューはステップごとに、ペルソナ 1 人につき画像モデルへのリクエストを 1 回追加し、
それぞれ再試行も含めて 1 つの期限で打ち切られます。既定は 120 秒で、
`PERSONA_REVIEW_TIMEOUT_MS` で変更できます(新しい名前が未設定なら、旧名の
`ACCESSIBILITY_REVIEW_TIMEOUT_MS` も読みます)。モデルがツールを呼ばずに fenced JSON
ブロックとして書いたレポートも、同じ検証を経て受け付けます。各レビューは
`case.persona_reviewed`、失敗時は `case.persona_review_failed` としてログに出ます。
失敗はレビューエラーとして記録され、機能面の E2E 判定は変わりません。レビュー対象は
サンプリングした表示中の画面だけで、すべてのアニメーションや一時的な状態を網羅する
ものではありません。指摘は画像に写っている範囲を根拠にした定性的な提案であり、誰かの
見え方や理解の再現でも WCAG 準拠の判定結果でもありません。指摘が無いことは、その
ペルソナにとって問題が無いことの証明になりません。正確なコントラスト比、物理的な
文字サイズ、年齢や読字能力は測定しません。スクリーンリーダーの挙動、読み上げ順序
などの視覚以外の挙動はこの機能の対象外です。

既知の正解に対してレビューを確かめられるよう、ブラウザ版サンプルアプリは
`http://localhost:5174/?lab=a11y` で、問題をわざと仕込んだ画面(色だけで示す状態、
小さく薄い文字、密集したアイコン)を 2 つの問題の無い画面の間に挟んで提供します。
`scenarios/a11y-lab.web.yaml` はそれらを 1 ケース 1 ペルソナでレビューします
(`a11y-lab-all.web.yaml` は視覚の 4 つのプリセットを一度に使います)。これらの
タグは `web` ではなく `a11y` と `lab` なので、`web` タグで選ぶ run は速いままです。
他のシナリオが対象とするショップの画面は変わりません。

Android のサンプルアプリも同じ画面を持っています。アプリにはフラグを載せる URL が
無いため、サインイン画面の "Store information" リンクから開き、
`scenarios/a11y-lab.yaml` / `a11y-lab-all.yaml` のプロンプトはそこから始まります。
Android のログイン・ショップのシナリオが見る画面への変更は、このリンク 1 つだけです。

## リポジトリ構成

| パス | 内容 |
| --- | --- |
| `packages/core` | 共有 Zod スキーマ(UI ツリー・アクション・run)と YAML シナリオローダー |
| `packages/adb` | adb ラッパー: UI ダンプの解析と入力コマンド |
| `packages/cdp` | Chrome DevTools Protocol クライアント: ページの読み取り・入力・screencast |
| `packages/agent` | Genkit ベースの判断ループと、各プラットフォームをそれに適合させるドライバ |
| `packages/store` | Firestore の run / ステップ履歴(`firebase-admin` 経由のローカルエミュレータ) |
| `apps/web` | ダッシュボード: Hono API + SSE、Vite / React / MUI のフロントエンド |
| `apps/cli` | ダッシュボード API 用のコマンドラインクライアント `gemma-e2e` |
| `apps/example-shared` | "Kexi Coffee Shop" のドメインデータ(2 つのフィクスチャアプリの食い違いを防ぐ) |
| `apps/example-android` | ショップの Expo ビルド。adb で駆動 |
| `apps/example-web` | ショップのブラウザビルド。CDP で駆動 |
| `scenarios/` | テストシナリオ(`*.yaml`) — 自然言語のゴール。それぞれ Android か Web の target を指定 |
| `e2e/scenarios/` | CLI のテストシナリオ(`*.yaml`) — `gemma-e2e` バイナリ自体を駆動する [pitty](https://github.com/kexi/pitty) のケース |

2 つのシナリオディレクトリは名前が似ていますが無関係です。`scenarios/` は
*プロダクトへの入力*で、Gemma がエミュレータやブラウザに対して実行するプロンプト
です。`e2e/scenarios/` は *CLI のテストコード*で、`gemma-e2e` が何を出力し、どの
終了コードを返すかを検証する PTY セッションです。

## クイックスタート

クローンしてすぐ試したい場合は [QUICK-SETUP.md](QUICK-SETUP.md) を見てください。
`git clone` からシナリオの実行まで、数個のコマンドで進められます。

```sh
direnv allow             # devshell: すべての CLI ツール・Android SDK・エミュレータ
just install-deps        # JavaScript の依存
just launch-all          # 以下すべてを 1 つのターミナルで起動。既に動いているものは飛ばす
```

`launch-all` は初回セットアップが済んでいることを前提とします: LM Studio を
インストールしてモデルをダウンロード済み(`just get-model`)で、AVD を作成済み
(`just create-avd`)であること。Ctrl-C 1 回で自分が起動したものを止めます。
1 つずつ起動する場合は次のとおりです:

```sh
just launch-llm          # LM Studio のローカル API を起動(アプリは手動インストールが必要)
just launch-model        # LLM_MODEL が指定する名前でモデルを読み込む
just launch-web          # ダッシュボード → http://localhost:5173

# Android (scenarios/login.yaml, shop.yaml)
just launch-emu          # エミュレータを起動
just launch-android      # サンプルアプリをビルドしてインストール

# Web (scenarios/login.web.yaml, shop.web.yaml)
just launch-example-web  # ブラウザ版のショップ → http://localhost:5174
just launch-chrome       # ドライバが接続する DevTools ポートを開いた Chrome
```

`just --list` ですべてのタスクを表示し、`just check-all` で CI と同じゲートを実行
します。Nix / direnv や LM Studio のセットアップを含む完全な手順:
[SETUP.md](SETUP.md)。

## CLI

`gemma-e2e` はダッシュボードと同じ API を駆動するので、シナリオと run をターミナルや
CI ジョブから管理できます。ダッシュボードが起動している必要があります
(`just launch-web`)。

```sh
just build-cli        # このマシン向けに ./apps/cli/dist/gemma-e2e をコンパイル
just build-cli-dist   # macOS・Linux・Windows 向けにクロスコンパイル
```

```sh
gemma-e2e scenario list                  # サーバが把握しているすべてのシナリオ
gemma-e2e scenario get login             # 1 つのシナリオとそのケース
gemma-e2e scenario validate scenarios/*.yaml  # ファイルを検証（サーバー不要）
gemma-e2e scenario apply scenarios/*.yaml  # YAML から作成または更新
gemma-e2e scenario delete login

gemma-e2e run start login --watch        # シナリオを実行して追跡し、その判定で終了
gemma-e2e run start login shop --watch   # 複数のシナリオを順に実行
gemma-e2e run start --tag web --watch    # このタグの付いたシナリオをすべて実行
gemma-e2e run start --prompt "buy a coffee" --title Coffee
gemma-e2e run list                       # 直近の run
gemma-e2e run get <runId>                # 1 つの run とそのケース・ステップ
gemma-e2e run watch <runId>              # 実行中の run を追跡
gemma-e2e run cancel <runId>             # 待機中・実行中の run を止める

gemma-e2e models                         # LLM エンドポイントが提供するモデル
gemma-e2e device                         # エミュレータの状態
```

サーバは `--server`、次に `GEMMA_E2E_SERVER`、最後に `http://127.0.0.1:5175` の順で
決まります。`--json` は API の応答をそのまま出力し(`run watch` は 1 行に 1 つの JSON
ドキュメントを出します)、`NO_COLOR`・`--no-color`・TTY でない stdout のいずれかで
色付けが無効になります。

終了ステータスにより、CLI をそのまま CI のゲートとして使えます:

| コード | 意味 |
| --- | --- |
| 0 | コマンドが成功した、または run が passed |
| 1 | run が failed |
| 2 | コマンドを実行できなかった(使い方の誤り・サーバに到達できない・run がエラー終了) |

```sh
gemma-e2e run start checkout --watch || exit $?
```

複数の run を追跡したときは、最も悪い結果が終了ステータスになります。判定の出なかった
run が 1 つでもあれば 2、なければ failed が 1 つでもあれば 1 です。`--tag` を 2 回指定
すると、両方のタグが付いたシナリオを選びます。一致するシナリオがないときと、読み込めない
シナリオファイルがあるときは、何も実行しません。そのファイルが対象だった可能性があるためです。

`--junit=FILE` を付けると、結果を JUnit XML でも書き出します。多くの CI でテスト
レポートとして表示できます。run ごとに 1 つのスイートになります。

```sh
gemma-e2e run start checkout --watch --junit=report.xml
```

クロスコンパイルの対象は macOS(arm64 / x64)、Linux(x64 / arm64)、Windows(x64)
です。Alpine などの musl ターゲットはまだビルドしていません。

### CLI の E2E テスト

[pitty](https://github.com/kexi/pitty) はコンパイル済みバイナリを実際の PTY 上で
動かし、出力・終了コード・引数処理を検証します。devshell に含まれているので、別途
インストールする必要はありません。

```sh
just test-cli         # バイナリをコンパイルしてから e2e/scenarios/ を実行
just test-cli-server  # `just launch-web` の起動が必要
just test-cli-models  # `just launch-web` の起動 *と* LM Studio の提供が必要
```

`e2e/scenarios/` はサーバを必要としません。`--help` / `--version`、使い方の誤りと
その終了コード、`--` によるオプションの終端、色付けの抑止、ローカルでのシナリオ
ファイル検証、ダッシュボードに到達できないときの案内を扱います。
`e2e/scenarios/server/` は `:5175` で稼働中のダッシュボードを前提とするので分けて
あり、`just test-cli` はその中に降りません。

そのディレクトリの中でも `models.yaml` はさらに分離され、`just test-cli-models`
だけが実行します。`models` はダッシュボードの先まで届く唯一の読み取り専用コマンド
だからです: `/api/models` は LM Studio をプロキシしており、LM Studio が落ちていると
サーバは 503 を返し、CLI は終了コード 2 で終わります。`just test-cli-server` は
`read-only.yaml` を明示的に指定するので、`just launch-web` だけが動いている状態でも
green のままです。

`just check-all` は意図的にこれらを含めていません — pitty はまずバイナリをコンパイル
する必要があり、他のゲートよりはるかに遅いためです。`apps/cli` を触るときは
`just check-all` と合わせて `just test-cli` を実行してください。

## ドキュメント

- [SETUP.md](SETUP.md) — 開発環境のオンボーディング
- [ARCHITECTURE.md](ARCHITECTURE.md) — 概観とデータフロー
- [knowledge/](knowledge/index.md) — すべての技術的判断を 1 ファイル 1 件で記録(OKF v0.2)

## ライセンス

[MIT](../../LICENSE)
