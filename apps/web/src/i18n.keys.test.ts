/// Static coverage test for the English dictionary in `app/i18n.ts`.
///
/// The web UI translates by passing the *Japanese* string to `t()`, so a
/// missing `en` entry silently falls back to Japanese instead of failing. This
/// suite mirrors `apps/desktop/ui/src/lib/i18n.keys.test.ts`:
///
///  1. Every literal `t("…")` argument has a dictionary entry.
///  2. No `t(\`…\`)` template key sneaks past the literal scan.
///  3. Dictionary keys referenced only through constants (RunActivity
///     presentation, tour steps, Settings groups, …) still count as used: an
///     `ANY_STRING` scan of every source string checks for orphaned keys.
///  4. No dictionary value is still Japanese (a silent English fallback).
///
/// Exclusions:
///  - `app/i18n.ts` — the dictionary and lookup itself.
///  - `generated/` — the OpenAPI client.
///  - `*.test.ts(x)` are excluded from the literal `t()` scan, but included in
///    the ANY_STRING reference scan (a key used by a test is still live).
///  - `app/strings.ts` is excluded from the literal `t()` scan (legacy
///    constants are translated where they are used) but included in the
///    ANY_STRING scan so those constants count as referencing their keys.

import { describe, expect, it } from "vitest";

import { en } from "./app/i18n";

const SOURCES = import.meta.glob("./**/*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const isTest = (path: string) => /\.test\.tsx?$/.test(path);
const isExcluded = (path: string) =>
  path.startsWith("./generated/") ||
  path === "./app/i18n.ts" ||
  // Generated from packages/i18n/en.shared.json: its own literals are the
  // dictionary, not references to it. Counting them hid orphaned shared keys.
  path === "./app/i18n.shared.ts";

const allSources = Object.entries(SOURCES).filter(
  ([path]) => !isExcluded(path),
);
const sources = allSources.filter(([path]) => !isTest(path));
// Tests count as references (their keys are real translation contracts), but
// their literal t() calls are not production UI keys.
const literalSources = sources.filter(([path]) => path !== "./app/strings.ts");

function literalKeys(source: string): string[] {
  const keys: string[] = [];
  for (const match of source.matchAll(/\bt\(\s*("(?:[^"\\]|\\.)*")\s*[,)]/g)) {
    keys.push(JSON.parse(match[1]) as string);
  }
  return keys;
}

const ANY_STRING = /(["'])((?:\\.|(?!\1).)*)\1/g;
const unescape = (raw: string) => raw.replace(/\\(.)/g, "$1");

/**
 * Legacy keys kept for parity with the Desktop dictionary. Prefer deleting a
 * key over growing this list — a new key must be referenced by production code.
 */
const ORPHAN_ALLOWLIST: readonly string[] = [];

describe("English dictionary coverage", () => {
  it("has an entry for every literal t() key used by the UI", () => {
    const missing: string[] = [];
    for (const [path, source] of literalSources) {
      for (const key of literalKeys(source)) {
        if (!(key in en)) missing.push(`${path}: ${JSON.stringify(key)}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("keeps dynamic keys out of the literal scan", () => {
    const offenders = literalSources
      .filter(([, source]) => /\bt\(\s*`/.test(source))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it("keeps orphan dictionary keys from growing", () => {
    // Any string literal counts as a reference: literal t("…") calls, but also
    // constant tables whose entries are later passed to t() (RunActivity
    // presentation, tour steps, Settings groups).
    const referenced = new Set<string>();
    for (const [, source] of allSources) {
      let match: RegExpExecArray | null;
      ANY_STRING.lastIndex = 0;
      while ((match = ANY_STRING.exec(source)) !== null) {
        referenced.add(unescape(match[2]));
      }
    }
    const allow = new Set(ORPHAN_ALLOWLIST);
    const unexpected = Object.keys(en)
      .filter((key) => !referenced.has(key) && !allow.has(key))
      .sort();
    expect(unexpected).toEqual([]);
  });

  it("keeps every dictionary value actually translated", () => {
    // A value that still contains Japanese is a silent fallback: the English
    // UI would show the Japanese sentence with no failing test. Product names
    // and technical terms are fine; kana/kanji are not.
    const ALLOWED_JAPANESE_VALUES = new Set<string>([]);
    const untranslated = Object.entries(en)
      .filter(
        ([, value]) =>
          /[\u3040-\u30ff\u3400-\u9fff]/.test(value) &&
          !ALLOWED_JAPANESE_VALUES.has(value),
      )
      .map(
        ([key, value]) => `${JSON.stringify(key)} => ${JSON.stringify(value)}`,
      );
    expect(untranslated).toEqual([]);
  });
});
