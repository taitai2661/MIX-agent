import type { StateCreator } from "zustand";
import { storedAccent, storeAccent, type Accent } from "../accent";
import { getLanguage, setLanguage, type Language } from "../i18n";
import { storedTheme, storeTheme, type Theme } from "../theme";
import { getBoolean, getString, setBoolean, setString } from "../storage";
import type { UiState } from "./mod";

/** Key shortcut used to send a chat message in the Composer. */
export type SendShortcut = "enter" | "modifier";

export const SEND_SHORTCUT_KEY = "mix-agent-send-shortcut";
export const ZOOM_KEY = "mix-agent-zoom";
export const CODE_WRAP_KEY = "mix-agent-code-wrap";
export const REDUCE_MOTION_KEY = "mix-agent-reduce-motion";

export const MIN_ZOOM = 0.8;
export const MAX_ZOOM = 2;

function readBoolean(key: string, fallback: boolean): boolean {
  return getBoolean(key, fallback);
}

export function readSendShortcut(): SendShortcut {
  const stored = getString(SEND_SHORTCUT_KEY);
  if (stored === "modifier" || stored === "enter") return stored;
  return "enter";
}

export function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 10) / 10));
}

export function readZoom(): number {
  const stored = Number(getString(ZOOM_KEY));
  return Number.isFinite(stored) && stored > 0 ? clampZoom(stored) : 1;
}

/** Push the display preferences onto the document root.
 *
 * `zoom` is a Chromium/WebKit proprietary property but Tauri only ever runs
 * on those engines (WKWebView / WebView2 / WebKitGTK), so it is the cheapest
 * layout-zoom path. Firefox ignores it, so we also set a standard
 * `font-size` fallback on the root: `rem`-based layouts still scale. */
export function applyDisplayPrefs(prefs: {
  zoom: number;
  codeWrap: boolean;
  reduceMotion: boolean;
}): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const zoom = clampZoom(prefs.zoom);
  // `zoom` in `CSSStyleDeclaration` is non-standard: lib.dom omits it, so go
  // through `setProperty` to stay type-safe.
  (root.style as CSSStyleDeclaration).setProperty("zoom", String(zoom));
  // Standard fallback for engines without `zoom` (e.g. Firefox dev preview).
  root.style.fontSize = `${16 * zoom}px`;
  root.dataset.codeWrap = prefs.codeWrap ? "wrap" : "scroll";
  root.dataset.reduceMotion = prefs.reduceMotion ? "true" : "false";
}

export interface DisplaySlice {
  locale: Language;
  setLocale: (locale: Language) => void;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  /** Accent hue for focus, selection and primary actions. Persisted locally. */
  accent: Accent;
  setAccent: (accent: Accent) => void;
  /** WebView zoom factor (0.8–2.0). Applied to `documentElement`. */
  zoom: number;
  setZoom: (zoom: number) => void;
  /** Wrap long code lines instead of scrolling horizontally. */
  codeWrap: boolean;
  setCodeWrap: (value: boolean) => void;
  /** User override for the OS reduced-motion preference. */
  reduceMotion: boolean;
  setReduceMotion: (value: boolean) => void;
  /** Key shortcut used to send messages (Enter vs Cmd/Ctrl+Enter). */
  sendShortcut: SendShortcut;
  setSendShortcut: (shortcut: SendShortcut) => void;
}

export const createDisplaySlice: StateCreator<UiState, [], [], DisplaySlice> = (
  set,
  get,
) => ({
  locale: getLanguage(),
  setLocale: (locale) => {
    setLanguage(locale);
    set({ locale });
  },
  theme: storedTheme(),
  setTheme: (theme) => {
    storeTheme(theme);
    set({ theme });
  },
  accent: storedAccent(),
  setAccent: (accent) => {
    storeAccent(accent);
    set({ accent });
  },
  zoom: readZoom(),
  setZoom: (zoom) => {
    const value = clampZoom(zoom);
    setString(ZOOM_KEY, String(value));
    set({ zoom: value });
    applyDisplayPrefs({ ...get(), zoom: value });
  },
  codeWrap: readBoolean(CODE_WRAP_KEY, false),
  setCodeWrap: (codeWrap) => {
    setBoolean(CODE_WRAP_KEY, codeWrap);
    set({ codeWrap });
    applyDisplayPrefs({ ...get(), codeWrap });
  },
  reduceMotion: readBoolean(REDUCE_MOTION_KEY, false),
  setReduceMotion: (reduceMotion) => {
    setBoolean(REDUCE_MOTION_KEY, reduceMotion);
    set({ reduceMotion });
    applyDisplayPrefs({ ...get(), reduceMotion });
  },
  sendShortcut: readSendShortcut(),
  setSendShortcut: (sendShortcut) => {
    setString(SEND_SHORTCUT_KEY, sendShortcut);
    set({ sendShortcut });
  },
});
