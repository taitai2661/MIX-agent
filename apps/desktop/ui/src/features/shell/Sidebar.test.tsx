/// Smoke coverage for the sidebar shell.
///
/// The sidebar is the only way to reach history, projects and saved agents,
/// yet it had no render test at all. These cases pin the surface labels, the
/// empty state and the navigation wiring so a layout or store regression fails
/// here instead of only in a packaged build.

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach } from "vitest";
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import userEvent from "@testing-library/user-event";
import { Sidebar } from "./Sidebar";

const fixture = vi.hoisted(() => ({
  items: [] as {
    id: string;
    title: string;
    project_id: string;
    mode: string;
    updated_at: string;
  }[],
}));
vi.mock("@/lib/queries", () => ({
  CONVERSATIONS_QUERY_KEY: ["conversations"],
  useConversationPages: () => ({
    data: { pages: [{ items: fixture.items, has_more: false }] },
    hasNextPage: false,
    isFetchingNextPage: false,
    isPending: false,
    fetchNextPage: vi.fn(),
  }),
  useConversationSearch: () => ({
    data: [],
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
  usePendingApprovals: () => ({
    data: [],
    isPending: false,
    isError: false,
    error: null,
  }),
  useProjects: () => ({
    data: [{ id: "project", name: "Project A" }],
    isPending: false,
    isError: false,
  }),
}));

vi.mock("@/lib/settings", () => ({
  useApplySettings: () => vi.fn(async () => undefined),
  useSettingsForm: () => ({ dirty: false }),
}));

vi.mock("@/lib/api", () => ({
  api: {
    renameConversation: vi.fn(),
    deleteConversation: vi.fn(),
    pickSaveFile: vi.fn(),
    exportMarkdown: vi.fn(),
    saveTextFile: vi.fn(),
  },
}));

vi.mock("./useShellEvents", () => ({
  useNewThread: () => vi.fn(),
}));

vi.mock("@/components/ui/dialog", () => ({
  useConfirm: () => ({ confirm: vi.fn(async () => false), dialog: null }),
}));

beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  fixture.items = [];
  localStorage.clear();
  useUi.setState({
    view: "chat",
    surface: "chat",
    conversationId: null,
    activeProjectId: null,
    sidebarOpen: true,
    locale: "ja",
    theme: "system",
  });
});

afterEach(() => cleanup());

function renderSidebar() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <Sidebar />
    </QueryClientProvider>,
  );
}

describe("Sidebar", () => {
  it("labels the history for the active surface and shows the empty state", () => {
    renderSidebar();

    expect(screen.getByText("スレッド履歴")).toBeInTheDocument();
    expect(
      screen.getByText("新しいスレッドを始めましょう"),
    ).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("スレッド履歴を検索")).toBeNull();
    fireEvent.click(screen.getByText("スレッド履歴"));
    expect(
      screen.getByPlaceholderText("スレッド履歴を検索"),
    ).toBeInTheDocument();
  });

  it("shows the same thread history on the agent surface with a switch back", () => {
    useUi.setState({ surface: "desktop-agent", view: "chat" });
    renderSidebar();

    expect(screen.getByText("スレッド履歴")).toBeInTheDocument();
    expect(
      screen.getByText("新しいスレッドを始めましょう"),
    ).toBeInTheDocument();
    // The switcher offers the other surface by its display name.
    expect(screen.getByTitle("チャットの履歴を見る")).toBeInTheDocument();
  });

  it("focuses history search and lets Escape clear and close it", async () => {
    const user = userEvent.setup();
    renderSidebar();
    const trigger = screen.getByRole("button", { name: "スレッド履歴" });
    await user.click(trigger);
    const input = screen.getByPlaceholderText("スレッド履歴を検索");
    expect(input).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-controls", input.id);
    await user.type(input, "review");
    await user.keyboard("{Escape}");
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByPlaceholderText("スレッド履歴を検索")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("folds project history, persists local collections and restores archived threads", async () => {
    fixture.items = [
      {
        id: "a",
        title: "Review UI",
        project_id: "project",
        mode: "agent",
        updated_at: new Date().toISOString(),
      },
    ];
    useUi.setState({ surface: "desktop-agent" });
    const user = userEvent.setup();
    const first = renderSidebar();
    await user.click(screen.getByText("Project A"));
    expect(screen.queryByText("Review UI")).toBeNull();
    await user.click(screen.getByText("Project A"));
    await user.click(screen.getByLabelText("スレッド操作"));
    await user.click(screen.getByText("お気に入りに追加"));
    await user.click(screen.getByLabelText("スレッド操作"));
    await user.click(screen.getByRole("menuitem", { name: "アーカイブ" }));
    expect(screen.queryByText("Review UI")).toBeNull();
    first.unmount();
    renderSidebar();
    expect(screen.queryByText("Review UI")).toBeNull();
    await user.click(screen.getByRole("button", { name: "アーカイブ" }));
    await user.click(screen.getByLabelText("スレッド操作"));
    await user.click(screen.getByText("アーカイブから戻す"));
    await user.click(screen.getByRole("button", { name: "お気に入り" }));
    expect(screen.getByText("Review UI")).toBeInTheDocument();
  });

  it("expands the compact rail into the sidebar", () => {
    useUi.setState({ sidebarOpen: false });
    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "サイドバーを開く" }));
    expect(
      screen.getByRole("complementary", { name: "サイドバー" }),
    ).toBeVisible();
    expect(screen.queryByLabelText("サイドバーを開く")).toBeNull();
  });

  it("opens the command palette from the compact rail", () => {
    useUi.setState({ sidebarOpen: false, paletteOpen: false });
    renderSidebar();
    fireEvent.click(screen.getByLabelText("スレッド履歴を検索"));
    expect(useUi.getState().paletteOpen).toBe(true);
  });

  it("filters the history by run state", () => {
    renderSidebar();

    const running = screen.getByRole("button", { name: "実行中" });
    const approval = screen.getByRole("button", { name: "承認待ち" });
    expect(running).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(approval);
    expect(approval).toHaveAttribute("aria-pressed", "true");
    expect(running).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "すべて" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("navigates to projects and agent settings from the grouped nav", () => {
    renderSidebar();

    fireEvent.click(screen.getByText("プロジェクト"));
    expect(useUi.getState().view).toBe("projects");

    fireEvent.click(screen.getByText("エージェント設定"));
    expect(useUi.getState().view).toBe("agents");

    fireEvent.click(screen.getByText("スケジュール"));
    expect(useUi.getState().view).toBe("schedules");
  });
});
