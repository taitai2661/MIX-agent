import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { App } from "./App";

// The shell composes a dozen panes, each with its own query/IPC surface. The
// smoke tests below exercise App's own branching and handlers; the panes are
// stubbed so a lazy chunk or a Tauri bridge cannot turn this into an
// integration test of the whole app.
vi.mock("@/lib/queries", () => ({
  useConversation: () => ({ data: { title: "テストスレッド" } }),
  useGitStatus: () => ({ data: { available: true, entries: [] } }),
  useProjects: () => ({ data: [] }),
  usePendingApprovals: () => ({ data: [] }),
}));
vi.mock("@/lib/health", () => ({
  useHealth: () => ({ data: { status: "ok" }, isError: false }),
}));
vi.mock("@/lib/settings", () => ({
  useSettingsForm: () => ({
    data: {
      language: "ja",
      theme: "dark",
      auto_check_updates: false,
      auto_download_updates: false,
    },
    loaded: true,
    patch: vi.fn(),
  }),
  useSettingsAutosave: () => undefined,
}));
vi.mock("@/lib/updates", () => {
  const state = {
    phase: "idle",
    pending: null,
    progress: null,
    error: null,
    hydrated: true,
  };
  return {
    useUpdateBootstrap: () => undefined,
    useUpdateCheck: () => ({
      data: null,
      isFetching: false,
      isError: false,
      isFetched: true,
      refetch: vi.fn(),
    }),
    useUpdateStore: (selector?: (value: typeof state) => unknown) =>
      selector ? selector(state) : state,
  };
});
vi.mock("@/features/onboarding/useOnboardingGate", () => ({
  useOnboardingGate: () => ({ ready: true, show: false, complete: vi.fn() }),
}));
vi.mock("@/features/shell/useShellEvents", () => ({
  useShellEvents: () => undefined,
  useAppShortcuts: () => undefined,
  useNewThread: () => vi.fn(),
}));
vi.mock("@/features/shell/usePanelCap", () => ({
  usePanelCap: () => ({ cap: 0, rightMax: 0, rowWidth: 0 }),
}));
vi.mock("@/lib/perf", () => ({ markOnce: () => undefined }));
vi.mock("@/features/shell/ActiveRunsIndicator", () => ({
  ActiveRunsIndicator: () => null,
}));

function renderApp() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}

vi.mock("@/features/chat/ChatPane", () => ({
  ChatPane: () => <div>chat pane</div>,
}));
vi.mock("@/features/agents/AgentsPane", () => ({
  AgentsPane: () => <div>agents pane</div>,
}));
vi.mock("@/features/projects/ProjectsPane", () => ({
  ProjectsPane: () => <div>projects pane</div>,
}));
vi.mock("@/features/schedules/SchedulesPane", () => ({
  SchedulesPane: () => <div>schedules pane</div>,
}));
vi.mock("@/features/settings/SettingsPane", () => ({
  SettingsPane: () => (
    <>
      <h1>設定</h1>
      <div>settings pane</div>
    </>
  ),
}));
vi.mock("@/features/files/FileTreePane", () => ({
  FileTreePane: () => <div>file tree pane</div>,
}));
vi.mock("@/features/tools/ApprovalDrawer", () => ({
  ApprovalDrawer: () => <div>approval drawer</div>,
}));
vi.mock("@/features/shell/CommandPalette", () => ({
  CommandPalette: () => <div>command palette</div>,
}));
vi.mock("@/features/shell/ShortcutHelp", () => ({
  ShortcutHelp: () => <div>shortcut help</div>,
}));
vi.mock("@/features/onboarding/Onboarding", () => ({
  Onboarding: () => <div>onboarding</div>,
}));
vi.mock("@/features/shell/Sidebar", () => ({
  Sidebar: () => <div data-testid="sidebar" />,
}));
vi.mock("@/features/shell/RightPanel", () => ({
  RightPanel: () => <div data-testid="right-panel" />,
}));
vi.mock("@/features/shell/HealthBanner", () => ({ HealthBanner: () => null }));
vi.mock("@/features/shell/RecoveryBanner", () => ({
  RecoveryBanner: () => null,
}));
vi.mock("@/features/shell/QuitGuard", () => ({ QuitGuard: () => null }));
vi.mock("@/features/shell/SurfaceSwitcher", () => ({
  SurfaceSwitcher: () => null,
}));
vi.mock("@/features/shell/WindowControls", () => ({
  WindowControls: () => null,
}));
vi.mock("@/components/ui/toast", () => ({ Toaster: () => null }));
vi.mock("@/components/PaneErrorBoundary", () => ({
  PaneErrorBoundary: ({ children }: { children: React.ReactNode }) => children,
}));

beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  useUi.setState({
    view: "chat",
    surface: "chat",
    conversationId: null,
    workspaceId: null,
    sidebarOpen: true,
    rightPanel: "none",
    sidePanelMode: "split",
    fileTreeOpen: false,
    paletteOpen: false,
    approvalsOpen: false,
    shortcutsOpen: false,
  });
});

describe("App shell", () => {
  it("renders the chat shell and toggles the sidebar", async () => {
    const user = userEvent.setup();
    renderApp();

    expect(await screen.findByText("テストスレッド")).toBeInTheDocument();
    expect(await screen.findByText("chat pane")).toBeInTheDocument();
    const toggle = screen.getByRole("button", {
      name: "サイドバーの表示切り替え",
    });
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    await user.click(toggle);
    expect(useUi.getState().sidebarOpen).toBe(false);
  });

  it("mounts the lazy pane for a non-chat view", async () => {
    useUi.setState({ view: "settings" });
    renderApp();

    expect(await screen.findByText("settings pane")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("設定");
  });

  it("mounts the overlays only after they are opened", async () => {
    useUi.setState({ approvalsOpen: true, paletteOpen: true });
    renderApp();

    expect(await screen.findByText("approval drawer")).toBeInTheDocument();
    expect(screen.getByText("command palette")).toBeInTheDocument();
  });
});
