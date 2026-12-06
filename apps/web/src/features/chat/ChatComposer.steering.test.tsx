// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLanguage } from "@/app/i18n";
import { ChatComposer, type ChatComposerProps } from "./ChatComposer";
import type { Run } from "./types";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

function mount(props: ChatComposerProps) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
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

function click(element: Element | null) {
  expect(element).not.toBeNull();
  act(() => {
    element!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

const run = { id: "r1", status: "running" } as Run;

const baseProps = (): ChatComposerProps => ({
  text: "修正して",
  onTextChange: () => {},
  onSubmit: () => {},
  textareaRef: { current: null },
  attachments: [],
  onRemoveAttachment: () => {},
  onAttach: () => {},
  uploading: false,
  model: "auto",
  onModelChange: () => {},
  mode: "agent",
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
  active: true,
  busy: true,
  needsProviderSetup: false,
  hasNoProviders: false,
  pageError: null,
  onRetry: () => {},
  onConnectProvider: () => {},
  onStop: () => {},
  run,
});

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as Response;
}

beforeEach(() => setLanguage("ja"));
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.unstubAllGlobals();
});

describe("ChatComposer steering", () => {
  it("shows a steer action alongside stop while a run is active", () => {
    const onStop = vi.fn();
    const container = mount({ ...baseProps(), onStop });
    const actions = container.querySelector(".composer-actions")!;
    expect(actions.querySelector('[aria-label="停止"]')).not.toBeNull();
    expect(
      actions.querySelector('[aria-label="実行中に追加指示を送る"]'),
    ).not.toBeNull();
    expect(actions.querySelector('[aria-label="送信"]')).toBeNull();
    click(actions.querySelector(".send")!);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("queues a mid-run instruction and shows the queue with edit/remove", async () => {
    let queue: Array<{ seq: number; content: string }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/steering") && (!init || init.method === "GET"))
        return jsonResponse(queue);
      if (url.endsWith("/steer")) {
        queue = [{ seq: 1, content: "修正して" }];
        return jsonResponse({ ok: true, seq: 1 });
      }
      if (url.endsWith("/steering/1/update")) {
        queue = [{ seq: 1, content: "別の修正" }];
        return jsonResponse({ ok: true });
      }
      if (url.endsWith("/steering/1/remove")) {
        queue = [];
        return jsonResponse({ ok: true });
      }
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const container = mount(baseProps());
    const steer = container.querySelector(
      '[aria-label="実行中に追加指示を送る"]',
    );
    expect(steer).not.toBeNull();
    await act(async () => {
      steer!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/runs/r1/steer",
      expect.objectContaining({ method: "POST" }),
    );
    await vi.waitFor(() =>
      expect(container.textContent).toContain(
        "1件の指示を次のターンで送信します",
      ),
    );
    expect(container.textContent).toContain("修正して");

    click(container.querySelector('[aria-label="指示を編集"]'));
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="指示を編集"]',
    );
    expect(input).not.toBeNull();
    await act(async () => {
      input!.setRangeText("別の修正", 0, input!.value.length, "end");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container
        .querySelector('[aria-label="保存"]')!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/runs/r1/steering/1/update",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    await vi.waitFor(() =>
      expect(
        container.querySelector('[aria-label="指示を削除"]'),
      ).not.toBeNull(),
    );

    click(container.querySelector('[aria-label="指示を削除"]'));
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/runs/r1/steering/1/remove",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });
});
