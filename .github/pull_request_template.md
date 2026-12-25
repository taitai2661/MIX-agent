## 概要

<!-- 何を、なぜ変更したか。関連 Issue を `Closes #123` で紐付ける。 -->

## 変更の種類

- [ ] 不具合修正
- [ ] 新機能
- [ ] セキュリティ / データ保護
- [ ] リファクタリング（挙動変更なし）
- [ ] ドキュメント / CI のみ

## 検証

実行したコマンドと結果を書いてください（スキップした場合は理由も）。

- [ ] `cargo fmt --all --check`（`apps/desktop`）
- [ ] `cargo clippy --workspace --all-targets -- -D warnings`（`apps/desktop`）
- [ ] `cargo test --workspace`（`apps/desktop`）
- [ ] `pnpm --dir apps/desktop/ui lint`
- [ ] `pnpm --dir apps/desktop/ui typecheck`
- [ ] `pnpm --dir apps/desktop/ui test`
- [ ] `pnpm --dir apps/desktop/ui format:check`
- [ ] `node scripts/check-desktop-bundle.mjs`（UI を変更した場合）

## 両エディション / 共有契約のチェック（共通機能を変更した場合）

- [ ] 仕様・契約（`docs/*-spec.md` / `packages/tool_contracts`）を更新した
- [ ] Desktop 版（Rust）と Docker 版（Python）の両方を更新した（片方のみの場合は理由を記載）
- [ ] 共有 UI 契約（エラーコード・i18n・Run イベント・greeting など）を両 UI へ反映した
- [ ] 生成物を再生成し `make check-parity` が成功した
- [ ] 新しい契約差分には `scripts/check-*-parity.py` を追加し、`Makefile` と CI の両方へ登録した

## 影響範囲

- 対象エディション: Desktop / Docker / 両方
- OS 固有の挙動（macOS / Windows / Linux）:
- セキュリティ境界（権限ゲート・サンドボックス・秘密情報）への影響:

## スクリーンショット / 補足

<!-- UI 変更はビフォー・アフターがあると助かります。 -->
