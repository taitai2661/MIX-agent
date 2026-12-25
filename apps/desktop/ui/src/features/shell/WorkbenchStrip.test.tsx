import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { setLanguage } from "@/lib/i18n";
import { createTimeline } from "@/lib/runEvents";
import { useRunEvents } from "@/lib/runStore";
import { useUi } from "@/lib/ui";
import { WorkbenchStrip } from "./WorkbenchStrip";

vi.mock("@/lib/api", () => ({
  api: {
    listProjects: vi.fn(),
    gitStatus: vi.fn(),
    listPendingApprovals: vi.fn(),
    listModels: vi.fn(),
    getSettings: vi.fn(),
    listRuns: vi.fn(),
    getMonthlySpend: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api);

beforeAll(() => setLanguage("ja"));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  useUi.setState({
    view: "chat",
    surface: "desktop-agent",
    activeProjectId: null,
    conversationId: null,
    rightPanel: "none",
    approvalsOpen: false,
  });
  useRunEvents.setState({ byConversation: {} });
});

function seed() {
  mockedApi.listProjects.mockResolvedValue([
    {
      id: "p1",
      name: "MIX-agent",
      instructions: "",
      rootPath: "/tmp/mix",
      sources: [],
      createdAt: "",
      updatedAt: "",
    },
  ] as never);
  mockedApi.gitStatus.mockResolvedValue({
    available: true,
    branch: "main",
    entries: [{ path: "a.ts", status: "M" }],
  } as never);
  mockedApi.listPendingApprovals.mockResolvedValue([]);
  mockedApi.listModels.mockResolvedValue([
    {
      id: "m1",
      provider_id: "p",
      label: "Model",
      context_window: 128_000,
      supports_vision: false,
      supports_tool_calling: true,
      supports_reasoning: false,
      auto_candidate: true,
    },
  ] as never);
  mockedApi.getSettings.mockResolvedValue({
    review_edits: true,
    sandbox_terminal: true,
    monthly_budget_usd: 20,
  } as never);
  mockedApi.listRuns.mockResolvedValue([]);
  mockedApi.getMonthlySpend.mockResolvedValue(3.5);
  useUi.setState({
    surface: "desktop-agent",
    activeProjectId: "p1",
    conversationId: "c1",
    modelId: "m1",
  });
  const timeline = createTimeline("r1");
  timeline.usage = {
    input_tokens: 100,
    output_tokens: 20,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    context_tokens: 32_000,
    context_window: 128_000,
    estimated_cost_usd: 0.01,
  };
  useRunEvents.setState({
    byConversation: { c1: { runId: "r1", timeline } },
  });
}

function renderStrip() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <WorkbenchStrip />
    </QueryClientProvider>,
  );
}

describe("WorkbenchStrip", () => {
  it("summarises project, branch, changes, safety, budget and context", async () => {
    seed();
    renderStrip();
    expect(await screen.findByText("MIX-agent")).toBeInTheDocument();
    expect(await screen.findByText("main")).toBeInTheDocument();
    expect(await screen.findByText("変更 1")).toBeInTheDocument();
    expect(await screen.findByText("編集レビュー · シェル隔離")).toBeInTheDocument();
    expect(await screen.findByText("$3.50 / $20.00")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /コンテキスト 25%/ }),
    ).toBeInTheDocument();
  });

  it("routes each chip to the pane that owns it", async () => {
    seed();
    mockedApi.listPendingApprovals.mockResolvedValue([
      { id: "a1", conversation_id: "c1" },
    ] as never);
    renderStrip();

    fireEvent.click(await screen.findByText("MIX-agent"));
    expect(useUi.getState().view).toBe("projects");
    fireEvent.click(await screen.findByText("変更 1"));
    expect(useUi.getState().rightPanel).toBe("changes");
    fireEvent.click(
      await screen.findByText("編集レビュー · シェル隔離"),
    );
    expect(useUi.getState().view).toBe("settings");
    expect(useUi.getState().settingsTab).toBe("general");
    await waitFor(() =>
      expect(screen.getByText("承認待ち")).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByText("承認待ち"));
    expect(useUi.getState().approvalsOpen).toBe(true);
  });
});
