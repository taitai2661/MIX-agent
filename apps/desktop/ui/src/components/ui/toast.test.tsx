import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useToasts } from "@/lib/toast";
import { Toaster } from "./toast";

afterEach(() => {
  useToasts.setState({ toasts: [] });
});

describe("Toaster", () => {
  it("keeps the live region mounted and announces only the message text", () => {
    render(<Toaster />);
    const status = screen.getByRole("status");
    expect(status).toBeEmptyDOMElement();

    act(() => {
      useToasts.getState().push({
        message: "保存しました",
        action: { label: "取り消す", onClick: vi.fn() },
        timeoutMs: 7000,
      });
    });

    expect(status).toHaveTextContent("保存しました");
    // The undo control is outside the live region: announcing it as part of
    // the message made the toast read like a form rather than a notification.
    expect(status).not.toHaveTextContent("取り消す");
    expect(within(status).queryByRole("button")).toBeNull();
  });

  it("runs the undo action and dismisses the toast", async () => {
    const user = userEvent.setup();
    const undo = vi.fn();
    const onDismiss = vi.fn();
    render(<Toaster />);

    act(() => {
      useToasts.getState().push({
        message: "「Thread」を削除しました",
        action: { label: "削除を取り消す", onClick: undo },
        timeoutMs: 7000,
        onDismiss,
      });
    });

    expect(screen.getByRole("status")).toHaveTextContent("Thread");

    await user.click(screen.getByRole("button", { name: "削除を取り消す" }));
    expect(undo).toHaveBeenCalledTimes(1);
    // Undo cancelled the deferred work.
    expect(onDismiss).not.toHaveBeenCalled();
    expect(screen.queryAllByTestId("toast-row")).toHaveLength(0);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("runs onDismiss when the toast times out or is closed", () => {
    vi.useFakeTimers();
    try {
      const onDismiss = vi.fn();
      render(<Toaster />);
      act(() => {
        useToasts
          .getState()
          .push({ message: "bye", timeoutMs: 1000, onDismiss });
      });
      expect(screen.getAllByTestId("toast-row")).toHaveLength(1);

      act(() => {
        vi.advanceTimersByTime(1001);
      });
      expect(screen.queryAllByTestId("toast-row")).toHaveLength(0);
      expect(onDismiss).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts the timer when a fixed id is re-pushed and settles the old toast", () => {
    vi.useFakeTimers();
    try {
      const firstDismiss = vi.fn();
      render(<Toaster />);
      act(() => {
        useToasts.getState().push({
          id: "autosave",
          message: "first",
          timeoutMs: 1000,
          onDismiss: firstDismiss,
        });
      });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      act(() => {
        useToasts.getState().push({
          id: "autosave",
          message: "second",
          timeoutMs: 1000,
        });
      });
      // The replaced toast's deferred work is no longer cancellable, so it
      // must run instead of being silently dropped.
      expect(firstDismiss).toHaveBeenCalledTimes(1);
      act(() => {
        vi.advanceTimersByTime(600);
      });
      // The remaining 400ms of the old timer must not dismiss the new toast.
      expect(screen.getByTestId("toast-row")).toHaveTextContent("second");
      expect(screen.getByRole("status")).toHaveTextContent("second");
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.queryAllByTestId("toast-row")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let a throwing onDismiss break dismissal", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<Toaster />);
    act(() => {
      useToasts.getState().push({
        message: "boom",
        timeoutMs: 10,
        onDismiss: () => {
          throw new Error("nope");
        },
      });
    });
    const id = useToasts.getState().toasts[0]!.id;
    expect(() => useToasts.getState().dismiss(id)).not.toThrow();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it("pauses while hovered so the undo window is reachable", () => {
    vi.useFakeTimers();
    try {
      const onDismiss = vi.fn();
      render(<Toaster />);
      act(() => {
        useToasts
          .getState()
          .push({ message: "hold", timeoutMs: 1000, onDismiss });
      });
      const row = screen.getByTestId("toast-row");

      fireEvent.pointerEnter(row);
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.getAllByTestId("toast-row")).toHaveLength(1);
      expect(onDismiss).not.toHaveBeenCalled();

      fireEvent.pointerLeave(row);
      act(() => {
        vi.advanceTimersByTime(1001);
      });
      expect(screen.queryAllByTestId("toast-row")).toHaveLength(0);
      expect(onDismiss).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps the queue at three and settles the oldest toast it drops", () => {
    const onDismiss = vi.fn();
    render(<Toaster />);
    act(() => {
      for (let i = 1; i <= 5; i += 1) {
        useToasts.getState().push({
          message: `toast ${i}`,
          timeoutMs: 7000,
          ...(i === 1 ? { onDismiss } : {}),
        });
      }
    });

    const rows = screen.getAllByTestId("toast-row");
    expect(rows).toHaveLength(3);
    expect(rows[2]).toHaveTextContent("toast 5");
    expect(rows.some((row) => row.textContent?.includes("toast 1"))).toBe(
      false,
    );
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
