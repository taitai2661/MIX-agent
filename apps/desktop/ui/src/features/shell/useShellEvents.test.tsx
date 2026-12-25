import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, renderHook } from "@testing-library/react";
import { useUi } from "@/lib/ui";
import {
  applyOpenTarget,
  browserSplitRatio,
  useAppShortcuts,
} from "./useShellEvents";

describe("browserSplitRatio", () => {
  it("reads the tool hint and clamps it to the supported range", () => {
    expect(browserSplitRatio({ split_ratio: 0.65 })).toBe(0.65);
    expect(browserSplitRatio({ split_ratio: "0.4" })).toBe(0.4);
    expect(browserSplitRatio({ split_ratio: 2 })).toBe(0.8);
    expect(browserSplitRatio({ split_ratio: 0 })).toBe(0.2);
  });

  it("treats an absent or invalid hint as no hint", () => {
    expect(browserSplitRatio({ action: "navigate" })).toBeNull();
    expect(browserSplitRatio({ split_ratio: "wide" })).toBeNull();
    expect(browserSplitRatio(null)).toBeNull();
  });
});

describe("global Escape handling", () => {
  afterEach(() => {
    document
      .querySelectorAll("[data-test-overlay]")
      .forEach((el) => el.remove());
    useUi.setState({
      rightPanel: "none",
      paletteOpen: false,
      shortcutsOpen: false,
    });
  });

  it("does not close the right panel when a dialog above it owns Escape", () => {
    renderHook(() => useAppShortcuts());
    useUi.setState({ rightPanel: "changes" });
    const dialog = document.createElement("div");
    dialog.dataset.testOverlay = "";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("data-state", "open");
    document.body.append(dialog);

    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(useUi.getState().rightPanel).toBe("changes");

    // Once the dialog is gone, the same key closes the panel.
    dialog.remove();
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(useUi.getState().rightPanel).toBe("none");
  });

  it("closes the right panel even while its own overlay dialog is painted", () => {
    renderHook(() => useAppShortcuts());
    useUi.setState({ rightPanel: "changes" });
    const panel = document.createElement("div");
    panel.dataset.testOverlay = "";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("data-state", "open");
    panel.setAttribute("data-side-panel", "right");
    document.body.append(panel);

    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(useUi.getState().rightPanel).toBe("none");
  });
});

describe("Mod+S handling", () => {
  afterEach(() => {
    useUi.setState({ zoom: 1 });
  });

  it("leaves Mod+S to CodeMirror inside the editor", () => {
    renderHook(() => useAppShortcuts());
    const editor = document.createElement("div");
    editor.className = "cm-editor";
    const content = document.createElement("div");
    content.setAttribute("contenteditable", "true");
    editor.append(content);
    document.body.append(editor);
    try {
      const event = new KeyboardEvent("keydown", {
        key: "s",
        code: "KeyS",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      content.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    } finally {
      editor.remove();
    }
  });

  it("prevents the WebView save dialog outside the editor", () => {
    renderHook(() => useAppShortcuts());
    const event = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
});

describe("applyOpenTarget", () => {
  afterEach(() => {
    useUi.setState({
      view: "chat",
      surface: "chat",
      conversationId: null,
      activityRunId: null,
      rightPanel: "none",
      approvalsOpen: false,
    });
  });

  it("opens the thread, activity panel and approval drawer for an approval target", () => {
    applyOpenTarget({
      run_id: "r1",
      conversation_id: "c1",
      mode: "agent",
      approval_id: "a1",
    });
    const state = useUi.getState();
    expect(state.view).toBe("chat");
    expect(state.surface).toBe("desktop-agent");
    expect(state.conversationId).toBe("c1");
    expect(state.activityRunId).toBe("r1");
    expect(state.rightPanel).toBe("activity");
    expect(state.approvalsOpen).toBe(true);
  });

  it("switches surfaces even without a known conversation", () => {
    applyOpenTarget({ run_id: "r2", mode: "thinking" });
    const state = useUi.getState();
    expect(state.surface).toBe("chat");
    expect(state.activityRunId).toBe("r2");
    expect(state.approvalsOpen).toBe(false);
  });
});
