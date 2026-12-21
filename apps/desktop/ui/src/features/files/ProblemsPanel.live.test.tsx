import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ProblemsPanel } from "./ProblemsPanel";

const hoisted = vi.hoisted(() => ({
  previewPath: "src/main.ts",
}));

vi.mock("@/lib/queries", () => ({
  useActiveRoot: () => "/repo",
}));

vi.mock("@/lib/ui", () => ({
  useUi: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      conversationId: "conv-1",
      filePreviewPath: hoisted.previewPath,
      openFilePreview: vi.fn(),
      closeRightPanel: vi.fn(),
    }),
}));

vi.mock("@/lib/api", () => ({
  api: {
    workspaceDiagnostics: vi.fn(),
    listConversationToolCalls: vi.fn(),
  },
}));

const mocked = vi.mocked(api, true);

function renderPanel(client?: QueryClient) {
  const queryClient =
    client ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  return render(
    <QueryClientProvider client={queryClient}>
      <ProblemsPanel />
    </QueryClientProvider>,
  );
}

describe("ProblemsPanel live diagnostics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.previewPath = "src/main.ts";
    mocked.listConversationToolCalls.mockResolvedValue({
      calls: [],
      next_before: null,
    } as never);
  });

  it("renders live language-server diagnostics and asks for the open file", async () => {
    mocked.workspaceDiagnostics.mockResolvedValue({
      available: true,
      diagnostics: [
        {
          path: "src/main.ts",
          line: 3,
          column: 1,
          severity: "error",
          message: "Type mismatch",
          source: "ts",
          code: 2322,
        },
      ],
    });
    renderPanel();
    expect(await screen.findByText("Type mismatch")).toBeInTheDocument();
    expect(mocked.workspaceDiagnostics).toHaveBeenCalledWith(
      "/repo",
      ["src/main.ts"],
      1200,
    );
    expect(screen.getByText(/src\/main\.ts|main\.ts/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /更新|Refresh/ }));
    await waitFor(() =>
      expect(mocked.workspaceDiagnostics).toHaveBeenCalledTimes(2),
    );
  });

  it("shows a clean state when the workspace has no diagnostics", async () => {
    mocked.workspaceDiagnostics.mockResolvedValue({
      available: true,
      diagnostics: [],
    });
    renderPanel();
    expect(
      await screen.findByText(/問題はありません|No problems/),
    ).toBeInTheDocument();
  });

  it("says when no language server is installed", async () => {
    mocked.workspaceDiagnostics.mockResolvedValue({
      available: false,
      diagnostics: [],
    });
    renderPanel();
    expect(
      await screen.findByText(
        /言語サーバーが見つかりません|No language server/,
      ),
    ).toBeInTheDocument();
  });

  it("shows the live error even when conversation history exists", async () => {
    mocked.listConversationToolCalls.mockResolvedValue({
      calls: [
        {
          tool_name: "lsp",
          result: {
            action: "diagnostics",
            path: "src/main.ts",
            diagnostics: [
              { line: 1, severity: "error", message: "stale history error" },
            ],
          },
        },
      ],
      next_before: null,
    } as never);
    mocked.workspaceDiagnostics.mockRejectedValue(new Error("lsp failed"));
    renderPanel();
    expect(await screen.findByText(/lsp failed/)).toBeInTheDocument();
  });

  it("keeps previous diagnostics visible while switching files", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mocked.workspaceDiagnostics
      .mockResolvedValueOnce({
        available: true,
        diagnostics: [
          {
            path: "src/main.ts",
            line: 3,
            column: 1,
            severity: "error",
            message: "Type mismatch",
            source: "ts",
            code: 2322,
          },
        ],
      })
      .mockImplementationOnce(() => new Promise(() => {}));
    const result = renderPanel(client);
    expect(await screen.findByText("Type mismatch")).toBeInTheDocument();

    hoisted.previewPath = "src/other.ts";
    result.rerender(
      <QueryClientProvider client={client}>
        <ProblemsPanel />
      </QueryClientProvider>,
    );
    expect(screen.getByText("Type mismatch")).toBeInTheDocument();
    expect(result.container.querySelector('[aria-busy="true"]')).toBeNull();
    await waitFor(() =>
      expect(mocked.workspaceDiagnostics).toHaveBeenLastCalledWith(
        "/repo",
        ["src/other.ts"],
        1200,
      ),
    );
  });
});
