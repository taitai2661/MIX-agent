/// Display-language switcher, mirroring the Docker edition's approach
/// (`docker/MIX-agent/apps/web/src/app/i18n.ts`): Japanese strings are the
/// canonical keys and `t()` maps them to English when the UI language is `en`.
///
/// New code that needs stable identifiers (rather than copy that translators
/// may reword) should use id keys like the chat greeting does
/// (`features/chat/greeting/translations.ts`, `greetingText(id, fallback)`):
/// keying by id means editing the Japanese wording cannot silently drop the
/// English translation.

import { useSyncExternalStore } from "react";

import { getString, setString } from "@/lib/storage";
import { en } from "./i18n/en";

export type Language = "ja" | "en";

export { en };

const STORAGE_KEY = "mix-agent-language";

export function browserLanguage(
  languages: readonly string[] = typeof navigator === "undefined"
    ? []
    : navigator.languages,
): Language {
  for (const value of languages) {
    if (value.toLowerCase().startsWith("ja")) return "ja";
    if (value.toLowerCase().startsWith("en")) return "en";
  }
  return "en";
}

let language: Language = initialLanguage();
const listeners = new Set<() => void>();

function initialLanguage(): Language {
  const stored = getString(STORAGE_KEY);
  if (stored === "ja" || stored === "en") return stored;
  return browserLanguage();
}

export function getLanguage(): Language {
  return language;
}

export function setLanguage(value: Language): void {
  if (language === value) return;
  language = value;
  setString(STORAGE_KEY, value);
  if (typeof document !== "undefined") document.documentElement.lang = value;
  listeners.forEach((listener) => listener());
}

/** Subscribe to language changes (used by `useSyncExternalStore`). */
export function subscribeLanguage(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Re-render the caller when the display language changes. `t()` reads a module
 * variable, so a one-time call at the app root is enough to repaint every
 * subtree that uses `t()` when settings change the locale.
 */
export function useLanguage(): Language {
  return useSyncExternalStore(subscribeLanguage, getLanguage, getLanguage);
}

/**
 * `t()` for components that need their own subscription. A root-only
 * `useLanguage()` is not sufficient once a consumer is `memo`ized with stable
 * props: React will skip its render, leaving Japanese copy on screen after the
 * user switched to English. Call this in such leaves (the return value can be
 * ignored when only `t()` is used).
 */
export function useT(): (value: string) => string {
  useLanguage();
  return t;
}

if (typeof document !== "undefined") document.documentElement.lang = language;

/** The Japanese-key dictionary itself, exported for tests and tooling.
 *
 *  The empty-chat greeting is no longer keyed here: it lives in
 *  `features/chat/greeting/translations.ts`, keyed by stable fragment id, so
 *  its Japanese wording can change without breaking the English text. */
export const dictionary = en;

/** Translate a Japanese UI key into the active display language.
 *
 *  In `ja` mode the key itself is the copy, so this is the identity function;
 *  in `en` mode it consults the table in `./i18n/en`. Legacy English-literal
 *  keys (`t("Copy")`, …) were rewritten to their Japanese-canonical forms, so
 *  no reverse map is needed anymore. */
export function t(value: string): string {
  if (language === "ja") return value;
  return en[value] ?? value;
}

/** `t` with `{placeholder}` interpolation. */
export function tf(
  value: string,
  params: Record<string, string | number>,
): string {
  let out = t(value);
  for (const [key, replacement] of Object.entries(params)) {
    out = out.split(`{${key}}`).join(String(replacement));
  }
  return out;
}

/**
 * Typed translation call for stable, reviewable copy.
 *
 * Identical to `t()` at runtime, but literal arguments are statically checked
 * by `lib/i18n.keys.test.ts` ("tKey() literals reference known keys"): an
 * unknown key fails CI instead of silently rendering the Japanese fallback in
 * `en` mode. New UI copy with stable identifiers should prefer this over
 * `t()`; the existing Japanese-literal `t()` calls are intentionally left
 * as-is (no mass rename).
 */
export function tKey(key: string): string {
  return t(key);
}
