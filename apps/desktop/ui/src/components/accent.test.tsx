import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { AccentPicker } from "./accent";

function hexToRgb(hex: string): number[] {
  const value = hex.replace("#", "");
  return [0, 2, 4].map((i) => Number.parseInt(value.slice(i, i + 2), 16));
}

function paintedRgb(element: HTMLElement): number[] {
  const raw =
    getComputedStyle(element).backgroundColor || element.style.background;
  if (raw.startsWith("#")) return hexToRgb(raw);
  const match = raw.match(/\d+/g) ?? [];
  return match.slice(0, 3).map(Number);
}

describe("AccentPicker", () => {
  beforeEach(() => {
    localStorage.clear();
    setLanguage("ja");
    document.documentElement.dataset.theme = "light";
    useUi.setState({ accent: "blue" });
  });

  afterEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("style");
  });

  it("renders every accent and applies the selected one", async () => {
    const user = userEvent.setup();
    render(<AccentPicker />);

    expect(screen.getAllByRole("button")).toHaveLength(7);
    const rose = screen.getByRole("button", { name: "ピンク" });
    expect(rose).toHaveAttribute("aria-pressed", "false");
    expect(paintedRgb(rose)).toEqual(hexToRgb("#db2777"));

    await user.click(rose);

    expect(rose).toHaveAttribute("aria-pressed", "true");
    expect(useUi.getState().accent).toBe("rose");
    expect(localStorage.getItem("mix-agent-accent")).toBe("rose");
    expect(
      document.documentElement.style.getPropertyValue("--color-brand"),
    ).toBe("#db2777");
  });

  it("repaints the swatches when the resolved theme changes", async () => {
    render(<AccentPicker />);
    const rose = screen.getByRole("button", { name: "ピンク" });
    expect(paintedRgb(rose)).toEqual(hexToRgb("#db2777"));

    // `system` changes reach the DOM only as a `data-theme` mutation. The
    // picker subscribes to it, so the JS palette used for each swatch follows
    // the new ramp without a settings re-render.
    document.documentElement.dataset.theme = "dark";
    await waitFor(() => expect(paintedRgb(rose)).toEqual(hexToRgb("#f472b6")));
  });
});
