import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setLanguage } from "@/lib/i18n";
import type { AgentRunProgress, AgentStatusSnapshot } from "@/lib/types";

const { apiMock, listenMock } = vi.hoisted(() => ({
  apiMock: {
    agentStatusSnapshot: vi.fn(),
    agentStatusOpenRun: vi.fn(),
    agentStatusHidePanel: vi.fn(),
    cancelRun: vi.fn(),
    decideApproval: vi.fn(),
    answerQuestion: vi.fn(),
  },
  listenMock: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  api: apiMock,
  listenAgentStatus: (handler: (snapshot: AgentStatusSnapshot) => void) =>
    listenMock(handler),
}));

import { TrayPanel } from "./TrayPanel";

function run(overrides: Partial<AgentRunProgress> = {}): AgentRunProgress {
  return {
    run_id: "r1",
    conversation_id: "c1",
    title: "Fix failing tests",
    mode: "agent",
    model_id: "00000000-0000-0000-0000-000000000000:gpt-test",
    phase: "running_tool",
    current_tool: "terminal",
    step_count: 3,
    tool_call_count: 4,
    todos: [
      { id: "1", content: "Read code", status: "completed" },
      { id: "2", content: "Edit files", status: "in_progress" },
    ],
    pending_approval: null,
    pending_question: null,
    budget_reason: null,
    last_error: null,
    summary: null,
    started_at: new Date(Date.now() - 65_000).toISOString(),
    updated_at: new Date().toISOString(),
    finished_at: null,
    input_tokens: 1200,
    output_tokens: 300,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    estimated_cost_usd: null,
    context_tokens: 0,
    context_window: 0,
    ...overrides,
  };
}

function snapshot(
  overrides: Partial<AgentStatusSnapshot> = {},
): AgentStatusSnapshot {
  return {
    generated_at: new Date().toISOString(),
    runs: [],
    recent: [],
    running_count: 0,
    attention_count: 0,
    approval_count: 0,
    question_count: 0,
    budget_count: 0,
    recent_count: 0,
    ...overrides,
  };
}

beforeEach(() => {
  setLanguage("ja");
  vi.clearAllMocks();
  listenMock.mockResolvedValue(() => undefined);
  apiMock.agentStatusSnapshot.mockResolvedValue(snapshot());
  apiMock.agentStatusOpenRun.mockResolvedValue(undefined);
  apiMock.agentStatusHidePanel.mockResolvedValue(undefined);
  apiMock.cancelRun.mockResolvedValue(undefined);
  apiMock.decideApproval.mockResolvedValue(undefined);
  apiMock.answerQuestion.mockResolvedValue(true);
});

describe("TrayPanel", () => {
  it("shows the empty state and opens the app", async () => {
    const user = userEvent.setup();
    render(<TrayPanel />);
    expect(
      await screen.findByText("エージェントは待機中です"),
    ).toBeInTheDocument();
    await user.click(
      screen.getAllByRole("button", { name: /MIX-agent を開く/ })[0],
    );
    expect(apiMock.agentStatusOpenRun).toHaveBeenCalledWith();
  });

  it("renders a running run with phase, todo progress and opens it", async () => {
    apiMock.agentStatusSnapshot.mockResolvedValue(
      snapshot({
        runs: [run()],
        running_count: 1,
      }),
    );
    const user = userEvent.setup();
    render(<TrayPanel />);

    expect(
      await screen.findByRole("heading", { name: "Fix failing tests" }),
    ).toBeInTheDocument();
    expect(screen.getByText("terminal を実行中")).toBeInTheDocument();
    expect(screen.getByText("Todo 1/2")).toBeInTheDocument();
    expect(screen.getByText("Edit files")).toBeInTheDocument();
    expect(screen.getByText("50%")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "開く" }));
    expect(apiMock.agentStatusOpenRun).toHaveBeenCalledWith("r1");
  });

  it("stops a run and reports failures inline", async () => {
    apiMock.agentStatusSnapshot.mockResolvedValue(
      snapshot({ runs: [run()], running_count: 1 }),
    );
    apiMock.cancelRun.mockRejectedValueOnce(new Error("already finished"));
    const user = userEvent.setup();
    render(<TrayPanel />);
    await screen.findByRole("heading", { name: "Fix failing tests" });

    await user.click(screen.getByRole("button", { name: "停止" }));
    expect(apiMock.cancelRun).toHaveBeenCalledWith("r1");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "already finished",
    );
  });

  it("lets a non-dangerous approval be allowed once or always", async () => {
    const approvalRun = run({
      phase: "waiting_approval",
      pending_approval: {
        approval_id: "a1",
        tool_call_id: "t1",
        tool_name: "terminal",
        arguments: { command: "pnpm test" },
        expires_at: new Date(Date.now() + 120_000).toISOString(),
        risk: { level: "safe", reasons: [] },
        requested_at: new Date().toISOString(),
      },
    });
    apiMock.agentStatusSnapshot.mockResolvedValue(
      snapshot({ runs: [approvalRun], attention_count: 1, approval_count: 1 }),
    );
    const user = userEvent.setup();
    render(<TrayPanel />);

    expect(await screen.findByText("承認が必要です")).toBeInTheDocument();
    expect(screen.getByText("pnpm test")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "今回のみ許可" }));
    await waitFor(() =>
      expect(apiMock.decideApproval).toHaveBeenCalledWith({
        id: "a1",
        grant: true,
        remember: false,
        rememberSession: false,
      }),
    );
    expect(
      screen.getByRole("button", { name: "常に許可" }),
    ).toBeInTheDocument();
  });

  it("requires explicit acknowledgement for a dangerous approval", async () => {
    const dangerousRun = run({
      phase: "waiting_approval",
      pending_approval: {
        approval_id: "a2",
        tool_call_id: "t2",
        tool_name: "terminal",
        arguments: { command: "rm -rf build" },
        expires_at: new Date(Date.now() + 120_000).toISOString(),
        risk: {
          level: "dangerous",
          reasons: [{ code: "rm_rf", detail: "recursive delete" }],
        },
        requested_at: new Date().toISOString(),
      },
    });
    apiMock.agentStatusSnapshot.mockResolvedValue(
      snapshot({
        runs: [dangerousRun],
        attention_count: 1,
        approval_count: 1,
      }),
    );
    const user = userEvent.setup();
    render(<TrayPanel />);

    expect(await screen.findByText("危険なコマンドです")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "常に許可" }),
    ).not.toBeInTheDocument();
    const allow = screen.getByRole("button", { name: "今回のみ許可" });
    expect(allow).toBeDisabled();
    await user.click(
      screen.getByRole("checkbox", { name: /危険性を理解しました/ }),
    );
    expect(allow).toBeEnabled();
    await user.click(allow);
    await waitFor(() =>
      expect(apiMock.decideApproval).toHaveBeenCalledWith({
        id: "a2",
        grant: true,
        remember: false,
        rememberSession: false,
        acknowledgeRisk: true,
      }),
    );
  });

  it("answers a structured question and sends the chosen option", async () => {
    const questionRun = run({
      phase: "waiting_question",
      pending_question: {
        question_id: "q1",
        question: "Which database should we use?",
        options: [
          { label: "SQLite", description: "Simple" },
          { label: "Postgres", description: "Server" },
        ],
        multi_select: false,
        recommended: "SQLite",
        timeout_secs: 300,
        asked_at: new Date().toISOString(),
      },
    });
    apiMock.agentStatusSnapshot.mockResolvedValue(
      snapshot({
        runs: [questionRun],
        attention_count: 1,
        question_count: 1,
      }),
    );
    const user = userEvent.setup();
    render(<TrayPanel />);

    expect(
      await screen.findByText("Which database should we use?"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /SQLite/ }));
    await user.click(screen.getByRole("button", { name: "回答する" }));
    await waitFor(() =>
      expect(apiMock.answerQuestion).toHaveBeenCalledWith({
        runId: "r1",
        questionId: "q1",
        selected: ["SQLite"],
        freeText: null,
      }),
    );
  });

  it("lists recent runs and opens one on click", async () => {
    apiMock.agentStatusSnapshot.mockResolvedValue(
      snapshot({
        recent: [
          run({
            run_id: "r2",
            title: "Done thread",
            phase: "completed",
            summary: "All green",
            finished_at: new Date().toISOString(),
          }),
        ],
        recent_count: 1,
      }),
    );
    const user = userEvent.setup();
    render(<TrayPanel />);

    expect(await screen.findByText("最近の実行")).toBeInTheDocument();
    expect(screen.getByText("Done thread")).toBeInTheDocument();
    expect(screen.getByText("All green")).toBeInTheDocument();
    await user.click(screen.getByText("Done thread"));
    expect(apiMock.agentStatusOpenRun).toHaveBeenCalledWith("r2");
  });

  it("hides on Escape and refreshes when a live update arrives", async () => {
    render(<TrayPanel />);
    await screen.findByText("エージェントは待機中です");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(apiMock.agentStatusHidePanel).toHaveBeenCalled();

    const handler = listenMock.mock.calls[0][0] as (
      snapshot: AgentStatusSnapshot,
    ) => void;
    handler(
      snapshot({
        runs: [run()],
        running_count: 1,
      }),
    );
    expect(
      await screen.findByRole("heading", { name: "Fix failing tests" }),
    ).toBeInTheDocument();
  });
});
