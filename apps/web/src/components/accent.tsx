import { useSyncExternalStore } from "react";
import { t } from "@/app/i18n";
import { safeStorage } from "@/lib/storage";

export type Accent =
  | "green"
  | "blue"
  | "indigo"
  | "violet"
  | "rose"
  | "amber"
  | "teal";
export type ResolvedTheme = "light" | "dark";

type Palette = Record<
  ResolvedTheme,
  { accent: string; strong: string; soft: string }
>;

export type AccentOption = {
  id: Accent;
  label: string;
  palette: Palette;
};

/**
 * These ramps mirror `apps/desktop/ui/src/lib/accent.ts` and the shared CSS
 * token contract. Blue is first and default in both editions: the neutral
 * shell is designed around that one accent, and the picker is a user
 * preference rather than a per-edition brand choice.
 */
export const ACCENTS: AccentOption[] = [
  {
    id: "blue",
    label: "青",
    palette: {
      light: {
        accent: "#3b6ef0",
        strong: "#2749a8",
        soft: "rgba(59, 110, 240, 0.1)",
      },
      dark: {
        accent: "#6f96ff",
        strong: "#9db8ff",
        soft: "rgba(111, 150, 255, 0.16)",
      },
    },
  },
  {
    id: "green",
    label: "緑",
    palette: {
      light: {
        accent: "#167c5b",
        strong: "#0e6248",
        soft: "rgba(22, 124, 91, 0.1)",
      },
      dark: {
        accent: "#54c79a",
        strong: "#72d8ad",
        soft: "rgba(84, 199, 154, 0.16)",
      },
    },
  },
  {
    id: "indigo",
    label: "藍",
    palette: {
      light: {
        accent: "#4f46e5",
        strong: "#4338ca",
        soft: "rgba(79, 70, 229, 0.1)",
      },
      dark: {
        accent: "#8f8bf5",
        strong: "#a9a6f8",
        soft: "rgba(143, 139, 245, 0.16)",
      },
    },
  },
  {
    id: "violet",
    label: "紫",
    palette: {
      light: {
        accent: "#7c3aed",
        strong: "#6d28d9",
        soft: "rgba(124, 58, 237, 0.1)",
      },
      dark: {
        accent: "#b58cf5",
        strong: "#c9a9f8",
        soft: "rgba(181, 140, 245, 0.16)",
      },
    },
  },
  {
    id: "rose",
    label: "ピンク",
    palette: {
      light: {
        accent: "#db2777",
        strong: "#be185d",
        soft: "rgba(219, 39, 119, 0.1)",
      },
      dark: {
        accent: "#f472b6",
        strong: "#f79ac6",
        soft: "rgba(244, 114, 182, 0.16)",
      },
    },
  },
  {
    id: "amber",
    label: "オレンジ",
    palette: {
      light: {
        accent: "#b45309",
        strong: "#92400e",
        soft: "rgba(180, 83, 9, 0.1)",
      },
      dark: {
        accent: "#f0a94a",
        strong: "#f4bd72",
        soft: "rgba(240, 169, 74, 0.16)",
      },
    },
  },
  {
    id: "teal",
    label: "ティール",
    palette: {
      light: {
        accent: "#0f766e",
        strong: "#0b5f59",
        soft: "rgba(15, 118, 110, 0.1)",
      },
      dark: {
        accent: "#4cc6bc",
        strong: "#72d6cd",
        soft: "rgba(76, 198, 188, 0.16)",
      },
    },
  },
];

export const DEFAULT_ACCENT: Accent = "blue";
const key = "mix-agent-accent";
const listeners = new Set<() => void>();

function isAccent(value: string | null): value is Accent {
  return ACCENTS.some((option) => option.id === value);
}

function initialAccent(): Accent {
  const stored = safeStorage.get(key);
  return isAccent(stored) ? stored : DEFAULT_ACCENT;
}

let accent: Accent = initialAccent();

export function getAccent(): Accent {
  return accent;
}

export function setAccent(value: Accent) {
  if (!isAccent(value) || accent === value) return;
  accent = value;
  safeStorage.set(key, value);
  applyAccent(resolvedTheme());
  listeners.forEach((listener) => listener());
}

export function useAccent(): Accent {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getAccent,
    getAccent,
  );
}

function resolvedTheme(): ResolvedTheme {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export function applyAccent(theme: ResolvedTheme) {
  if (typeof document === "undefined") return;
  const option = ACCENTS.find((entry) => entry.id === accent) ?? ACCENTS[0];
  const palette = option.palette[theme];
  const style = document.documentElement.style;
  style.setProperty("--accent", palette.accent);
  style.setProperty("--accent-strong", palette.strong);
  style.setProperty("--accent-soft", palette.soft);
  // Dark accents are light colours; white text on them is ~2:1. The dark
  // foreground matches `--color-on-solid` in the shared token contract.
  style.setProperty("--on-accent", theme === "dark" ? "#0b1020" : "#ffffff");
}

export function AccentPicker() {
  const selected = useAccent();
  return (
    <div
      className="accent-picker"
      role="group"
      aria-label={t("アクセントカラーを選択")}
    >
      {ACCENTS.map((option) => (
        <button
          aria-label={t(option.label)}
          aria-pressed={selected === option.id}
          className={selected === option.id ? "selected" : ""}
          key={option.id}
          onClick={() => setAccent(option.id)}
          style={{ background: option.palette[resolvedTheme()].accent }}
          title={t(option.label)}
          type="button"
        />
      ))}
    </div>
  );
}
