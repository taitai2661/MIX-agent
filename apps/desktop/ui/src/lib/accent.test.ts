import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ACCENTS,
  ACCENT_STORAGE_KEY,
  DEFAULT_ACCENT,
  applyAccent,
  contrastRatio,
  normalizeAccent,
  storedAccent,
  storeAccent,
} from "./accent";
import { memoryStore } from "./storage";
import type { AccentTheme } from "./accent";

function rootStyle(): CSSStyleDeclaration {
  return document.documentElement.style;
}

const BG: Record<AccentTheme, string> = {
  light: "#f7f6f4",
  dark: "#141518",
};
const SURFACE: Record<AccentTheme, string> = {
  light: "#ffffff",
  dark: "#1b1d21",
};
const SOFT_ALPHA: Record<AccentTheme, number> = { light: 0.1, dark: 0.16 };

function channels(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  return [0, 2, 4].map((i) => Number.parseInt(value.slice(i, i + 2), 16)) as [
    number,
    number,
    number,
  ];
}

/** Approximate the painted soft badge: brand tint composited over the surface. */
function blend(fill: string, surface: string, alpha: number): string {
  const a = channels(fill);
  const b = channels(surface);
  return `#${a
    .map((value, i) =>
      Math.round(value * alpha + b[i] * (1 - alpha))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

describe("accent color", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("style");
  });

  afterEach(() => {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("style");
  });

  it("uses the existing desktop blue by default", () => {
    expect(DEFAULT_ACCENT).toBe("blue");
    expect(normalizeAccent(null)).toBe("blue");
    expect(normalizeAccent("not-a-colour")).toBe("blue");
    expect(normalizeAccent("violet")).toBe("violet");
    expect(ACCENTS.map((option) => option.id)).toContain("teal");
  });

  it("repaints the brand ramp for the resolved theme", () => {
    applyAccent("blue", "light");
    expect(rootStyle().getPropertyValue("--color-brand")).toBe("#3a6ceb");
    expect(rootStyle().getPropertyValue("--color-brand-hover")).toBe("#2f5fdc");
    expect(rootStyle().getPropertyValue("--color-brand-soft")).toBe(
      "rgba(58, 108, 235, 0.1)",
    );
    expect(rootStyle().getPropertyValue("--color-focus")).toBe(
      "rgba(58, 108, 235, 0.35)",
    );
    expect(rootStyle().getPropertyValue("--color-accent")).toBe("#3a6ceb");

    applyAccent("blue", "dark");
    expect(rootStyle().getPropertyValue("--color-brand")).toBe("#6f96ff");
    expect(rootStyle().getPropertyValue("--color-brand-hover")).toBe("#8aa9ff");
    expect(rootStyle().getPropertyValue("--color-brand-soft")).toBe(
      "rgba(111, 150, 255, 0.16)",
    );
    expect(rootStyle().getPropertyValue("--color-focus")).toBe(
      "rgba(111, 150, 255, 0.45)",
    );
  });

  it("derives translucent tints from the selected hue", () => {
    applyAccent("violet", "dark");
    expect(rootStyle().getPropertyValue("--color-brand")).toBe("#b58cf5");
    expect(rootStyle().getPropertyValue("--color-brand-soft")).toBe(
      "rgba(181, 140, 245, 0.16)",
    );
    expect(rootStyle().getPropertyValue("--color-focus")).toBe(
      "rgba(181, 140, 245, 0.45)",
    );
  });

  it("paints text, focus and on-soft roles from the palette", () => {
    applyAccent("violet", "light");
    expect(rootStyle().getPropertyValue("--color-brand-text")).toBe("#6d28d9");
    expect(rootStyle().getPropertyValue("--color-focus-solid")).toBe("#6d28d9");
    expect(rootStyle().getPropertyValue("--color-brand-on-soft")).toBe(
      "#6d28d9",
    );

    applyAccent("violet", "dark");
    expect(rootStyle().getPropertyValue("--color-brand-text")).toBe("#b58cf5");
    expect(rootStyle().getPropertyValue("--color-focus-solid")).toBe("#b58cf5");
    expect(rootStyle().getPropertyValue("--color-brand-on-soft")).toBe(
      "#c9a9f8",
    );
  });

  it("keeps every accent's foregrounds at 4.5:1 or better", () => {
    for (const option of ACCENTS) {
      for (const theme of ["light", "dark"] as const) {
        const palette = option.palette[theme];
        applyAccent(option.id, theme);
        const style = rootStyle();
        const brandText = style.getPropertyValue("--color-brand-text");
        const onSoft = style.getPropertyValue("--color-brand-on-soft");
        const focusSolid = style.getPropertyValue("--color-focus-solid");
        const brandFg = style.getPropertyValue("--color-brand-fg");
        const onSolid = style.getPropertyValue("--color-on-solid");
        const label = `${option.id}/${theme}`;

        expect(brandText, label).toBe(
          theme === "light" ? palette.strong : palette.brand,
        );
        expect(focusSolid, label).toBe(brandText);
        expect(onSoft, label).toBe(palette.strong);
        expect(
          contrastRatio(brandText, BG[theme]),
          label,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(
            onSoft,
            blend(palette.brand, SURFACE[theme], SOFT_ALPHA[theme]),
          ),
          label,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(brandFg, palette.brand),
          label,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(onSolid, palette.brand),
          label,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("persists a selection and restores it on the next read", () => {
    const store = memoryStore();
    expect(storedAccent(store)).toBe("blue");

    storeAccent("teal", store);
    expect(store.getItem(ACCENT_STORAGE_KEY)).toBe("teal");
    expect(storedAccent(store)).toBe("teal");
    expect(rootStyle().getPropertyValue("--color-brand")).toBe("#0f766e");
  });

  it("ignores an unknown stored value", () => {
    const store = memoryStore({ [ACCENT_STORAGE_KEY]: "chartreuse" });
    expect(storedAccent(store)).toBe("blue");
  });
});
