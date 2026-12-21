import { render, waitFor, fireEvent } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CodeEditor } from "./CodeEditor";
import { useAppShortcuts } from "@/features/shell/useShellEvents";
import { useUi } from "@/lib/ui";

beforeAll(() => {
  // jsdom's Range lacks layout APIs CodeMirror uses when measuring.
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () =>
      ({
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        toJSON: () => ({}),
      }) as DOMRect;
  }
});

function Harness({ onSave }: { onSave: () => void }) {
  useAppShortcuts();
  return (
    <CodeEditor
      path="src/example.ts"
      value="const a = 1;\n"
      onChange={() => {}}
      onSave={onSave}
    />
  );
}

describe("CodeEditor save shortcut", () => {
  afterEach(() => {
    useUi.setState({ zoom: 1 });
  });

  it("lets the editor handle Mod+S instead of swallowing it globally", async () => {
    const onSave = vi.fn();
    render(<Harness onSave={onSave} />);
    await waitFor(() =>
      expect(document.querySelector(".cm-editor")).not.toBeNull(),
    );
    const content = document.querySelector(".cm-content") as HTMLElement;
    expect(content).not.toBeNull();
    content.focus();
    // CodeMirror's Mod-s resolves to Ctrl-s on non-mac platforms (jsdom).
    fireEvent.keyDown(content, {
      key: "s",
      code: "KeyS",
      keyCode: 83,
      ctrlKey: true,
    });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  });

  it("still swallows Mod+S outside the editor so the WebView save dialog stays closed", async () => {
    render(<Harness onSave={() => {}} />);
    await waitFor(() =>
      expect(document.querySelector(".cm-editor")).not.toBeNull(),
    );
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
