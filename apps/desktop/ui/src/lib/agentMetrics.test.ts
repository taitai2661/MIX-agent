import { describe, expect, it } from "vitest";
import {
  contextMeter,
  contextTone,
  runPhase,
  subagentWork,
  totalTokens,
  worktreePatchCount,
} from "./agentMetrics";
import { createTimeline, type ToolActivity } from "./runEvents";
import type { RunUsage } from "./types";

const usage = (over: Partial<RunUsage> = {}): RunUsage => ({
  input_tokens: 100,
  output_tokens: 20,
  cache_read_tokens: 5,
  cache_write_tokens: 0,
  context_tokens: 32_000,
  context_window: 128_000,
  estimated_cost_usd: 0.01,
  ...over,
});

describe("agentMetrics", () => {
  it("totals every billed token bucket", () => {
    expect(totalTokens(usage())).toBe(125);
    expect(totalTokens(null)).toBe(0);
  });

  it("computes the context meter from usage, falling back to the model window", () => {
    expect(contextMeter(usage())).toEqual({
      used: 32_000,
      window: 128_000,
      percent: 25,
    });
    expect(
      contextMeter(usage({ context_window: 0 }), 64_000),
    ).toEqual({ used: 32_000, window: 64_000, percent: 50 });
    expect(contextMeter(usage({ context_window: 0 }), 0)).toBeNull();
    expect(contextMeter(null)).toBeNull();
  });

  it("clamps the percentage and maps tone bands", () => {
    expect(contextMeter(usage({ context_tokens: 200_000 }))?.percent).toBe(100);
    expect(contextTone(10)).toBe("brand");
    expect(contextTone(75)).toBe("warning");
    expect(contextTone(90)).toBe("danger");
  });

  it("derives the live phase from the timeline", () => {
    const timeline = createTimeline("run-1");
    expect(runPhase(timeline)).toBe("plan");
    timeline.tools = [
      { id: "t1", name: "files", arguments: {}, status: "running" },
    ];
    expect(runPhase(timeline)).toBe("run");
    timeline.verification = { tool: "edit", reason: "confirm", outstanding: [] };
    expect(runPhase(timeline)).toBe("verify");
  });

  it("extracts sub-agent calls and counts worktree patches", () => {
    const tools: ToolActivity[] = [
      {
        id: "a1",
        name: "agent",
        arguments: { agent: "explorer", task: "find the bug" },
        status: "running",
      },
      {
        id: "a2",
        name: "agent",
        arguments: { tasks: ["first", { task: "second" }] },
        status: "done",
        result: {
          results: [
            { agent: "explorer", diff: "diff --git a/x b/x", changed_files: ["x"] },
            { agent: "explorer", diff: "" },
          ],
        },
      },
      { id: "t1", name: "terminal", arguments: {}, status: "done" },
    ];
    expect(subagentWork(tools)).toEqual([
      { id: "a1", agent: "explorer", task: "find the bug", status: "running" },
      { id: "a2", agent: "", task: "first", status: "done" },
    ]);
    expect(worktreePatchCount(tools)).toBe(1);
  });
});
