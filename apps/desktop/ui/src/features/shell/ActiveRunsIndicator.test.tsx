import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { ActiveRunsIndicator } from "./ActiveRunsIndicator";

vi.mock("@/lib/api", () => ({
  api: {
    listActiveRuns: vi.fn(),
    cancelRun: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api);

beforeAll(() => setLanguage("ja"));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  useUi.setState({
    surface: "chat",
    view: "chat",
    conversationId: null,
    rightPanel: "none",
    activityRunId: null,
  });
});

function renderIndicator() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ActiveRunsIndicator />
    </QueryClientProvider>,
  );
}

describe("ActiveRunsIndicator", () => {
  it("stays hidden while nothing is running", async () => {
    mockedApi.listActiveRuns.mockResolvedValue([]);
    const { container } = renderIndicator();
    await waitFor(() => expect(mockedApi.listActiveRuns).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("shows background runs with attention status and opens one", async () => {
    mockedApi.listActiveRuns.mockResolvedValue([
      {
        run_id: "r1",
        conversation_id: "c1",
        title: "失敗を修正",
        mode: "agent",
        status: "paused",
        updated_at: new Date().toISOString(),
        step_count: 3,
      },
      {
        run_id: "r2",
        conversation_id: "c2",
        title: "調査",
        mode: "chat",
        status: "waiting_question",
        updated_at: new Date().toISOString(),
        step_count: 1,
      },
    ]);
    const user = userEvent.setup();
    renderIndicator();

    const trigger = await screen.findByRole("button", {
      name: "2 件実行中",
    });
    await user.click(trigger);
    expect(await screen.findByText("失敗を修正")).toBeInTheDocument();
    expect(screen.getByText("一時停止中")).toBeInTheDocument();
    expect(screen.getByText("質問待ち")).toBeInTheDocument();

    await user.click(screen.getByText("失敗を修正"));
    await waitFor(() => {
      expect(useUi.getState().surface).toBe("desktop-agent");
      expect(useUi.getState().conversationId).toBe("c1");
      expect(useUi.getState().rightPanel).toBe("activity");
      expect(useUi.getState().activityRunId).toBe("r1");
    });
  });
});
