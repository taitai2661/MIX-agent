# MIX-agent v0.6.1 merry christmas

> **Desktop版はベータです。** 予期しない不具合やデータ損失の可能性があります。重要なデータは必ずバックアップしてください。

メリークリスマス！ 今回は、作業中のファイルや実行履歴をチャットから確認しやすくしました。

## 主なハイライト

- **チャットの作業状況**　プロジェクトの情報、コンテキストの使用量、各回答の実行ログを確認できます。
- **ファイルのプレビュー**　最近編集したファイルを探し、内容をプレビューできます。
- **Docker / Web版の使用量レポート**　プロンプトのキャッシュ利用率や読み書きのトークン数を確認できます。
- **変更履歴**　Desktop版の設定から各バージョンの主な変更を読めます。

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

`v0.6.1`タグから従来どおりGHCRのAMD64イメージとZimaOSストア配布物を公開します。既存環境を更新する場合は、管理画面から暗号化バックアップを取得し、DB migration後の会話・設定・Provider情報を確認してください。`web` コンテナが不要になったため、独自に `web` サービスを運用していた場合は構成を見直してください。サーバー版は単一管理者が信頼できるLAN/VPN内で利用する前提です。インターネットへ直接公開しないでください。
