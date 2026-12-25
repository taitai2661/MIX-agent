# ui-core

両 UI エディション（`apps/web` と `apps/desktop/ui`）で共有する純粋な UI ロジックの正本です。

エディションごとに独立した pnpm workspace / lockfile を持ち、Docker ビルドと Desktop ビルドでコンテキストが分かれるため、npm パッケージとしては import せず、`scripts/sync-ui-core.py` が各エディションの `src/lib/` へコピーします。コピーを直接編集せず、このディレクトリのファイルを編集してから次を実行してください。

```sh
python3 scripts/sync-ui-core.py
python3 scripts/sync-ui-core.py --check
```

`redact.ts` は ErrorBoundary のログ出力で使う認証情報の伏せ字処理です。両エディションで同じ正規表現を保つため、ここを唯一の管理元にしています。
