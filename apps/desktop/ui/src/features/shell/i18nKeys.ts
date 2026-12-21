/// Keys that cross the shell / feature boundary through `t(variable)`.
///
/// Static scanning in `lib/i18n.keys.test.ts` can see literal calls with a
/// quoted key, but a key stored in a table and passed from another feature's component is
/// invisible to that regex. Keeping the shared set here (and asserting it in
/// the coverage test) means an `en` user never sees the Japanese original just
/// because the call site lives in a file another owner edits.

export const SHELL_SHARED_I18N_KEYS: readonly string[] = [
  "非対応",
  "ターミナル",
  "編集",
  "書き込み",
  "読み込み",
  "検索",
  "ブラウザ",
  "計画",
  "ローカルファースト",
  "ベース URL",
  "プロバイダー",
];
