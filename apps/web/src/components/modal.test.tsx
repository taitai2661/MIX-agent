// @vitest-environment jsdom
/// Dialog keyboard behaviour: a document-level Escape handler must only close
/// the topmost dialog, background content must be inert, and focus returns to
/// whatever opened the dialog.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmButton, ConfirmModal } from "./modal";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(ui: React.ReactNode) {
  act(() => root.render(ui));
}

function escape() {
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
}

function dialogs(): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[role="dialog"]'));
}

describe("web modal dialogs", () => {
  it("Escape closes only the topmost dialog", () => {
    const onCancelBottom = vi.fn();
    const onCancelTop = vi.fn();

    function Stack() {
      const [bottomOpen, setBottomOpen] = useState(true);
      const [topOpen, setTopOpen] = useState(true);
      return (
        <>
          <button type="button" data-testid="background">
            background
          </button>
          {bottomOpen && (
            <ConfirmModal
              title="下のダイアログ"
              message="下"
              onConfirm={() => {}}
              onCancel={() => {
                onCancelBottom();
                setBottomOpen(false);
              }}
            />
          )}
          {topOpen && (
            <ConfirmModal
              title="上のダイアログ"
              message="上"
              onConfirm={() => {}}
              onCancel={() => {
                onCancelTop();
                setTopOpen(false);
              }}
            />
          )}
        </>
      );
    }

    render(<Stack />);
    expect(dialogs()).toHaveLength(2);

    escape();
    expect(onCancelTop).toHaveBeenCalledTimes(1);
    expect(onCancelBottom).not.toHaveBeenCalled();
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]?.textContent).toContain("下のダイアログ");

    escape();
    expect(onCancelBottom).toHaveBeenCalledTimes(1);
    expect(onCancelTop).toHaveBeenCalledTimes(1);
    expect(dialogs()).toHaveLength(0);
  });

  it("inerts the background while open and restores it on close", () => {
    render(
      <>
        <button type="button" data-testid="background">
          background
        </button>
        <ConfirmButton title="確認" message="本文" onConfirm={() => {}}>
          open
        </ConfirmButton>
      </>,
    );
    const background = container.querySelector<HTMLElement>(
      '[data-testid="background"]',
    )!;
    expect(background.hasAttribute("inert")).toBe(false);
    const trigger = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "open",
    )!;

    act(() => {
      trigger.focus();
      trigger.click();
    });
    expect(dialogs()).toHaveLength(1);
    expect(background.hasAttribute("inert")).toBe(true);
    expect(document.activeElement?.tagName).toBe("BUTTON");
    expect(dialogs()[0]?.contains(document.activeElement)).toBe(true);

    escape();
    expect(dialogs()).toHaveLength(0);
    expect(background.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });
});
