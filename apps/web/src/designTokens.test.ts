import { describe, expect, it } from "vitest";
// Vite's `?raw` import keeps this test inside the web tsconfig, which (unlike
// the desktop UI) has no Node type definitions for `fs`/`path`.
import stylesheet from "./style.css?raw";

/**
 * Guards the shared UI conventions in `docs/ui-conventions.md`. The desktop
 * edition enforces the same rules on Tailwind utilities; this file enforces
 * them on the web edition's hand-written stylesheet.
 */
const css = stylesheet.replace(/\/\*[\s\S]*?\*\//g, "");

describe("web design tokens", () => {
  it("keeps Japanese text at or above the 12px floor", () => {
    const offenders = [...css.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)]
      .filter((match) => Number(match[1]) < 12)
      .map((match) => match[0]);
    expect(offenders).toEqual([]);
  });

  it("uses the one shared easing curve", () => {
    expect(css).not.toMatch(/cubic-bezier\((?!0\.22, 1, 0\.36, 1)/);
  });

  it("does not animate every property", () => {
    expect(css).not.toMatch(/transition:\s*all\b/);
  });

  it("defines every bare CSS variable it references", () => {
    const declared = new Set(
      [...css.matchAll(/--([\w-]+)\s*:/g)].map((match) => match[1]),
    );
    const missing = [
      ...new Set(
        [...css.matchAll(/var\(--([\w-]+)\s*([,)])/g)]
          .filter((match) => match[2] === ")")
          .map((match) => match[1])
          .filter((name) => !declared.has(name)),
      ),
    ];
    expect(missing).toEqual([]);
  });
});
