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
