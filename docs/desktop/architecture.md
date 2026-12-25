# MIX-agent Desktop — Architecture

> Desktop 版の**現行仕様**をまとめた文書です。
> Docker 版の全体構成は [`../architecture.md`](../architecture.md) を参照してください。

## 目的

Docker 版（`apps/server` + `apps/web`）の中核機能（Provider Adapter / Run Engine / Tool Registry / Run イベントの `kind` 契約 / Capability 3 状態 / Checkpoint / Stagnation / Verification / Tiered Summary / Budget Extension / 暗号化 Secret）を **Tauri 2 + Rust + React 19** のネイティブアプリへ再実装する。Docker 版との **コード共有ゼロ**、仕様書のみで契約を結ぶ。

## ディレクトリ

```
MIX-agent/
├── apps/
│   ├── desktop/                # Desktop 版（Cargo + pnpm workspace）
│   │   ├── app/         Tauri 2 shell + #[tauri::command] surface
│   │   ├── core/        Run Engine / state / events / context
│   │   ├── providers/   OpenAI / Anthropic / Gemini / OpenAI-Compatible / Ollama / LM Studio
│   │   ├── tools/       Tool Registry + executor
│   │   ├── browser/     Browser tool contract (backend-neutral)
│   │   ├── mcp/         MCP client host
│   │   ├── storage/     SQLite + Secret store
│   │   ├── scripts/     UI / release helper scripts
│   │   └── ui/          React 19 + Vite + Tailwind (Desktop独自UI)
│   ├── server/                 # Docker 版バックエンド (FastAPI + Python)
│   └── web/                    # Docker 版フロントエンド (React 19 + Vite)
├── docs/                       # ドキュメント (desktop/ 含む)
├── scripts/                    # パリティチェック、アイコン生成など
└── compose.yaml                # Docker Compose 設定
```

### Run Engine / Terminal のモジュール分割

`core/src/runs/engine.rs` は型定義と起動・駆動・スケジューラだけを持ち、実装は
`core/src/runs/engine/` 配下へ分割されています。

| ファイル | 担当 |
| :--- | :--- |
| `engine/event_bus.rs` | イベントのバッファリング、シーケンス、DB 永続化 |
| `engine/query.rs` | Run 一覧・状態、履歴、スナップショット、steering |
| `engine/execute.rs` | 1 Run のメインループ |
| `engine/execute_turn.rs` / `execute_tools.rs` | Provider ターン、Tool 実行と承認 |
| `engine/execute_budget.rs` / `finish.rs` | 予算延長、終了処理 |
| `engine/helpers.rs` | 履歴変換、要約、並列可否などの純粋関数 |

`tools/src/terminal.rs` も `terminal/{shell,session,parsing,sandbox,tests}.rs` に
分割し、公開 API（`TerminalTool` と `truncate_to_char_boundary`）は変えていません。

## 信頼境界

```
┌──────────────────────────────────────────────────────────────┐
│ Tauri App (tokio runtime 上の一つのバイナリ)                 │
│                                                              │
│  WebView ─ invoke('cmd') ─► #[tauri::command]   ◄── emit()   │
│  (WKWebView / WebView2 / WebKitGTK)                          │
│                                                              │
│  mixd-core (Run Engine, events, context)                     │
│  mixd-providers (Provider adapters)                          │
│  mixd-tools (Tool Registry, executor)                        │
│  mixd-browser (Browser tool contract)                         │
│  mixd-mcp (rmcp host, OAuth PKCE)                            │
│  mixd-storage (sqlx+SQLite WAL, keyring-rs)                  │
│                                                              │
│  └─ ネイティブ子 WebView（WKWebView / WebView2 / WebKitGTK）  │
└──────────────────────────────────────────────────────────────┘
```

DB は同一プロセスの tokio runtime 上で in-proc に開かれます（Docker 版の
PostgreSQL コンテナに相当する分離はありません）。ブラウザは Tauri ウィンドウ内の
ネイティブ子 WebView なので、Chromium のような別プロセスは起動しません。

WebView からは `fs` / `shell` / `http` プラグインの権限を `app/capabilities/default.toml`
で一切付与していません（明示的な deny ではなく不許可）。すべての操作が
`#[tauri::command]` 経由となり、Rust が信頼の単一源泉です。

## Docker 版との整合点

| Docker 版 | Desktop 版 | 共有方針 |
| --- | --- | --- |
| `routes.py` の URL 契約 | `#[tauri::command]` 引数・戻り JSON | 形の対応関係を維持（対応表は [`api-mapping.md`](api-mapping.md)） |
| Run イベントの `kind` 値一覧 | `mixd_core::runs::engine::RunEvent` | 共通分は同じ `kind` 名。差分は下述 |
| Capability 3 状態 | `mixd_core::routing::CapabilityState` | 仕様踏襲 |
| Checkpoint / Stagnation / Verification | `core::runs::{checkpoint_store,stagnation,verification}` | 仕様踏襲 |
| Tiered Summary | `core::context` | 仕様踏襲 |
| 暗号化 Secret (AES-GCM + AAD) | `storage::secrets` | 仕様踏襲 |
| pg_trgm / JSONB Index | SQLite `json_extract` + FTS5（メッセージ・Knowledge・Memory） | 再実装 |
| マルチユーザー / 管理者作成 | 単一ユーザー前提 | 削除 |
| Docker container 群 | tokio runtime 上の in-proc タスク | 置換 |

### Run イベントの `kind` 差分

`app/src/run_events.rs` は Docker 版が SSE で流すのと同じ JSON 形状を、
Tauri の `run_event` というイベント名で emit します。トークン差分（`text` /
`reasoning`）は 50ms または 64 件でまとめて `run_event_batch` として送り、
マイルストーン（`status` / `tool_*` など）は遅延なく単独で送ります。UI は
両方を同じ `applyRunEvent` に流します。
ただし `kind` の一覧は **完全一致ではありません**。

共通（両エディションが使う）: `text` / `reasoning` / `message` / `status` / `error` /
`model_started` / `model_selected` / `tool_started` / `tool_result` /
`context_summary` / `checkpoint_saved` / `budget_extension_requested` /
`budget_extension_resolved` / `stagnation_detected` / `verification_required`

Desktop のみ: `tool_denied` / `tool_approval_requested` / `tool_approval_resolved` /
`destructive_tool_called` / `verification_failed` / `todo_list` / `awaiting_approval`

Docker のみ: `model_rerouted` / `plan` / `approval` / `browser_frame` / `phase_advanced`

UI 側の解釈は `ui/src/lib/runEvents.ts` の `applyRunEvent()` が持ちます。
`default` 分岐で未知の `kind` は黙って無視されるので、Desktop 側で
`kind` を増やすときは同じ switch にケースを追加してください。

## Local runtime management

`app/src/local_runtime.rs` が Ollama / LM Studio などの外部ランタイムの
ライフサイクルを所有します。検出（`mixd_providers::discovery`）は「何が
存在するか」だけを返し、状態・プロセス・ログ・ジョブはマネージャが保持します。

- **所有権**: アプリが起動した子プロセスだけを停止対象にします。外部起動の
  ランタイムは `managed = false` とし、停止ボタンを出しません。ポート番号から
  PID を推測して kill することはありません。起動・停止・再起動は slug ごとの
  ロックで直列化し、二重起動や「停止したのに子プロセスが残る」競合を防ぎます。
- **起動**: `launch_spec()` が返す絶対パス + 引数配列で `tokio::process`
  から起動します。シェルは経由しません。Ollama は `ollama serve`、LM Studio は
  `lms server start --port …` です。ポートと `OLLAMA_HOST` はプロバイダーの
  `baseUrl` に合わせて書き換えるため、カスタムポートでも二重起動しません。
- **状態**: `unknown / not_installed / stopped / starting / online / degraded /
  stopping / error / unsupported`。10 秒間隔のヘルスチェックで 2 回連続失敗
  すると `online → degraded` になり、停止中でもインストール済みのランタイムは
  30 秒ごとに再検出します。
- **モデル操作**: Ollama は `/api/pull`・`/api/delete`・`/api/generate`
  (`keep_alive`)、LM Studio は `lms get/load/unload`。進捗は `job_id` +
  `local_job_event` で流します。ログはスナップショットに同梱せず、
  `local_runtime_logs` をパネル表示中だけ取得します。
- **チャット**: Ollama は `providers/src/ollama.rs` のネイティブ `/api/chat`
  を使い、`options.num_ctx` と `keep_alive` を渡します。`num_ctx` はモデルの
  公称最大値ではなく `local_context_window`（既定 8K）で上限を切ります。
  thinking 非対応モデルでは `think` を落として 1 回だけ再試行します。
  LM Studio は OpenAI 互換のままです。
- **設定**: `local_scan_on_start` / `local_auto_start`（既定オフ）/
  `local_stop_on_exit` / `local_keep_alive` / `local_context_window`。
  プロバイダー単位の `data.local.autoStart` が優先されます。
- **ローカルの二段階判定**: `is_local_base_url` は API キー免除・Auto の
  コスト判定用で、ループバックに加えて LAN / mDNS / Tailscale も含みます。
  一方、起動・停止・自動起動・`num_ctx` 上限は
  `is_loopback_base_url`（`127.0.0.1` / `localhost` / `::1` のみ）で判定します。
  LAN 上の Ollama はローカルではあるが、このアプリが所有するプロセスでは
  ありません。両者を混ぜると LAN の GPU サーバためにローカルで二重起動し、
  8K 上限を適用してしまいます。
- **空ライブラリ**: ランタイムの指紋が一致したサーバは、モデルが 0 件でも
  `online` として扱います。`online` は「モデルがある」ではなく「このアプリが
  話せるランタイムである」の意味です。そうしないと、まっさらな Ollama を
  起動 → 最初のモデルを pull する導線が成立しません。

## Auto model routing（Desktop）

Auto は `models.data.auto` が真のモデルだけを候補にし、ターンごとに 1 件を
選びます。選択はローカル・決定論的で、プロバイダへ問い合わせません。

- **足切り**: 既知の非チャットモデル、Context Window、Vision、Tool Calling。
  `contextWindow` が `0`（discovery が不明）のモデルは、要求が 32,768
  トークンを超えるターンでは除外します（不明を無制限として扱わない）。
- **スコア**: profile 別フィードバック（半減期 60 日 + UCB 探索）、静的な品質
  事前分布、実測 TTFT / tokens/s（成功ターンの EWMA を候補中央値と比較）、
  コスト、会話の連続性、ローカル優先、信頼性ペナルティ。
- **信頼性**: `rate_limit` / `provider_5xx` / `timeout` / `transport` は
  モデル単位でクールダウン。`auth` はプロバイダ単位で 30 分。
  `context_overflow` はそのリクエストだけの除外で、モデル評価を下げません。
- **優先度**: 設定 `auto_priority`（`balanced` 既定 / `speed` / `quality` /
  `cost`）。速度は実測値が貯まってから効き、未測定モデルは加点も減点も
  しません。
- **決定性**: 完全同点は `request_key` と候補 index の FNV-1a で決めます。
  標準ライブラリの `DefaultHasher` はバージョン間で安定しないため使いません。
- **計測**: `auto_model_stats` に成功回数・失敗回数・EWMA を保存します。
  Run 終了後にターン単位で書き、`profile` 別と `'*'` 集計の両方を持ちます。
  失敗ターンの速度は学習しません。
- **学習**: `message_feedback` は profile 別に読み、180 日・半減期 60 日で
  重み付けします。失敗は `auto_reliability_events` に正規化した分類
  （`ProviderErrorKind::as_str()`）で記録します。
- **フォールバック**: Run 開始前に最大 2 件の代替候補を解決します
  （設定 `auto_fallback_attempts`、既定 1）。エンジンは最初のテキスト・
  推論・ツール呼び出しより前の `rate_limit` / `provider_5xx` / `transport` /
  `auth` / `context_overflow` だけを別モデルで再試行します。部分出力後の
  失敗は重複を避けるため再試行しません。月次予算が尽きている場合は
  ローカルからクラウドへは切り替えません。実際の切り替えは
  `runs.data.autoFallbacks` と `RunOutcome.auto_fallbacks` に残ります。
- **表示済み**: 選択理由は `autoSelection.reason` を `MessageView` に通し、
  モデル名の隣の `Auto` バッジ（ツールチップ／読み上げ名）に表示します
  （`ui/src/features/chat/MessageItem.tsx`）。
- **APIリクエスト単位の判断**: `RequestKind`（`initial` / `tool_continue` /
  `retry` / `summary` / `verification`）ごとに目的関数を変えます。要約は
  コスト優先・品質上限付き、再試行は別Provider優先、tool継続は専門モデルへの
  交代を許すため連続性ボーナスを弱めます。分類にはユーザーの意図だけを使い、
  system prompt とtool出力は混ぜません。
- **得意モデルへの切替**: `step_models` はtierごとに最大2件を持ち、
  ターンのタスク（coding / reasoning / translation等）に対する品質事前分布・
  信頼性・速度で同一tier内を選びます。切替はターン境界で行い、transcriptは
  provider非依存のままです。
- **判断ログ**: `auto_decisions`（schema 10）に候補ごとのスコア内訳、
  選択・次点・margin、`policy_version`、`request_kind` を保存します。
  プロンプト本文は保存しません。90日で間引きます。
- **共有回路遮断器**: プロバイダ呼び出し前の候補選択で、`auto_reliability_events`
  の成否を再生してモデル単位（連続3回／2分）とプロバイダ単位（連続4回／5分、
  `auth` は1回／30分）の連続失敗を遮断します。クールダウン後は自動復帰し、
  `auto_fallback_attempts` や `message_feedback` の API は変更しません。
- **ローカルランタイムの起動待ち**: Auto が管理対象のローカルモデルを選んだ
  とき、`local_auto_start` またはプロバイダの `local.autoStart` が有効なら
  `local_runtime_start` と同じ経路で起動し、Online になるまで待ちます。
  明示 Stop 済みのランタイムは再起動せず、起動中ならスナップショットを
  ポーリングして完了を待ちます。
- **暗黙フィードバック**: 追加指示（Steering）、再生成、リクエスト編集を
  弱い「down」として学習します。`message_feedback` は明示評価のみが書き、
  暗黙評価は `auto_reliability_events` に `outcome: "implicit"` で別記録するため
  上書きもマイグレーションも不要です。

## Browser Operator（Desktop: ネイティブ子 WebView）

```
Agent (mixd-core::runs::engine)
   │
   ▼ call_tool("browser", ...)
Browser Tool (mixd-tools)
   │
   ▼ trait BrowserHost (mixd-browser::interface)
Native WebView Host (app/src/webview_browser)
   │
   ├─ タブごとの Tauri 子 WebView（WKWebView / WebView2 / WebKitGTK）
   ├─ eval_with_callback による DOM 操作・snapshot・screenshot
   └─ ワークスペースごとのブラウザデータ
```

Desktop 版は Chromium を起動しません。メインウィンドウに Tauri の
`WebviewBuilder` / `Window::add_child`（`tauri` の `unstable` 機能）で
子 WebView を追加し、ページ本体は OS の WebView が描画します。React は
タブ列・オムニボックス・パネルの矩形だけを所有し、ページの入力はすべて
ネイティブです。screencast / JPEG / 座標クリック / 手動入力バーはありません。
タブ列は右パネル専用の固定タブではなく `UnifiedTabStrip` に一本化されており、
右パネルの最上部に配置されるためチャット列まで伸びません。ブラウザの
ページタブ・ターミナル・レビューが並びます。
ブラウザタブだけが Rust の子 WebView と 1:1 で対応し、それ以外のタブは UI が
所有して `localStorage` に保存します。ブラウザの接続（`useWebviewBrowser`）は
シェル全体で 1 つだけを `BrowserProvider` が保持するため、別タブへ切り替えて
子 WebView が破棄されることはありません。

- **タブ**: ブラウザの1ページタブ = 1子 WebView。`tabs` / `new_tab` /
  `switch_tab` / `close_tab` は子 WebView の生成・表示切替・破棄に対応します。
  統合タブバーに並ぶターミナル・レビュー等のタブは UI 側の記録で、Rust の
  タブ id は持ちません。
- **入力**: スクロール、IME、ホバー、コピー＆ペースト、ファイル選択は
  OS WebView のネイティブ動作です。エージェントの `click` / `type` は
  `eval_with_callback` で DOM イベントを発火します。
- **パネル**: React の `BrowserSurface` が空の矩形を描き、
  `browser_surface_bounds` で Rust に論理座標を送ります。Rust は子 WebView を
  その矩形に移動・リサイズします。メニューや確認ダイアログの表示中は
  子 WebView を一時的に隠します。
- **セキュリティ**: `capabilities/default.toml` は `windows = ["main"]` ではなく
  `webviews = ["main"]` でスコープします。`windows` 指定だと同じウィンドウの
  子 WebView がメイン画面の IPC 権限を継承し、外部ページから Tauri コマンドを
  呼べてしまうためです。子 WebView には capability を与えません。
- **ナビゲーション**: `http` / `https` / `about:blank` のみ。`on_navigation` と
  コマンド側の両方で literal private IP を拒否し、DNS 解決を含むゲートを
  `BrowserHost::invoke` の navigate / new_tab / wait_for(url) で通します。
- **サブリソース / evaluate**: CDP の `Fetch` 傍受は使えないため、初期化スクリプトで
  `fetch` / XHR / WebSocket / EventSource / sendBeacon / Worker / URL 属性 /
  CSS `url()` などをラップし、private / loopback / metadata を遮断します。
  `evaluate` / `wait_for(function)` は静的ゲートでネットワーク API・URL リテラル・
  ナビゲーション操作を拒否し、実行中はホストだけが知る token で同一オリジン
  限定モードに切り替えます（文字列連結の IP / ローカル解決名もここで遮断）。
  画像・CSS・iframe など JS を通らないサブリソースやリダイレクト後の再解決は
  ラッパーの保証外で、完全な強制には CONNECT プロキシが必要です。
- **権限**: `on_permission_request` でカメラ・マイク・位置情報などを既定拒否。
  `on_new_window` はポップアップを拒否します。
- **スクリーンショット**: macOS は `WKWebView.takeSnapshot` で PNG を取得し、
  `<app-data>/artifacts/<workspace>/` に保存します。`full_page` はビューポート
  単位でスクロールして撮ったタイルを結合する方式です（高さ 16,000 px /
  16 タイルで打ち切り、超過は `full_page_fallback: "truncated"`）。固定・
  sticky 要素はタイルごとに重複し、横方向のはみ出しは未対応です。
  Windows / Linux はキャプチャ自体が未実装で、フルページも未対応です。
- **データ**: Cookie / localStorage はアプリ専用の WebView データに保存されます。
  Windows / Linux は `data_directory`、macOS 14+ はワークスペース UUID 由来の
  data store identifier でワークスペース単位に分離します（macOS 13 以前は
  WKWebView の共有データストアにフォールバック）。`browser_clear_data` で
  閲覧データを削除できます。
- **復元**: タブ URL をワークスペース単位で `localStorage` に保存し、
  バックエンドに意味のあるページが無いときだけ自動復元します。
- **ショートカット**: `⌘⇧B` / `Ctrl+Shift+B` 表示切替、`⌘L` アドレスバー、
  `⌘T` 新規タブ、`⌘R` 再読み込み。子 WebView がフォーカス中の場合の
  キー転送は今後の改善点です。
- **自動表示**: `browserAutoOpen`（既定 ON）。エージェントの `browser`
  ツール開始時にパネルを開きます。

`mixd-browser` はアクション語彙・上限・URL ゲートだけを持つ契約クレートで、
ブラウザエンジンには依存しません。Desktop は `browser` 1 ツール、Docker は
Playwright の `browser_*` 15 ツールを同じ
`packages/tool_contracts/browser.json` にマップします。
`scripts/check-browser-parity.py` が両版のズレを検出します。

`browser_allow_local`（既定 OFF）を ON にした場合だけ loopback / RFC1918 /
ULA へ到達できます。169.254.0.0/16（cloud metadata）と link-local は ON でも
拒否します。許可リストが設定されている場合、この opt-in は loopback /
private 宛先だけを免除し、公開ホストには引き続き許可リストが必要です。

## ChatGPT（Codex 使用枠）— 非公式・自己責任

> **警告**: OpenAI の公式 API ではなく、Codex CLI が利用する非公開バックエンドを
> 呼び出す **非公式機能** です。利用規約・アカウント制限に抵触する可能性、予告なき
> 停止のリスクがあります。利用は **自己責任** です。設定 ▸ **ChatGPT** の専用タブで
> 有効化・ログインします。プロバイダーのプリセットには表示されず、汎用の Provider
> 作成フォームからは行を作れません（`chatgpt_ensure` だけが専用行を作ります）。
> 通常の API キー Provider はそのまま利用できます。

- 接続は1つだけ。専用タブが `chatgpt_status` で行を読み、未作成なら
  `chatgpt_ensure` が固定 URL・固定ラベルの行を作る。汎用 `create_provider` は
  `chatgpt` を拒否する。
- 認証は **デバイスコード方式**。`chatgpt_device_start` → `chatgpt_device_poll` で
  トークンを取得し、`provider/<id>` / `oauth`（暗号化 Secret）にだけ保存する。
  ポーリング間隔はサーバー側でも `interval` を強制する。
- トークン更新は provider 行ごとのプロセス全体ロックで single-flight にし、
  ロック取得後に Secret を再読込する。複数の adapter（実行・モデル取得・残量取得）が
  同じ refresh token を同時に使ってローテーション負けするのを防ぐ。
- 推論は `providers/src/chatgpt.rs` の Responses ストリーム。
  `chatgpt-account-id` / `originator` を付け、`store: false`、
  `reasoning.encrypted_content` を要求する。ツールターンでは `Message.native` に
  保持した reasoning / function_call を次リクエストへ戻す。
- 残量は `GET https://chatgpt.com/backend-api/wham/usage`。推論レスポンスの
  `x-codex-*` ヘッダと `codex.rate_limits` SSE でもキャッシュを更新する（60 秒 TTL）。
- サブスク枠の Run は `Provider::billing() == Subscription` として $0 で記録する。
- ログアウトは `/oauth/revoke` を呼び、成功可否に関わらずローカル Secret を削除する。
- 進行中のログイン状態はプロセス内のみ（15 分）。アプリ再起動でやり直しになる。
- `originator` は既定 `mix_agent`。必要な場合のみ `MIX_CODEX_ORIGINATOR` で上書き
  する（Codex CLI の値を指定するとクライアントを偽装することになる）。
- `Message.native` は `HistoryMessage.native` として会話履歴にも保存し、Run 再開時も
  reasoning を含むツールターンをそのままリプレイする。1 ターン 256 KiB を超えた場合
  だけ保存を諦め、テキスト + function_call の再構成へフォールバックする。
- 推論リクエストは `Accept: text/event-stream` を明示し、一時的な 5xx / 接続断 /
  クォータ未達の 429 はバックオフ付きで再試行する。

## APIキー Provider の使用枠とローカル利用統計

- `providers/src/quota.rs` は Docker 版と同じ `QuotaSnapshot` へ正規化する
  API キー Provider 用の取得層。OpenCode Go / OpenCode Zen（`<base>/usage`）と
  OpenRouter（`/key` + `/credits`）に対応し、60 秒 TTL・一時障害時の
  直前値フォールバック・認証エラー（401/403）の即時表面化を行う。
- `providers.rs::register_adapter` は対象 preset の Provider を `QuotaProvider`
  で包み、`provider_quota` Tauri コマンド（`force` でキャッシュ無視）から
  任意 Provider の使用枠を取得する。既存の `chatgpt_quota` は ChatGPT 専用の
  まま維持する。
- 汎用の Provider 一覧では、AI Providers の各行に `KeyQuotaCard` が使用枠
  （OpenCode は残量％、OpenRouter は使用額とクレジット残高）を表示する。
- `get_usage_summary(days)` は端末内の `runs` に保存された `usage` を期間集計し、
  使用状況パネルの「ローカル利用統計（30日）」カードで入力/出力/合計トークン、
  推定コスト、モデル別上位を表示する。プロンプト本文は集計に含めない。
- 汎用 quota エラーは `localErrors.ts` の `quota_auth_failed` /
  `quota_rate_limited` / `quota_unavailable` / `quota_failed` として UI で翻訳する。

## macOS Spotlight 索引

macOS の **Core Spotlight**（`CSSearchableIndex`）へ、会話・プロジェクト・
ナレッジを登録する。実装は `app/src/spotlight/` に閉じ、他プラットフォームでは
no-op になる。

- **対象**: `conversation:<id>` / `project:<id>` / `knowledge:<docId>`。
  content type は `public.text`。タイトル、短い説明、キーワード、更新日時を
  登録し、本文索引を有効にした場合だけ本文も `textContent` に入れる。
- **既定**: `spotlight_enabled = false`、`spotlight_index_body = false`。
  システム全体の検索結果に出るため opt-in。無効化すると
  `deleteAllSearchableItems` でこのアプリの索引を削除する。
- **キュー**: `spotlight_items`（`item_id` / `domain` / `source_id` /
  `content_hash` / `state`）と `spotlight_meta`。起動 5 秒後に差分
  reconcile し、変更系コマンドと Run の終了時は 2 秒デバウンスで
  バッチ索引する。失敗は `last_error` に残し、次の pass で再試行する。
- **クリック**: tao の `NSApplicationDelegate` は browsing-web 以外の
  `NSUserActivity` を `false` で落とすため、
  `application:continueUserActivity:restorationHandler:` と
  `application:willContinueUserActivityWithType:` の IMP を差し替える。
  `CSSearchableItemActivityIdentifier` を `conversation:` などの接頭辞で
  解釈し、`spotlight://open` を UI へ emit する。コールドスタート用に
  最後の target を pending スロットへ残し、UI は
  `spotlight_take_pending` で drain する。
- **開発時の制約**: `tauri dev` の非バンドル実行には
  `CFBundleIdentifier` がなく、Core Spotlight に登録できない。設定画面は
  「この環境では利用できません」と表示する。動作確認は `tauri build` で
  生成した `.app` を `/Applications` に置いて行う。手動スモークは
  `cargo build -p mix-agent-desktop --example spotlight_smoke` で作った
  バイナリを最小 `.app` に包んで実行する。
- **設定**: macOS のみ「設定 ▸ Spotlight」タブ。有効化 / 本文索引 /
  索引済み・未処理件数 / 最終同期 / 最終エラー / 再構築 / 索引から削除。

## セキュリティ

- **Secret store**: AES-256-GCM の暗号文は `secrets.enc.json`（0600）に保存します。macOS は **マスター seed をデータディレクトリ内の `.master_seed`（0600）** に置きます。Desktop 版は ad-hoc 署名で配布しており、ログイン Keychain は再ビルドごとに別アプリと認識してパスワードダイアログを出すため、通常起動では Keychain を読みません。旧版で Keychain に seed がある場合は初回だけ読み取り、`.master_seed` へコピーして以後はアクセスしません（旧ファイル seed は `.master_seed_backup` として残し、復号のフォールバックに使います）。Windows は従来どおり **Credential Manager にマスター seed** を置きます（同一ユーザーではプロンプトが出ないため）。Linux は Secret Service が常にあるとは限らないためファイル方式です。`MIX_SECRET_BACKEND=file|keychain|keychain-seed` で明示的に切り替えられます。
- **DB 暗号化設定（Codex と既定値のみ互換）**: 標準は **OFF（平文 SQLite）** で、所有者のみ読み書き可（0600）のアクセス権で保護されます。Codex と互換なのは**この既定値だけ**で、保存時の暗号化そのものに互換性があるわけではありません。`db.master` の生成経路は用意されていますが、**SQLCipher は接続に配線されていません**。設定（GeneralSettings）と診断画面（Diagnostics）はこの状態を「このビルドでは未対応 / 未対応」と明示し、`db_encrypted` は常に `false` です。保存時の暗号化が入るまでは、OS のディスク暗号化（FileVault / BitLocker / LUKS）に依存します。
- **Egress allowlist + private IP deny**: `tools::network` が reqwest 実行前に検査。allowlist が空なら公開ホストのみ許可し、private IP は常に拒否します。保存済みルールは `*.example.com` のようなワイルドカードに対応します。
- **WebView CSP**: `app/tauri.conf.json` の `app.security.csp` で `connect-src 'self' ipc: http://ipc.localhost` に限定。
- **window 設定**: `app.macosPrivateApi = true` は `titleBarStyle: Overlay` +
  `hiddenTitle` + `trafficLightPosition` が macOS の private API を使うための要件です
  （無効化するとカスタムタイトルバーが正しく描画されません）。`Cargo.toml` の
  `tauri` 依存の `macos-private-api` feature と対になっています。
  Windows / Linux はネイティブのタイトルバーを無効化し（`app/tauri.windows.conf.json`
  と `app/tauri.linux.conf.json` の `decorations: false`）、`WindowControls.tsx` の
  カスタムタイトルバーだけを表示します。ネイティブ装飾を残すと OS のボタンと
  アプリ内のボタンが二重に表示されます。プラットフォーム別設定は配列ごと
  置き換わるため、ウィンドウ設定はすべての項目を両ファイルにも記載します。
- **OS プロセス sandbox**: 設定 `sandbox_terminal` で、次に起動するシェルを OS 機能で隔離します。**macOS / Linux では OS の書き込み隔離機能が利用できる場合に既定で ON**、**Windows は既定で OFF**（Job Object はファイル書き込みを隔離しないためオプトイン）です。設定画面から切り替えられます。`MIXD_UNSANDBOXED_TERMINAL=1`（`1|true|yes`）を指定した場合は明示的に無効化できます。
  - **macOS**: `sandbox-exec` でワークスペース + 一時ディレクトリ + ビルドキャッシュ以外への書き込みを拒否。`sandbox_terminal_network` で `(deny network*)` も付与。
  - **Linux**: `bubblewrap`（なければ `firejail`）でルートを読み取り専用にし、ワークスペースとビルドキャッシュだけを書き込み可能にします。ネットワーク遮断は `--unshare-net`。
  - **Windows**: `Job Object` でシェルと子プロセスを束ね、プロセス数上限・アプリ終了時の一括停止を強制します。さらにサンドボックス有効時は、ワークスペース外への明示的な絶対パス書き込み（リダイレクト、`rm` / `Copy-Item` など、Git Bash の `/c/...` 表記を含む）をコマンド文字列で検出して拒否します。portable-pty がプロセス作成属性を公開しないため restricted token / AppContainer は使えず、**OSレベルのファイルシステム書き込み隔離は未対応**です。実行時に組み立てるパスやバイナリ自身の書き込みはすり抜けるため、完全な隔離が必要なら別の低権限ユーザーでの実行または WSL2 / Docker コンテナを利用してください（UI にも明記）。
  - 利用できない環境（Linux で bwrap/firejail 未導入など）では設定を保存できず、理由を表示します。`browser` も外部サイトを操作できるため、敵対的なコードを安全に実行する用途には使わないでください。

**Desktop版のmacOSアプリはApple Developer IDコード署名・公証を行いません。** ただし `tauri.conf.json` の `bundle.macOS.signingIdentity` に `-` を設定し、ad-hoc署名は必ず付与します。Apple Siliconでは署名のないアプリバンドルを起動できず、ダウンロードしたDMGからコピーしただけで「壊れているため開けません」と表示されるためです。ad-hoc署名でも公証チケットはないため、初回起動時にGatekeeperの「このまま開く」確認が必要です。Windowsインストーラーは未署名です。
ビルドにApple証明書・AppleアカウントSecrets・Windows署名証明書を渡さず、macOS GatekeeperとWindows SmartScreenの警告や起動制限の可能性をRelease notesに明記します。リリースワークフローはmacOSバンドルに対して `codesign --verify --deep --strict` とCPUアーキテクチャ検査を実行します。

## 更新方法（署名付き自動更新）

Tauri updater plugin を有効にし、`bundle.createUpdaterArtifacts = true` でプラットフォームごとの署名済みアップデータを生成します。

- macOS: `.app.tar.gz` + `.sig`
- Windows: NSIS `-setup.exe` + `.sig`（v2 はインストーラー自体をアップデータとして再利用）
- Linux: `AppImage` + `.sig`（`.deb` はアプリ内更新の対象外。手動更新）

`scripts/build-latest-json.mjs` がステージ済みアセットと `.sig` から `latest.json` を生成し、Releaseへ添付します。アプリは `https://github.com/taitai2661/MIX-agent/releases/latest/download/latest.json` を参照します。

署名秘密鍵は GitHub Actions の Repository Secrets `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` にのみ置きます。公開鍵は `tauri.conf.json` の `plugins.updater.pubkey` に埋め込みます。秘密鍵を失うと既存インストールへ更新を配信できなくなるため、リポジトリ外にオフラインバックアップを保管してください。

アプリ内の更新は Rust の `commands::update`（`app_version` / `check_for_update` / `download_update` / `pending_update`）を経由します。WebView には `updater:*` 権限を渡しません。起動時チェックは設定 `auto_check_updates`（既定 `true`）、自動ダウンロードは `auto_download_updates`（既定 `true`）で制御します。ダウンロードしたペイロードは `<app-data>/updates` に署名検証済みで保存し、ユーザーがアプリを通常終了したときにインストールします。再起動は自動では行わず、次回起動が新バージョンになります。Linux の deb はアプリ内更新の対象外です。

macOS は引き続き Developer ID 署名・公証なし（ad-hoc 署名のみ）、Windows インストーラーは未署名です。これはアップデータ署名とは独立で、Gatekeeper / SmartScreen の警告は残ります。配布物の `SHA256SUMS` も従来どおり添付します。

鍵の生成・Secrets 登録・ローテーション手順は [`update-signing.md`](update-signing.md) を参照してください。

## Backup / Restore

`mixd_storage::backup` が実体を実装している。

- ペイロードは `VACUUM INTO` で取った整合性のある SQLite スナップショット
  （稼働中の WAL DB をファイルコピーすると破れたページを取り込むため不可）。
- `tar` → zlib → AES-256-GCM。鍵は Argon2id でパスワードから導出。
- コンテナヘッダは `MIXBAK\x01\x00` + salt(16) + nonce(12) + ciphertext。
- **API key は含めない**。秘密ストア（`.master_seed` / OS 安全ストレージ）に
  あり、バックアップに書くと復号鍵がディスクへ平文で出るため。復元後に再入力が必要。
- Restore は復号を検証したうえで `mix-agent.restored.db` に**ステージング**
  する。実行中プロセスは SQLite プールを開いているため、その場でファイルを
  差し替えると破損する危険がある。`Storage::open` が起動時に
  `mix-agent.db.pre-restore` へ退避してから差し替えるので、再起動 1 回で反映される。

## Schedule

`mixd_core::schedule::CronSchedule` が 5 フィールド / 6 フィールド（秒付き）と
`@daily` などのマクロを解釈し、`@daily` 等の Vixie cron の「日-of-month と
day-of-week の両方指定時は OR」 semantics を再現する。

`app/src/scheduler.rs` の daemon が 20 秒ごとに起床し、
`(anchor, now]`（anchor = 最終実行時刻、初回は作成時刻）に落入る発火時刻が
あれば Run を開始する。発火時に `lastRunAt = now` を書くため同じスロットは
二度実行されず、アプリ停止中に取りこぼしたジョブは次回起動時に**ちょうど1回**
追従する（取りこぼし分をまとめて再生しない）。

UI は cron 式を入力中に `preview_cron` で次回5回を表示し、誤記は登録時に拒否する。

## システムトレイとエージェント進捗

ウィンドウを閉じても Run はバックグラウンドで継続するため、トレイは「いま何が
動いていて、何が自分の対応を待っているか」を確認する常設の面になっている。

### 状態の単一情報源

- `core/src/agent_status.rs` の `AgentStatusReducer` が Run イベント
  （`status` / `model_started` / `tool_*` / `tool_approval_*` / `question_*` /
  `budget_extension_*` / `todo_list` / `usage` / `error`）を
  `AgentStatusSnapshot` に畳み込む。Tauri 非依存で単体テスト可能。
- フェーズは `queued` / `thinking` / `generating` / `running_tool` /
  `waiting_approval` / `waiting_question` / `budget_extension_pending` と終了状態。
  DB の `waiting_approval` は承認と質問の両方を含むため、表示フェーズは必ず
  イベントから導出する。
- `RunEngine` はトークン差分を含まない `milestones` ブロードキャストを別に持ち、
  `app/src/agent_status.rs` の watcher だけが購読する。トークンごとにトレイを
  再描画しないため、`text` / `reasoning` はフェーズ遷移時だけ変化を返す。
- watcher は初出の `run_id` と終了時に DB からスレッド名・モード・使用量を解決
  する。起動時と `Lagged` 時はアクティブ Run・未解決の承認・未回答の質問を DB と
  `ToolExecutor::list_pending()` から再構築する。15 秒ごとのティックで承認期限切れ
  と「最近の完了」（5 分保持）を掃除する。
- スナップショットは `AgentStatusState` に保持し、トレイ描画、パネルへの
  `agent_status://changed` 配信、OS 通知の判定がすべて同じ値を見る。

### 表示（`app/src/tray.rs` / `tray_icons.rs`）

- アイコンは idle / running / attention の 3 状態を実行時に RGBA 生成する。
  macOS はテンプレート画像＋メニューバーの件数タイトル（`⚠ n` / `● n`）、
  Windows / Linux は色付きアイコン差し替え。全 OS でツールチップに集約と
  先頭 Run のフェーズを出す。
- メニューはヘッダ、実行中/要対応 Run のサブメニュー（進捗・ツール・Todo・
  残り時間と「開く」「停止」）、最近の完了、パネルを開く、開く/新規ウィンドウ/終了。
  描画テキストの署名が変わったときだけ `set_menu` するので、開いているメニューを
  不要に閉じない。承認はメニューからワンクリック承認させず「開いて確認」に留める。
- macOS/Linux は Dock / タスクバーのバッジ件数、Windows はタスクバーの
  オーバーレイアイコンにも集約状態を反映する。
- 左クリックはトレイ直下のポップオーバーパネルを開閉する。Linux の
  AppIndicator はクリックイベントを通知しないため、メニュー先頭の
  「エージェント状況を開く」が同じパネルを開く。

### ポップオーバーパネル（`app/src/tray_panel.rs` / `ui/src/features/tray/`）

- ラベル `tray-panel` のフレームレス WebView を初回クリック時に生成し（起動 1.2 秒
  後に非表示でウォームアップ）、フォーカス喪失・Esc・アクション実行で隠す。
  トレイアイコンの矩形からモニタの作業領域内へ配置し、画面端でクランプする。
- `ui/src/main.tsx` は `?window=tray-panel` を検出すると同じバンドルの
  遅延チャンクとして `TrayPanel` を描画する（メインシェルの初期チャンクは不変）。
- 実行中カードはフェーズ・経過時間・Todo 進捗バー・トークン/コストを表示し、
  承認は引数プレビュー（エンジンで redact 済み）と危険コマンドの明示チェックを
  備える。質問は選択肢（単一/複数）と自由入力に回答できる。停止は
  `cancel_run_by_id` を共有するためメイン画面と同じ遷移になる。
- パネルの capability は `app/capabilities/tray-panel.toml` で
  `webviews = ["tray-panel"]` に限定し、`core:event:default` と `core:app:default`
  だけを許可する。ウィンドウ操作は Rust コマンド経由。

### 通知とクリック遷移

- OS 通知は `app/src/push.rs` の文言ヘルパーと watcher に一本化し、承認・質問・
  予算延長待ち・完了・失敗をスレッド名つきで通知する（フロント側の重複通知は削除）。
  いずれかのウィンドウがフォーカス中なら通知しない。
- トレイや通知からスレッドを開くときは、メインウィンドウを前面化して
  `tray://open-run`（`OpenTarget`）を emit し、WebView 未マウントでも届くよう
  `pending_open` に保持する。通知クリックは次のウィンドウフォーカスで同じ経路に乗る。

## フェーズ

| Phase | 内容 | 状態 |
| --- | --- | --- |
| 0 | 雛形 / workspace / capabilities / CI | ✅ |
| 1 | storage + providers + 単発Chat | ✅ |
| 2 | tools + permission gate + egress | ✅ |
| 3 | Agent 自律性 + context 圧縮 / retrieval | ✅ |
| 4 | MCP host + Browser Operator | ✅ |
| 5 | Memory / Knowledge / Skills / Projects / Schedules / Agents | ✅ |
| 6 | tray / menu / notification / backup / 署名付き自動更新 + macOS・Windows・Linux リリースCI | ✅ |
| 7 | macOS 完成 + Windows x64 + Linux 配布 | ✅（v0.5.1 で Windows x64 追加、v0.5.2 で Linux 追加・アプリ内更新） |
| 8 | コーディングエージェント化（編集・検証・探索・git・UI 証跡） | ✅（8.1〜8.4） |
| 9 | 洗練 & パリティ（Server ツール parity / `@` 補完 / モノレポ整備） | ✅（`@` 補完 / Server ツール parity 実装） |
| 10 | コーディングエージェントの信頼性（ツール契約・評価・計画承認・ロールバック） | 10.0 完了 |

## 空チャットの挨拶（2026-10-01）

スレッドが空のときの挨拶は、`ui/src/features/chat/greeting/` が Signals から文を
合成して表示します。入力は 4 系統です。

| 系統 | 内容 |
| --- | --- |
| 日時 | 時間帯 8 区分・曜日 5 種・季節と季内位置・年内の日数 |
| 暦 | 日本の祝日（固定 14 種・ハッピーマンデー・振替休日・国民の休日）、二十四節気 24 種（太陽視黄経から日本標準時 0 時単位で算出）、季節の行事 16 種 |
| ワークスペース | スレッド数・メッセージ数・プロジェクト数・最終更新からの経過・サーフェス（`chat` / `desktop-agent`）・プロジェクト選択の有無 |
| ブラウザ履歴 | `localStorage`（`mix-agent-welcome`）の訪問間隔・初訪問時刻・直近 24 件の部品 ID |

見出しは「挨拶＋状況節＋締め」の 3 層を独立抽選し、文体タグ
（`polite` / `calm` / `casual`）と文形タグ（`question` / `declarative`）で互換判定
してから連結します。文形タグは文末記号から導いており、`sentence()` ヘルパーに
直接書けないためここが単一の情報源です。日本語は間なしで、英語は空白区切りで連結し、
`t()` は文単位で適用します。言語辞書の件数は `pnpm ui:test`（`i18n.keys.test.ts` の孤立キー検査）の出力で確認してください。

Docker 版と同じ方式ですが、
冒頭の方針どおりコードは共有していません。Desktop 版は
`スレッド` / プロジェクト / 差分 / Browser など自分の語彙で書き下し、提案も
Desktop が実際に持つ機能（差分・テスト・ブラウザ・プロジェクト）に寄せています。
既存のクイックプロンプト 4 件は提案プールに吸収したので `i18n.keys.test.ts` の
孤立キーは増えていません。

## 自律性・記憶・ツール実行の強化（2026-10-05）

Phase 3〜5 の実装に対する、コード監査で確定した欠陥の修正。

- **検証ゲートをターゲット単位化**（`core/src/runs/verification.rs`）。台帳のキーをツール名から
  効果対象（パス／コマンド）に変更し、`a.rs` を読んでも `b.rs` の未確認書き込みは解除されない。
  登録は dispatch **前**に行い、同一ターン内の `write` → `read` で正しく閉じるようにした。
  `unverified_repair_turns` は台帳が空になった時点でリセットされ、複数ファイル作業でも
  2 回で打ち切られない。破壊的コマンド判定もトークン／リダイレクトベースに置き換え、
  `"rm "` が `"confirm "` に一致する誤検知を解消し、`find -delete` / `git restore` などを追加。
- **web ツールの重複検知**（`core/src/runs/stagnation.rs`）。`read_key` が `query` / `url` を
  見るようにし、無関係な 2 回目の検索が ReadLoop と誤判定されない。
- **todo の per-run 化**（`tools/src/todo.rs`）。`TodoStore` を `run_id` でキー化し、サブエージェントや
  スケジュール実行が親のチェックリストを上書きしない。
- **resume の状態保持**（`app/src/commands/runs.rs`, `core/src/runs/{engine,checkpoint_store}.rs`）。
  Run に `workspaceId` を保存して再開時に再利用し、checkpoint に `tool_calls` を載せて
  予算カウンタを引き継ぐ。
- **キャンセル伝播**。ツール dispatch・provider ストリームを `cancelled_signal` と race させ、
  途中キャンセルを `Cancelled` として終了。打ち切り時は残りの tool call に結果を補い、
  transcript に dangling な `tool_calls` を残さない。`terminal` の `max_wall_clock_ms` は
  10 分に上限。
- **検索の改善**（`core/src/retrieval.rs`）。CJK を unigram/bigram に分割、Memory は関連度 0 を除外し
  `active`/`candidate`/`established` のみ対象、取得した Memory を `reinforce`、Knowledge は
  文書あたり 2 チャンク、出力は項目 1200 字・全体 8000 字で打ち切り、「データであって指示ではない」と明示。
- **memory ツール**（`tools/src/memory.rs`, `app/src/lib.rs`）。エージェントが
  `recall` / `remember` / `forget` / `search_knowledge` を実行できる（`MemoryDispatch` 経由）。
- **revision 復元の所有チェック**（`core/src/memory.rs`）。
- **ツール実行の安全策**（`tools/src/network.rs`, `registry.rs`, `files.rs`）。
  HTTP 本文は 2 MiB で打ち切り、クロスオリジンリダイレクトで `Authorization`/`Cookie` を除去、
  web_search の件数と snippet を制限、browser の `navigate` に egress を適用、
  `files.search` の 1 行を 500 字に制限。

### 実装済みの補足

- **Knowledge の embedding 検索**。Knowledge は FTS5（trigram）の語彙検索に加え、`data` ブロブの `embedding` / `embedding_model` を使った hybrid 検索に対応した。ingest 後に `embed_doc` がバックグラウンドで埋め込みを書き、起動時は `backfill_embeddings` が未生成分を補う。語彙一致のないチャンクもベクトル候補として最大 256 件まで拾うが、コサイン類似度が下限未満の候補は語彙扱いに落とし、候補の並びは決定的にする。embedding が使えない場合は従来の語彙スコアへ完全にフォールバックする。埋め込みの書き込みは `core/src/embeddings.rs` に集約し、ページング・バッチトランザクション・同時実行制限・重複排除を行う。ベクトル変更だけでは FTS を再構築しない（schema 11）。
- PTY の対話 terminal は `terminal` の `action: "send"`（実行中シェルへの stdin 送出 + 新規出力の取得）に対応。右パネルの「ターミナル」タブは xterm.js + タブごとの独立 PTY セッション（`app/src/commands/pty.rs`）で、TUI や REPL をそのまま操作できる。
- `browser` の `evaluate` は静的ゲート + 実行中の同一オリジン限定でページ内
  `fetch` によるローカル資源到達を塞いだ。ただし JS ラッパーはベストエフォート
  で、CONNECT プロキシが無い限り DNS rebinding / リダイレクト、
  JS を通らないサブリソースは完全には隔離できない。

## 軽量化・起動・常駐リソース（2026-11）

現行挙動は次のとおり。

- **起動時のバックアップ**（`storage/src/db.rs`）。`VACUUM INTO` は
  **マイグレーションが必要なときだけ** pool を開く前に実行します。通常起動では
  `<data-dir>/mix-agent.backup-state` の時刻を見て、24 時間以上経過していれば
  ウィンドウ表示後にバックグラウンドで 1 回だけ取得します。`PRAGMA quick_check(1)`
  は 7 日ごと（マーカーが無い初回・復元後は必ず）実行します。
- **起動スパン**。`target: "startup"` の `tracing` ログに storage の各段
  （backup / open / integrity / schema / data migrations）と `build_app_state`
  の各ブロックをミリ秒で出します。UI は `shell-ready` / `transcript-ready` の
  `performance.mark` を残します。
- **MCP の非同期接続**。設定の読み込み（SQLite）だけを起動時に行い、
  `connect_all` はウィンドウ表示後にバックグラウンドで実行します。最初の Run は
  `mcp_ready` を最大 3 秒待つので、接続直後の送信でも `mcp__*` ツールを落としません。
  サーバーごとの接続タイムアウトは 10 秒です。
- **Memory の FTS**（`0004_memory_search.sql`）。`memory_search`（trigram）を
  トリガーで維持し、3 文字以上のクエリは FTS の上位 2000 件を候補にしてから
  既存の `rank_score` で並べます。短いクエリと CJK の unigram/bigram は
  従来どおり全件ストリームにフォールバックします。
- **Run イベントの IPC バッチ**。`run_event_batch`（50ms / 64 件）に加え、
  UI 側は `runStore` で 60ms ごとにまとめて reducer へ適用します。
- **UI の購読境界**。`Sidebar` は `busyConversationIds` だけ、`ChatPane` は
  run id / status / approval だけを購読し、トークンで変わる timeline は
  `LiveBlock` だけが読みます。ストリーミング中の Markdown 描画は 120ms に間引きます。
- **ポーリング**。health / approvals / local runtimes / git status は
  `document.visibilityState` が `hidden` の間は止めます。`git status` は
  ツリー向けに `-unormal`、Changes ペイン向けに `-uall` を使い分け、branch 名は
  30 秒キャッシュします。
- **常駐リソース**。ブラウザは Tauri 子 WebView なので別プロセスのアイドル終了は不要。LSP は 10 分アイドルで
  次のツール呼び出し時に破棄し、5 分ごとの housekeeping でも解放します。
  ログは 14 日分、`run_events` は完了済み Run の 180 日超を起動後に削除します
  （`messages` は削除しません）。`PRAGMA optimize` と passive checkpoint を
  起動後に実行します。
- **リリース最適化**。`profile.release` は `opt-level = 3`（速度優先）。
- **バンドル予算**。`scripts/check-desktop-bundle.mjs` が初期 chunk 580 kB
  （実測 533.9 kB）/ JS 合計 1.5MB を CI で検査します。統合タブバーを右パネル
  上部に置き、ブラウザ接続をシェル共有にした分だけ初期 chunk が増えました。

## LSP / worktree / ロールバック / 大規模履歴（2026-11）

- **`lsp` ツール**（`tools/src/lsp.rs`）。rust-analyzer / typescript-language-server /
  pyright・pylsp / gopls を (workspace, language) 単位で起動し、`diagnostics`
  （LSP 3.17 の pull、未対応サーバーは `publishDiagnostics` 待ち）と `definition`
  を返します。サーバーが無い場合は Run を失敗させず、導入方法を含むツールエラーに
  します。`core/src/runs/stagnation.rs` では読み取り専用として扱い、plan モードでも
  使用できます。
- **サブエージェントの worktree 分離**（`tools/src/agent.rs`, `app/src/lib.rs`）。
  `agent` の `tasks` は既に並列実行でしたが、同じワークスペースを共有していたため
  並列編集が衝突しました。`isolate: true` で `git stash create` を基点にした
  detached worktree を作り、終了後に `git diff --cached --binary` と変更ファイル一覧を
  親へ返します。自動マージはせず、親が差分を確認して適用します。
- **Git ベースの Run ロールバック**（`app/src/workspace_baseline.rs`）。
  Run 開始時に作業ツリーを `refs/mix-agent/runs/<id>` に固定し、`revert_run_workspace`
  でトラッキング済みの変更を復元、Run が作った untracked ファイルを削除します。
  `edit` / `files` の in-memory スナップショットも従来どおり併用します。
- **会話一覧のカーソルページング**（`list_conversations_page`）。カーソルは
  `(updated_at, id)` の生テキストで、`Z` / `+00:00` の再整形によるページ境界の
  取りこぼしを避けます。`0003_conversation_page.sql` が `(updated_at DESC, id DESC)`
  のインデックスを追加します。
- **トランスクリプト仮想化**（`ui/src/features/chat/Transcript.tsx`）。
  40 メッセージ超で可視行 + overscan のみ描画し、古いページを先頭に足したときは
  スクロール位置を補正します。
- **コンテキスト圧縮の可視化**。`context_summary` の圧縮イベントを
  `RunTimeline.contextCompactions` に畳み、LiveBlock / ActivityPanel に
  「履歴を圧縮しました」カードを表示します。
- **ログイン時起動**（`app/src/autostart.rs`）。macOS LaunchAgent / Windows Run キー /
  Linux XDG autostart を直接管理し、`--hidden` でトレイ常駐起動します。

## UI/UX の改善（2026-10-05）

- **スレッドのサーフェス絞り込み**（`ui/src/features/shell/Sidebar.tsx`）。store には
  `threadFilter` / `setThreadFilter` が以前からありテストもあったが、UI が無く死んだ状態
  だった。サイドバー上部に `Segmented` を置き、会話の `mode` から所属サーフェスを引く
  `surfaceForMode()`（`ui/src/lib/ui.ts`）で「すべて / チャット / エージェント」を切り替える。
- **スレッド一覧のキーボード移動**。`↑` / `↓` / `Home` / `End` でタイトル間を移動する。
  rename 入力中は `[data-thread-open]` ガードで文字カーソル移動を妨げない。
- **ショートカット一覧**（`ui/src/features/shell/ShortcutHelp.tsx`）。`?` またはコマンド
  パレットから開き、`useAppShortcuts` のバインドを列挙する。入力欄にフォーカスがあるときは
  `?` を文字として通す（`e.target` が Element でない場合も含めてガード）。
- **失敗の可視化**。スレッドの Markdown エクスポートとアップデートのインストールは、失敗して
  も何も表示されない unhandled rejection だった。サイドバー / 更新バナーに `Alert` を出す。
- **ストリーミング時のレイアウト再計算**（`ui/src/features/shell/usePanelCap.ts`）。パネル幅の
  キャップを測る `MutationObserver` が、ストリーミング中に増えるノードごとに
  `getBoundingClientRect` を呼んでいた。1 フレームに 1 回へ間引く。

## デスクトップ強化（Phase A/B）

- **対話ターミナル**（`app/src/commands/pty.rs`, `ui/src/features/terminal/TerminalPane.tsx`）。xterm.js を遅延読込し、タブIDごとに raw PTY を1本起動。出力は 256 KiB のリングバッファをバイトオフセットで差分ポーリング（base64）。リサイズ・Ctrl-C・再接続・表示クリアに対応し、サンドボックス設定（`sandbox_terminal` 系）を適用する。ターミナルタブは追加のたびに新規セッションを作る。PTY の寿命はタブに紐づき、右パネルの別タブへ切り替えて `TerminalPane` が unmount されてもシェルは終了しない（再マウント時にリングバッファから再開）。PTY を閉じるのはタブを閉じたとき・再接続・プロジェクト削除・アプリ終了時だけ。
- **コードエディタと本文検索**（`workspace.rs::write_workspace_file` / `search_workspace_content`、`ui/src/features/files/CodeEditor.tsx`）。CodeMirror 6 を遅延読込し、`⌘S`/`Ctrl+S` で保存（認証情報パスは拒否、2 MB 上限）。保存は mtime による楽観的排他で、エージェント等が外部から変更したファイルは上書きせず再読み込みを促す。未保存の下書きは path ごとに保持し、パネルを切り替えても消えず、閉じるときは破棄確認を出す。書き込みは `files::atomic_write_bytes` による原子的置換で既存のパーミッションを保つ。ファイルツリーは「ファイル名 / 内容」検索を切り替えられ、内容検索は180msデバウンス・走査全体32 MB上限・Unicodeセーフなカラム計算を行う。
- **Live LSP Problems**（`workspace.rs::workspace_diagnostics`, `tools/src/lsp.rs::diagnostics_for_paths`）。エディタで開いているファイルを最優先し、対応拡張子の最近更新されたファイル（最大12件、候補一覧は30秒キャッシュ）を言語サーバーへ問い合わせ、15秒ごと・フォーカス時に更新（各ファイルの待ちは最大1.2秒）。診断パスはワークスペース相対で返す。言語サーバーが1つも導入されていない場合は `available: false` を返し、問題パネルは会話履歴の `lsp` 結果へフォールバックする。
- **Git ブランチ / 履歴 / PR**（`workspace.rs::git_branches|git_checkout_branch|git_checkout_remote_branch|git_create_branch|git_log|git_push|git_fetch|git_pull|git_stash_push|git_stash_pop|git_create_pr`, `ui/src/features/files/GitMenu.tsx`）。ローカル全ブランチとリモート追跡ブランチの切替・作成、fetch、fast-forward のみの pull、stash push/pop、直近20コミット、プッシュ、ベースブランチを指定した `gh pr create` による PR 作成（本文は `--body-file -` で stdin 渡し）。認証失敗時は credential helper / SSH キーの確認を案内する。
- **メッセージ単位ロールバック**（`conversations::rollback_to_message`）。指定メッセージ以降のメッセージとRunを削除し、影響するRunのうち最も古いもののGitベースライン（なければエンジンのファイルcheckpoint）へワークスペースを戻す。実行中のRunがある会話では拒否する。ワークスペース復元に1件でも失敗した場合は会話履歴を削除せずエラーを返す。
- **差分レビュー（review_edits）**。設定 `review_edits` がONのとき、`edit`、`files` の write/delete/append、および `terminal`（シェル経由のファイル変更を防ぐため）は保存済み許可ルールより優先して承認待ち（Ask）になる。MCP ツールは各接続の承認ルールに従う。設定変更と起動時に `ToolExecutor` へ反映される。
- **worktree 変更の取り込みUI**。`agent` ツール結果の `results[].diff` を会話内で折りたたみ表示し、ファイル一覧・競合注意・確認ダイアログ付きの「変更を取り込む」で `git_apply_patch` を実行する。取り込み済み状態は root ごとに localStorage へ保存され、逆適用による取り消しもできる。
- **対話ターミナルの堅牢化**。PTY セッションは同じタブIDでもワークスペースが変われば旧シェルを終了して新しい root で起動し直す。プロジェクト削除時とアプリ終了時にセッションを明示的にクローズし、24タブ上限で溢れたタブの PTY も閉じる。読み出しの一時失敗は指数バックオフで再試行し、書き込みタイムアウト時はそのセッションを破棄して次回に新規起動する。プロセスグループ終了は SIGHUP/SIGTERM の短い猶予後に SIGKILL し、回収済み PID へは signal しない。読み出しはリングの取りこぼしバイト数を返して UI に警告し、バックログは1ティック内で連続ドレインする。ターミナルタブ名は既存の最大番号+1で採番し、i18n 対応する。`⌘⇧\`` / Command Palette「新しいターミナル」から新規タブを開ける。
- **バンドル予算**。xterm.js / CodeMirror は遅延チャンク。合計 gzip 予算は 820 kB、初期 chunk は 580 kB に再設定（`thresholds.yaml` と各スクリプトを同期）。
- **未実施（外部環境・プラットフォーム作業）**: macOS Developer ID 署名/公証と Windows コード署名、`.deb` のアプリ内更新、SQLCipher 接続、Windows の OS レベル書き込み隔離、Windows/Linux のブラウザスクリーンショット、実機スクリーンリーダー確認。証明書や各 OS 実機が必要なため、コード変更のみでは完結しません。

## エージェントワークベンチ UI

エージェント画面を「実行の途中経過と判断材料が常に見える作業台」にするための UI 群。

- **ワークベンチストリップ**（`ui/src/features/shell/WorkbenchStrip.tsx`）。エージェント画面のチャット上部に、プロジェクト / ブランチ / 変更ファイル数 / 安全設定（編集レビュー・シェル隔離）/ 月次予算 / コンテキスト使用率 / 承認待ち件数を 1 行で常時表示し、それぞれ設定・変更・使用状況・承認一覧へ遷移する。チャット画面には出さない。
- **実行コンソール**（`ui/src/features/chat/RunStatusBar.tsx`）。実行中の Run について、計画 → 実行 → 検証のフェーズ、エージェントの TODO 進捗（展開で全項目）、並行実行中のサブエージェントとタスク、トークン・コンテキスト・推定コスト、経過時間を表示する。承認待ち・質問待ち・予算延長待ちは警告色で示し、アクティビティを開く / 停止する操作を同じ行に置く。
- **コンテキストメーター**（`ui/src/features/chat/ContextMeter.tsx`）。コンポーザー下に最新 Run のコンテキスト占有率を表示し、クリックで使用状況パネルを開く。ウィンドウ長が不明なときは表示しない。
- **実行レシート**（`ui/src/features/chat/MessageRow.tsx` の `MessageRunLog`）。完了した Run の実行ログに、検証失敗の強調、変更ファイル一覧、差分レビューへの遷移、Run 単位の巻き戻し、失敗・中断・キャンセルした Run の最新チェックポイントからの再開、分離サブエージェント変更の取り込み案内をまとめる。
- **エージェントの準備**（`ui/src/features/chat/AgentReadiness.tsx`）。空のエージェントスレッドで、プロジェクト・モデル・検証コマンド・安全設定の状態を 4 セルで示し、各セルから担当ペインへ遷移する。
- **バックグラウンド実行とスケジュール**。タイトルバーの実行中インジケーターは件数と注意が必要な状態（承認待ち・質問待ち・一時停止）を示し、スケジュール画面には有効 / 停止中 / 次回実行 / 実行中 Run の集計を置く。
- 純粋な集計（コンテキスト占有率、トークン合計、フェーズ判定、サブエージェント抽出、worktree パッチ数）は `ui/src/lib/agentMetrics.ts` に集約する。

## UI/UX の改善（2026-12-23）

- **履歴一覧**。戻る・進むボタンを長押し、右クリック、またはフォーカスして下矢印で開く。マウスのサイドボタンでも前後に移動できる。削除待ちの会話は履歴と検索結果から除外し、取り消すと再選択できる。スクロール位置は現在の会話と履歴の合計51件までをメモリに保持する。
- **作業履歴**。アクティビティで会話内の実行を選ぶと、ツールの記録、時系列、利用可能なチェックポイントと変更ファイルを確認できる。
- **プロジェクトメモ**。プロジェクトの指示末尾に専用の見出しを付けて保存する。指示と合わせて上限は20,000文字。プロジェクトの会話でモデルに送信されるため、秘密情報は含めない。
- **変更履歴**。設定のアップデート画面で各版の主な変更を確認できる。配布時の日本語リリースノートから生成している。

- **ナビゲーション履歴（戻る / 進む）**（`ui/src/lib/ui/nav.ts`, `ui/src/lib/navBridge.ts`）。スレッド・サーフェス・ビュー・設定タブへの移動を履歴として記録し、サイドバー、コマンドパレット、実行中一覧、トレイ通知、Spotlight などどこから移動しても直前の画面へ戻れるようにした。同一ハンドラ内の連続した setter（`setSurface` → `setConversationId` → `setView`）は microtask で 1 件の履歴にまとめ、新規スレッドの初回送信で会話 ID が発行されたときは空の下書きを履歴に残さず現在地を置き換える。履歴は最大 50 件で、削除されたスレッドは `forgetConversation` で取り除く。タイトルバーの戻る / 進むボタン、`Mod+[` / `Mod+]`（Windows / Linux 向けに `Alt+←` / `Alt+→` も入力欄以外で受付）、コマンドパレットの「前の画面に戻る / 次の画面に進む」、ショートカット一覧から操作できる。
- **コマンドパレットからのファイル検索**（`ui/src/features/shell/CommandPalette.tsx`）。アクティブプロジェクトがあるとき、パレットの入力を `find_workspace_files`（140ms スロットル、上位 12 件）で検索し、「ファイル」グループとして表示する。選択するとエージェントワークスペースへ切り替えて右パネルのファイルプレビューを開く。空のクエリではワークスペースを走査しない。

## 既知の制約・補足

- Knowledge は FTS5（trigram）の語彙検索に加え、埋め込みが利用できる場合は hybrid 検索に対応（チャンクの `data` に `embedding` / `embedding_model` を保持）。ingest 後のバックグラウンド生成と起動時バックフィルを備える。
- Memory の自動生成（Run 後の抽出）は Phase 2 で実装済みだが、抽出品質の改善は継続課題。
- Windows のサンドボックスは Job Object によるプロセスツリー隔離と、コマンド文字列による
  ワークスペース外書き込みの検出（ベストエフォート）まで。OSレベルの書き込み隔離
  （AppContainer / restricted token）は portable-pty がプロセス作成属性を公開しないため未対応。
- Database at-rest encryption（SQLCipher）は未配線。設定に互換用の
  `database_encryption` キーは残るが、常に `false` として読み書きし、UI でも
  「未対応」と表示する。Codex との互換は既定値が OFF である点のみ。実データは
  平文 SQLite + 所有者限定パーミッションのみなので、OS のディスク暗号化
  （FileVault / BitLocker / LUKS）を前提とする。
- Provider プリセットは Docker 版と同じ 53 件。`cloudflare` と
  `azure-ai-foundry` はアカウント ID / リソース名を含む URL を設定するため、
  プレースホルダを書き換えて利用する。`chatgpt` はプリセットではなく、専用タブの
  非公式連携として実装している。

## ライセンス

**確定: Apache License 2.0**。リポジトリ全体の `LICENSE` が Apache-2.0 であり、
Desktop 側も `apps/desktop/LICENSE` と `apps/desktop/Cargo.toml` の `license` を
含めて Apache-2.0 に統一されている（MIT ではない）。
変更する場合はルート `LICENSE` / `NOTICE` / `apps/desktop/NOTICE` と
`apps/desktop/Cargo.toml` の `license` を同時に書き換えること。

## macOS Live Activities

macOS 27.3 以降では、実行中の Run の集約状態を 1 件の Live Activity として
メニューバー（Dynamic Island 対応 Mac ではそちらも）に表示します。

- **データ源**: トレイ・通知と同じ `mixd_core::agent_status::AgentStatusSnapshot`。
  `app/src/live_activity/model.rs` が実行中の Run（最大 3 件、要注意を先頭）を
  4 KB 以下の JSON に変換します。既定ではスレッド名・質問文・エラー文などの
  自由文を表示せず、フェーズと進捗だけを送ります。`live_activities_show_details`
  をオンにした場合のみタイトルと詳細を含めます（ツール引数や本文は常に含めません）。
- **ライフサイクル**: `app/src/live_activity/mod.rs` が開始・更新・終了を判断します。
  0 件で終了、非アクティブ時の開始は保留して次のアクティブ化／15 秒 tick で再試行、
  ユーザーが閉じた Activity は実行中 Run の集合が変わるまで再作成しません。
  更新は状態が変わったときだけ送り、stale date は 180 秒ごとに更新します。
- **ネイティブ層**: `app/macos/` に Swift の共有 Attributes、ActivityKit を呼ぶ
  静的ライブラリ（`build.rs` が `swiftc` でコンパイルしてリンク）、WidgetKit
  拡張（`build-extension.sh` が `.appex` を生成）があります。Tauri の
  `tauri.macos.conf.json` が拡張を `Contents/PlugIns/` に同梱し、
  `NSSupportsLiveActivities` を Info.plist にマージします。他 OS では no-op です。
  `build.rs` は macOS SDK 27.3+ と `swiftc` が無い環境では警告を出して
  Live Activity なしの no-op ホストにフォールバックするため、`cargo test` や
  通常の開発ビルドは古い Xcode でも通ります。強制無効化は
  `MIX_DISABLE_LIVE_ACTIVITY=1`。拡張バンドルは universal 指定でも両アーキを
  lipo して生成します。Rust と Swift の JSON 契約は
  `macos/shared/content-state.example.json` を両側で検証し、
  `bash apps/desktop/app/macos/check-contract.sh` で確認できます。
- **操作**: クリックで `mix-agent-desktop://run/<uuid>` を開き、既存の
  `agent_status::open_target` が該当 Run を表示します。
- **設定**: `live_activities_enabled`（既定オン、`Settings > Live Activities`）と
  `live_activities_show_details`（既定オフ）。オフ・セーフモード・システム設定で
  無効の場合は即終了します。設定のタイトル/詳細トグルや OS の許可状態は
  `live_activity_status`（非同期コマンド）で取得し、メインスレッドをブロックしません。
- **制限**: `tauri dev` には `.appex` がないため動作しません。バンドル版を
  `/Applications` に置いて検証してください。macOS 27.3 未満では実行時に無効化されます。
  拡張の同梱には Xcode 27.3 以降（macOS SDK 27.3+）が必要です。`desktop-release.yml` は対応する Xcode を自動選択してからビルドし、`MIX_DISABLE_LIVE_ACTIVITY=1` は `cargo` のソースビルド向けのフォールバックです（`.appex` を同梱するバンドルビルドでは無効化されません）。生成物 `macos/build/` は git 管理外です。

## 関連ドキュメント

- [`../README.md`](../README.md) — ドキュメント索引と役割の一覧
- [`../architecture.md`](../architecture.md) — プロジェクト全体と Docker 版の構成
- [`../auto-routing-spec.md`](../auto-routing-spec.md) — Auto モデル選択の共通契約
- [`../memory-spec.md`](../memory-spec.md) — 両エディション共通の Memory 契約
- [`../policy-spec.md`](../policy-spec.md) — 監査ログ・`.mix/policy.toml` ポリシー契約
- [`api-mapping.md`](api-mapping.md) — Docker 版 REST と Tauri コマンドの対応表
- [`ui-conventions.md`](ui-conventions.md) — UI プリミティブと表記の基準
- [`ui-glossary.md`](ui-glossary.md) — 日本語 UI の用語・表記ガイド
- [`update-signing.md`](update-signing.md) — アップデート署名鍵の運用
- [`coding-eval.md`](coding-eval.md) — コーディングエージェントの評価ハーネス
- [`../../apps/desktop/README.md`](../../apps/desktop/README.md) — Desktop 版の入口・セットアップ・開発手順
