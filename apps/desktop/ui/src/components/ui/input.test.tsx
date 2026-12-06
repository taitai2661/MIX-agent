import { readFileSync } from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { Select } from "./input";

describe("Select", () => {
  it("is a native select with the themeable picker hook and no clipping mask", () => {
    const ref = createRef<HTMLSelectElement>();
    const onChange = vi.fn();
    render(
      <Select ref={ref} value="ask" onChange={onChange} className="w-30">
        <option value="allow">allow</option>
        <option value="ask">ask</option>
        <option value="deny">deny</option>
      </Select>,
    );

    const select = screen.getByRole("combobox");
    expect(select.tagName).toBe("SELECT");
    expect(ref.current).toBe(select);
    expect(select).toHaveClass("ui-select", "w-30");
    // A mask on the select clips the whole control — label and border included —
    // so the chevron is a background image instead (tokens.css). jsdom does not
    // load stylesheets, so assert the rule itself rather than a computed style.
    const tokens = readFileSync(
      path.resolve(process.cwd(), "src/styles/tokens.css"),
      "utf8",
    );
    const rule = /\.ui-select\s*\{([^}]*)\}/.exec(tokens)?.[1] ?? "";
    expect(rule).toContain("background-image: var(--select-chevron)");
    expect(rule).not.toContain("mask-image");
  });
});
