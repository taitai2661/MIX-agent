# Contributing to MIX-agent

MIX-agent への改善提案、バグ報告、ドキュメント修正を歓迎します。変更を提案する前に、既存の Issue と [`docs/`](docs/) の設計資料を確認し、目的と影響範囲が分かる形で説明してください。

---

## リポジトリの構成

本リポジトリは、以下の 2 つのエディションを単一のリポジトリで管理するモノレポ構成です：

1. **Desktop 版** (`apps/desktop`): Tauri 2 + Rust + React 19 で構成されたネイティブデスクトップアプリ
2. **Docker 版** (`apps/server`, `apps/web`): FastAPI (Python) + PostgreSQL + React 19 で構成されたセルフホストサーバー

両エディションは独立してビルド・テストが可能です。

---

## 開発とテストの流れ

### 1. 準備
Node.js 22 以上、pnpm 10.x、Rust 1.91 以上（Desktop 版を触る場合。CI の固定ツールチェーンと合わせる）、Docker & Docker Compose（Docker 版を触る場合）を用意します。

> [!TIP]
> Rust のビルド成果物（`apps/desktop/target`）は数 GB〜30 GB 超まで育ちます。
> ディスクを空けたいときは `cargo clean --manifest-path apps/desktop/Cargo.toml` を
> 実行してください。`apps/server/.venv` と各 `node_modules` も同様に再生成できます。

```sh
# 依存関係のインストール（リポジトリルート）
pnpm install
# Web / Desktop は独立した lockfile を持つため、各エディションも導入する
pnpm run setup
```

### 2. Docker 版の開発・テスト
Docker 版を変更した場合は、以下のテストとビルド確認を実施してください：

```sh
# バックエンドの単体テスト（使い捨て PostgreSQL コンテナで migration 後に実行）
docker compose --profile test run --rm test

# カバレッジ込み（任意。ローカルの下限は 60%）
docker compose --profile test run --rm test \
  sh -c "cd /app && export COVERAGE_FILE=/tmp/.coverage \
    && alembic upgrade head \
    && alembic check \
    && pytest -c /app/pyproject.toml -p no:cacheprovider -q \
         --cov=mix_agent --cov-report=term-missing --cov-fail-under=60 /workspace/tests /app/tests"

# 型チェック（apps/server で。warning の総数も予算で監視する）
cd apps/server && uv run python ../../scripts/check-pyright-budget.py

# Python の lint / 整形（リポジトリ全体。runners・deploy・scripts・tests も対象）
# パスはリポジトリルートから渡す（per-file-ignores の glob を効かせるため）
uv run --project apps/server ruff check apps/server runners deploy scripts tests experiments packages
uv run --project apps/server ruff format --check apps/server runners deploy scripts tests experiments packages

# Web フロントエンドの lint / 型チェック / 整形 / テスト（カバレッジ下限付き）とビルド
pnpm web:lint
pnpm --dir apps/web typecheck
pnpm web:format:check
pnpm web:test:coverage
pnpm web:build

# ブラウザのスモークテスト（API はモックするため DB 不要）
pnpm --dir apps/web test:e2e
# ビルド成果物に対して実行する場合（CI と同じ）
E2E_SERVER=preview pnpm --dir apps/web test:e2e
```

リポジトリ全体の機械的ゲートは次のとおりです。PR を出す前にローカルでも実行できます:

```sh
python3 scripts/check-secrets.py        # コミットされた資格情報の形を検出
python3 scripts/check-readme-parity.py  # README.md と README.en.md の構造一致
node scripts/check-version-consistency.mjs
python3 scripts/check-async-db.py       # async ルートが同期 DB 操作でブロックしないことを検査
(cd apps/server && uv run python ../../scripts/check-pyright-budget.py --max-warnings 0)
python3 scripts/check-memory-parity.py
python3 scripts/check-error-i18n.py
python3 scripts/check-greeting-parity.py
python3 scripts/check-quota-parity.py
python3 scripts/sync-greeting.py --check      # 共通カレンダー/翻訳の生成物が最新か
python3 scripts/sync-i18n.py --check          # 共通英語辞書の生成物が最新か
python3 scripts/check-browser-parity.py
python3 scripts/check-run-event-parity.py
python3 scripts/sync-run-status.py --check    # Run status 語彙の生成物が最新か
python3 scripts/check-chatgpt-parity.py
python3 scripts/check-skill-parity.py
python3 scripts/check-snapshot-parity.py
python3 scripts/check-doc-links.py
node scripts/check-release-notes.mjs --tag vX.Y.Z   # 対象のリリースタグに置き換える
```

API 仕様（FastAPI ルート）を変更した場合は、`scripts/export-openapi.py` を実行して `docs/openapi.json` を更新し、`pnpm generate:api` で TypeScript 型定義を再生成してください。新しい HTTP エラーを追加した場合は、`mix_agent/api/error_codes.py` と `apps/web/src/app/errorCodes.ts` の両方に登録してください（`python3 scripts/check-error-i18n.py` が検査します）。新規コードは `HTTPException` ではなく `APIError(status, code)` を使うと、日本語文言の変更で機械可読コードが変わらなくなります。

### 3. Desktop 版の開発・テスト
Desktop 版を変更した場合は、以下のチェックとテストを実施してください：

```sh
# UI の単体テストと型チェック
pnpm desktop:ui:test
pnpm desktop:ui:build

# macOS Live Activity の Rust/Swift JSON 契約チェック（SDK 27.3+ が無ければ skip）
bash apps/desktop/app/macos/check-contract.sh

# Rust クレートのチェックとテスト（clippy / rustfmt は任意）
cargo clippy --workspace --all-targets --manifest-path apps/desktop/Cargo.toml -- -D warnings
cargo fmt --all --manifest-path apps/desktop/Cargo.toml -- --check
cargo test --workspace --manifest-path apps/desktop/Cargo.toml

# 追加のローカル検証（カバレッジ床 60% / サンドボックス必須の実機テスト）
cargo llvm-cov --workspace --manifest-path apps/desktop/Cargo.toml --fail-under-lines 60
MIXD_REQUIRE_SANDBOX=1 cargo test --workspace --manifest-path apps/desktop/Cargo.toml

# （任意）デスクトップアプリのローカルビルド確認
pnpm desktop:build:dmg      # macOS の場合
pnpm desktop:build:windows  # Windows の場合
pnpm desktop:build          # Linux の場合（AppImage + deb）
```

### 4. ドキュメント修正時の注意
- `docs/` のファイルは**移動・改名しない**でください。CI・リリースワークフロー・parity 検査がパスを直接参照しています（`docs/README.md` の「配置制約」を参照）。
- 新しい文書を追加したら [`docs/README.md`](docs/README.md) の索引に追加してください。相対リンクは `python3 scripts/check-doc-links.py` で確認できます。
- 現行仕様を変更した場合は現行仕様側を更新してください。
- エディションに関する記述を行う際は、**Desktop 版と Docker 版のどちらに関する内容か**を明確にしてください。
- 共通の機能（Provider 対応、モード仕様、Agent ループなど）を変更した場合は、双方の README やドキュメントへの影響を確認してください。`README.md` と `README.en.md` は見出し階層・コマンド・リンク先を揃える必要があります（`scripts/check-readme-parity.py`）。
- 未検証の環境・Provider を「動作確認済み」と記載しないでください。

### 5. 両エディション共通機能を変更するときのチェックリスト

Desktop 版（Rust）と Docker 版（Python）は同じ仕様を独立実装しており、共有契約は `packages/tool_contracts`・`packages/greeting-core`・`packages/i18n` と `scripts/check-*-parity.py` で守られています。共通機能を追加・変更するときは、PR を出す前に次を一通り確認してください（`make check-parity` で機械検査をまとめて実行できます）。

- [ ] 契約ファイル（`packages/tool_contracts/*.json` や `docs/*-spec.md`）を先に更新したか。片方のエディションだけに固有の挙動なら、その理由を契約または PR に書いたか。
- [ ] Desktop 版の実装（`apps/desktop/{core,providers,tools,storage,app}`）とテストを更新したか。
- [ ] Docker 版の実装（`apps/server/mix_agent`、必要なら `runners/`）とテストを更新したか。
- [ ] UI の共通部分（Run イベント、エラーコード、i18n、greeting など）を両方の UI（`apps/desktop/ui` と `apps/web`）へ反映したか。
- [ ] 共有モジュールを編集した場合、`python3 scripts/sync-greeting.py` / `python3 scripts/sync-i18n.py` / `python3 scripts/sync-run-status.py` などで生成物を再生成し、`--check` が通るか確認したか。
- [ ] `python3 scripts/check-error-i18n.py`・`python3 scripts/check-readme-parity.py`・`node scripts/check-version-consistency.mjs` を含む `make check` が成功したか。
- [ ] 新しい契約差分が生まれる場合は、対応する `scripts/check-*-parity.py` を追加し、`Makefile` の `check-parity` に登録したか。

### 6. Pull Request の作成
- `git diff --check` で不要な空白・フォーマットエラーがないか確認します。
- PR の概要には、変更理由・対象エディション・検証結果・既知の制限事項を明記してください。
- コミットメッセージは「何を・なぜ」が分かる単位で書きます。`update` だけのコミットを避け、1 コミット 1 目的に分割してください。例:
  - `fix(storage): zeroize master keys and secret payloads`
  - `refactor(desktop-ui): consolidate approval entry points`
  - `docs(desktop): record known desktop limitations`
- 挙動を変えるコミットには、実行したテスト（`cargo test` / `pnpm ui:test` など）を本文に残してください。

---

## セキュリティ報告

API Key、パスワード、認証トークンなどの秘密情報を Issue や Pull Request に貼り付けないでください。脆弱性の報告は公開 Issue ではなく、[GitHub のプライベート脆弱性報告](https://github.com/taitai2661/MIX-agent/security/advisories/new)（[SECURITY.md](SECURITY.md) と同じ導線）をご利用ください。

---

## ライセンス

本リポジトリへのコントリビューションは、別途明示的な合意がない限り、リポジトリの [Apache License 2.0](LICENSE) に従って受理されます。
