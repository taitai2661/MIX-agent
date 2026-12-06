// @vitest-environment jsdom
/// Toast roles must match severity, and the dismiss timer must pause while a
/// reader's pointer or keyboard focus is on the toast (WCAG 2.2.1).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ToastProvider, useToast } from "./toast";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

function Harness() {
  const { addToast } = useToast();
  return (
    <>
      <button
        type="button"
        data-testid="add-success"
        onClick={() => addToast({ type: "success", title: "保存しました" })}
      >
        success
      </button>
      <button
        type="button"
        data-testid="add-error"
        onClick={() => addToast({ type: "error", title: "失敗しました" })}
      >
        error
      </button>
    </>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <ToastProvider>
        <Harness />
      </ToastProvider>,
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function click(testId: string) {
  const button = container.querySelector<HTMLButtonElement>(
    `[data-testid="${testId}"]`,
  )!;
  act(() => button.click());
}

function toast(): HTMLElement {
  return container.querySelector<HTMLElement>(".toast")!;
}

function pointer(target: HTMLElement, over: boolean) {
  act(() => {
    target.dispatchEvent(
      new Event(over ? "pointerover" : "pointerout", {
        bubbles: true,
        // Coming from / leaving to the document makes React synthesize
        // pointerenter / pointerleave on the toast row.
      }),
    );
  });
}

describe("web toasts", () => {
  it("uses alert only for errors and status for everything else", () => {
    click("add-success");
    expect(toast().getAttribute("role")).toBe("status");
    click("add-error");
    const toasts = container.querySelectorAll<HTMLElement>(".toast");
    expect(toasts[1]?.getAttribute("role")).toBe("alert");
  });

  it("pauses the dismiss timer on hover and resumes on leave", () => {
    click("add-success");
    expect(toast()).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    pointer(toast(), true);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.querySelector(".toast")).not.toBeNull();

    pointer(toast(), false);
    act(() => {
      vi.advanceTimersByTime(2999);
    });
    expect(container.querySelector(".toast")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(container.querySelector(".toast")).toBeNull();
  });

  it("pauses on keyboard focus and resumes when focus leaves the row", () => {
    click("add-error");
    const close = toast().querySelector<HTMLButtonElement>(".toast-close")!;
    act(() => {
      close.focus();
    });
    act(() => {
      vi.advanceTimersByTime(8000);
    });
    expect(container.querySelector(".toast")).not.toBeNull();

    act(() => {
      close.blur();
    });
    act(() => {
      vi.advanceTimersByTime(7000);
    });
    expect(container.querySelector(".toast")).toBeNull();
  });
});
