import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { AgentReadiness } from "./AgentReadiness";

vi.mock("@/lib/api", () => ({
  api: {
    listProjects: vi.fn(),
    listModels: vi.fn(),
    getSettings: vi.fn(),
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
    modelId: "auto",
  });
});

describe("AgentReadiness", () => {
  it("shows setup state and routes each cell to its owner", async () => {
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
    mockedApi.listModels.mockResolvedValue([
      {
        id: "m1",
        provider_id: "p",
        label: "Coder",
        context_window: 128_000,
        supports_vision: false,
        supports_tool_calling: true,
        supports_reasoning: false,
        auto_candidate: true,
      },
    ] as never);
    mockedApi.getSettings.mockResolvedValue({
      review_edits: true,
      sandbox_terminal: false,
      verify_command: "cargo test",
    } as never);
    useUi.setState({
      activeProjectId: null,
      modelId: "m1",
      view: "chat",
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <AgentReadiness />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("エージェントの準備")).toBeInTheDocument();
    fireEvent.click(screen.getByText("エージェントの準備"));
    expect(await screen.findByText("cargo test")).toBeInTheDocument();
    expect(screen.getByText("編集は承認後")).toBeInTheDocument();

    fireEvent.click(screen.getByText("プロジェクト未選択"));
    expect(useUi.getState().view).toBe("projects");

    fireEvent.click(screen.getByText("Coder"));
    expect(useUi.getState().view).toBe("settings");
    expect(useUi.getState().settingsTab).toBe("models");
  });
});
