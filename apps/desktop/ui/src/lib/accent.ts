/// Accent colour handling.
///
/// The desktop palette keeps one accent hue for focus, selection and primary
/// actions (see `styles/tokens.css`). Those tokens are the single source of
/// truth; this module only swaps the concrete brand colour the user picked,
/// and re-derives the translucent tints from it so `bg-brand/15` and
/// `ring-brand/20` keep working with any hue.
///
/// Persisted in `localStorage`, like the other display preferences (zoom,
/// reduced motion): the backend settings row is for shared configuration,
/// while an accent is a per-installation visual choice.

import { getString, setString } from "./storage";

export type Accent =
  | "blue"
  | "green"
  | "indigo"
  | "violet"
  | "rose"
  | "amber"
  | "teal";

export type AccentTheme = "light" | "dark";

type Palette = {
  brand: string;
  /** Slightly stronger on hover — used by primary buttons. */
  hover: string;
  /** The high-contrast member of the ramp. */
  strong: string;
};

export type AccentOption = {
  id: Accent;
  label: string;
  palette: Record<AccentTheme, Palette>;
};

/**
 * Blue is first and is the default: it is the hue the desktop shell already
 * shipped with, so existing installs see no change until they pick another
 * swatch.
 */
export const ACCENTS: AccentOption[] = [
  {
    id: "blue",
    label: "青",
    palette: {
      // Nudged a hair darker than the CSS default (#3b6ef0): white on the
      // original fill is 4.49:1, just under the 4.5:1 `on-solid` minimum.
      light: { brand: "#3a6ceb", hover: "#2f5fdc", strong: "#2749a8" },
      dark: { brand: "#6f96ff", hover: "#8aa9ff", strong: "#9db8ff" },
    },
  },
  {
    id: "green",
    label: "緑",
    palette: {
      light: { brand: "#167c5b", hover: "#126b4e", strong: "#0e6248" },
      dark: { brand: "#54c79a", hover: "#6ad4a8", strong: "#72d8ad" },
    },
  },
  {
    id: "indigo",
    label: "藍",
    palette: {
      light: { brand: "#4f46e5", hover: "#453cd4", strong: "#4338ca" },
      dark: { brand: "#8f8bf5", hover: "#a0a0f7", strong: "#a9a6f8" },
    },
  },
  {
    id: "violet",
    label: "紫",
    palette: {
      light: { brand: "#7c3aed", hover: "#7130dd", strong: "#6d28d9" },
      dark: { brand: "#b58cf5", hover: "#c19ff7", strong: "#c9a9f8" },
    },
  },
  {
    id: "rose",
    label: "ピンク",
    palette: {
      light: { brand: "#db2777", hover: "#cc246f", strong: "#be185d" },
      dark: { brand: "#f472b6", hover: "#f686c2", strong: "#f79ac6" },
    },
  },
  {
    id: "amber",
    label: "オレンジ",
    palette: {
      light: { brand: "#b45309", hover: "#a34a08", strong: "#92400e" },
      dark: { brand: "#f0a94a", hover: "#f3b563", strong: "#f4bd72" },
    },
  },
  {
    id: "teal",
    label: "ティール",
    palette: {
      light: { brand: "#0f766e", hover: "#0d6a63", strong: "#0b5f59" },
      dark: { brand: "#4cc6bc", hover: "#5dcfc6", strong: "#72d6cd" },
    },
  },
];

export const DEFAULT_ACCENT: Accent = "blue";
export const ACCENT_STORAGE_KEY = "mix-agent-accent";

export function normalizeAccent(value: unknown): Accent {
  return ACCENTS.some((option) => option.id === value)
    ? (value as Accent)
    : DEFAULT_ACCENT;
}

/** Restores the persisted accent; unknown or stale values fall back safely. */
export function storedAccent(store?: Storage | null): Accent {
  return normalizeAccent(getString(ACCENT_STORAGE_KEY, null, store));
}

/** Persists and immediately paints a newly selected accent. */
export function storeAccent(accent: Accent, store?: Storage | null): void {
  setString(ACCENT_STORAGE_KEY, accent, store);
  applyAccent(accent, currentTheme());
}

function currentTheme(): AccentTheme {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

/** Splits `#rrggbb` into numeric channels. */
function channels(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

/** `#rrggbb` → `rgba(r, g, b, alpha)` for translucent tints. */
function withAlpha(hex: string, alpha: number): string {
  const [r, g, b] = channels(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** WCAG relative luminance for a `#rrggbb` colour. */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = channels(hex).map((channel) => {
    const v = channel / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two `#rrggbb` colours (1–21). */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Black or white — whichever is actually readable on a saturated fill. */
function readableOn(fill: string): string {
  return contrastRatio(fill, "#ffffff") >= contrastRatio(fill, "#000000")
    ? "#ffffff"
    : "#000000";
}

const LIGHT_ON_SOLID = "#ffffff";
const DARK_ON_SOLID = "#0b1020";

/**
 * Writes the accent ramp onto the document.
 *
 * Inline custom properties override the `@theme` defaults in tokens.css, so
 * every utility built on `--color-brand` follows the pick automatically.
 * `soft` and `focus` are derived from the chosen brand rather than listed per
 * palette: they are tints of the same hue by definition, and keeping them in
 * step is what makes arbitrary opacity modifiers (`bg-brand/10`) work.
 */
export function applyAccent(accent: Accent, theme: AccentTheme): void {
  if (typeof document === "undefined") return;
  const option = ACCENTS.find((entry) => entry.id === accent) ?? ACCENTS[0];
  const palette = option.palette[theme];
  const style = document.documentElement.style;
  style.setProperty("--color-brand", palette.brand);
  style.setProperty("--color-brand-hover", palette.hover);
  style.setProperty("--color-brand-strong", palette.strong);
  style.setProperty(
    "--color-brand-soft",
    withAlpha(palette.brand, theme === "dark" ? 0.16 : 0.1),
  );
  style.setProperty(
    "--color-focus",
    withAlpha(palette.brand, theme === "dark" ? 0.45 : 0.35),
  );
  style.setProperty("--color-accent", palette.brand);

  // Text roles are not the fill roles. `brand-text` stays legible as small
  // copy on the page; `brand-on-soft` stays legible on the 10–16% tint; and
  // `focus-solid` is the opaque outline (3:1 on the background is easy here).
  // Dark palettes are already light enough for text, so only light mode needs
  // the high-contrast member of the ramp.
  const onSurface = theme === "light" ? palette.strong : palette.brand;
  style.setProperty("--color-brand-text", onSurface);
  style.setProperty("--color-focus-solid", onSurface);
  // The tint darkens the surface towards the hue, so on-soft needs the
  // high-contrast member of the ramp in *both* themes (it is the default in
  // tokens.css too). Using `brand` here dropped indigo to 4.48:1 in dark mode.
  style.setProperty("--color-brand-on-soft", palette.strong);

  // The foreground that sits *on* a brand fill is derived from the fill's
  // luminance, so every hue (including the light dark-mode tints) clears
  // 4.5:1. `on-solid` is shared with danger/success fills: keep the theme's
  // conventional white/ink when it already passes, otherwise fall back to
  // the derived colour rather than breaking the semantic buttons.
  style.setProperty("--color-brand-fg", readableOn(palette.brand));
  const themeOnSolid = theme === "dark" ? DARK_ON_SOLID : LIGHT_ON_SOLID;
  style.setProperty(
    "--color-on-solid",
    contrastRatio(themeOnSolid, palette.brand) >= 4.5
      ? themeOnSolid
      : readableOn(palette.brand),
  );
}
