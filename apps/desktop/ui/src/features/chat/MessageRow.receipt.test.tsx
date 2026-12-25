import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { setLanguage } from "@/lib/i18n";
import { useToasts } from "@/lib/toast";
import { useUi } from "@/lib/ui";
import type { MessageView, RunView } from "@/lib/types";
import { MessageRow } from "./MessageRow";

const confirm = vi.hoisted(() => vi.fn(async () => true));

vi.mock("@/components/ui/dialog", () => ({
  useConfirm: () => ({ confirm, dialog: null }),
}));

vi.mock("@/lib/api", () => ({
  api: {
    listRunEvents: vi.fn(),
    runWorkspaceChanges: vi.fn(),
    revertRunWorkspace: vi.fn(),
    revertRun: vi.fn(),
    listCheckpoints: vi.fn(),
    resumeRun: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api);

const message: MessageView = {
  id: "m1",
  role: "assistant",
  content: "修正しました。",
  reasoning: null,
  model_id: "p:model",
  run_id: "run-1",
  kind: "chat",
  created_at: new Date().toISOString(),
  attachments: [],
  seq: 2,
};

const run: RunView = {
  id: "run-1",
  conversation_id: "c1",
  mode: "agent",
  status: "completed",
  model_id: "p:model",
  step_count: 2,
  tool_call_count: 1,
  failed_tool_count: 0,
  started_at: new Date(Date.now() - 4000).toISOString(),
  updated_at: new Date().toISOString(),
  summary: "",
  budget: null,
  error: null,
};

beforeAll(() => setLanguage("ja"));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  useUi.setState({
    rightPanel: "none",
    activityRunId: null,
  });
  useToasts.setState({ toasts: [] });
});

function renderRow() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MessageRow
        message={message}
        runs={new Map([[run.id, run]])}
        now={Date.now()}
      />
    </QueryClientProvider>,
  );
}

describe("MessageRow run receipt", () => {
  it("lists changed files and routes to the diff review", async () => {
    mockedApi.listRunEvents.mockResolvedValue([]);
    mockedApi.runWorkspaceChanges.mockResolvedValue({
      available: true,
      files: [
        { path: "src/app.ts", status: "M" },
        { path: "src/new.ts", status: "A" },
      ],
    });
    renderRow();

    expect(await screen.findByText("変更と検証")).toBeInTheDocument();
    expect(
      await screen.findByText("2 件のファイルが変更されました"),
    ).toBeInTheDocument();
    expect(screen.getByText("src/app.ts")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "変更を確認" }));
    expect(useUi.getState().rightPanel).toBe("changes");
    expect(useUi.getState().activityRunId).toBe("run-1");
  });

  it("reverts the run workspace after confirmation", async () => {
    mockedApi.listRunEvents.mockResolvedValue([]);
    mockedApi.runWorkspaceChanges.mockResolvedValue({
      available: true,
      files: [{ path: "src/app.ts", status: "M" }],
    });
    mockedApi.revertRunWorkspace.mockResolvedValue(1);
    renderRow();

    const button = await screen.findByRole("button", {
      name: "実行前の状態に戻す",
    });
    fireEvent.click(button);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(mockedApi.revertRunWorkspace).toHaveBeenCalledWith("run-1"),
    );
    await waitFor(() =>
      expect(
        useToasts
          .getState()
          .toasts.some((toast) => toast.message.includes("1")),
      ).toBe(true),
    );
  });

  it("resumes an interrupted run from its newest checkpoint", async () => {
    mockedApi.listRunEvents.mockResolvedValue([]);
    mockedApi.runWorkspaceChanges.mockResolvedValue({
      available: false,
      files: [],
    });
    mockedApi.listCheckpoints.mockResolvedValue([
      { id: "cp-old", step_index: 1, created_at: new Date().toISOString() },
      { id: "cp-new", step_index: 4, created_at: new Date().toISOString() },
    ]);
    mockedApi.resumeRun.mockResolvedValue("run-1");
    const failedRun: RunView = { ...run, status: "failed" };
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <MessageRow
          message={message}
          runs={new Map([[failedRun.id, failedRun]])}
          now={Date.now()}
        />
      </QueryClientProvider>,
    );

    const button = await screen.findByRole("button", {
      name: "最新のチェックポイントから再開",
    });
    fireEvent.click(button);
    await waitFor(() =>
      expect(mockedApi.resumeRun).toHaveBeenCalledWith({
        id: "run-1",
        from_checkpoint: "cp-new",
        unknown_actions: [],
      }),
    );
  });

  it("surfaces a verification failure in the receipt", async () => {
    mockedApi.listRunEvents.mockResolvedValue([
      {
        run_id: "run-1",
        sequence: 1,
        kind: "verification_failed",
        data: { reason: "テストが失敗しています" },
        created_at: new Date().toISOString(),
      },
    ]);
    mockedApi.runWorkspaceChanges.mockResolvedValue({
      available: false,
      files: [],
    });
    renderRow();

    expect(
      (await screen.findAllByText("検証に失敗しました")).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("変更と検証")).toBeInTheDocument();
  });
});
