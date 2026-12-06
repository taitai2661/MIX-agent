import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Cross-edition token contract.
 *
 * Both editions keep their own token file (their pnpm workspaces and builds
 * are deliberately separate), so a shared npm package would mean changing two
 * lockfiles and both CI graphs for what is really a set of values. Instead the
 * values are mirrored and guarded here: when one edition drifts, this test
 * fails before the drift reaches a release.
 *
 * The desktop tokens are the canonical side; the web stylesheet declares the
 * same roles under its shorter legacy names.
 */

const DESKTOP_TOKENS = join(process.cwd(), "src/styles/tokens.css");
const WEB_STYLE = join(process.cwd(), "../../web/src/style.css");

function block(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`^\\s*${escaped}\\s*\\{`, "m"));
  if (!match || match.index === undefined) {
    throw new Error(`Missing CSS block: ${selector}`);
  }
  let depth = 0;
  const start = match.index + match[0].lastIndexOf("{");
  for (let i = start; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(start + 1, i);
    }
  }
  throw new Error(`Unbalanced CSS block: ${selector}`);
}

/** Comments contain example token names; they must not count as declarations. */
function withoutComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function declarations(css: string, selector: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const match of block(withoutComments(css), selector).matchAll(
    /--([\w-]+):\s*([^;]+);/g,
  )) {
    result.set(match[1], match[2].replace(/\s+/g, " ").trim());
  }
  return result;
}

const desktopCss = readFileSync(DESKTOP_TOKENS, "utf8");
const webCss = readFileSync(WEB_STYLE, "utf8");

const desktopLight = declarations(desktopCss, "@theme");
const desktopDark = declarations(desktopCss, '[data-theme="dark"]');
const webLight = declarations(webCss, ":root");
const webDark = declarations(webCss, ':root[data-theme="dark"]');

/** desktop token → web token */
const ROLES: Record<string, string> = {
  "color-bg": "bg",
  "color-surface": "surface",
  "color-inset": "soft",
  "color-sidebar": "sidebar",
  "color-hover": "hover",
  "color-active": "active",
  "color-fg": "text",
  "color-muted": "muted",
  "color-faint": "faint",
  "color-line": "line",
  "color-line-strong": "line-strong",
  "color-scrim": "scrim",
  "color-brand": "accent",
  "color-brand-strong": "accent-strong",
  "color-brand-soft": "accent-soft",
  "color-on-solid": "on-solid",
  "color-success": "success",
  "color-warning": "warning",
  "color-danger": "danger",
  "color-info": "info",
  "shadow-xs": "shadow-xs",
  "shadow-sm": "shadow-sm",
  "shadow-md": "shadow-md",
  "shadow-pop": "shadow-pop",
  "shadow-lg": "shadow-lg",
  "text-2xs": "text-2xs",
  "text-xs": "text-xs",
  "text-sm": "text-sm",
  "text-base": "text-base",
  "text-lg": "text-lg",
  "text-xl": "text-xl",
  "text-2xl": "text-2xl",
  "radius-sm": "radius-sm",
  "radius-md": "radius-md",
  "radius-lg": "radius-lg",
  "radius-xl": "radius-xl",
  "radius-2xl": "radius-2xl",
  "radius-3xl": "radius-3xl",
};

function drift(light: boolean): string[] {
  const from = light ? desktopLight : desktopDark;
  const to = light ? webLight : webDark;
  return Object.entries(ROLES)
    .filter(([desktop]) => from.has(desktop))
    .filter(([desktop, web]) => from.get(desktop) !== to.get(web))
    .map(
      ([desktop, web]) => `${desktop} → --${web}: ${to.get(web) ?? "missing"}`,
    );
}

describe("shared design tokens", () => {
  it("keeps the light palette, scale and elevation in sync", () => {
    expect(drift(true)).toEqual([]);
  });

  it("keeps the dark palette in sync", () => {
    expect(drift(false)).toEqual([]);
  });

  it("uses one default accent hue in both editions", () => {
    const desktopAccent = readFileSync(
      join(process.cwd(), "src/lib/accent.ts"),
      "utf8",
    );
    const webAccent = readFileSync(
      join(process.cwd(), "../../web/src/components/accent.tsx"),
      "utf8",
    );
    expect(desktopAccent).toMatch(/DEFAULT_ACCENT: Accent = "blue"/);
    expect(webAccent).toMatch(/DEFAULT_ACCENT: Accent = "blue"/);

    // The JS swatch duplicates the CSS ramp because CSS cannot read a JS
    // variable at build time. Guard that duplication instead of deleting it.
    const blue = desktopAccent.slice(
      desktopAccent.indexOf('id: "blue"'),
      desktopAccent.indexOf('id: "green"'),
    );
    expect(blue).toContain(`brand: "${desktopLight.get("color-brand")}"`);
    expect(blue).toContain(`hover: "${desktopLight.get("color-brand-hover")}"`);
    expect(blue).toContain(
      `strong: "${desktopLight.get("color-brand-strong")}"`,
    );
    expect(blue).toContain(`brand: "${desktopDark.get("color-brand")}"`);
  });

  it("opens both shells with the same sidebar width", () => {
    const desktop = readFileSync(
      join(process.cwd(), "src/features/shell/Sidebar.tsx"),
      "utf8",
    );
    const web = readFileSync(
      join(process.cwd(), "../../web/src/app/sidebarConfig.ts"),
      "utf8",
    );
    expect(desktop).toMatch(/const SIDEBAR_WIDTH = 256;/);
    expect(web).toMatch(/SIDEBAR_DEFAULT_WIDTH = 256;/);
  });

  it("translates shared Japanese keys the same way in both editions", () => {
    function dictionary(path: string): Map<string, string> {
      const source = readFileSync(path, "utf8");
      const entries = new Map<string, string>();
      for (const match of source.matchAll(
        /^\s*"([^"]+)":\s*"((?:[^"\\]|\\.)*)",?$/gm,
      )) {
        entries.set(match[1], match[2]);
      }
      return entries;
    }
    const desktopShared = dictionary(
      join(process.cwd(), "src/lib/i18n/shared.ts"),
    );
    const webShared = dictionary(
      join(process.cwd(), "../../web/src/app/i18n.shared.ts"),
    );
    const desktop = new Map([
      ...desktopShared,
      ...dictionary(join(process.cwd(), "src/lib/i18n/en.ts")),
    ]);
    const web = new Map([
      ...webShared,
      ...dictionary(join(process.cwd(), "../../web/src/app/i18n.ts")),
    ]);
    // The generated modules are copies; a regression that empties them would
    // make the comparison below vacuous.
    expect(desktopShared.size).toBeGreaterThan(0);
    expect([...webShared.entries()]).toEqual([...desktopShared.entries()]);
    const differing = [...desktop.keys()]
      .filter((key) => web.has(key) && web.get(key) !== desktop.get(key))
      .map((key) => `${key}: ${desktop.get(key)} / ${web.get(key)}`);
    expect(differing).toEqual([]);
  });

  it("defines every CSS variable it references in the web stylesheet", () => {
    const css = withoutComments(webCss);
    const declared = new Set(
      [...css.matchAll(/--([\w-]+)\s*:/g)].map((m) => m[1]),
    );
    // Variables supplied at runtime (viewport height, resizable sidebar) carry
    // their own fallback, so a missing declaration is not a broken value.
    const referenced = [...css.matchAll(/var\(--([\w-]+)\s*([,)])/g)]
      .filter((match) => match[2] === ")")
      .map((match) => match[1]);
    const missing = [
      ...new Set(referenced.filter((name) => !declared.has(name))),
    ];
    expect(missing).toEqual([]);
  });
});
