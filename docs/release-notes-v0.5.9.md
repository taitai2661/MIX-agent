# MIX-agent v0.5.9

> **Desktop版はベータです。** 予期しない不具合やデータ損失の可能性があります。重要なデータは必ずバックアップしてください。

v0.5.9は、v0.5.8以降の記憶・検索基盤の拡充と、権限・セキュリティ既定値の見直しをまとめたリリースです。Desktop版ではMemory共有パック、Autoルーティングの判断記録、読み取り・検索を中心とした既定権限の緩和と認証情報へのハードフロア、ターミナルサンドボックスの既定OFF化、ブラウザの新規タブページとUIの整理を行いました。Docker / Web版ではAuto判断の監査記録と構成ガードの強化、共通契約・i18nの一元化を含みます。Desktop版は引き続きベータであり、macOSはApple Developer ID署名・公証なし（ad-hoc署名のみ）、Windowsインストーラーは未署名です。

## 主なハイライト

### Desktop版

- **Memory共有パック（v1）**: Memory項目をマシン・workspace間で持ち運ぶ単一JSON形式（`mixd-memory-pack/1`）を追加しました。`.memory-pack.json` のexport／importをTauriコマンド（`export_memory_pack` / `import_memory_pack`）とし、`packs/memory-share-pack/pack.schema.json` にスキーマ、`packs/memory-share-pack/README.md` に運用ルールを置いています。環境依存値（ベクトル・`owner_id`・`task_id` 等）は含めず、import時に新規UUIDを割り当てて `candidate` に戻します。認証情報チェックで該当項目を除外し、`--dry-run` で新規／reinforce／除外件数を確認できます。1パック上限は500件です。
- **埋め込みと検索の共通化・高速化**: MemoryとKnowledgeのベクトル書き込みを `embeddings.rs` の共通経路へ集約し、バッチ・タイムアウト・レート制限・失敗時の扱いを統一しました。CJK対応のトークナイザを純粋関数として `retrieval_tokenizer.rs` へ分離し、単体テストを追加しています。migration `0011_embedding_index.sql` でFTS5の更新トリガーに `WHEN` ガードを付け、埋め込み書き込みごとに全文を再トークナイズする問題を解消するとともに、`.docId`／`embedding_model` のインデックスを追加しました。
- **Autoルーティングの判断記録と方針v2**: プロバイダーへの1リクエストを1件の判断として `auto_decisions`（migration `0010_auto_decisions.sql`）へ保存します。候補のスコア内訳と選択／次点モデルIDを記録し、プロンプト本文は保存しません（保持期間90日、書き込み時に間欠的に古い行を削除）。`policy_version=2` では、回路遮断器（連続失敗による一時除外）、加重スコアによるタスク種別判定、暗黙フィードバック（編集・再生成・追加指示）、キャッシュトークン単価、要約ターンのコスト優先化を導入しました。両エディションで共通の契約を `docs/auto-routing-spec.md` に集約し、Docker版にも同一テーブルのmigration `0030_auto_decisions.py` を追加しました。
- **既定権限と認証情報のハードフロア**: 保存済みルールや `.mix/policy.toml` の明示指定が無い場合、読み取り・検索、`edit` による差分編集、通常のシェルコマンド、Web取得は確認なし（Allow）で動作します。一方、`files` のwrite／delete、永続メモリへの書き込み、`lsp`、`web_search` はAskを維持します。`.env*` / `.ssh` / `.aws` / `.gnupg` / `id_rsa` などの認証情報を直接触る操作はツール側のDenyをハードフロアとし、保存ルールやポリシーで上書きできません。危険コマンドやPlanモードの解除、ブラウザ／MCPツールは引き続き承認を挟みます（`docs/policy-spec.md` を更新）。
- **ターミナルサンドボックスは既定OFF**: `sandbox_terminal` は設定画面から明示的に有効化する方式へ変更しました。macOSは `sandbox-exec`、Linuxは `bubblewrap`／`firejail` でワークスペース外への書き込みを制限します。WindowsはJob Objectによるプロセスツリー隔離のみでファイルシステムの書き込み隔離は未対応のため、既定で無効です。 `MIXD_UNSANDBOXED_TERMINAL=1` でサンドボックスを明示的に無効化した場合は、起動時に警告バナー（`SandboxBanner`）を表示します。
- **Run Engineの信頼性向上**: チェックポイントから検証台帳・Todo・停滞検出・予算カウンタなどを復元し、再開後に状態が途切れないようにしました。checkゲートはエンジン自身が実行した検証コマンドでしか解除できなくなり、出力前の一時的なプロバイダ失敗は最大3回バックオフ付きで再試行します。要約器が失敗した場合はツール結果から古いターンを削る抽出圧縮へフォールバックし、フル履歴を送らないようにしています。Runの上限は90分で、承認待ちTTLは残り予算を超えません。
- **ブラウザの隔離とスクリーンショット**: `evaluate` 実行中はホストだけが知るトークンで同一オリジン限定モードに切り替え、private/loopbackアドレスや `javascript:` / `file:` への遷移をブロックします。フルページスクリーンショットはmacOSで利用可能です（16,000px / 16セグメントが上限、超過時は `truncated` を明示。Windows / Linuxは未実装）。`browser_stop` コマンドも追加しました。
- **ブラウザとシェルUIの整理**: ブラウザに新規タブページ（`BrowserNewTabPage`）とタブのプレゼンス表示・キーボード操作を追加し、ウィンドウ非表示時の描画を抑える `useBrowserOcclusion` を導入しました。シェル側ではタイトルバー／ステータスメニュー／パネルタブストリップ／承認インジケーターを整理し、承認バナー（`ApprovalBanner`）を廃止しました（設定 `approval_display` は `status` のみに正規化されます）。`@` 補完（file / skill / agent / memory）とエラー境界（ErrorBoundary）を追加し、パネル単位の障害がアプリ全体を止めないようにしています。ツール呼び出しはグループ行（`ToolGroupRow`）で表示し、TodoListItemsやMessageRowを追加しました。
- **信頼性・セキュリティの検査を強化**: Runのチェックポイント状態、信頼性ループ、SSRFリダイレクト、シークレットのシンボリックリンク、スキルallowlist、ツール既定値、MCP権限、リスクの抜け穴など、多数の回帰テストを追加しました。共通のredact／truncateヘルパを `redact.rs` に集約し、秘密情報のマスキングを統一しています。秘密情報ストアのArgon2鍵導出を `secrets_kdf.rs` へ分離しました（既存の暗号化値はそのまま復号できます）。Cargo依存監査用の `deny.toml` と、バンドルサイズをWeeklyにチェックする `check-bundle-budget.mjs` も追加しています。

### Docker / Web版

- **Auto判断の監査記録**: Desktop版と同じく、プロバイダーリクエストごとの判断を `auto_decisions`（migration `0030_auto_decisions.py`）へ保存します。プロンプトは保存せず、オフライン再生とAuto診断の入力として使います。ユーザー意図のみを分類に使い、system promptやツール出力はトークン会計と切替判定の証拠に留めます。方針v2ではモデル切替回数とマージンを制限し、要約ターンはコスト優先（frontierモデルを除外）です。共通契約は `docs/auto-routing-spec.md` に一本化しました。
- **実行中指示（Steering）と推論強度**: `GET/POST /api/v1/runs/{key}/steering*` 系エンドポイントを追加し、Run実行中に追加指示の投入・編集・削除ができるようになりました（最大50件）。WebのコンポーザにもSteering Queueを追加しています。メッセージ送信時に `reasoning_effort`（low〜max）を今回だけ上書きできます。
- **モデルカタログの自動更新**: Providerのモデル一覧を6時間ごとに再取得し、失敗時は5分から最大1時間まで指数バックオフで再試行します。空カタログは失敗として扱い、ChatGPT連携はログイン完了まで待ちます。
- **メトリクスの型変更（注意）**: レイテンシをsummaryからhistogram（`mix_http_request_duration_seconds_bucket`）へ変更しました。既存のダッシュボード／アラートは `_sum` / `_count` から `_bucket` への更新が必要です。メトリクスは `<config.DATA>/metrics.json` へ5秒間隔・scrape時・終了時に原子的に保存され、起動時に復元されます。
- **構成ガードとセキュリティ文書**: `scripts/check-compose-prod.py` を追加し、`POSTGRES_HOST_AUTH_METHOD=trust` がtest／previewプロファイル以外に現れないこと、Dockerソケットプロキシの分離と `MIX_METRICS_PUBLIC` の既定OFFを検査します。`SECURITY.md` にソケットプロキシで許可される操作範囲（create/start/stop/restart）と想定される脅威を明記しました。ベースイメージ（Python / PostgreSQL / docker-socket-proxy）はメジャー固定の浮動タグへ変更し、`docker compose pull` でセキュリティ修正を取得できるようにしました（GHCRのアプリイメージはdigest固定を維持）。主要サービスにはTCP healthcheckを追加しています。
- **マルチアーキ配布とSBOM**: GHCRの8イメージをAMD64に加えてARM64でもビルド・配布します。プッシュ済みイメージをTrivyでHIGH/CRITICALスキャンし、修正可能な脆弱性は公開をブロックします。GitHub ReleaseにはPython / Rust / Web / DesktopのCycloneDX SBOMを添付し、`SHA256SUMS` はGitHub Artifact Attestationで検証できます。
- **共通契約・i18nの一元化**: `packages/tool_contracts/chatgpt.json`、`packages/i18n/en.shared.json`、`packages/greeting-core/*`、`scripts/sync-*.py`、`scripts/_contract.py` を追加し、ChatGPT/Codex契約・挨拶文言・i18n・Runステータスの生成物を単一の管理元から同期します。`scripts/check-thresholds.py` と `thresholds.yaml` で予算値を一元管理しています。
- **開発・公開まわりの整備**: 環境変数リファレンス `.env.example`、Issue／PRテンプレート、`make check` 用のMakefileを追加し、`CONTRIBUTING.md` とリリースチェックリストを更新しました。

## ChatGPT連携について（重要）

ChatGPT／Codex連携はOpenAIの公開APIではなく、Codex CLIが使う非公開バックエンドを利用する**非公式**機能です。仕様変更やブロックにより予告なく動作しなくなる可能性があります。利用は自己責任で行い、組織のポリシーを確認してください。既定では無効で、設定で明示的に有効化した場合だけ表示されます。

## Desktop版の更新方法

### v0.5.2以降

「設定 ▸ アップデート」で「更新を確認」を押し、表示された新版をダウンロードしてインストールします。

### v0.5.1以前から更新する場合

v0.5.1以前にはアップデータが入っていないため、手動でインストールしてください。v0.5.2以降のバージョンからアプリ内更新を利用できます。

### ブラウザについて

ブラウザ機能はOS標準のWebViewで動作します。WindowsはWebView2ランタイム、macOSはWKWebView、LinuxはWebKitGTKが必要です。Chrome for Testingのダウンロード・固定ピン・初回インストールは不要です。

### インストーラー

- macOS: `MIX-agent-Desktop-Apple-Silicon.dmg`（arm64）／`MIX-agent-Desktop-Intel.dmg`（x86_64）
- Windows: `MIX-agent-Desktop-Windows-x64-Setup.exe`（NSIS）／`MIX-agent-Desktop-Windows-x64.msi`（WiX, en-US）
- Linux: `MIX-agent-Desktop-Linux-x64.AppImage`／`MIX-agent-Desktop-Linux-x64.deb`

ダウンロード後は `SHA256SUMS` と照合してください。

## ベータ版に関する注意

- **Desktop版はベータです。** 重要なデータは更新前にバックアップしてください。
- 既定権限の変更により、読み取り・検索・通常のコマンドなどは確認なしで実行されます。必要に応じて `permission_rules` や `.mix/policy.toml` でAsk／Denyへ戻してください。
- 承認表示はステータスバーとドロワーに統一されました。`approval_display=banner` は読み取り時に `status` へ正規化されます。
- ターミナルサンドボックスは全プラットフォームで既定OFFです。OSサンドボックスが利用可能でも、設定画面で明示的に有効化するまで適用されません。Windowsではファイルシステムの書き込み隔離は行われません。
- macOSアプリはDeveloper ID署名・公証を行っていません。初回起動時にGatekeeperの「このまま開く」確認が必要です。
- Windowsインストーラーは未署名です。SmartScreenの警告が出る場合は「詳細情報」→「実行」を選択してください。
- アップデータ署名は、Apple／Windowsのコード署名とは別の仕組みです。Gatekeeper／SmartScreenの警告は残ります。
- Desktop版のSQLiteは既定で平文です。SQLCipherは未配線のため、OSのディスク暗号化を併用してください。
- Linux ARM64、macOS universal binary、Windows ARM64は配布対象外です。

## Docker / Web版

`v0.5.9`タグから従来どおりGHCRのAMD64イメージとZimaOSストア配布物を公開します。既存環境を更新する場合は、管理画面から暗号化バックアップを取得し、DB migration（`0030_auto_decisions`）後の会話・設定・Provider情報を確認してください。サーバー版は単一管理者が信頼できるLAN/VPN内で利用する前提です。インターネットへ直接公開しないでください。
