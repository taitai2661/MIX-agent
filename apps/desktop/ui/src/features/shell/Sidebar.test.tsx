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
import { Sidebar } from "./Sidebar";

vi.mock("@/lib/queries", () => ({
  CONVERSATIONS_QUERY_KEY: ["conversations"],
  useConversationPages: () => ({
    data: { pages: [{ items: [], has_more: false }] },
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
  useProjects: () => ({ data: [], isPending: false, isError: false }),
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
