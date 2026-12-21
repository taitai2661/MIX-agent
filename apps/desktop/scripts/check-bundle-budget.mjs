// 本番バンドルのサイズ予算を検査する postbuild スクリプト。
//
// `ui/vite.config.ts` の `chunkSizeWarningLimit: 600` は警告でしかないため、
// ここで dist の実測値に上限を課す。gzip 値は更新ペイロードの実コスト、
// raw 値は WebView の初回パースコストの目安として両方見る。
//
// 使い方: `pnpm --dir apps/desktop/ui build:budget`
// （`vite build` 後にこのスクリプトが dist を検査し、超過時は exit 1）。
// 予算を上げる前に、重くなった塊を named async chunk へ退避すること
// （`App.tsx` の `lazy` ペインと `manualChunks` の対応表を参照）。

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const assetsDir = join(here, "..", "ui", "dist", "assets");

// `chunkSizeWarningLimit` と同じ 600 kB: これを超える単一チャンクは
// 初回描画のブロッカーになるため、遅延チャンクへの分割が必須。
const PER_CHUNK_RAW_BUDGET = 600_000;
// 実測の合計 gzip（2026-12 時点で約 792 kB。xterm.js と CodeMirror の
// 言語パックを遅延チャンクとして追加した分を含む）に余裕を持たせた上限。
// 依存追加でじわじわ膨らむのをここで検知する。
const TOTAL_GZIP_BUDGET = 820_000;

if (!existsSync(assetsDir)) {
  console.error(
    `[check-bundle-budget] dist not found: ${assetsDir} (run vite build first)`,
  );
  process.exit(1);
}

const rows = readdirSync(assetsDir)
  .filter((f) => f.endsWith(".js"))
  .map((f) => {
    const buf = readFileSync(join(assetsDir, f));
    return { file: f, raw: buf.length, gzip: gzipSync(buf).length };
  })
  .sort((a, b) => b.raw - a.raw);

const kb = (n) => `${(n / 1000).toFixed(1)} kB`;
for (const row of rows) {
  const flag = row.raw > PER_CHUNK_RAW_BUDGET ? "  OVER BUDGET" : "";
  console.log(
    `[check-bundle-budget] ${kb(row.raw).padStart(10)} raw / ${kb(row.gzip).padStart(10)} gzip  ${row.file}${flag}`,
  );
}

const totalGzip = rows.reduce((sum, row) => sum + row.gzip, 0);
console.log(
  `[check-bundle-budget] total gzip ${kb(totalGzip)} (budget ${kb(TOTAL_GZIP_BUDGET)})`,
);

const failures = [];
for (const row of rows) {
  if (row.raw > PER_CHUNK_RAW_BUDGET)
    failures.push(
      `${row.file} raw ${kb(row.raw)} exceeds ${kb(PER_CHUNK_RAW_BUDGET)}`,
    );
}
if (totalGzip > TOTAL_GZIP_BUDGET)
  failures.push(
    `total gzip ${kb(totalGzip)} exceeds ${kb(TOTAL_GZIP_BUDGET)}`,
  );

if (failures.length > 0) {
  for (const failure of failures) console.error(`[check-bundle-budget] ${failure}`);
  process.exit(1);
}
console.log("[check-bundle-budget] bundle budget OK");
