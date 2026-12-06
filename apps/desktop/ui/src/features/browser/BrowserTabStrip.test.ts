import { fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { setLanguage } from "@/lib/i18n";
import type { BrowserTabView } from "@/lib/types";
import { BrowserTabStrip, tabAvatar } from "./BrowserTabStrip";

beforeAll(() => setLanguage("ja"));

const tab = (id: string, active = false): BrowserTabView => ({
  id,
  url: `https://${id}.example/`,
  title: id.toUpperCase(),
  active,
});

describe("tabAvatar", () => {
  it("uses the host initial and a stable tone", () => {
    const first = tabAvatar("https://www.example.com/a");
    const second = tabAvatar("https://www.example.com/b");
    expect(first.label).toBe("E");
    expect(first.tone).toBe(second.tone);
  });

  it("has no avatar for a blank tab", () => {
    expect(tabAvatar("about:blank")).toEqual({ label: "", tone: "" });
    expect(tabAvatar(null)).toEqual({ label: "", tone: "" });
  });

  it("survives a malformed URL", () => {
    expect(tabAvatar("not a url").label).toBe("N");
  });
});

describe("BrowserTabStrip keyboard model", () => {
  it("moves focus and switches tabs with arrows, Home and End", () => {
    const onSwitch = vi.fn();
    render(
      createElement(BrowserTabStrip, {
        tabs: [tab("t1", true), tab("t2"), tab("t3")],
        onSwitch,
        onClose: vi.fn(),
        onNew: vi.fn(),
      }),
    );
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((item) => item.tabIndex)).toEqual([0, -1, -1]);

    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    const second = screen.getByRole("tab", { name: "T2" });
    expect(document.activeElement).toBe(second);
    expect(onSwitch).toHaveBeenLastCalledWith("t2");

    fireEvent.keyDown(second, { key: "End" });
    const third = screen.getByRole("tab", { name: "T3" });
    expect(document.activeElement).toBe(third);
    expect(onSwitch).toHaveBeenLastCalledWith("t3");

    fireEvent.keyDown(third, { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[0]);
    expect(onSwitch).toHaveBeenLastCalledWith("t1");

    fireEvent.keyDown(tabs[0], { key: "Home" });
    expect(document.activeElement).toBe(tabs[0]);
    expect(onSwitch).toHaveBeenLastCalledWith("t1");
  });

  it("names each close button after its tab and keeps it out of the tab order", () => {
    const onClose = vi.fn();
    render(
      createElement(BrowserTabStrip, {
        tabs: [tab("t1", true), tab("t2")],
        onSwitch: vi.fn(),
        onClose,
        onNew: vi.fn(),
      }),
    );

    const closeButtons = screen.getAllByRole("button", {
      name: /タブを閉じる/,
    });
    expect(
      closeButtons.map((button) => button.getAttribute("aria-label")),
    ).toEqual(["タブを閉じる: T1", "タブを閉じる: T2"]);
    expect(closeButtons.every((button) => button.tabIndex === -1)).toBe(true);
    expect(screen.getAllByRole("tab").map((tab) => tab.tabIndex)).toEqual([
      0, -1,
    ]);

    fireEvent.keyDown(screen.getByRole("tab", { name: "T2" }), {
      key: "Delete",
    });
    expect(onClose).toHaveBeenCalledWith("t2");
  });
});
