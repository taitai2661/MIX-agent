import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setLanguage } from "@/lib/i18n";
import { createTimeline } from "@/lib/runEvents";
import { useRunEvents } from "@/lib/runStore";
import { useUi } from "@/lib/ui";
import type { RunView } from "@/lib/types";
import { BrowserProvider } from "@/features/browser/BrowserProvider";
import { RightPanel } from "./RightPanel";

vi.mock("@/lib/api", () => ({
  api: {
    listRuns: vi.fn(async () => [
      {
        id: "run-1",
        conversation_id: "conv-1",
        mode: "chat",
        status: "completed",
        model_id: "p:gpt-4o",
        step_count: 1,
        tool_call_count: 0,
        failed_tool_count: 0,
        started_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        summary: "",
        budget: {},
        error: null,
        usage: null,
      } satisfies RunView,
    ]),
    listModels: vi.fn(async () => [
      {
        id: "p:gpt-4o",
        provider_id: "p",
        label: "GPT-4o",
        context_window: 128_000,
        supports_vision: true,
        supports_tool_calling: true,
        supports_reasoning: false,
        auto_candidate: true,
      },
    ]),
    listProviders: vi.fn(async () => [
      {
        id: "p",
        kind: "openai",
        label: "OpenAI",
        base_url: null,
        enabled: true,
        has_api_key: true,
        preset: null,
      },
    ]),
    getConversation: vi.fn(async () => null),
    browserInvoke: vi.fn(async () => ({
      ok: true,
      payload: {
        active: { id: "t1", url: "about:blank", title: null },
        pages: [{ id: "t1", url: "about:blank", title: null, active: true }],
        can_go_back: false,
        can_go_forward: false,
      },
      artifact_id: null,
      error: null,
    })),
    browserSurfaceBounds: vi.fn(async () => undefined),
    browserStateEvent: vi.fn(async () => () => undefined),
    browserStop: vi.fn(async () => undefined),
    browserClearData: vi.fn(async () => undefined),
    openExternal: vi.fn(async () => undefined),
  },
}));

function renderPanel(
  props: {
    rightMax?: number | null;
    rowWidth?: number;
  } = {},
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <BrowserProvider>
        <RightPanel rightMax={props.rightMax} rowWidth={props.rowWidth} />
      </BrowserProvider>
    </QueryClientProvider>,
  );
}

/** Panel plus a stand-in for the composer/editor that had focus on open. */
function renderPanelWithOpener() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <BrowserProvider>
        <button type="button">composer</button>
        <RightPanel />
      </BrowserProvider>
    </QueryClientProvider>,
  );
}

/** Panel beside the app's main region, as on a restored-open startup. */
function renderPanelWithMainArea() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <BrowserProvider>
        <div id="main-content" tabIndex={-1} />
        <RightPanel />
      </BrowserProvider>
    </QueryClientProvider>,
  );
}

beforeAll(() => setLanguage("ja"));

afterEach(() => {
  // Unmount before resetting the stores: a reset while the panel is still
  // mounted schedules React updates outside of `act` and floods the run with
  // warnings.
  cleanup();
  act(() => {
    useUi.setState({
      surface: "desktop-agent",
      rightPanel: "none",
      sidePanelMode: "split",
      rightPanelDocked: true,
      rightPanelWidth: 380,
      rightPanelRatio: null,
      workspaceId: null,
      conversationId: null,
      activityRunId: null,
      browserDismissedRunId: null,
    });
    useRunEvents.setState({
      liveRunId: null,
      conversationId: null,
      timeline: null,
      byConversation: {},
    });
  });
});

describe("RightPanel on the chat surface", () => {
  it("renders the unified tab strip inside the panel without a second tablist", async () => {
    useUi.setState({
      surface: "chat",
      rightPanel: "usage",
      conversationId: "conv-1",
    });
    const timeline = createTimeline("run-1");
    timeline.usage = {
      input_tokens: 60_000,
      output_tokens: 1_200,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      context_tokens: 96_000,
      context_window: 128_000,
      estimated_cost_usd: 0.0012,
    };
    useRunEvents.setState({
      liveRunId: "run-1",
      conversationId: "conv-1",
      timeline,
      byConversation: { "conv-1": { runId: "run-1", timeline } },
    });

    const { container } = renderPanel();
    const aside = container.querySelector<HTMLElement>(
      '[data-side-panel="right"]',
    );

    // The one tablist lives inside the right panel; a second one inside the
    // body would split focus and ARIA state.
    const tablists = screen.getAllByRole("tablist");
    expect(tablists).toHaveLength(1);
    expect(aside).toContainElement(tablists[0]);
    expect(screen.queryByRole("tab")).toBeNull();
    expect((await screen.findAllByText("gpt-4o")).length).toBeGreaterThan(0);
  });

  it("scopes the tab strip to the right panel and hides it with the panel", () => {
    vi.useFakeTimers();
    try {
      useUi.setState({
        surface: "desktop-agent",
        rightPanel: "review",
        workspaceId: null,
        activeTabId: "tab-review",
        unifiedTabs: [
          { id: "tab-review", kind: "review" },
          { id: "tab-terminal", kind: "terminal", label: "ターミナル1" },
        ],
      });
      const { container } = renderPanel();
      const aside = container.querySelector<HTMLElement>(
        '[data-side-panel="right"]',
      );
      expect(aside).not.toBeNull();
      if (!aside) return;

      const strip = within(aside).getByRole("tablist");
      expect(
        within(strip).getByRole("tab", { name: "レビュー" }),
      ).toBeInTheDocument();
      expect(
        within(strip).getByRole("tab", { name: "ターミナル1" }),
      ).toBeInTheDocument();

      act(() => useUi.getState().closeRightPanel());
      act(() => vi.advanceTimersByTime(220));
      expect(container.querySelector('[data-side-panel="right"]')).toBeNull();
      expect(screen.queryByRole("tablist")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("morphs the panel into full view from the shared header", () => {
    useUi.setState({
      surface: "desktop-agent",
      rightPanel: "usage",
      sidePanelMode: "split",
    });

    renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "フル表示" }));
    expect(useUi.getState().sidePanelMode).toBe("full");
    expect(
      screen.getByRole("button", { name: "スプリット表示に戻す" }),
    ).toBeInTheDocument();
  });

  it("takes the centre column without a width or resize handle in full view", () => {
    useUi.setState({
      surface: "desktop-agent",
      rightPanel: "usage",
      sidePanelMode: "full",
      rightPanelDocked: true,
    });

    const { container } = renderPanel({ rightMax: 900, rowWidth: 1000 });
    const aside = container.querySelector<HTMLElement>(
      '[data-side-panel="right"]',
    );

    expect(aside).toHaveAttribute("data-side-panel-mode", "full");
    expect(aside?.style.width).toBe("");
    expect(screen.queryByRole("separator")).toBeNull();
  });

  it("closes the browser through the shared header and records the dismissal", () => {
    useUi.setState({
      surface: "desktop-agent",
      rightPanel: "browser",
      browserDismissedRunId: null,
    });

    renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));

    expect(useUi.getState().rightPanel).toBe("none");
    expect(useUi.getState().browserDismissedRunId).toBe("manual");
  });

  it("resizes the docked panel by dragging its left edge", () => {
    useUi.setState({
      surface: "chat",
      rightPanel: "usage",
      conversationId: "conv-1",
      rightPanelDocked: true,
      rightPanelWidth: 380,
    });
    Object.defineProperty(HTMLElement.prototype, "setPointerCapture", {
      configurable: true,
      value: vi.fn(),
    });

    try {
      renderPanel();
      const separator = screen.getByRole("separator", {
        name: "サイドパネルの幅を変更",
      });

      fireEvent.pointerDown(separator, {
        pointerId: 1,
        clientX: 600,
        button: 0,
      });
      fireEvent.pointerMove(separator, { pointerId: 1, clientX: 520 });
      fireEvent.pointerUp(separator, { pointerId: 1, clientX: 520 });

      // Dragging the right panel's left edge leftwards grows the pane.
      expect(useUi.getState().rightPanelWidth).toBe(460);
    } finally {
      delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture;
    }
  });

  it("docks the browser at two thirds and can restore standard width", async () => {
    const user = userEvent.setup();
    useUi.setState({
      surface: "desktop-agent",
      rightPanel: "browser",
      rightPanelDocked: false,
      sidePanelMode: "split",
      rightPanelRatio: null,
    });
    const { container } = renderPanel({ rightMax: 900, rowWidth: 1200 });
    const options = () =>
      user.click(screen.getByRole("button", { name: "パネルの表示設定" }));
    await options();
    await user.click(
      await screen.findByRole("menuitem", {
        name: "チャットとブラウザを 1：2 に分割",
      }),
    );
    expect(useUi.getState().rightPanelDocked).toBe(true);
    const panel = container.querySelector<HTMLElement>(
      '[data-side-panel="right"]',
    );
    expect(panel?.style.width).toBe("800px");
    await options();
    await user.click(
      await screen.findByRole("menuitem", { name: "標準幅に戻す" }),
    );
    expect(panel?.style.width).toBe("380px");
  });

  it("uses the browser ratio and records a new one after a drag", () => {
    useUi.setState({
      surface: "desktop-agent",
      rightPanel: "browser",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      rightPanelDocked: true,
      rightPanelRatio: 0.5,
      rightPanelWidth: 380,
    });
    Object.defineProperty(HTMLElement.prototype, "setPointerCapture", {
      configurable: true,
      value: vi.fn(),
    });

    try {
      const { container } = renderPanel({ rightMax: 900, rowWidth: 1000 });
      const aside = container.querySelector<HTMLElement>(
        '[data-side-panel="right"]',
      );
      expect(aside?.style.width).toBe("500px");

      const separator = screen.getByRole("separator", {
        name: "サイドパネルの幅を変更",
      });
      expect(separator.getAttribute("aria-valuemax")).toBe("900");

      fireEvent.pointerDown(separator, {
        pointerId: 1,
        clientX: 600,
        button: 0,
      });
      fireEvent.pointerMove(separator, { pointerId: 1, clientX: 520 });
      fireEvent.pointerUp(separator, { pointerId: 1, clientX: 520 });

      // 500 + 80 = 580px, remembered as 58% of the 1000px shell.
      expect(useUi.getState().rightPanelWidth).toBe(580);
      expect(useUi.getState().rightPanelRatio).toBeCloseTo(0.58, 5);
    } finally {
      delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture;
    }
  });

  it("keeps the pane mounted while it animates closed", () => {
    vi.useFakeTimers();
    try {
      useUi.setState({
        surface: "chat",
        rightPanel: "usage",
        conversationId: "conv-1",
        rightPanelDocked: true,
        rightPanelWidth: 380,
      });
      const { container } = renderPanel();
      const aside = () =>
        container.querySelector<HTMLElement>('[data-side-panel="right"]');

      act(() => {
        useUi.getState().closeRightPanel();
      });

      expect(aside()).toHaveAttribute("data-state", "closed");
      expect(aside()).toHaveClass("opacity-0");
      expect(aside()).toHaveStyle({ width: "0px" });

      act(() => {
        vi.advanceTimersByTime(220);
      });
      expect(aside()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes a closing pane inert and hands focus back to the opener", () => {
    vi.useFakeTimers();
    try {
      useUi.setState({
        surface: "chat",
        rightPanel: "none",
        conversationId: "conv-1",
        rightPanelDocked: true,
      });
      renderPanelWithOpener();
      const opener = screen.getByRole("button", { name: "composer" });
      opener.focus();
      act(() => useUi.setState({ rightPanel: "usage" }));
      const aside = () =>
        document.querySelector<HTMLElement>('[data-side-panel="right"]');
      expect(aside()).toHaveAttribute("data-state", "open");
      expect(aside()).not.toHaveAttribute("inert");

      const close = screen.getByRole("button", { name: "閉じる" });
      close.focus();
      act(() => fireEvent.click(close));

      expect(aside()).toHaveAttribute("data-state", "closed");
      expect(aside()).toHaveAttribute("inert");
      expect(aside()).toHaveAttribute("aria-hidden", "true");
      expect(document.activeElement).toBe(opener);

      act(() => vi.advanceTimersByTime(220));
      expect(aside()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands focus to the main area when a restored panel has no opener", () => {
    vi.useFakeTimers();
    try {
      // The panel was already open at mount, so no opener was captured — the
      // same state as restoring an open panel from localStorage on startup.
      useUi.setState({
        surface: "chat",
        rightPanel: "usage",
        conversationId: "conv-1",
        rightPanelDocked: true,
      });
      const { container } = renderPanelWithMainArea();
      const main = container.querySelector<HTMLElement>("#main-content");
      expect(main).not.toBeNull();

      act(() => useUi.getState().closeRightPanel());

      expect(document.activeElement).toBe(main);
      act(() => vi.advanceTimersByTime(220));
      expect(container.querySelector('[data-side-panel="right"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("slides an overlay drawer out behind its inert curtain", () => {
    vi.useFakeTimers();
    try {
      useUi.setState({
        surface: "chat",
        rightPanel: "usage",
        conversationId: "conv-1",
        rightPanelDocked: false,
        sidePanelMode: "split",
      });
      const { container } = renderPanel();
      const aside = () =>
        container.querySelector<HTMLElement>('[data-side-panel="right"]');
      expect(aside()).toHaveAttribute("data-panel-placement", "overlay");

      act(() => useUi.getState().closeRightPanel());
      expect(aside()).toHaveAttribute("data-state", "closed");
      expect(aside()).toHaveStyle({ transform: "translateX(24px)" });
      expect(aside()).toHaveAttribute("inert");
      expect(aside()).toHaveAttribute("aria-hidden", "true");

      act(() => vi.advanceTimersByTime(220));
      expect(aside()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fades the centre column in full view while closing", () => {
    vi.useFakeTimers();
    try {
      useUi.setState({
        surface: "chat",
        rightPanel: "usage",
        conversationId: "conv-1",
        sidePanelMode: "full",
      });
      const { container } = renderPanel();
      const aside = () =>
        container.querySelector<HTMLElement>('[data-side-panel="right"]');
      expect(aside()).toHaveAttribute("data-side-panel-mode", "full");

      act(() => useUi.getState().closeRightPanel());
      expect(aside()).toHaveAttribute("data-state", "closed");
      expect(aside()).toHaveClass("opacity-0");
      expect(aside()).toHaveAttribute("inert");

      act(() => vi.advanceTimersByTime(220));
      expect(aside()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the close timer and becomes interactive when reopened", () => {
    vi.useFakeTimers();
    try {
      useUi.setState({
        surface: "chat",
        rightPanel: "usage",
        conversationId: "conv-1",
        rightPanelDocked: true,
      });
      const { container } = renderPanel();
      const aside = () =>
        container.querySelector<HTMLElement>('[data-side-panel="right"]');
      act(() => useUi.getState().closeRightPanel());
      expect(aside()).toHaveAttribute("data-state", "closed");

      act(() => useUi.setState({ rightPanel: "usage" }));
      expect(aside()).toHaveAttribute("data-state", "open");
      expect(aside()).not.toHaveAttribute("inert");
      expect(aside()).not.toHaveAttribute("aria-hidden");

      act(() => vi.advanceTimersByTime(220));
      expect(aside()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("glides the observation-surface pill between header buttons", () => {
    useUi.setState({
      surface: "chat",
      rightPanel: "usage",
      conversationId: "conv-1",
      sidePanelMode: "split",
    });
    const boxes: Record<string, { left: number; width: number }> = {
      activity: { left: 8, width: 92 },
      usage: { left: 104, width: 76 },
    };
    const offsetLeft = vi
      .spyOn(HTMLElement.prototype, "offsetLeft", "get")
      .mockImplementation(function (this: HTMLElement) {
        return boxes[this.dataset.tabPill ?? ""]?.left ?? 0;
      });
    const offsetWidth = vi
      .spyOn(HTMLElement.prototype, "offsetWidth", "get")
      .mockImplementation(function (this: HTMLElement) {
        return boxes[this.dataset.tabPill ?? ""]?.width ?? 0;
      });
    try {
      const { container } = renderPanel();
      const header = container.querySelector<HTMLElement>(
        "[data-right-panel-chrome]",
      );
      const pill = header?.querySelector<HTMLElement>(
        "[data-tab-pill-indicator]",
      );
      expect(pill).not.toBeNull();
      expect(pill?.style.transform).toBe("translate3d(104px, 0px, 0)");
      expect(pill?.style.width).toBe("76px");

      if (!header) return;
      fireEvent.click(
        within(header).getByRole("button", { name: "アクティビティ" }),
      );
      expect(useUi.getState().rightPanel).toBe("activity");
      expect(pill?.style.transform).toBe("translate3d(8px, 0px, 0)");
      expect(pill?.style.width).toBe("92px");
    } finally {
      offsetLeft.mockRestore();
      offsetWidth.mockRestore();
    }
  });

  it("unmounts immediately on close when reduced motion is on", () => {
    vi.useFakeTimers();
    const previous = useUi.getState().reduceMotion;
    try {
      act(() => {
        useUi.setState({ reduceMotion: true });
        useUi.setState({
          surface: "chat",
          rightPanel: "usage",
          conversationId: "conv-1",
          rightPanelDocked: true,
        });
      });
      const { container } = renderPanel();
      act(() => useUi.getState().closeRightPanel());
      act(() => vi.advanceTimersByTime(0));
      expect(container.querySelector('[data-side-panel="right"]')).toBeNull();
    } finally {
      act(() => useUi.setState({ reduceMotion: previous }));
      vi.useRealTimers();
    }
  });
});
