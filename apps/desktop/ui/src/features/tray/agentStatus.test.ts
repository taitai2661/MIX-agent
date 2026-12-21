import { beforeEach, describe, expect, it } from "vitest";
import { setLanguage } from "@/lib/i18n";
import type { AgentRunProgress } from "@/lib/types";
import {
  describeToolArgs,
  finishedDetail,
  formatElapsedDuration,
  formatRemainingTime,
  headerSummary,
  phaseLabel,
  phaseNeedsAttention,
  phaseTone,
  runTitle,
  todoProgress,
  totalTokens,
} from "./agentStatus";

function run(overrides: Partial<AgentRunProgress> = {}): AgentRunProgress {
  return {
    run_id: "r1",
    conversation_id: "c1",
    title: "Fix tests",
    mode: "agent",
    model_id: "p:model",
    phase: "thinking",
    current_tool: null,
    step_count: 0,
    tool_call_count: 0,
    todos: [],
    pending_approval: null,
    pending_question: null,
    budget_reason: null,
    last_error: null,
    summary: null,
    started_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    finished_at: null,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    estimated_cost_usd: null,
    context_tokens: 0,
    context_window: 0,
    ...overrides,
  };
}

beforeEach(() => setLanguage("ja"));

describe("phase presentation", () => {
  it("classifies attention phases and tones", () => {
    expect(phaseNeedsAttention("waiting_approval")).toBe(true);
    expect(phaseNeedsAttention("waiting_question")).toBe(true);
    expect(phaseNeedsAttention("budget_extension_pending")).toBe(true);
    expect(phaseNeedsAttention("running_tool")).toBe(false);
    expect(phaseTone("waiting_approval")).toBe("warning");
    expect(phaseTone("running_tool")).toBe("brand");
    expect(phaseTone("completed")).toBe("success");
    expect(phaseTone("failed")).toBe("danger");
    expect(phaseTone("cancelled")).toBe("neutral");
  });

  it("localises labels and names the running tool", () => {
    expect(phaseLabel(run({ phase: "thinking" }))).toBe("考え中");
    expect(
      phaseLabel(run({ phase: "running_tool", current_tool: "terminal" })),
    ).toBe("terminal を実行中");
    expect(phaseLabel(run({ phase: "waiting_question" }))).toBe(
      "質問があります",
    );
    setLanguage("en");
    expect(phaseLabel(run({ phase: "thinking" }))).toBe("Thinking");
    expect(
      phaseLabel(run({ phase: "running_tool", current_tool: "edit" })),
    ).toBe("Running edit");
    expect(phaseLabel(run({ phase: "generating" }))).toBe("Writing reply");
  });

  it("falls back to a localised title", () => {
    expect(runTitle(run({ title: "  " }))).toBe("無題のスレッド");
    expect(runTitle(run({ title: "Hello" }))).toBe("Hello");
  });
});

describe("time formatting", () => {
  const start = "2026-01-01T00:00:00.000Z";
  const now = Date.parse("2026-01-01T00:01:05.000Z");

  it("formats elapsed duration as m:ss and h:mm:ss", () => {
    expect(formatElapsedDuration(start, now)).toBe("1:05");
    expect(
      formatElapsedDuration(start, Date.parse("2026-01-01T01:02:05.000Z")),
    ).toBe("1:02:05");
    expect(formatElapsedDuration(start, now, "2026-01-01T00:00:42.000Z")).toBe(
      "0:42",
    );
    expect(formatElapsedDuration(null, now)).toBe("0:00");
  });

  it("formats remaining time and marks expiry", () => {
    expect(formatRemainingTime("2026-01-01T00:13:05.000Z", now)).toEqual({
      expired: false,
      seconds: 720,
      clock: "12:00",
    });
    expect(formatRemainingTime("2026-01-01T00:00:00.000Z", now).expired).toBe(
      true,
    );
    expect(formatRemainingTime(null, now).clock).toBe("");
  });
});

describe("todo and usage helpers", () => {
  it("computes done/total/current", () => {
    const progress = todoProgress(
      run({
        todos: [
          { id: "1", content: "Read", status: "completed" },
          { id: "2", content: "Edit", status: "in_progress" },
          { id: "3", content: "Test", status: "pending" },
        ],
      }),
    );
    expect(progress.done).toBe(1);
    expect(progress.total).toBe(3);
    expect(progress.percent).toBe(33);
    expect(progress.current?.content).toBe("Edit");
    expect(todoProgress(run()).total).toBe(0);
  });

  it("sums every token bucket", () => {
    expect(
      totalTokens(
        run({
          input_tokens: 10,
          output_tokens: 20,
          cache_read_tokens: 3,
          cache_write_tokens: 4,
        }),
      ),
    ).toBe(37);
  });
});

describe("tool argument summaries", () => {
  it("prefers recognisable fields over raw JSON", () => {
    expect(describeToolArgs("terminal", { command: "cargo test" })).toBe(
      "cargo test",
    );
    expect(describeToolArgs("edit", { path: "src/main.ts" })).toBe(
      "src/main.ts",
    );
    expect(describeToolArgs("grep", { pattern: "TODO" })).toBe("TODO");
    expect(describeToolArgs("browser", { url: "https://example.com" })).toBe(
      "https://example.com",
    );
  });

  it("falls back to JSON and clips long values", () => {
    expect(describeToolArgs("x", { a: 1, b: "two" })).toBe('{"a":1,"b":"two"}');
    expect(describeToolArgs("x", null)).toBe("");
    const long = describeToolArgs("terminal", { command: "a".repeat(300) }, 40);
    expect(long.endsWith("…")).toBe(true);
    expect(long.length).toBeLessThanOrEqual(40);
  });
});

describe("summary copy", () => {
  it("describes the header from aggregate counts", () => {
    const base = {
      generated_at: "",
      runs: [],
      recent: [],
      running_count: 0,
      attention_count: 0,
      approval_count: 0,
      question_count: 0,
      budget_count: 0,
      recent_count: 0,
    };
    expect(headerSummary(base)).toBe("実行中のエージェントはありません");
    expect(headerSummary({ ...base, running_count: 2 })).toBe(
      "2 件のエージェントが実行中です",
    );
    expect(headerSummary({ ...base, attention_count: 1 })).toBe(
      "1 件があなたの対応を待っています",
    );
    expect(headerSummary({ ...base, recent: [run()], recent_count: 1 })).toBe(
      "すべての実行が完了しました",
    );
  });

  it("summarises finished runs by outcome", () => {
    expect(finishedDetail(run({ phase: "failed", last_error: "boom" }))).toBe(
      "boom",
    );
    expect(finishedDetail(run({ phase: "completed", summary: "done" }))).toBe(
      "done",
    );
    expect(finishedDetail(run({ phase: "cancelled" }))).toBe(
      "実行を停止しました",
    );
  });
});
