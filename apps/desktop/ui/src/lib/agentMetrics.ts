/// Pure readouts for the agent workbench: context budget, run phase and
/// delegated sub-agent progress.
///
/// The run console, the workbench strip and the composer's context meter all
/// answer the same questions ("how full is the context?", "is a sub-agent
/// working?", "which phase is this run in?"). Keeping the arithmetic here
/// means those surfaces cannot disagree or invent a number the engine did not
/// report.

import type { RunTimeline, ToolActivity } from "./runEvents";
import type { RunUsage } from "./types";

/** Billed tokens across every bucket (input + output + cache). */
export function totalTokens(usage: RunUsage | null | undefined): number {
  if (!usage) return 0;
  return (
    usage.input_tokens +
    usage.output_tokens +
    usage.cache_read_tokens +
    usage.cache_write_tokens
  );
}

export interface ContextMeterValue {
  used: number;
  window: number;
  percent: number;
}

/**
 * Prompt occupancy of the model's context window.
 *
 * `context_window` on the usage event is authoritative; the selected model's
 * window is only a fallback for older events that did not carry one. Returns
 * `null` when no window is known — the UI hides the meter instead of drawing
 * an empty or made-up percentage.
 */
export function contextMeter(
  usage: RunUsage | null | undefined,
  fallbackWindow = 0,
): ContextMeterValue | null {
  const window =
    usage && usage.context_window > 0 ? usage.context_window : fallbackWindow;
  if (!window || window <= 0) return null;
  const used = Math.max(0, usage?.context_tokens ?? 0);
  const percent = Math.max(
    0,
    Math.min(100, Math.round((used / window) * 100)),
  );
  return { used, window, percent };
}

/** Tone band shared by every context meter so colours mean the same thing. */
export function contextTone(percent: number): "brand" | "warning" | "danger" {
  if (percent >= 90) return "danger";
  if (percent >= 75) return "warning";
  return "brand";
}

export type RunPhase = "plan" | "run" | "verify";

/** The three phases a live run moves through on the console rail. */
export function runPhase(timeline: RunTimeline): RunPhase {
  if (timeline.verification || timeline.verificationFailed) return "verify";
  if (
    timeline.tools.length > 0 ||
    timeline.text.length > 0 ||
    timeline.todos.some((item) => item.status !== "pending")
  ) {
    return "run";
  }
  return "plan";
}

export interface SubagentWork {
  id: string;
  /** Saved agent profile name, or empty when the call lists profiles. */
  agent: string;
  /** A short, single-line description of what the delegate was asked to do. */
  task: string;
  status: ToolActivity["status"];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function taskLabel(args: Record<string, unknown>): string {
  const task = typeof args.task === "string" ? args.task.trim() : "";
  if (task) return task;
  const tasks = Array.isArray(args.tasks) ? args.tasks : [];
  const first = tasks[0];
  if (typeof first === "string") return first.trim();
  const firstRecord = asRecord(first);
  if (firstRecord && typeof firstRecord.task === "string") {
    return firstRecord.task.trim();
  }
  return "";
}

/** Every `agent` tool call in the run, in call order. */
export function subagentWork(tools: ToolActivity[]): SubagentWork[] {
  return tools
    .filter((tool) => tool.name === "agent")
    .map((tool) => {
      const args = asRecord(tool.arguments) ?? {};
      return {
        id: tool.id,
        agent: typeof args.agent === "string" ? args.agent.trim() : "",
        task: taskLabel(args),
        status: tool.status,
      };
    });
}

/** Isolated sub-agent diffs waiting for an explicit apply in the run log. */
export function worktreePatchCount(tools: ToolActivity[]): number {
  let count = 0;
  for (const tool of tools) {
    if (tool.name !== "agent" || tool.status !== "done") continue;
    const result = asRecord(tool.result);
    const results = result && Array.isArray(result.results) ? result.results : [];
    for (const item of results) {
      const record = asRecord(item);
      if (record && typeof record.diff === "string" && record.diff.trim()) {
        count += 1;
      }
    }
  }
  return count;
}
