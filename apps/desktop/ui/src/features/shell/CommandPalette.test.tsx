import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { CommandPalette } from "./CommandPalette";

vi.mock("@/lib/api", () => ({
  api: {
    listModels: vi.fn(async () => []),
    searchMessages: vi.fn(async () => []),
    searchConversations: vi.fn(async () => []),
    listConversationsPage: vi.fn(async () => ({ items: [], has_more: false })),
    listProjects: vi.fn(async () => []),
    findWorkspaceFiles: vi.fn(async () => []),
    newWindow: vi.fn(async () => undefined),
  },
}));

const PROJECT = {
  id: "p1",
  name: "Demo",
  instructions: "",
  rootPath: "/tmp/demo",
  additionalPaths: [],
  sources: [],
  verifyCommand: null,
  formatCommand: null,
  verifyCandidates: [],
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

function renderPalette() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <CommandPalette />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setLanguage("ja");
  vi.mocked(api.listProjects).mockResolvedValue([PROJECT]);
  vi.mocked(api.findWorkspaceFiles).mockResolvedValue([
    "src/features/chat/ChatPane.tsx",
  ]);
  useUi.setState({
    paletteOpen: true,
    activeProjectId: "p1",
    surface: "chat",
    view: "chat",
    conversationId: null,
    newThreadDraft: false,
    rightPanel: "none",
    filePreviewPath: null,
    navPast: [],
    navFuture: [],
  });
  useUi.getState().resetNavHistory();
});

afterEach(() => {
  cleanup();
  useUi.setState({
    paletteOpen: false,
    activeProjectId: null,
    surface: "chat",
    view: "chat",
    conversationId: null,
    rightPanel: "none",
    filePreviewPath: null,
    navPast: [],
    navFuture: [],
  });
  useUi.getState().resetNavHistory();
});

describe("CommandPalette workspace files", () => {
  it("searches the active project and opens a matching file in the preview panel", async () => {
    renderPalette();
    await waitFor(() => expect(api.listProjects).toHaveBeenCalled());
    const box = screen.getByRole("combobox");
    await act(async () => {
      fireEvent.change(box, { target: { value: "ChatPane" } });
    });

    const option = await screen.findByRole("option", {
      name: /ChatPane\.tsx/,
    });
    expect(api.findWorkspaceFiles).toHaveBeenCalledWith(
      "/tmp/demo",
      "ChatPane",
      12,
    );

    await act(async () => {
      fireEvent.click(option);
    });
    const state = useUi.getState();
    expect(state.surface).toBe("desktop-agent");
    expect(state.view).toBe("chat");
    expect(state.rightPanel).toBe("file");
    expect(state.filePreviewPath).toBe("src/features/chat/ChatPane.tsx");
    expect(state.paletteOpen).toBe(false);
  });

  it("does not walk the workspace until something is typed", async () => {
    renderPalette();
    await waitFor(() => expect(api.listProjects).toHaveBeenCalled());
    expect(api.findWorkspaceFiles).not.toHaveBeenCalled();
  });

  it("does not search files when no project is active", async () => {
    useUi.setState({ activeProjectId: null });
    renderPalette();
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "ChatPane" },
    });
    await waitFor(() => expect(api.listProjects).toHaveBeenCalled());
    expect(api.findWorkspaceFiles).not.toHaveBeenCalled();
  });
});

describe("CommandPalette navigation history actions", () => {
  it("offers 戻る after navigating threads and moves back", async () => {
    useUi.setState({ paletteOpen: false, activeProjectId: null });
    useUi.setState({ conversationId: "c1" });
    useUi.getState().resetNavHistory();
    useUi.getState().setConversationId("c2");
    await Promise.resolve();
    useUi.setState({ paletteOpen: true });

    renderPalette();
    const back = await screen.findByRole("option", {
      name: /前の画面に戻る/,
    });
    expect(
      screen.queryByRole("option", { name: /次の画面に進む/ }),
    ).not.toBeInTheDocument();

    fireEvent.click(back);
    expect(useUi.getState().conversationId).toBe("c1");
    expect(useUi.getState().navFuture).toHaveLength(1);
  });
});
