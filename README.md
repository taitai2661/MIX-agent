<div align="center">

# MIX-agent

**ローカル・セルフホストのための AI ワークスペース**

[![CI](https://github.com/taitai2661/MIX-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/taitai2661/MIX-agent/actions/workflows/ci.yml)
[![Release](https://github.com/taitai2661/MIX-agent/actions/workflows/release.yml)](https://github.com/taitai2661/MIX-agent/actions/workflows/release.yml)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Docker](https://img.shields.io/badge/docker--compose-2496ED?logo=docker&logoColor=white)](compose.yaml)

日本語 | [English](README.en.md)

</div>

---

MIX-agent は、外部のクラウドサービスに依存せず、自分のマシンまたは信頼できるネットワーク内で安全に AI を活用するためのワークスペースです。

本リポジトリでは、利用シーンに合わせて **Desktop 版** と **Docker 版** の 2 つのエディションを提供しています：

- **Desktop 版**: **「OpenCode のように自律動作するデスクトップ・コーディングエージェント」**。手元のローカル PC でコード探索・計画・複数ファイル編集・永続 PTY ターミナルでのテスト＆修正ループを直接回せる開発相棒（Tauri 2 + Rust + React）。Docker 不要でインストーラーから即座に起動できます。
- **Docker 版**: **「自宅サーバー（自宅鯖）や NAS でチャット AI を自己ホストしたい」** ニーズに応えるセルフホストサーバー（FastAPI + PostgreSQL + React）。24時間稼働させ、Web ブラウザ経由でスマホやタブレット、ノート PC など家中からアクセスできます。

> [!NOTE]
> **開発ステータス**: 初期開発版です。インターネットへの無制限な一般公開や、不特定多数のマルチテナント利用、悪意ある未知のコードを安全に実行する用途には使わないでください。

---

## どっちを選ぶべき？（エディション比較）

「ローカル PC で OpenCode のようにコーディングやファイル作業を自律実行させたいか」「自宅鯖でプライベート AI を常時ホストしたいか」など、用途に合わせて選択してください。

| 比較項目 | Desktop 版 (`apps/desktop`) | Docker 版 (`apps/server`, `apps/web`) |
| :--- | :--- | :--- |
| **主な用途・役割** | **デスクトップ・コーディングエージェント（OpenCode のように動作）**<br>ローカル PC でのコード探索・差分編集・ビルド/テスト実行・作業支援 | **自宅鯖でのチャット AI 自己ホスト**<br>24時間常時稼働、LAN/VPN 共有、NAS(ZimaOS/CasaOS)、HomeLab |
| **得意なタスク** | リポジトリ探索・コード編集・ターミナル実行（git/npm/test） | チャット会話・Web調査・長時間のバックグラウンド自律タスク |
| **アクセス元** | インストールした PC 単体（ネイティブ GUI） | **Web ブラウザ**（スマホ・タブレット・PC 等からアクセス） |
| **稼働形態** | PC 起動時のみ（手軽なネイティブ起動） | **自宅鯖で 24 時間常時稼働**（バックグラウンド実行） |
| **導入の手軽さ** | ⭐⭐⭐ **極めて簡単**（Docker 不要）<br>Releases からインストーラーをダウンロードして起動 | ⭐⭐ **標準**（Docker 環境が必要）<br>`git clone` 後に `docker compose up -d` で起動 |
| **ユーザーインターフェース** | OS ネイティブウィンドウ、差分プレビュー、システムトレイ | Web ブラウザ（レスポンシブ UI） |
| **技術スタック** | Tauri 2 + Rust + React 19 | FastAPI (Python) + PostgreSQL + React 19 |
| **プロセス構成** | 単一バイナリ + tokio in-proc（ブラウザは Tauri 子 WebView） | Docker Compose（app, db, runner, proxy コンテナ群。SPA は app が配信） |
| **データ・秘密情報の保存** | ローカル SQLite (WAL/FTS5) + AES-GCM 暗号化ファイル（macOS は `.master_seed`、Windows は Credential Manager） | PostgreSQL + AES-GCM 暗号化（Docker ボリューム） |
| **端末・ファイル操作** | ローカルマシンのファイルを直接編集、**永続 PTY シェル** | マウントされた `/project` や専用コンテナ内での操作 |
| **ブラウザ操作** | アプリ内のネイティブ子 WebView を共有操作 | execution-runner コンテナ内の Playwright |
| **セキュリティ・境界** | OS ユーザー権限。**操作単位の承認ルール**（パス/コマンド等）。ターミナル隔離は macOS / Linux では既定ON（`sandbox-exec` / `bubblewrap` が利用可能な場合。設定でOFF可）。Windows はプロセス隔離のみで既定OFF | コンテナによるプロセス・ネットワーク隔離（egress-proxy） |

---

## 導入・起動方法

### Desktop 版で起動（デスクトップ・コーディングエージェント）

Docker や複雑なサーバー設定なしで、OpenCode のようにローカル PC のワークスペースで直接コーディング支援やファイル作業を実行できます。

#### 1. インストーラーから導入（推奨）

[GitHub Releases](https://github.com/taitai2661/MIX-agent/releases) からお使いの OS に合わせた最新インストーラーをダウンロードします：

- **macOS**:
  - Apple Silicon (M1/M2/M3/M4): `MIX-agent-Desktop-Apple-Silicon.dmg`
  - Intel Mac: `MIX-agent-Desktop-Intel.dmg`
  - *インストール手順*: `.dmg` を開き、`MIX-agent Desktop` を `Applications` フォルダへドラッグ＆ドロップします。
  - *初回起動（Gatekeeper）*: Apple Developer ID による署名・公証は行っていません（Apple Silicon で起動できるよう ad-hoc 署名のみ付与しています）。初回起動時に「Apple は“MIX-agent Desktop”を検証できませんでした」と表示された場合は、**システム設定 ▸ プライバシーとセキュリティ** を開き、「このまま開く」をクリックしてください。macOS 14 以前は、アプリアイコンを Control キーを押しながらクリックして「開く」でも起動できます。
  - *「壊れているため開けません」と表示された場合*: ダウンロードが不完全か、`SHA256SUMS` と一致していない可能性があります。再ダウンロードとチェックサム照合を行ってください。チェックサムが一致しているのに起動できない場合は、ターミナルで `xattr -dr com.apple.quarantine "/Applications/MIX-agent Desktop.app"` を実行してから再度開いてください。
  - *v0.5.0 の既知の問題*: v0.5.0 の macOS 版はアプリバンドルへの ad-hoc 署名が欠けており、「壊れているため開けません」と表示されることがあります。v0.5.1 で修正済みです。v0.5.0 を使う場合は上記の `xattr` コマンドを実行してください。
- **Windows (x64)**:
  - v0.5.1からWindows x64インストーラーを配布します。v0.5.0の配布物はmacOSのみです。
  - 推奨: `MIX-agent-Desktop-Windows-x64-Setup.exe`（NSIS。日本語/英語、ユーザー単位インストール）
  - `MIX-agent-Desktop-Windows-x64.msi`（英語。組織配布向け）
  - *対応 OS*: Windows 10 1809 以降 / Windows 11
  - *WebView2*: 初回インストール時にブートストラップが導入を試みます。WebView2 が未導入の場合はインターネット接続が必要です。
  - *Windows SmartScreen の注意*: 未署名のため「Windows によって PC が保護されました」と表示される場合があります。「詳細情報」→「実行」を選択してください。
  - *ターミナル / Git*: [Git for Windows](https://gitforwindows.org/)（Git Bash）を推奨します。未導入の場合、ターミナルは PowerShell にフォールバックしますが、POSIX コマンド（`ls` / `grep` など）や Git 連携の一部は使えません。
- **Linux (x64)**:
  - v0.5.2から`AppImage`と`deb`を配布します。
  - AppImageはアプリ内更新（設定 ▸ アップデート）に対応します。新しい版は起動時に自動でダウンロードされ、アプリを終了したときに適用されます（再起動は手動）。debはパッケージ管理下のため、GitHub Releasesから手動で更新してください。

ダウンロード後は、Release に添付された `SHA256SUMS` とファイルのチェックサムを照合してください。

#### 2. ソースコードから起動・ビルド

Rust (1.91+)、Node.js (22+)、pnpm を使用します。

```sh
# 依存関係のインストール（Web / Desktop はそれぞれ独立した lockfile を使います）
pnpm install
pnpm run setup

# デスクトップ版の起動（開発モード）
pnpm desktop:dev

# 現在の OS 向けインストーラーのローカルビルド
# macOS: .dmg / Windows: NSIS + MSI / Linux: AppImage + deb
pnpm desktop:build

# macOS 向け .dmg のみをビルド
pnpm desktop:build:dmg
```

詳細な設定やアーキテクチャは [`apps/desktop/README.md`](apps/desktop/README.md) を参照してください。

---

### Docker 版で起動（自宅鯖・セルフホスト）

自宅サーバー、HomeLab、NAS（ZimaOS/CasaOS）等で 24 時間常時稼働させ、自分専用のプライベートなチャット AI / 自律エージェント環境を自己ホストできます。外部クラウドに会話ログを預けることなく、宅内 LAN や VPN 経由でスマホや PC からブラウザで快適にアクセスできます。

Docker Desktop、または Docker Engine と Compose v2 を用意します。
リポジトリを clone して直下で起動するだけで、追加の設定ファイル作成なしですぐに立ち上がります。

```sh
git clone https://github.com/taitai2661/MIX-agent.git
cd MIX-agent
docker compose up -d --build
```

起動後、ブラウザで [http://localhost:8080](http://localhost:8080)（自宅鯖の場合は `http://<自宅鯖のIP>:8080`）を開いて初期管理者アカウントを作成します。
自宅鯖ローカルで動作する Ollama / LM Studio / vLLM 等に接続する場合、Docker 内からはホストマシンの `localhost` ではなく `host.docker.internal` を使用します。

#### プロジェクトフォルダの接続

作業対象のリポジトリを `/project` にマウントすると、そのフォルダの `AGENTS.md`（または `CLAUDE.md`）が指示書として自動読み込みされます：

```sh
MIX_PROJECT_DIR=/path/to/your/repo docker compose up -d
```

#### 更新とバックアップ

```sh
git pull --ff-only
docker compose up -d --build
```
データは Docker ボリュームに安全に保存されます（`docker compose down -v` はボリュームを消去するため実行しないでください）。更新前に Web 管理画面から暗号化バックアップを取得することを推奨します。

---

## 主な機能（コア機能）

どちらのエディションでも、AI 実行エンジンとして高度な自律性と豊富な連携機能を備えています：

### 1. Chat / Thinking / Agent の 3 つのモード
- **Chat**: 素早い対話と必要に応じた検索・作成。思考や Tool Calling が未対応のモデルでも通常対話が可能。
- **Thinking**: Reasoning（思考）対応モデルの能力を引き出し、論理的な思考ステップを経てタスクを実行。
- **Agent**: 長時間の作業を自律完遂するための実行ループ。チェックポイント保存、停滞検知と自己修復、厳格な検証ループ、予算動的調整に加え、**編集後の自動整形（format_command）**、**実行中の追加指示（steering）**、**Run 単位の変更取り消し**、**読み取り専用ツールの並列実行**を備えます。

### 2. 53 種類の Provider 対応 & 自動能力判定
- OpenAI、Anthropic、Gemini、OpenRouter、Groq、Mistral、DeepSeek、Cohere、Ollama、LM Studio などの主要 Provider プリセットを網羅。
- **Capability Probe**: モデルの Tool Calling 対応状況を実行前に副作用のない安全なプローブで自動検証。
- **ローカルランタイム管理（Desktop）**: Ollama / LM Studio を自動検出し、アプリから起動・停止・再起動、モデルの取得・削除・ロード/アンロードまで行えます。Ollama は `num_ctx`（既定 8K 上限）と `keep_alive` をネイティブ API で制御します。

### 3. Tool Registry と柔軟な権限管理
- ファイル操作、コード編集、永続ターミナル、Web 検索、ブラウザ操作、メモリ、ナレッジ検索などの組み込みツール。
- **権限制御**: ツール呼び出しごとに `Always Allow` / `Ask` / `Deny` を指定可能。承認ルールはスコープ（特定パスや特定コマンド）に絞って永続化可能。

### 4. MCP（Model Context Protocol）連携
- stdio および Streamable HTTP / Remote MCP に対応。
- 外部 MCP サーバーが提供するツールをシームレスに Agent から利用可能。

### 5. Skills とナレッジ管理
- `SKILL.md`（[Agent Skills 仕様](https://agentskills.io/specification)）に対応。`license` / `compatibility` / `metadata` / `allowed-tools` を保持したままインポート・エクスポートできます。
- プロジェクトの `.mix/skills` / `.claude/skills` / `.agents/skills` と、ホームディレクトリの同じパスを自動探索。`scripts/` / `references/` / `assets/` は必要時に `skill_resource` で読み取ります（スクリプトは自動実行しません）。
- 外部ドキュメントのチャンク検索（Knowledge）や、プロジェクト固有の指示書連携。
- 詳細は [docs/agent-skills.md](docs/agent-skills.md)。

---

## 安全上の境界とセキュリティモデル

エディションによってセキュリティとプロセスの隔離方式が異なります：

### Desktop 版のセキュリティモデル
- **OS 権限**: ログイン中のローカルユーザーの権限でネイティブ動作します。
- **秘密情報**: API Key や認証情報は AES-256-GCM で暗号化してローカルに保存します。マスター seed は Windows では Credential Manager、macOS / Linux では所有者のみ読める 0600 の `.master_seed` に保管します（macOS の ad-hoc 署名ビルドで Keychain の許可ダイアログが出続けるのを避けるため。`MIX_SECRET_BACKEND=keychain-seed` で Keychain 方式に切り替え可能）。
- **権限ゲート**: 保存済みの `permission_rules` や `.mix/policy.toml` の明示ルール／`[defaults] decision` が無い場合、ファイルの読み取り・検索、`edit` による差分編集、通常のコマンド実行、Web 取得などは確認なし（`Allow`）で動作します。一方、`files` の `write` / `delete`、永続メモリへの書き込み、言語サーバーの起動（`lsp`）、Web 検索（`web_search`）は `Ask` です。`files` / `edit` が認証情報ファイル（`.env*`・`.ssh`・`.aws`・`.gnupg`・`id_rsa` / `id_ed25519` など）を直接触る場合は拒否（`Deny`）となり、保存ルールやポリシーで上書きできないハードフロアです。`terminal` で認証情報を読み出すコマンドは「危険」と分類され明示的な承認が必要です。`rm -rf /`・`sudo`・`curl … | sh` などの危険コマンドや Plan モードの解除（`user_plan`）、ブラウザ／MCP ツールも確認を挟みます。`permission_rules` でツールごとに `Ask` / `Deny` へ戻せます。
- **ターミナルサンドボックス（macOS / Linux は既定ON）**: 設定 `sandbox_terminal` で起動するシェルを OS 機能で隔離します。macOS は `sandbox-exec`、Linux は `bubblewrap`（なければ `firejail`）でルートを読み取り専用にし、ワークスペースとビルドキャッシュ以外への書き込みを拒否します。OS の隔離機能が利用できる macOS / Linux では新規インストールから既定で有効になり、設定画面から無効化できます。`MIXD_UNSANDBOXED_TERMINAL=1` で明示的に無効化できます。Windows は Job Object によるプロセスツリー隔離のみで、ファイルシステムの書き込み隔離は未対応のため既定無効（設定画面に警告を表示）です。

### Docker 版のセキュリティモデル
- **コンテナ隔離**: 実行部（Runner）は非 root、read-only rootfs、Capability 制限でコンテナ起動します。Docker Socket はホストから直接マウントせず、隔離された `docker-socket-proxy` 経由で MCP 管理コンテナだけがアクセスします。
- **通信制限**: Runner は内部ネットワークと egress-proxy を経由して通信します。ポリシーの `mode` が `public_web`（初期値）なら公開ホスト、`restricted` なら許可ドメインとの完全一致のみ、`none` なら全拒否です。Private IP への接続は自動的に拒否されます。
- **ネットワーク公開**: 標準では `localhost:8080` のみ公開。LAN 公開やリバースプロキシ構成時は `MIX_BIND` や `PUBLIC_ORIGIN` を適切に設定してください。

---

## 開発

本リポジトリは pnpm ワークスペースを用いたモノレポ構成です。

```sh
# 依存関係のインストール
pnpm install
pnpm run setup

# --- Desktop 版の開発 ---
pnpm desktop:dev        # デスクトップアプリ起動
pnpm desktop:ui:dev     # UI 単体開発サーバー
pnpm desktop:ui:test    # UI 単体テスト
cargo test --workspace --manifest-path apps/desktop/Cargo.toml # Rust コアテスト

# --- Docker / Web 版の開発 ---
pnpm web:dev            # Web フロントエンド開発サーバー
pnpm web:test           # Web フロントエンドテスト
docker compose --profile test run --rm test # バックエンドテスト
```

詳細は [CONTRIBUTING.md](CONTRIBUTING.md) を参照してください。

---

## 主なドキュメント

| ドキュメント | 内容 |
| :--- | :--- |
| [ドキュメント索引](docs/README.md) | docs/ 全体の索引・配置制約・リリースノート一覧 |
| [Memory 仕様](docs/memory-spec.md) | 両エディション共通の Memory 契約 |
| [Agent Skills](docs/agent-skills.md) | `SKILL.md` の対応範囲・探索パス・同梱ファイル・検証 |
| [Desktop 版 README](apps/desktop/README.md) | Desktop 版の構成、ツール仕様、ビルド手順の詳細 |
| [システムアーキテクチャ](docs/architecture.md) | プロジェクト全体の構造とエディションの設計思想 |
| [Desktop アーキテクチャ](docs/desktop/architecture.md) | Desktop 版（Rust + Tauri 2）の内部設計・セキュリティ・更新方法 |
| [運用ガイド](docs/operations.md) | Docker 版の運用、バックアップ・復元手順 |
| [ZimaOS ガイド](docs/zimaos.md) | ZimaOS / CasaOS コミュニティストアでの導入 |
| [コントリビューション](CONTRIBUTING.md) | 開発の流れと PR の提出手順 |

---

## ライセンス

本プロジェクトは [Apache License 2.0](LICENSE) で提供されます。詳細は [NOTICE](NOTICE) を参照してください。
