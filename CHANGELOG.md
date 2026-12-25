# CHANGELOG

## v0.6.1

- **チャットの作業状況**　プロジェクトの情報、コンテキストの使用量、各回答の実行ログを確認できます。
- **ファイルのプレビュー**　最近編集したファイルを探し、内容をプレビューできます。
- **Docker / Web版の使用量レポート**　プロンプトのキャッシュ利用率や読み書きのトークン数を確認できます。
- **変更履歴**　Desktop版の設定から各バージョンの主な変更を読めます。

## v0.6.0

### Desktop版

- **macOS Live Activities**: macOS 27.3以降で、実行中のRunの集約状態（最大3件、要注意を先頭）をメニューバー（Dynamic Island対応Macではそちらも）に1件のLive Activityとして表示します。既定ではスレッド名・質問文・エラー文などの自由文を含めずフェーズと進捗のみを送信し、`live_activities_show_details`をオンにした場合だけタイトルと詳細を含めます（ツール引数や本文は常に非表示）。クリックで該当Runを開きます。設定は`Settings > Live Activities`から有効化・詳細表示を切り替えられ、オフ・セーフモード・システム設定で無効の場合は即終了します。`tauri dev`では動作せず、バンドル版を`/Applications`に置いて確認してください。拡張の同梱にはXcode 27.3以降（macOS SDK 27.3+）が必要で、`desktop-release`は対応Xcodeを自動選択します。なお、GitHub-hostedのmacOSランナーにXcode 27.3以降が無い環境でビルドされた配布物では拡張は同梱されず、アプリはLive Activityなしのno-opホストにフォールバックします（Xcode 27.3以降でのソースビルドでは拡張が同梱されます）。ソースビルドでは`MIX_DISABLE_LIVE_ACTIVITY=1`でLive Activityなしのno-opホストにフォールバックできます。
- **Provider使用枠の使用額・通貨表示**: OpenCode Go / OpenCode Zen / OpenRouterの使用枠カードに、枠ごとの`used_amount`・`limit_amount`・`currency`を表示するようになりました。Python版とRust版でキャッシュ仕様（TTL 60秒、レート制限・一時失敗のネガティブキャッシュ20秒、強制更新は両方を無視）とエラー対応（認証失敗は401ではなく403、レート制限429、未対応422、失敗502）を統一し、`scripts/check-quota-parity.py`で差分を検出します。キャッシュキーはBase URLとAPIキーのSHA-256を含み、エンドポイント変更時に古いホストのスナップショットを返しません。
- **ターミナルの堅牢化**: PTYの寿命をタブに紐づけ、右パネルの別タブへ切り替えて`TerminalPane`がunmountされてもシェルは終了せず、再マウント時にリングバッファから再開します。読み出しの一時失敗は指数バックオフで再試行してUIに警告し、書き込みタイムアウト時はそのセッションを破棄して次回に新規起動します。プロセスグループ終了はSIGHUP/SIGTERMの短い猶予後にSIGKILLし、回収済みPIDへはsignalしません。
- **エディタ・ファイル・Gitの改善**: コードエディタの保存応答到着後も新しい編集を失わないようにし、下書きはデバウンス保存とblur時のフラッシュでpathごとに保持して保存失敗をUIへ表示します。チェックアウト・pull・stash pop後にワークスペースのファイルクエリを無効化します。Gitコマンドは環境変数とネットワーク設定を隔離し、取り込みパッチのパス検証（秘密情報パス・traversal・symlink・複数ファイルパッチ）を強化しました。
- **チャット・ツールの改善**: メッセージ単位ロールバックで削除対象のRun選択を解除し、関連クエリ（メッセージ・Run・Tool呼び出し・会話・使用量・診断・Git状態）を無効化し、処理中の二重実行を防ぎます。worktree変更の取り込みは処理中の多重実行を防ぎ、Problemsパネルはファイル切替中も前の診断を表示し、live診断エラーを履歴より優先して表示します。使用量サマリーは停止・ロールバック・フィードバック後に再取得されます。
- **Docker / Web版の使用量統計**: サブスクリプション扱いのプリセット（ChatGPT / OpenCode Go）はAPI作成・更新時に`billing_mode = subscription`が付き、呼び出しは`pricing_source = subscription`、コスト$0として集計し、「価格未設定」と分けて表示します。混在する集計行はサブスクリプション表示にせず、未設定価格のリクエストも別途計上します。

### 前回リリースまでに含まれる主な機能

- **ヘッドレス実行（CLI） / `--doctor` / `mixd serve` / セーフモード**、**OS標準WebViewブラウザ**、**Autoルーティングの判断理由とフィードバック**、**二段階承認と既定権限の見直し**、**監査ログとポリシー契約**、**マルチウィンドウ**、**SPA配信の整理**などはv0.5.8 / v0.5.9で追加済みです。詳細は過去のリリースノートと各ドキュメントを参照してください。
- **ChatGPT連携について（重要）**: ChatGPT／Codex連携はOpenAIの公開APIではなく、Codex CLIが使う非公開バックエンドを利用する**非公式**機能です。仕様変更やブロックにより予告なく動作しなくなる可能性があります。利用は自己責任で行い、組織のポリシーを確認してください。既定では無効で、設定で明示的に有効化した場合だけ表示されます。

## v0.5.9

- **ターミナル / エディタ / Git / チャットの堅牢化**: 永続PTYの再接続、エディタの下書き保存、Git取り込み時のパス検証、ストリーミング表示と停止・ロールバック周りの修正を段階的に取り込みました。
- **Provider使用枠の集計**: OpenCode Go / Zen / OpenRouter の使用枠取得とキャッシュ、エラー分類を Desktop 版と Docker / Web 版で揃えました。
- **Docker / Web版の依存関係とテスト**: 認証・バックアップ・通信制御まわりのテストを拡充し、CI のパリティ検査を追加しました。

## v0.5.8

### Desktop版

- **ヘッドレス実行（CLI）**: インストール済みバイナリでウィンドウを開かずに Run Engine を実行できます。`MIX-agent Desktop run -C ~/src/app --json --yes "失敗しているテストを直して"`（`mix-agent run` エイリアス可）のように使い、標準入力からタスクを渡すこともできます。`--json` は Run イベントを NDJSON で出力し、末尾に `result` を1行出します。`--model` / `--provider` の指定、`--yes`（承認の自動化）、`--keep`（会話・Run の保持）に対応し、終了コードは `0` 成功 / `1` 失敗 / `2` 引数エラー / `130` キャンセルです。
- **`--doctor` と `mixd serve`**: `--doctor` はデータディレクトリの書き込み可否、DBの schema version と `quick_check`、秘密情報バックエンドの到達性を読み取り専用で確認します（`--json` で機械可読）。`mixd serve` はヘッドレスなHTTP/SSEブリッジで、トークン（`MIX_SERVE_TOKEN` / 0600の `serve.token`、既定では `--token` なし）、Origin／Host検査、承認の inbox・決定・回答・キャンセル・Runイベント・Scheduled Job のルートを提供します。
- **セーフモード**: `--safe-mode` で起動すると、MCP接続・ブラウザツール・スケジュール・Spotlight索引・ローカルランタイムの自動起動を無効化します。壊れたMCP設定や常駐プロセスで起動できなくなったときの復旧用で、起動中はヘッダーにバナーが表示されます。
- **ブラウザはOS標準WebViewへ移行**: WindowsはWebView2、macOSはWKWebView、LinuxはWebKitGTKのネイティブ子WebViewを使用します。Chrome for Testingの同梱・初回ダウンロード・固定ピン、`MIX_CHROMIUM_HOME` による手動配置はすべて廃止されました。ダウンロードやシステムChromeへのフォールバック手順は不要です。
- **Autoルーティングの選択理由とフィードバック**: `autoSelection.reason` を `auto_reason` としてメッセージ表示へ渡し、モデル名の隣の `Auto` バッジ（ツールチップ／読み上げ名）で理由を確認できます。Auto回答のメッセージに 👍／👎 を付けられるようになり、評価は経過時間を考慮した集計（`message_feedback`）に反映されます。共有回路遮断器（連続失敗での一時除外）、ローカルランタイムの起動待ち、追加指示・再生成・編集からの暗黙フィードバックも利用できます。
- **ターミナルと承認の強化**: 右パネルの「ターミナル」から永続PTYシェルを直接操作でき、出力が実行中からストリーミング表示され、`Ctrl-C` で停止できます。設定 `sandbox_terminal` でシェルをOS機能により隔離できます（macOSは `sandbox-exec`、Linuxは `bubblewrap`／`firejail`、WindowsはJob Objectによるプロセスツリー隔離に加え、ワークスペース外への明示的な書き込みをコマンド文字列で拒否）。ただしOSレベルでのファイル書き込み隔離ではなく、実行時に組み立てるパスはすり抜けるため、完全な隔離には別ユーザー実行やWSL2 / Dockerの利用が必要です。`rm -rf /`・`curl … | sh`・`sudo`・`git push --force`・認証情報の読み出しなどの危険なコマンドは二段階承認となり、「常に許可」には保存できません。
- **既定権限と承認表示の見直し**: 保存済みルールや明示的なポリシー（ルール／`[defaults] decision`）が無い場合、読み取り・検索・`edit` による差分編集・通常のシェルコマンド・Web 取得は `Allow` で実行されます。`files` の `write` / `delete`、永続メモリへの書き込み、`lsp`、`web_search` は `Ask` を維持します。`files` / `edit` の認証情報パスにはツール側の `Deny` をハードフロアとして適用し、保存ルールやポリシーファイルでは上書きできません。`terminal` で認証情報を読み出すコマンドは危険と分類され、明示的な承認が必要です。新設定 `approval_display`（`status` 既定 / `banner`）で承認の表示面（実行状況バーの承認アクション／会話上部のバナー）を選べます。会話中の承認カードはいずれの設定でも表示されます。
- **コーディングツールとUIの拡充**: ユーザーへ質問する `ask_user` と `QuestionCard`、計画ツール、メッセージ評価（`PUT /api/v1/messages/{key}/feedback`）、実行中の追加指示（Steering Queueの表示・編集・削除）、Tool呼び出し履歴（Rust側で redact、最新2000件）、Skillのrevision一覧・復元、Skillの一意制約マイグレーションを追加しました。音声入力（Web Speech API）、Problemsパネル（LSP診断）、通知のクリックで対象へ移動、コマンドパレットの使用履歴、設定項目の検索アンカー、ANSI描画、UXイベント計測（ローカル完結）、デザイントークン／a11yゲート、コーディングエージェント評価ハーネスも整備しています。
- **監査ログとポリシー契約**: ハッシュチェーンで改ざんを検出する追記専用の `audit_log`（migration `0008`）、保持期間のアーカイブ・削除経路、`.mix/policy.toml` のポリシー契約（`docs/policy-spec.md`）を追加しました。起動時のチェーン検証はGUI／`serve`の両起動時に配線済みで、失敗はログとDiagnosticsの警告に昇格します（`verify_on_startup` は既定OFF）。DBは平文です。
- **マルチウィンドウ**: 「ファイル ▸ 新しいウィンドウ」（`⌘⇧N` / `Ctrl+Shift+N`）、トレイ、コマンドパレットから2つ目のウィンドウを開けます。バックエンドは共有されるため、別々のスレッドを並べて比較できます。
- **DB暗号化の状態を明確化**: 既定は所有者のみ読み書き可能な平文SQLite（0600）です。Codex と互換なのは既定値が OFF である点のみで、保存時暗号化そのものに互換性はありません。`db.master` の生成経路はありますがSQLCipherは接続に配線されていないため、設定・診断画面は「このビルドでは未対応」と表示し、`db_encrypted` は常に `false` です。保存データの保護はOSのディスク暗号化（FileVault / BitLocker / LUKS）に依存します。

### Docker / Web版

- **SPA配信の整理**: Docker Compose の `app` サービスがビルド済みSPAを配信する構成になり、`web` コンテナを削除しました。
- **Providerプリセットを追加**: 52種類から53種類へ拡充しました。
- **認証・通信制御の強化**: 総当たり試行の回数をDB（`attempt_counters`、migration `0029_attempt_counters`）で管理し、再起動や複数ワーカーをまたいで維持します。リバースプロキシ配下では `MIX_TRUSTED_PROXIES`（`FORWARDED_ALLOW_IPS` も可）で信頼するプロキシを指定し、ログイン抑制と `/metrics` のアクセス判定に正しいクライアントIPを使います。OAuthのCIMDメタデータはHTTPSかつ同一オリジンに限定し、リダイレクトを追跡しないようにしました。承認時のリスク確認（確認なしの許可は422、高リスクの「常に許可」は拒否）、通信許可ドメインの厳格検証（IPリテラルは拒否）、`network_mode=none` の尊重、MCPごとの `source policy` がグローバル設定より優先される挙動を明文化しています。
- **会話データの取得とバックアップ**: メッセージとTool呼び出しは最新ページを上限付きで取得し、対応するRunも同じページに揃えました。承認時のリスクAck、プロジェクトドキュメント読み出しのブロッキングプールへの移動、バックアップの行数事前カウントと上限（256MB）早期拒否、バッチ読み出し、`MIX_KEY_VERSION` による暗号化キーのバージョン管理に対応しました。
- **コンテナ構成**: ホストのDocker Socketは直接マウントせず、隔離された `docker-socket-proxy` 経由でMCP管理コンテナのみがアクセスします。検証ログや計画書の文書を削除し、現行仕様へ集約しました。

## v0.5.7

### Desktop版

- **Autoルーティングの土台（Phase 0〜1＋Phase 2の一部）**: ターン単位の計測（TTFT / 所要時間 / 失敗種別）を `TurnPerformance` として記録し、`auto_model_stats` 集計テーブル（migration `0006_auto_stats.sql`）へUPSERTします。`ProviderErrorKind` による失敗分類（rate_limit / provider_5xx / timeout / auth / context_overflow等）をエンジン境界で付与し、`auto_priority`（balanced / speed / quality / cost）と `auto_fallback_attempts`（0〜2、既定1）設定を追加しました。最初の出力前の失敗に限り最大2件まで別モデルへ切り替えます。選択理由UIは当時未着手でした（回路遮断器・ローカル起動待ち・暗黙フィードバックは v0.5.8 で追加）。
- **アプリ層の分割**: `app/src/lib.rs`（約2100行）を `adapters` / `app_run` / `providers` / `startup` / `state` / `tests` と `commands/conversations/` ディレクトリへ分割し、起動・状態・実行経路を見通せる形にしました。
- **プロバイダー探索の分割**: 単一ファイルの `discovery.rs`（約2200行）を `discovery/mod.rs`＋`scan` / `enrich` / `models` / `runtimes` / `install` / `urls` / `tests` に分割しました。挙動の変更はありません。
- **信頼性とエンジン計測**: `reliability.rs` の分類・クールダウン整理、`engine/execute_turn.rs` での計測点追加、`finish.rs` / `execute.rs` での運搬、`engine_loop` テストの更新を行いました。
- **サイドバーの整理**: スレッド一覧を `ThreadList` / `threadGroups` に切り出し、日時グループ表示とテスト（`Sidebar.test.tsx`、`ActivityPanel.test.tsx`）を追加しました。
- **設定UI**: `GeneralSettings` にAuto優先度の選択肢を追加し、i18n（en/ja）と設定バリデーションを揃えました。

### Docker / Web版

- **会話APIの整理**: `routes_conversations.py` から詳細系を `routes_conversation_detail.py` へ分割しました。一覧取得はPostgreSQL側でページングし、`limit` の既定を無制限（`None`）から上限500に変更しました。長時間運用でサイドバー読み込み時に全件を返す問題を防ぎます。停止Runに伴うブラウザ切断失敗は `LOGGER.debug` へ記録するのみとしました。
- **記憶APIの分割**: `memory/service.py`（約1400行）を `common` / `lifecycle` / `recall` / `links` に分割し、取得・保存・リンクの責務を分けました。`check-memory-parity.py` の対象に合わせ、Desktop/Webの仕様差分を検出できるようにしています。
- **Webサイドバー**: `AppSidebar` / `sidebarConfig` と `lib/conversations.ts`（＋単体テスト）を追加し、50件ずつのカーソルページングとFTS検索に合わせた取得へ寄せました。`e2e/conversations.spec.ts` を追加しています。
- **OpenAPI生成物の更新**: FastAPIバージョンを0.5.7へ上げ、`docs/openapi.json` を再生成しました（新設の詳細系エンドポイントを含む）。
- **運用・検証の追加**: `compose.yaml` の見直し、`scripts/check-async-db.py` の新設、マイグレーションのアップグレード試験（`test_migration_upgrade.py`）、エラー文言i18nチェックの拡張を行いました。
- **ストア配布物**: `scripts/render_zimaos_compose.py` に `v0.5.7` メタ（`update_at: 2026-11-08`）を追加し、`apps/MIX-agent/docker-compose.yml` を再生成しました。GHCRイメージタグはすべて `v0.5.7` です。
