import { beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { setLanguage } from "@/lib/i18n";
import { BrowserNewTabPage } from "./BrowserNewTabPage";

beforeAll(() => setLanguage("ja"));

describe("BrowserNewTabPage", () => {
  it("offers each panel as a row and reports the selection", () => {
    const onSelect = vi.fn();
    render(<BrowserNewTabPage onSelect={onSelect} />);

    expect(screen.getByRole("heading", { name: "表示パネル" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "使用状況" }));
    expect(onSelect).toHaveBeenCalledWith("usage");
  });
});
