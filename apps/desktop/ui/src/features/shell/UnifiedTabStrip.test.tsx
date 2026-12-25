import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { BrowserProvider } from "@/features/browser/BrowserProvider";
import { UnifiedTabStrip } from "./UnifiedTabStrip";

vi.mock("@/lib/api", () => ({
  api: {
    browserInvoke: vi.fn(async () => ({
      ok: true,
      payload: {
        active: { id: "t1", url: "https://example.com/", title: "Example" },
        pages: [
          {
            id: "t1",
            url: "https://example.com/",
            title: "Example",
            active: true,
          },
        ],
        can_go_back: false,
        can_go_forward: false,
      },
      artifact_id: null,
      error: null,
    })),
    browserStateEvent: vi.fn(async () => () => undefined),
    browserSurfaceBounds: vi.fn(async () => undefined),
  },
}));

const mockedApi = vi.mocked(api);
const WORKSPACE = "11111111-1111-4111-8111-111111111111";

function renderStrip() {
  return render(
    <BrowserProvider>
      <UnifiedTabStrip />
    </BrowserProvider>,
  );
}

beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useUi.setState({
    surface: "desktop-agent",
    workspaceId: WORKSPACE,
    rightPanel: "browser",
    sidePanelMode: "split",
    activeTabId: null,
    unifiedTabs: [
      { id: "tab-review", kind: "review" },
      { id: "tab-terminal", kind: "terminal", label: "ターミナル1" },
    ],
  });
});

describe("UnifiedTabStrip", () => {
  it("filters by URL and activates a stored tab from search", async () => {
    const user = userEvent.setup();
    renderStrip();
    await screen.findByRole("tab", { name: "Example" });
    await user.click(screen.getByRole("button", { name: "タブを検索" }));
    const input = screen.getByRole("textbox");
    await user.type(input, "EXAMPLE.COM");
    expect(screen.getByRole("button", { name: /^Example/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
    await user.type(input, "xyz");
    expect(screen.getByRole("status")).toHaveTextContent(
      "一致するタブがありません",
    );
    await user.clear(input);
    await user.type(input, "ターミナル{Enter}");
    expect(useUi.getState().activeTabId).toBe("tab-terminal");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("moves through search results with arrows", async () => {
    const user = userEvent.setup();
    renderStrip();
    await screen.findByRole("tab", { name: "Example" });
    await user.click(screen.getByRole("button", { name: "タブを検索" }));
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(useUi.getState().activeTabId).toBe("tab-review");
  });

  it("reveals a selected tab beyond the right edge", async () => {
    const user = userEvent.setup();
    renderStrip();
    await screen.findByRole("tab", { name: "Example" });
    const list = screen.getByRole("tablist");
    const terminal = screen.getByRole("tab", { name: "ターミナル1" });
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(
      new DOMRect(100, 0, 180, 24),
    );
    vi.spyOn(terminal.parentElement!, "getBoundingClientRect").mockReturnValue(
      new DOMRect(260, 0, 80, 24),
    );
    await user.click(terminal);
    expect(list.scrollLeft).toBe(60);
  });

  it("shows browser pages and stored tabs in one tablist", async () => {
    renderStrip();
    expect(
      await screen.findByRole("tab", { name: "Example" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "レビュー" })).toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: "ターミナル1" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("tablist")).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "Example" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("activates a stored tab without switching the native page", async () => {
    const user = userEvent.setup();
    renderStrip();
    await screen.findByRole("tab", { name: "Example" });
    await user.click(screen.getByRole("tab", { name: "レビュー" }));
    expect(useUi.getState().rightPanel).toBe("review");
    expect(useUi.getState().activeTabId).toBe("tab-review");
    expect(mockedApi.browserInvoke).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "switch_tab" }),
    );
  });

  it("closes a stored tab and selects its neighbour", async () => {
    const user = userEvent.setup();
    renderStrip();
    await screen.findByRole("tab", { name: "Example" });
    await user.click(
      screen.getByRole("button", { name: "タブを閉じる: レビュー" }),
    );
    expect(useUi.getState().unifiedTabs.map((tab) => tab.id)).toEqual([
      "tab-terminal",
    ]);
    expect(screen.queryByRole("tab", { name: "レビュー" })).toBeNull();
  });

  it("glides a single selection pill between tabs", async () => {
    const user = userEvent.setup();
    const boxes: Record<string, { left: number; width: number }> = {
      "b:t1": { left: 4, width: 96 },
      "tab-review": { left: 108, width: 84 },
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
      const { container } = renderStrip();
      await screen.findByRole("tab", { name: "Example" });
      const pill = container.querySelector<HTMLElement>(
        "[data-tab-pill-indicator]",
      );
      expect(pill).not.toBeNull();
      expect(pill?.style.transform).toBe("translate3d(4px, 0px, 0)");
      expect(pill?.style.width).toBe("96px");

      await user.click(screen.getByRole("tab", { name: "レビュー" }));
      expect(pill?.style.transform).toBe("translate3d(108px, 0px, 0)");
      expect(pill?.style.width).toBe("84px");
      expect(
        container.querySelectorAll("[data-tab-pill-indicator]"),
      ).toHaveLength(1);
    } finally {
      offsetLeft.mockRestore();
      offsetWidth.mockRestore();
    }
  });

  it("creates a tab of another kind from the add menu", async () => {
    const user = userEvent.setup();
    useUi.setState({ rightPanel: "usage", activeTabId: null });
    renderStrip();
    await user.click(screen.getByRole("button", { name: "タブを追加" }));
    await user.click(await screen.findByRole("menuitem", { name: "レビュー" }));
    await waitFor(() => expect(useUi.getState().rightPanel).toBe("review"));
    expect(useUi.getState().activeTabId).toBe("tab-review");
  });
});
