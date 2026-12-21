/// Static coverage test for the `en` dictionary in `lib/i18n/en.ts`
/// (re-exported through `lib/i18n.ts`).
///
/// It reads the sources from disk (Node `fs` + a recursive walk — `vitest`'s
/// `import.meta.glob` is not available the way this suite is configured) and
/// checks two things:
///
///  1. Every *literal* argument of `t("…")` / `tf("…")` / `tKey("…")` in
///     `src/**` exists in the `en` dictionary. A missing entry means the
///     English UI silently falls back to the Japanese original.
///  2. Dictionary keys that no source references at all ("orphans") are
///     compared against an allowlist, so the set may shrink but never grow.
///
/// Exclusions (by relative path from `src/`):
///  - `lib/i18n.ts` and `lib/i18n/*` — the lookup logic and the dictionary
///    table itself.
///  - any `*.test.ts` / `*.test.tsx` — tests legitimately translate keys that
///    no production code uses (and would otherwise force fake entries).
///
/// Everything else is scanned, including files other tasks own (App.tsx,
/// ChatPane.tsx, …), because a key they reference still has to be registered.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SETTINGS_ANCHOR_KEYS } from "./settingsAnchors";
import { SHELL_SHARED_I18N_KEYS } from "../features/shell/i18nKeys";

/** Resolves `ui/src` without relying on `import.meta.url` (vitest serves it
 *  as a non-`file:` URL) — walk up from the cwd looking for the marker file. */
function resolveSrcRoot(): string {
  const candidates: string[] = [];
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(here, path.dirname(here));
  } catch {
    // Not a file: URL in this environment; fall back to the cwd walk below.
  }
  candidates.push(path.resolve(process.cwd(), "src"));
  let dir = process.cwd();
  for (let i = 0; i < 6; i += 1) {
    candidates.push(path.join(dir, "src"));
    dir = path.dirname(dir);
  }
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "lib", "i18n.ts"))) return candidate;
  }
  throw new Error(`could not locate ui/src from ${process.cwd()}`);
}

const SRC_ROOT = resolveSrcRoot();

/** Dictionary keys that are intentionally unreferenced today.
 *
 *  Empty by design: every key must be referenced by production code. The
 *  legacy English-literal keys (`t("Copy")`, …) were rewritten to their
 *  Japanese-canonical forms and the reverse map deleted, so no allowlist is
 *  needed anymore. If this list ever grows again, prefer deleting the dead
 *  entry over allowing it. */
const ORPHAN_ALLOWLIST: readonly string[] = [];

function listSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSources(full));
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

function isExcluded(absPath: string): boolean {
  const rel = path.relative(SRC_ROOT, absPath).split(path.sep).join("/");
  if (rel === "lib/i18n.ts") return true;
  // The split-out table (`lib/i18n/en.ts`) is the dictionary, not a caller.
  if (rel.startsWith("lib/i18n/")) return true;
  return /\.test\.tsx?$/.test(rel);
}

const unescape = (raw: string) => raw.replace(/\\(.)/g, "$1");

/** Resolves the dictionary source: the split-out `lib/i18n/en.ts` table, or
 *  the legacy inline table in `lib/i18n.ts`. The generated shared table is
 *  folded into the same object literal so the scanner sees one dictionary. */
function dictionarySource(): string {
  const split = path.join(SRC_ROOT, "lib", "i18n", "en.ts");
  const base = fs.existsSync(split)
    ? fs.readFileSync(split, "utf8")
    : fs.readFileSync(path.join(SRC_ROOT, "lib", "i18n.ts"), "utf8");
  const sharedPath = path.join(SRC_ROOT, "lib", "i18n", "shared.ts");
  if (!fs.existsSync(sharedPath)) return base;

  const shared = fs.readFileSync(sharedPath, "utf8");
  const open = shared.indexOf("{");
  const close = shared.lastIndexOf("}");
  if (open < 0 || close < open) return base;
  const marker = "const en: Record<string, string> = {";
  const at = base.indexOf(marker);
  if (at < 0) return base;
  const insertAt = at + marker.length;
  return (
    base.slice(0, insertAt) +
    shared.slice(open + 1, close) +
    base.slice(insertAt)
  );
}

/** Reads the flat `const en: Record<string, string> = { … }` object literal. */
function parseDictionary(source: string): Map<string, string> {
  const marker = "const en: Record<string, string> = {";
  const at = source.indexOf(marker);
  if (at < 0) throw new Error("could not find the `en` dictionary in i18n.ts");

  const entries = new Map<string, string>();
  let i = at + marker.length - 1; // position of the opening brace
  let depth = 0;

  const skipTrivia = () => {
    for (;;) {
      while (i < source.length && /\s/.test(source[i])) i += 1;
      if (source.startsWith("//", i)) {
        while (i < source.length && source[i] !== "\n") i += 1;
        continue;
      }
      if (source.startsWith("/*", i)) {
        i += 2;
        while (i < source.length && !source.startsWith("*/", i)) i += 1;
        i += 2;
        continue;
      }
      return;
    }
  };

  const readString = (): string | null => {
    const quote = source[i];
    if (quote !== '"' && quote !== "'") return null;
    i += 1;
    let out = "";
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\") {
        out += source[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (ch === quote) {
        i += 1;
        return out;
      }
      out += ch;
      i += 1;
    }
    return null;
  };

  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (source.startsWith("//", i)) {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (source.startsWith("/*", i)) {
      i += 2;
      while (i < source.length && !source.startsWith("*/", i)) i += 1;
      i += 2;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) break;
      continue;
    }
    if (depth === 1 && (ch === '"' || ch === "'")) {
      const key = readString();
      i -= 1; // the for-loop increments
      if (key === null) continue;
      i += 1;
      skipTrivia();
      if (source[i] !== ":") continue;
      i += 1;
      skipTrivia();
      const value = readString();
      entries.set(key, value ?? "");
      i -= 1; // the for-loop increments past the closing quote
    }
  }
  return entries;
}

const T_CALL = /\b(?:t|tf)\(\s*(["'])((?:\\.|(?!\1).)*)\1/g;
const TKEY_CALL = /\btKey\(\s*(["'])((?:\\.|(?!\1).)*)\1/g;
const ANY_STRING = /(["'])((?:\\.|(?!\1).)*)\1/g;

describe("i18n key coverage", () => {
  const sources = listSources(SRC_ROOT).filter((f) => !isExcluded(f));

  it("scans the sources with fs (no import.meta.glob)", () => {
    expect(sources.length).toBeGreaterThan(30);
    expect(sources.some((f) => f.endsWith(path.join("lib", "i18n.ts")))).toBe(
      false,
    );
    expect(sources.some((f) => f.endsWith(".test.tsx"))).toBe(false);
  });

  it("registers every literal t()/tf() key in the en dictionary", () => {
    const dict = parseDictionary(dictionarySource());
    const missing: string[] = [];

    for (const file of sources) {
      const code = fs.readFileSync(file, "utf8");
      let match: RegExpExecArray | null;
      T_CALL.lastIndex = 0;
      while ((match = T_CALL.exec(code)) !== null) {
        const key = unescape(match[2]);
        if (!dict.has(key)) {
          const line = code.slice(0, match.index).split("\n").length;
          const rel = path.relative(SRC_ROOT, file).split(path.sep).join("/");
          missing.push(`${rel}:${line}  ${JSON.stringify(key)}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("checks tKey() literals against the dictionary", () => {
    // `tKey()` is the typed entry point for stable copy: unlike `t()`, an
    // unknown literal must fail here rather than silently rendering the
    // Japanese fallback in `en` mode. The `used.length` assertion keeps the
    // check live — it fails if the last `tKey` call site is ever removed.
    const dict = parseDictionary(dictionarySource());
    const used: string[] = [];
    const unknown: string[] = [];
    for (const file of sources) {
      const code = fs.readFileSync(file, "utf8");
      let match: RegExpExecArray | null;
      TKEY_CALL.lastIndex = 0;
      while ((match = TKEY_CALL.exec(code)) !== null) {
        const key = unescape(match[2]);
        used.push(key);
        if (!dict.has(key)) {
          const line = code.slice(0, match.index).split("\n").length;
          const rel = path.relative(SRC_ROOT, file).split(path.sep).join("/");
          unknown.push(`${rel}:${line}  ${JSON.stringify(key)}`);
        }
      }
    }
    expect(used.length).toBeGreaterThan(0);
    expect(unknown).toEqual([]);
  });

  it("registers keys that are passed to t() via constants", () => {
    const dict = parseDictionary(dictionarySource());
    // `t(anchor.label)` and the shell's cross-feature labels have no literal
    // key for the regex scanner above to find, so check the key tables too.
    // Adding a table value without its English translation fails here instead
    // of silently showing Japanese in `en` mode.
    const tables: [string, readonly string[]][] = [
      ["settingsAnchors", SETTINGS_ANCHOR_KEYS],
      ["shell/i18nKeys", SHELL_SHARED_I18N_KEYS],
    ];
    const missing = tables.flatMap(([name, keys]) =>
      keys.filter((key) => !dict.has(key)).map((key) => `${name}: ${key}`),
    );
    expect(missing).toEqual([]);
  });

  it("keeps orphan dictionary keys from growing", () => {
    const dict = parseDictionary(dictionarySource());

    // A key counts as referenced when its literal appears anywhere in the
    // sources: either as a `t("…")` argument, or inside a constant table that
    // a component passes to `t()` later (e.g. `ALL_MODES`, `SETTINGS_TARGETS`).
    const referenced = new Set<string>();
    for (const file of sources) {
      const code = fs.readFileSync(file, "utf8");
      let match: RegExpExecArray | null;
      ANY_STRING.lastIndex = 0;
      while ((match = ANY_STRING.exec(code)) !== null)
        referenced.add(unescape(match[2]));
    }

    const allow = new Set(ORPHAN_ALLOWLIST);
    const unexpected = [...dict.keys()]
      .filter((k) => !referenced.has(k) && !allow.has(k))
      .sort();
    expect(unexpected).toEqual([]);
  });

  it("keeps every dictionary value actually translated", () => {
    // A value that still contains Japanese is a silent fallback: the English
    // UI would show the Japanese sentence with no failing test. Product names
    // and technical terms are fine; kana/kanji are not. If a deliberate
    // exception is ever needed, add it here with a comment explaining why.
    const ALLOWED_JAPANESE_VALUES = new Set<string>([]);
    const dict = parseDictionary(dictionarySource());
    const untranslated = [...dict.entries()]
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

  it("does not register the same key twice", () => {
    const source = dictionarySource();
    const seen: string[] = [];
    const duplicates: string[] = [];
    // Re-walk the object literal collecting every key occurrence.
    const marker = "const en: Record<string, string> = {";
    const body = source.slice(source.indexOf(marker));
    const keyAt = /^\s{2}"((?:\\.|[^"\\])*)":/gm;
    let match: RegExpExecArray | null;
    while ((match = keyAt.exec(body)) !== null) {
      const key = unescape(match[1]);
      if (seen.includes(key)) duplicates.push(key);
      seen.push(key);
    }
    expect(duplicates).toEqual([]);
  });
});
