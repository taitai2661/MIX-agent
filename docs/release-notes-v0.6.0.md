# MIX-agent v0.6.0

> **Desktop版はベータです。** 予期しない不具合やデータ損失の可能性があります。重要なデータは必ずバックアップしてください。

v0.6.0は、v0.5.9以降の機能追加と信頼性改善をまとめたリリースです。Desktop版ではmacOS Live Activities、Provider使用枠の金額・通貨表示、ターミナル・エディタ・Git・チャットの堅牢化を追加しました。Docker / Web版ではProvider使用枠の集計項目と使用量統計の扱いをDesktop版と揃えています。Desktop版は引き続きベータであり、macOSはApple Developer ID署名・公証なし（ad-hoc署名のみ）、Windowsインストーラーは未署名です。

## 主なハイライト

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

## Desktop版の更新方法

### v0.5.2以降

「設定 ▸ アップデート」で「更新を確認」を押し、表示された新版をダウンロードしてインストールします。

### v0.5.1以前から更新する場合

v0.5.1以前にはアップデータが入っていないため、手動でインストールしてください。v0.5.2以降のバージョンからアプリ内更新を利用できます。

### ブラウザについて

ブラウザ機能はOS標準のWebViewで動作します。WindowsはWebView2ランタイム、macOSはWKWebView、LinuxはWebKitGTKが必要です。Chrome for Testingのダウンロード・固定ピン・初回インストールは不要で、「設定 ▸ ブラウザ」からの導入操作や`<app-data>/chromium`への手動配置、`MIX_CHROMIUM_HOME`の指定は不要です（いずれも廃止済み）。

### インストーラー

- macOS: `MIX-agent-Desktop-Apple-Silicon.dmg`（arm64）／`MIX-agent-Desktop-Intel.dmg`（x86_64）
- Windows: `MIX-agent-Desktop-Windows-x64-Setup.exe`（NSIS）／`MIX-agent-Desktop-Windows-x64.msi`（WiX, en-US）
- Linux: `MIX-agent-Desktop-Linux-x64.AppImage`／`MIX-agent-Desktop-Linux-x64.deb`

ダウンロード後は `SHA256SUMS` と照合してください。

## ベータ版に関する注意

- **Desktop版はベータです。** 重要なデータは更新前にバックアップしてください。
- macOSアプリはDeveloper ID署名・公証を行っていません。初回起動時にGatekeeperの「このまま開く」確認が必要です。
- Windowsインストーラーは未署名です。SmartScreenの警告が出る場合は「詳細情報」→「実行」を選択してください。
- アップデータ署名は、Apple／Windowsのコード署名とは別の仕組みです。Gatekeeper／SmartScreenの警告は残ります。
- Desktop版のSQLiteは既定で平文です。SQLCipherは未配線のため、OSのディスク暗号化を併用してください。
- Linux ARM64、macOS universal binary、Windows ARM64は配布対象外です。

## Docker / Web版

`v0.6.0`タグから従来どおりGHCRのAMD64イメージとZimaOSストア配布物を公開します。既存環境を更新する場合は、管理画面から暗号化バックアップを取得し、DB migration後の会話・設定・Provider情報を確認してください。`web` コンテナが不要になったため、独自に `web` サービスを運用していた場合は構成を見直してください。サーバー版は単一管理者が信頼できるLAN/VPN内で利用する前提です。インターネットへ直接公開しないでください。
