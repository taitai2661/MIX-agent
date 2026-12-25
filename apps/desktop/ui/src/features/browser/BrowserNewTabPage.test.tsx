import { beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { setLanguage } from "@/lib/i18n";
import { BrowserNewTabPage } from "./BrowserNewTabPage";

beforeAll(() => setLanguage("ja"));

describe("BrowserNewTabPage", () => {
  it("tiles open panel destinations including Activity", () => {
    const onSelect = vi.fn();
    render(<BrowserNewTabPage onSelect={onSelect} onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "アクティビティ" }));
    expect(onSelect).toHaveBeenCalledWith("activity");
    expect(screen.getByRole("button", { name: "使用状況" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "開く" })).toBeVisible();
  });

  it("navigates from the search field", () => {
    const onNavigate = vi.fn();
    render(<BrowserNewTabPage onSelect={vi.fn()} onNavigate={onNavigate} />);

    const search = screen.getByRole("textbox", {
      name: "ファイルを検索するか、URL を入力",
    });
    fireEvent.change(search, { target: { value: "example.com" } });
    fireEvent.submit(search.closest("form")!);

    expect(onNavigate).toHaveBeenCalledWith("https://example.com");
    expect(search).toHaveValue("");
  });

  it("ignores an empty search", () => {
    const onNavigate = vi.fn();
    render(<BrowserNewTabPage onSelect={vi.fn()} onNavigate={onNavigate} />);

    const search = screen.getByRole("textbox", {
      name: "ファイルを検索するか、URL を入力",
    });
    fireEvent.submit(search.closest("form")!);

    expect(onNavigate).not.toHaveBeenCalled();
  });
});
