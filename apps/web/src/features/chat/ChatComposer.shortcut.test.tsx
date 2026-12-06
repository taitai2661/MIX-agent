// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLanguage } from "@/app/i18n";
import { ChatComposer, type ChatComposerProps } from "./ChatComposer";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

function mount(overrides: Partial<ChatComposerProps> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const props: ChatComposerProps = {
    text: "",
    onTextChange: () => {},
    onSubmit: () => {},
    textareaRef: { current: null },
    attachments: [],
    onRemoveAttachment: () => {},
    onAttach: () => {},
    uploading: false,
    model: "auto",
    onModelChange: () => {},
    mode: "chat",
    onModeChange: () => {},
    researchMode: false,
    onResearchModeChange: () => {},
    agent: "",
    onAgentChange: () => {},
    selectedProject: "",
    onSelectedProjectChange: () => {},
    temporaryMode: false,
    onTemporaryModeChange: () => {},
    allowTools: false,
    onAllowToolsChange: () => {},
    active: false,
    busy: false,
    needsProviderSetup: false,
    hasNoProviders: false,
    pageError: null,
    onRetry: () => {},
    onConnectProvider: () => {},
    onStop: () => {},
    ...overrides,
  };
  act(() =>
    root.render(
      <MemoryRouter>
        <ChatComposer {...props} />
      </MemoryRouter>,
    ),
  );
  mounted.push({ root, container });
  return container;
}

function keydown(element: Element, init: KeyboardEventInit) {
  act(() => {
    element.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, ...init }),
    );
  });
}

const stored = new Map<string, string>();
beforeEach(() => {
  stored.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
    clear: () => stored.clear(),
  });
  setLanguage("ja");
});
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.unstubAllGlobals();
});

describe("ChatComposer send shortcut", () => {
  it("sends on Enter (and Cmd/Ctrl+Enter) with the default hint", () => {
    const onSubmit = vi.fn();
    const container = mount({ onSubmit });
    const textarea = container.querySelector("textarea")!;
    expect(container.textContent).toContain("Enterで送信 / Shift+Enterで改行");

    keydown(textarea, { key: "Enter", shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    keydown(textarea, { key: "Enter" });
    keydown(textarea, { key: "Enter", metaKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it("uses the stored modifier preference for both the key handler and hint", () => {
    stored.set("mix-agent-send-shortcut", "modifier");
    const onSubmit = vi.fn();
    const container = mount({ onSubmit });
    const textarea = container.querySelector("textarea")!;
    expect(container.textContent).toContain("Ctrl+Enterで送信 / Enterで改行");
    expect(container.textContent).not.toContain(
      "Enterで送信 / Shift+Enterで改行",
    );

    keydown(textarea, { key: "Enter" });
    keydown(textarea, { key: "Enter", shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    keydown(textarea, { key: "Enter", ctrlKey: true });
    keydown(textarea, { key: "Enter", metaKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(
      container
        .querySelector('[aria-label="送信"]')
        ?.getAttribute("aria-keyshortcuts"),
    ).toBe("meta+Enter ctrl+Enter");
  });

  it("lets an explicit prop override the stored preference", () => {
    stored.set("mix-agent-send-shortcut", "modifier");
    const container = mount({ sendShortcut: "enter" });
    expect(container.textContent).toContain("Enterで送信 / Shift+Enterで改行");
  });
});
