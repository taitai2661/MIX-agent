// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setLanguage } from "@/app/i18n";
import type { Run } from "./types";
import { BrowserPanel } from "./BrowserPanel";

const apiMock = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("@/app/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/app/api")>();
  return { ...actual, api: apiMock };
});

beforeAll(() => {
  (
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  // A shared i18n module can be reinitialised by another test worker/file.
  setLanguage("ja");
  vi.clearAllMocks();
});

const frames = [
  {
    artifact_id: "frame-1",
    url: "https://example.com/",
    tool: "browser_navigate",
  },
  {
    artifact_id: "frame-2",
    url: "https://example.com/docs",
    tool: "manual",
  },
];

const run = {
  id: "run-1",
  status: "completed",
  browser_manual_active: false,
  browser_pause_requested: false,
  approvals: [],
} as unknown as Run;

function clientWithFrames(id = "run-1", data = frames) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(["browser-frames", id], data);
  return client;
}

function staticPanel(value: Run = run) {
  return renderToStaticMarkup(
    <QueryClientProvider client={clientWithFrames()}>
      <BrowserPanel runId="run-1" run={value} onChange={vi.fn()} />
    </QueryClientProvider>,
  );
}

function mountPanel(value: Run = run) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <QueryClientProvider client={clientWithFrames()}>
        <BrowserPanel runId="run-1" run={value} onChange={vi.fn()} />
      </QueryClientProvider>,
    );
  });
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes(text),
  );
  if (!button) throw new Error(`button not found: ${text}`);
  return button as HTMLButtonElement;
}

describe("BrowserPanel", () => {
  it("renders a frame tab and its screenshot", () => {
    const html = staticPanel();
    expect(html).toContain("ブラウザ画面");
    expect(html).toContain("https://example.com/docs");
    expect(html).toContain("2 操作");
    // Timeline entries are the frame "tabs"; the latest one is selected.
    expect(html).toContain("1. navigate");
    expect(html).toContain("2. 手動操作");
    expect(html).toContain('class="selected"');
    expect(html).toContain("/api/v1/runs/run-1/browser-frames/frame-2");
  });

  it("offers the pause control while a run is running", () => {
    const html = staticPanel({ ...run, status: "running" } as unknown as Run);
    expect(html).toContain("一時停止して操作");
    expect(html).toContain("拡大");
  });

  it("offers manual takeover before a pending browser approval", () => {
    const html = staticPanel({
      ...run,
      status: "waiting_approval",
      approvals: [{ status: "pending", data: { tool: "browser_click" } }],
    } as unknown as Run);
    expect(html).toContain("承認前に手動操作");
  });

  it("renders the manual controls when the user owns the browser", () => {
    const html = staticPanel({
      ...run,
      status: "paused",
      browser_manual_active: true,
    } as unknown as Run);
    expect(html).toContain("ブラウザへの入力");
    expect(html).toContain("AIに戻す");
    expect(html).toContain("下へ");
  });

  it("selects an older frame from the timeline", async () => {
    const { container, unmount } = mountPanel();
    await act(async () => {
      buttonByText(container, "2. 手動操作").click();
    });
    expect(container.querySelector(".selected")?.textContent).toContain("2.");
    expect(container.querySelector(".browser-panel-url")?.textContent).toBe(
      "https://example.com/docs",
    );
    unmount();
  });

  it("sends typed text through the manual-input action", async () => {
    const { container, unmount } = mountPanel({
      ...run,
      status: "paused",
      browser_manual_active: true,
    } as unknown as Run);
    const input = container.querySelector(
      'input[aria-label="ブラウザへの入力"]',
    ) as HTMLInputElement;
    await act(async () => {
      // React tracks the last value it wrote; bypass the tracker so the
      // synthetic onChange actually fires.
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(input, "hello");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      buttonByText(container, "入力").click();
    });
    expect(apiMock).toHaveBeenCalledWith("/runs/run-1/browser-manual", "POST", {
      action: "type",
      text: "hello",
    });
    unmount();
  });

  it("renders nothing until a frame exists", () => {
    const client = clientWithFrames("run-2", []);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <BrowserPanel runId="run-2" run={run} onChange={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(html).toBe("");
  });
});
