/// Presence wiring for the native page-tab strip: a closed tab must fade in
/// its old slot, leave the a11y tree and the tab order, then unmount.

import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserTabView } from "@/lib/types";
import { PRESENCE_EXIT_MS } from "@/lib/usePresenceList";
import { BrowserTabStrip } from "./BrowserTabStrip";

const tab = (id: string, active = false): BrowserTabView => ({
  id,
  url: `https://${id}.example/`,
  title: id.toUpperCase(),
  active,
});

function renderStrip(tabs: BrowserTabView[]) {
  const onSwitch = vi.fn();
  const onClose = vi.fn();
  const onNew = vi.fn();
  const view = (
    <BrowserTabStrip
      tabs={tabs}
      onSwitch={onSwitch}
      onClose={onClose}
      onNew={onNew}
    />
  );
  const result = render(view);
  return {
    onSwitch,
    onClose,
    onNew,
    ...result,
    rerenderStrip: (next: BrowserTabView[]) =>
      result.rerender(
        <BrowserTabStrip
          tabs={next}
          onSwitch={onSwitch}
          onClose={onClose}
          onNew={onNew}
        />,
      ),
  };
}

describe("BrowserTabStrip presence", () => {
  afterEach(() => vi.useRealTimers());

  it("hides a closing page tab from a11y and the tab order until it unmounts", () => {
    vi.useFakeTimers();
    const tabs = [tab("t1", true), tab("t2")];
    const { rerenderStrip } = renderStrip(tabs);
    expect(screen.getAllByRole("tab")).toHaveLength(2);

    rerenderStrip([tabs[0]]);
    const exiting = document.querySelector<HTMLElement>(
      '[data-exiting="true"]',
    );
    expect(exiting).not.toBeNull();
    expect(exiting).toHaveAttribute("aria-hidden", "true");
    const buttons = Array.from(exiting!.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button).toBeDisabled();
      expect(button).toHaveAttribute("tabindex", "-1");
    }
    // Only the live tab is exposed in the accessibility tree.
    expect(screen.getAllByRole("tab")).toHaveLength(1);

    act(() => vi.advanceTimersByTime(PRESENCE_EXIT_MS));
    expect(document.querySelector('[data-exiting="true"]')).toBeNull();
    expect(screen.getAllByRole("tab")).toHaveLength(1);
  });

  it("moves focus to the active tab when a focused tab is closed", () => {
    vi.useFakeTimers();
    const tabs = [tab("t1", true), tab("t2")];
    const { rerenderStrip } = renderStrip(tabs);
    const second = screen.getByRole("tab", { name: "T2" });
    second.focus();
    expect(document.activeElement).toBe(second);

    rerenderStrip([tabs[0]]);
    expect(document.activeElement).toBe(
      screen.getByRole("tab", { name: "T1" }),
    );
  });
});
