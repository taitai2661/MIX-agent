import { describe, expect, it } from "vitest";
import {
  applyRunEvent,
  buildTrajectory,
  createTimeline,
  describeToolCall,
  groupTools,
  isBusy,
  isFileWrite,
  isTerminal,
  reduceRunEvents,
  shortToolLabel,
  summarizeRunEvent,
  TERMINAL_STATUSES,
  toolPreview,
} from "./runEvents";
import type { RunEventPayload } from "./api";

function event(
  kind: string,
  data: unknown,
  runId = "run-1",
  sequence = 1,
): RunEventPayload {
  return {
    run_id: runId,
    sequence,
    kind,
    data,
    created_at: "2026-01-01T00:00:00Z",
  };
}

describe("applyRunEvent", () => {
  it("ignores events from other runs", () => {
    const timeline = createTimeline("run-1");
    const next = applyRunEvent(
      timeline,
      event("text", { delta: "hi" }, "run-2"),
    );
    expect(next.text).toBe("");
    expect(next).toBe(timeline);
  });

  it("accumulates text and reasoning deltas", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(timeline, event("text", { delta: "こん" }));
    timeline = applyRunEvent(
      timeline,
      event("text", { delta: "にちは" }, "run-1", 2),
    );
    timeline = applyRunEvent(
      timeline,
      event("reasoning", { delta: "思考" }, "run-1", 3),
    );
    expect(timeline.text).toBe("こんにちは");
    expect(timeline.reasoning).toBe("思考");
  });

  it("tolerates malformed payloads without throwing", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(timeline, event("text", null));
    timeline = applyRunEvent(timeline, event("status", "not-an-object"));
    timeline = applyRunEvent(timeline, event("tool_started", 42));
    expect(timeline.text).toBe("");
    expect(timeline.tools).toHaveLength(0);
  });

  it("tracks tool start and result by tool_call_id", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(
      timeline,
      event("tool_started", {
        tool_call_id: "tc-1",
        name: "files",
        arguments: { action: "read", path: "a.txt" },
      }),
    );
    expect(timeline.tools).toHaveLength(1);
    expect(timeline.tools[0].status).toBe("running");

    timeline = applyRunEvent(
      timeline,
      event(
        "tool_result",
        {
          tool_call_id: "tc-1",
          name: "files",
          result: { content: "x" },
        },
        "run-1",
        2,
      ),
    );
    expect(timeline.tools[0].status).toBe("done");
    expect(timeline.tools[0].result).toEqual({ content: "x" });
    expect(timeline.tools[0].finishedAt).toBe("2026-01-01T00:00:00Z");
  });

  it("marks failed tool results and denials as errors", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(
      timeline,
      event("tool_started", {
        tool_call_id: "tc-1",
        name: "terminal",
        arguments: {},
      }),
    );
    timeline = applyRunEvent(
      timeline,
      event(
        "tool_result",
        {
          tool_call_id: "tc-1",
          name: "terminal",
          error: "exit 1",
        },
        "run-1",
        2,
      ),
    );
    expect(timeline.tools[0].status).toBe("error");
    expect(timeline.tools[0].error).toBe("exit 1");

    timeline = applyRunEvent(
      timeline,
      event(
        "tool_denied",
        {
          tool_call_id: "tc-1",
          reason: "user denied",
        },
        "run-1",
        3,
      ),
    );
    expect(timeline.tools[0].status).toBe("error");
    expect(timeline.tools[0].error).toBe("user denied");
  });

  it("accepts a tool_result without a matching tool_started", () => {
    const timeline = applyRunEvent(
      createTimeline("run-1"),
      event("tool_result", {
        tool_call_id: "tc-x",
        name: "network",
        result: 1,
      }),
    );
    expect(timeline.tools).toHaveLength(1);
    expect(timeline.tools[0].status).toBe("done");
  });

  it("tracks the pending approval until it is resolved", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(
      timeline,
      event("tool_approval_requested", {
        tool_call_id: "tc-1",
        approval_id: "ap-1",
        name: "terminal",
        arguments: { command: "rm" },
      }),
    );
    expect(timeline.approval).toEqual({
      approvalId: "ap-1",
      toolCallId: "tc-1",
      name: "terminal",
      arguments: { command: "rm" },
    });

    timeline = applyRunEvent(
      timeline,
      event("tool_approval_resolved", { granted: true }, "run-1", 2),
    );
    expect(timeline.approval).toBeNull();
  });

  it("moves the pending approval's deadline when it is extended", () => {
    let timeline = applyRunEvent(
      createTimeline("run-1"),
      event("tool_approval_requested", {
        tool_call_id: "tc-1",
        approval_id: "ap-1",
        name: "terminal",
        arguments: { command: "npm test" },
        expires_at: "2026-01-01T00:10:00Z",
      }),
    );
    timeline = applyRunEvent(
      timeline,
      event(
        "tool_approval_extended",
        {
          approval_id: "ap-1",
          expires_at: "2026-01-01T00:15:00Z",
        },
        "run-1",
        2,
      ),
    );
    expect(timeline.approval?.expiresAt).toBe("2026-01-01T00:15:00Z");
    // An extension for another prompt must not move this one.
    timeline = applyRunEvent(
      timeline,
      event(
        "tool_approval_extended",
        {
          approval_id: "ap-2",
          expires_at: "2026-01-01T01:00:00Z",
        },
        "run-1",
        3,
      ),
    );
    expect(timeline.approval?.expiresAt).toBe("2026-01-01T00:15:00Z");
  });

  it("carries the command risk so the card can warn before approval", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(
      timeline,
      event("tool_approval_requested", {
        tool_call_id: "tc-1",
        approval_id: "ap-1",
        name: "terminal",
        arguments: { command: "rm -rf /" },
        risk: {
          level: "dangerous",
          reasons: [{ code: "recursive_delete", detail: "rm -rf /" }],
        },
      }),
    );
    expect(timeline.approval?.risk).toEqual({
      level: "dangerous",
      reasons: [{ code: "recursive_delete", detail: "rm -rf /" }],
    });
  });

  it("tracks a structured question until it is resolved", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(
      timeline,
      event("question_requested", {
        question_id: "q-1",
        question: "どれを使いますか?",
        options: [
          { label: "A", description: "first" },
          { label: "B", description: "" },
        ],
        multi_select: false,
        recommended: "A",
      }),
    );
    expect(timeline.question).toEqual({
      questionId: "q-1",
      question: "どれを使いますか?",
      options: [
        { label: "A", description: "first" },
        { label: "B", description: "" },
      ],
      multiSelect: false,
      recommended: "A",
    });

    timeline = applyRunEvent(
      timeline,
      event("question_resolved", { question_id: "q-1" }, "run-1", 2),
    );
    expect(timeline.question).toBeNull();
  });

  it("drops malformed question cards rather than rendering blanks", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(
      timeline,
      event("question_requested", {
        question_id: "q-bad",
        question: "  ",
        options: [{ label: "A" }],
      }),
    );
    expect(timeline.question).toBeNull();

    timeline = applyRunEvent(
      timeline,
      event("question_requested", {
        question_id: "q-bad-2",
        question: "選んでください",
        options: [{ label: "  " }, "not-an-object"],
      }),
    );
    expect(timeline.question).toBeNull();
  });

  it("drops a recommended label that matches no option", () => {
    const timeline = applyRunEvent(
      createTimeline("run-1"),
      event("question_requested", {
        question: "選んでください",
        options: [{ label: "A" }],
        recommended: "Z",
      }),
    );
    expect(timeline.question?.recommended).toBeUndefined();
    expect(timeline.question?.options).toEqual([
      { label: "A", description: "" },
    ]);
  });

  it("handles budget request lifecycle", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(
      timeline,
      event("budget_extension_requested", {
        reason: "steps",
        stepLimit: 300,
        toolCallLimit: 750,
      }),
    );
    expect(timeline.budgetRequest).toEqual({
      reason: "steps",
      stepLimit: 300,
      toolCallLimit: 750,
    });

    timeline = applyRunEvent(
      timeline,
      event("budget_extension_resolved", { granted: false }, "run-1", 2),
    );
    expect(timeline.budgetRequest).toBeNull();
  });

  it("collects unique checkpoints and banners", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(
      timeline,
      event("checkpoint_saved", { checkpoint_id: "cp-1", step: 3 }),
    );
    timeline = applyRunEvent(
      timeline,
      event("checkpoint_saved", { checkpoint_id: "cp-1", step: 3 }, "run-1", 2),
    );
    timeline = applyRunEvent(
      timeline,
      event("stagnation_detected", { hint: "read loop" }, "run-1", 3),
    );
    timeline = applyRunEvent(
      timeline,
      event("verification_required", { tool: "files" }, "run-1", 4),
    );
    expect(timeline.checkpoints).toEqual(["cp-1"]);
    expect(timeline.stagnation).toBe("read loop");
    expect(timeline.verification).toEqual({
      tool: "files",
      reason: "",
      outstanding: [],
    });
  });

  it("carries the reason and outstanding list on a verification request", () => {
    const timeline = applyRunEvent(
      createTimeline("run-1"),
      event("verification_required", {
        tool: "edit",
        reason: "edit changed a file on disk",
        outstanding: ["edit"],
      }),
    );
    expect(timeline.verification).toEqual({
      tool: "edit",
      reason: "edit changed a file on disk",
      outstanding: ["edit"],
    });
  });

  it("records a failed verification separately from a pending one", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(
      timeline,
      event("destructive_tool_called", { tool: "edit", reason: "wrote" }),
    );
    expect(timeline.verification?.tool).toBe("edit");
    expect(timeline.verificationFailed).toBeNull();

    timeline = applyRunEvent(
      timeline,
      event("verification_failed", { reason: "never read back" }),
    );
    expect(timeline.verificationFailed).toBe("never read back");
  });

  it("tracks the agent checklist from todo_list events", () => {
    const timeline = applyRunEvent(
      createTimeline("run-1"),
      event("todo_list", {
        todos: [
          { id: 1, content: "read the code", status: "completed" },
          { id: 2, content: "write the fix", status: "in_progress" },
        ],
      }),
    );
    expect(timeline.todos).toEqual([
      { id: 1, content: "read the code", status: "completed" },
      { id: 2, content: "write the fix", status: "in_progress" },
    ]);
  });

  it("drops malformed checklist entries rather than rendering blanks", () => {
    const timeline = applyRunEvent(
      createTimeline("run-1"),
      event("todo_list", {
        todos: [
          { id: 1, content: "good", status: "pending" },
          { id: "2", content: "bad id", status: "pending" },
          { content: "no id", status: "pending" },
          { id: 3, status: "pending" },
          "not an object",
        ],
      }),
    );
    expect(timeline.todos).toEqual([
      { id: 1, content: "good", status: "pending" },
    ]);
  });

  it("recognises a targeted edit as a previewable write", () => {
    const write = {
      id: "c1",
      name: "edit",
      status: "done" as const,
      arguments: { path: "src/a.rs", old_string: "x", new_string: "y" },
    };
    const read = {
      id: "c2",
      name: "edit",
      status: "done" as const,
      arguments: { path: "src/a.rs" },
    };
    expect(isFileWrite(write)).toBe(true);
    expect(isFileWrite(read)).toBe(false);
  });

  it("labels the calls a coding agent makes most often", () => {
    const make = (name: string, args: unknown) => ({
      id: "x",
      name,
      status: "done" as const,
      arguments: args,
    });
    expect(describeToolCall(make("glob", { pattern: "**/*.rs" }))).toBe(
      "**/*.rs",
    );
    expect(
      describeToolCall(make("grep", { pattern: "fn main", path: "src" })),
    ).toBe("fn main in src");
    expect(
      describeToolCall(make("files", { action: "read", path: "a.rs" })),
    ).toBe("read · a.rs");
    expect(
      describeToolCall(make("edit", { action: "replace", path: "a.rs" })),
    ).toBe("replace · a.rs");
    expect(
      describeToolCall(make("terminal", { command: "cargo", args: ["test"] })),
    ).toBe("cargo test");
    expect(describeToolCall(make("skill", {}))).toBe("list skills");
    expect(
      describeToolCall(make("agent", { agent: "explorer", task: "find auth" })),
    ).toBe("explorer: find auth");
  });

  it("ignores unknown event kinds", () => {
    const timeline = applyRunEvent(
      createTimeline("run-1"),
      event("future_kind", { x: 1 }),
    );
    expect(timeline).toEqual(createTimeline("run-1"));
  });

  it("keeps the latest usage summary and reads it from a terminal status", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(
      timeline,
      event("usage", {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 5,
        cacheWriteTokens: 2,
        contextTokens: 107,
        contextWindow: 128_000,
        estimatedCostUsd: 0.0012,
      }),
    );
    expect(timeline.usage).toEqual({
      input_tokens: 100,
      output_tokens: 20,
      cache_read_tokens: 5,
      cache_write_tokens: 2,
      context_tokens: 107,
      context_window: 128_000,
      estimated_cost_usd: 0.0012,
    });

    // A status event is the only usage carrier in logs written before the
    // dedicated event existed; the terminal payload must still populate it.
    timeline = applyRunEvent(
      timeline,
      event("status", {
        status: "completed",
        totals: {
          inputTokens: 200,
          outputTokens: 40,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          contextTokens: 200,
          contextWindow: 128_000,
          estimatedCostUsd: 0.0024,
        },
      }),
    );
    expect(timeline.usage?.input_tokens).toBe(200);
    expect(timeline.usage?.estimated_cost_usd).toBe(0.0024);
  });
});

describe("reduceRunEvents", () => {
  it("replays a persisted history into the same shape as live", () => {
    const timeline = reduceRunEvents("run-1", [
      event("status", { status: "running" }),
      event(
        "tool_started",
        { tool_call_id: "t", name: "web_search", arguments: { query: "x" } },
        "run-1",
        2,
      ),
      event(
        "tool_result",
        { tool_call_id: "t", name: "web_search", result: [1] },
        "run-1",
        3,
      ),
      event("text", { delta: "答え" }, "run-1", 4),
      event("status", { status: "completed" }, "run-1", 5),
    ]);
    expect(timeline.status).toBe("completed");
    expect(timeline.tools).toHaveLength(1);
    expect(timeline.text).toBe("答え");
  });
});

describe("isTerminal", () => {
  it("matches terminal statuses only", () => {
    expect(isTerminal("completed")).toBe(true);
    expect(isTerminal("failed")).toBe(true);
    expect(isTerminal("cancelled")).toBe(true);
    expect(isTerminal("interrupted")).toBe(true);
    expect(isTerminal("running")).toBe(false);
    expect(isTerminal("queued")).toBe(false);
  });
});

describe("isBusy", () => {
  it("counts a run waiting on the user as still in flight", () => {
    expect(isBusy("running")).toBe(true);
    expect(isBusy("queued")).toBe(true);
    // A run blocked on an approval card is not finished: retiring the live
    // block here is what used to strand the card on screen.
    expect(isBusy("waiting_approval")).toBe(true);
    expect(isBusy("budget_extension_pending")).toBe(true);
  });

  it("is false once the run has ended", () => {
    for (const status of TERMINAL_STATUSES) expect(isBusy(status)).toBe(false);
    // `idle` was in the transcript's private list; it is not a RunStatus.
    expect(isBusy("idle")).toBe(false);
  });
});

describe("replay truncation", () => {
  it("marks a timeline when the backend cut the replay window", () => {
    const next = applyRunEvent(
      createTimeline("run-1"),
      event("replay_truncated", { limit: 50_000, omitted: 1_234 }),
    );
    expect(next.replayTruncated).toBe(true);
    expect(next.replayOmitted).toBe(1_234);
  });

  it("keeps the flag when an older backend omits the count", () => {
    const next = applyRunEvent(
      createTimeline("run-1"),
      event("replay_truncated", { limit: 50_000 }),
    );
    expect(next.replayTruncated).toBe(true);
    expect(next.replayOmitted).toBeNull();
  });
});

describe("context compaction", () => {
  it("records a summary event and ignores retrieval statistics", () => {
    let timeline = createTimeline("run-1");
    timeline = applyRunEvent(
      timeline,
      event("context_summary", { memories: 3, knowledge: 1 }),
    );
    expect(timeline.contextCompactions).toHaveLength(0);

    timeline = applyRunEvent(
      timeline,
      event("context_summary", {
        compressed: true,
        activeChars: 1200,
        archiveRows: 4,
        messages: 6,
        sourceMessages: 18,
        evictedToolResults: 2,
      }),
    );
    expect(timeline.contextCompactions).toHaveLength(1);
    expect(timeline.contextCompactions[0]).toMatchObject({
      compressed: true,
      activeChars: 1200,
      archiveRows: 4,
      messages: 6,
      sourceMessages: 18,
      evictedToolResults: 2,
    });
  });
});

describe("isFileWrite", () => {
  it("detects files write with path and content", () => {
    expect(
      isFileWrite({
        id: "1",
        name: "files",
        arguments: { action: "write", path: "a.txt", content: "x" },
        status: "done",
      }),
    ).toBe(true);
    expect(
      isFileWrite({
        id: "1",
        name: "files",
        arguments: { action: "read", path: "a.txt" },
        status: "done",
      }),
    ).toBe(false);
    expect(
      isFileWrite({
        id: "1",
        name: "terminal",
        arguments: { action: "write" },
        status: "done",
      }),
    ).toBe(false);
  });
});

describe("summarizeRunEvent", () => {
  it("covers the common kinds", () => {
    expect(summarizeRunEvent("text", { delta: "hello" })).toEqual({
      label: "text",
      detail: "hello",
    });
    expect(
      summarizeRunEvent("tool_started", {
        name: "terminal",
        tool_call_id: "t1",
      }),
    ).toEqual({ label: "tool_started:terminal", detail: "t1" });
    expect(summarizeRunEvent("status", { status: "completed" })).toEqual({
      label: "status",
      detail: "completed",
    });
    // Unknown kinds stay visible, never dropped.
    expect(summarizeRunEvent("future_kind", {})).toEqual({
      label: "future_kind",
      detail: "",
    });
    // Malformed payloads do not throw.
    expect(summarizeRunEvent("text", null)).toEqual({
      label: "text",
      detail: "",
    });
  });

  it("truncates long deltas", () => {
    const { detail } = summarizeRunEvent("text", {
      delta: "あ".repeat(200),
    });
    expect(detail.endsWith("…")).toBe(true);
    expect([...detail].length).toBe(161);
  });
});

describe("buildTrajectory", () => {
  it("sorts by sequence", () => {
    const points = buildTrajectory([
      event("status", { status: "completed" }, "run-1", 3),
      event("text", { delta: "hi" }, "run-1", 1),
      event("tool_started", { name: "terminal" }, "run-1", 2),
    ]);
    expect(points.map((p) => p.sequence)).toEqual([1, 2, 3]);
    expect(points[1]).toMatchObject({
      kind: "tool_started",
      label: "tool_started:terminal",
    });
  });
});

describe("shortToolLabel", () => {
  const tool = (name: string, args: unknown) => ({
    id: "x",
    name,
    status: "done" as const,
    arguments: args,
  });
  it("uses screenshot-style short labels", () => {
    expect(shortToolLabel(tool("terminal", {}))).toBe("Shell");
    expect(shortToolLabel(tool("edit", { path: "a" }))).toBe("編集");
    expect(shortToolLabel(tool("files", { action: "read", path: "a" }))).toBe(
      "読み込み",
    );
    expect(shortToolLabel(tool("grep", { pattern: "x" }))).toBe("Grep");
    expect(shortToolLabel(tool("search", { query: "x" }))).toBe("検索");
  });
});

describe("toolPreview", () => {
  const tool = (name: string, args: unknown) => ({
    id: "x",
    name,
    status: "done" as const,
    arguments: args,
  });
  it("exposes only the command or path", () => {
    expect(
      toolPreview(
        tool("terminal", { command: "pnpm update", background: false }),
      ),
    ).toBe("pnpm update");
    expect(toolPreview(tool("edit", { path: "a.ts" }))).toBe("a.ts");
    // Contents and diffs never leak into the preview.
    expect(
      toolPreview(tool("edit", { old_string: "secret", new_string: "x" })),
    ).toBeUndefined();
    expect(toolPreview(tool("skill", {}))).toBeUndefined();
  });

  it("stringifies object argv elements instead of [object Object]", () => {
    expect(
      toolPreview(tool("terminal", { command: "git", args: [{ a: 1 }] })),
    ).toBe('git {"a":1}');
  });
});

describe("groupTools", () => {
  const tool = (id: string, startedAt?: string) => ({
    id,
    name: "terminal",
    status: "done" as const,
    arguments: {},
    ...(startedAt ? { startedAt } : {}),
  });
  it("groups burst-adjacent calls and numbers from the oldest", () => {
    const groups = groupTools([
      tool("c", "2026-01-01T00:01:00Z"),
      tool("a", "2026-01-01T00:00:00Z"),
      tool("b", "2026-01-01T00:00:02Z"),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].tools.map((t) => t.id)).toEqual(["a", "b"]);
    expect(groups[0].startIndex).toBe(1);
    expect(groups[1].startIndex).toBe(3);
  });

  it("merges adjacent calls when either timestamp is missing", () => {
    const groups = groupTools([tool("a"), tool("b"), tool("c")]);
    expect(groups).toHaveLength(1);
    expect(groups[0].tools.map((t) => t.id)).toEqual(["a", "b", "c"]);
  });

  it("merges when only one side has a timestamp", () => {
    const groups = groupTools([tool("a", "2026-01-01T00:00:00Z"), tool("b")]);
    expect(groups).toHaveLength(1);
    expect(groups[0].tools.map((t) => t.id)).toEqual(["a", "b"]);
  });
});
