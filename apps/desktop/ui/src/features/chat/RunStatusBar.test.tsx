import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { setLanguage } from "@/lib/i18n";
import { createTimeline } from "@/lib/runEvents";
import { useRunEvents } from "@/lib/runStore";
import type { ToolActivity } from "@/lib/runEvents";
import { RunStatusBar } from "./RunStatusBar";

beforeAll(() => setLanguage("ja"));

afterEach(() => {
  // Reset while mounted subscribers are still around, so keep it in `act`.
  act(() => {
    useRunEvents.setState({
      liveRunId: null,
      conversationId: null,
      timeline: null,
      byConversation: {},
      busyConversationIds: [],
    });
  });
});

function setLive(
  status: string,
  tools: ToolActivity[] = [],
  approval: ReturnType<typeof createTimeline>["approval"] = null,
  extra: Partial<ReturnType<typeof createTimeline>> = {},
) {
  const timeline = createTimeline("run-1");
  Object.assign(timeline, { status, tools, approval, ...extra });
  act(() => {
    useRunEvents.setState({
      liveRunId: "run-1",
      conversationId: "conv-1",
      byConversation: { "conv-1": { runId: "run-1", timeline } },
    });
  });
}

describe("RunStatusBar", () => {
  it("shows the tool currently running", () => {
    setLive("running", [
      {
        id: "tool-1",
        name: "terminal",
        arguments: { command: "npm test" },
        status: "running",
      },
    ]);
    render(<RunStatusBar conversationId="conv-1" />);
    expect(screen.getByText("terminal を実行中…")).toBeInTheDocument();
  });

  it("shows the approval state instead of the tool", () => {
    setLive(
      "waiting_approval",
      [
        {
          id: "tool-1",
          name: "terminal",
          arguments: { command: "npm test" },
          status: "running",
        },
      ],
      {
        approvalId: "approval-1",
        toolCallId: "tool-1",
        name: "terminal",
        arguments: {},
      },
    );
    render(<RunStatusBar conversationId="conv-1" />);
    expect(screen.getByText("承認待ち")).toBeInTheDocument();
  });

  it("distinguishes thinking, answering, and budget waits", () => {
    setLive("running", [], null, { reasoning: "考えている…" });
    const { rerender } = render(<RunStatusBar conversationId="conv-1" />);
    expect(screen.getByText("考え中…")).toBeInTheDocument();

    setLive("running", [], null, { reasoning: "考えている…", text: "回答" });
    rerender(<RunStatusBar conversationId="conv-1" />);
    expect(screen.getByText("応答を生成中…")).toBeInTheDocument();

    setLive("budget_extension_pending", [], null, {
      budgetRequest: { reason: "上限に達しました" },
    });
    rerender(<RunStatusBar conversationId="conv-1" />);
    expect(screen.getByText("予算延長待ち")).toBeInTheDocument();
  });

  it("shows approval wait even before the approval payload arrives", () => {
    setLive("waiting_approval");
    render(<RunStatusBar conversationId="conv-1" />);
    expect(screen.getByText("承認待ち")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "承認一覧を開く" }),
    ).toBeInTheDocument();
  });

  it("uses the persisted start time for the elapsed label", () => {
    setLive("running");
    render(
      <RunStatusBar
        conversationId="conv-1"
        startedAt={new Date(Date.now() - 5 * 60_000).toISOString()}
      />,
    );
    // A locally observed start would render 0:00 here; the persisted time
    // already carries the five minutes the run spent in another view.
    expect(screen.getByText(/^5:0[0-5]$/)).toBeInTheDocument();
  });

  it("renders nothing once the run is terminal", () => {
    setLive("completed");
    const { container } = render(<RunStatusBar conversationId="conv-1" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows plan progress, current step and context spend while running", () => {
    setLive("running", [], null, {
      todos: [
        { id: 1, content: "調査する", status: "completed" },
        { id: 2, content: "修正する", status: "in_progress" },
        { id: 3, content: "検証する", status: "pending" },
      ],
      usage: {
        input_tokens: 100,
        output_tokens: 25,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        context_tokens: 32_000,
        context_window: 128_000,
        estimated_cost_usd: 0.012,
      },
    });
    render(<RunStatusBar conversationId="conv-1" />);
    expect(screen.getByText("計画 1/3")).toBeInTheDocument();
    expect(screen.getAllByText("修正する").length).toBeGreaterThan(0);
    expect(screen.getByTitle("コンテキスト 25%")).toBeInTheDocument();
    expect(screen.getByTitle("推定コスト")).toHaveTextContent("$0.012");
    expect(screen.getByRole("button", { name: "アクティビティを開く" })).toBeInTheDocument();
  });

  it("names parallel sub-agents and their tasks", () => {
    setLive("running", [
      {
        id: "agent-1",
        name: "agent",
        arguments: { agent: "explorer", task: "find the failing test" },
        status: "running",
      },
    ]);
    render(<RunStatusBar conversationId="conv-1" />);
    expect(
      screen.getByText("サブエージェント 1 件が並行実行中"),
    ).toBeInTheDocument();
    expect(screen.getByText("explorer")).toBeInTheDocument();
    expect(screen.getByText("find the failing test")).toBeInTheDocument();
  });
});
