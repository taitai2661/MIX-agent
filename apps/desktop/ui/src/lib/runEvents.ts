/// Pure reducer for `run_event` payloads. Shared by the live Tauri event
/// stream and the persisted `list_run_events` history so both render through
/// exactly the same logic.

import type { RunEventPayload } from "./api";
import {
  BUSY_RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
} from "./runStatus.generated";
import type { RunUsage } from "./types";

export {
  ACTIVE_RUN_STATUSES,
  BUSY_RUN_STATUSES,
  RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  type RunStatus,
} from "./runStatus.generated";

export interface ToolActivity {
  id: string;
  name: string;
  arguments: unknown;
  status: "running" | "done" | "error";
  result?: unknown;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

export type RiskLevel = "safe" | "elevated" | "dangerous";

export interface RiskReason {
  /** Stable id the UI can translate; `detail` is the matched command text. */
  code: string;
  detail: string;
}

export interface RiskAssessment {
  level: RiskLevel;
  reasons: RiskReason[];
}

export interface PendingApproval {
  approvalId: string | null;
  toolCallId: string;
  name: string;
  arguments: unknown;
  /** Instant the prompt auto-denies. Absent on older backends. */
  expiresAt?: string | null;
  /** Command-level grading. Absent on older backends or non-shell tools. */
  risk?: RiskAssessment | null;
}

export interface QuestionOption {
  label: string;
  description: string;
}

/** A structured question the agent asked mid-Run, rendered as a card.
///
/// The answer is sent back through steering (`answer_question`), so replying
/// is equivalent to typing into the composer mid-Run — it never bypasses the
/// normal turn boundary the way an approval decision does. */
export interface QuestionCardState {
  questionId: string | null;
  question: string;
  options: QuestionOption[];
  multiSelect: boolean;
  /** Label of the suggested option, if the agent marked one. */
  recommended?: string | null;
}

function parseQuestionOption(value: unknown): QuestionOption | null {
  const raw = record(value);
  const label = optString(raw.label);
  if (!label || label.trim() === "") return null;
  const description = optString(raw.description) ?? "";
  return { label, description };
}

function parseQuestionCard(value: unknown): QuestionCardState | null {
  const raw = record(value);
  const question = optString(raw.question);
  if (!question || question.trim() === "") return null;
  const options = Array.isArray(raw.options)
    ? raw.options
        .map(parseQuestionOption)
        .filter((o): o is QuestionOption => o !== null)
    : [];
  if (options.length === 0) return null;
  const recommended = optString(raw.recommended) ?? null;
  return {
    questionId: optString(raw.question_id) ?? null,
    question,
    options,
    multiSelect: raw.multi_select === true,
    ...(recommended && options.some((o) => o.label === recommended)
      ? { recommended }
      : {}),
  };
}

function parseRisk(value: unknown): RiskAssessment | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const level = raw.level;
  if (level !== "safe" && level !== "elevated" && level !== "dangerous") {
    return undefined;
  }
  const reasons = Array.isArray(raw.reasons)
    ? raw.reasons.flatMap((reason) => {
        if (!reason || typeof reason !== "object") return [];
        const entry = reason as Record<string, unknown>;
        if (typeof entry.code !== "string") return [];
        return [
          {
            code: entry.code,
            detail: typeof entry.detail === "string" ? entry.detail : "",
          },
        ];
      })
    : [];
  return { level, reasons };
}

export interface BudgetRequest {
  reason: string;
  stepLimit?: number;
  toolCallLimit?: number;
}

export interface VerificationNotice {
  tool: string;
  reason: string;
  outstanding: string[];
}

/** One automatic context-compaction event emitted mid-Run.
 *
 *  The engine keeps the most recent turns verbatim and summarises the rest as
 *  the context window fills. The transcript used to look unchanged after that
 *  happened, so a model that had "forgotten" an early instruction looked
 *  broken rather than compressed. */
export interface ContextCompaction {
  at: string;
  compressed: boolean;
  activeChars: number;
  archiveRows: number;
  messages: number;
  sourceMessages: number;
  evictedToolResults: number;
}

export interface RunTimeline {
  runId: string;
  text: string;
  reasoning: string;
  tools: ToolActivity[];
  status: string;
  /** Latest cumulative token/spend summary, once a turn has reported usage. */
  usage: RunUsage | null;
  budgetRequest: BudgetRequest | null;
  checkpoints: string[];
  stagnation: string | null;
  verification: VerificationNotice | null;
  /** Set when the run gave up on verifying an unconfirmed change. */
  verificationFailed: string | null;
  approval: PendingApproval | null;
  /** Structured question waiting for the user's answer, if any. */
  question: QuestionCardState | null;
  /** Terminal error text when the Run failed, so the user sees why. */
  error: string | null;
  /** The agent's own checklist, most recent state. */
  todos: TodoItem[];
  /** Context compactions applied to this Run, oldest first. */
  contextCompactions: ContextCompaction[];
  /** True when the backend stopped a replay at its event window. */
  replayTruncated?: boolean;
  /** How many middle events the replay window omitted. */
  replayOmitted?: number | null;
}

export interface TodoItem {
  id: number;
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export function createTimeline(runId: string): RunTimeline {
  return {
    runId,
    text: "",
    reasoning: "",
    tools: [],
    status: "idle",
    usage: null,
    budgetRequest: null,
    checkpoints: [],
    stagnation: null,
    verification: null,
    verificationFailed: null,
    approval: null,
    question: null,
    error: null,
    todos: [],
    contextCompactions: [],
  };
}

// Kept as aliases for existing call sites; both lists now come from the
// shared run-status contract (`scripts/sync-run-status.py`).
export const TERMINAL_STATUSES = TERMINAL_RUN_STATUSES;
export const BUSY_STATUSES = BUSY_RUN_STATUSES;

export function isTerminal(status: string): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

/** Whether a Run is in flight.
 *
 * The composer, the transcript spinner and the run actions each used to
 * decide this with their own list, and they disagreed: the transcript counted
 * `idle` (which is not a RunStatus at all) and so could hang on "thinking…"
 * forever, while the composer ignored `waiting_approval` and let the user send
 * into a run that was blocked on an approval card. One list, one meaning.
 *
 * A user-paused Run is still active (it owns a row and can resume) but not
 * busy, which is why the contract keeps `active` and `busy` separate.
 */
export function isBusy(status: string): boolean {
  return (BUSY_STATUSES as readonly string[]).includes(status);
}

/** One element of a terminal argv to display text. Objects become JSON so a
 *  structured arg never renders as `[object Object]`; unserializable values
 *  fall back to `String()`. */
function argvToString(value: unknown): string {
  if (typeof value === "string") return value;
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  if (value === null || value === undefined) return "";
  try {
    const json = JSON.stringify(value);
    return json ?? String(value);
  } catch {
    return String(value);
  }
}
/** Narrow `unknown` event/argument payloads to a plain record. Exported so
 *  renderers share this guard instead of repeating ad-hoc `typeof` checks
 *  (see `ActivityPanel`, `BrowserPane`, `McpPane`). */
export function record(data: unknown): Record<string, unknown> {
  return typeof data === "object" && data !== null && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : {};
}

/** Narrow `unknown` to a string. Shared with renderers (see `record`). */
export function optString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Narrow `unknown` to a number. Shared with renderers (see `record`). */
export function optNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

/** Read a `usage` payload (live event, status fallback, or persisted row). */
export function parseRunUsage(value: unknown): RunUsage | null {
  const raw = record(value);
  const input = optNumber(raw.inputTokens);
  const output = optNumber(raw.outputTokens);
  if (input === undefined && output === undefined) return null;
  const cost = optNumber(raw.estimatedCostUsd);
  return {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    cache_read_tokens: optNumber(raw.cacheReadTokens) ?? 0,
    cache_write_tokens: optNumber(raw.cacheWriteTokens) ?? 0,
    context_tokens: optNumber(raw.contextTokens) ?? 0,
    context_window: optNumber(raw.contextWindow) ?? 0,
    estimated_cost_usd: cost ?? null,
  };
}

/** Fold one event into the timeline. Unknown kinds are ignored. */
export function applyRunEvent(
  timeline: RunTimeline,
  event: RunEventPayload,
): RunTimeline {
  if (event.run_id !== timeline.runId) return timeline;
  const next: RunTimeline = { ...timeline };
  const d = record(event.data);

  switch (event.kind) {
    case "text":
      next.text += typeof d.delta === "string" ? d.delta : "";
      break;
    case "reasoning":
      next.reasoning += typeof d.delta === "string" ? d.delta : "";
      break;
    case "status": {
      const status = optString(d.status);
      if (status) next.status = status;
      const err = optString(d.error);
      if (err) next.error = err;
      // The terminal status carries the same cumulative summary as the last
      // `usage` event, so a replay that only kept the tail still has it.
      const totals = parseRunUsage(d.totals);
      if (totals) next.usage = totals;
      break;
    }
    case "usage": {
      const usage = parseRunUsage(d);
      if (usage) next.usage = usage;
      break;
    }
    case "error": {
      // The engine only emits `error` on a terminal failure, so this is
      // authoritative even if some text had already streamed.
      const err = optString(d.error);
      if (err) next.error = err;
      next.status = "failed";
      break;
    }
    case "tool_started": {
      const id = optString(d.tool_call_id) ?? "";
      if (id && !next.tools.some((tool) => tool.id === id)) {
        next.tools = [
          ...next.tools,
          {
            id,
            name: optString(d.name) ?? "tool",
            arguments: d.arguments,
            status: "running",
            startedAt: event.created_at,
          },
        ];
      }
      break;
    }
    case "tool_result": {
      const id = optString(d.tool_call_id) ?? "";
      // Drop phantom results with an empty id, mirroring `tool_started`:
      // otherwise an id-less result renders as an anonymous "tool" row.
      if (!id) break;
      const error = optString(d.error);
      const patch = {
        result: d.result,
        error,
        status: (error ? "error" : "done") as ToolActivity["status"],
        finishedAt: event.created_at,
      };
      const idx = next.tools.findIndex((tool) => tool.id === id);
      if (idx >= 0) {
        next.tools = next.tools.map((tool, i) =>
          i === idx ? { ...tool, ...patch, error } : tool,
        );
      } else {
        next.tools = [
          ...next.tools,
          {
            id,
            name: optString(d.name) ?? "tool",
            arguments: d.arguments,
            startedAt: event.created_at,
            ...patch,
          },
        ];
      }
      break;
    }
    case "tool_denied": {
      const id = optString(d.tool_call_id) ?? "";
      if (!id) break;
      const idx = next.tools.findIndex((tool) => tool.id === id);
      if (idx >= 0) {
        next.tools = next.tools.map((tool, i) =>
          i === idx
            ? {
                ...tool,
                status: "error" as const,
                error: optString(d.reason) ?? "denied",
              }
            : tool,
        );
      }
      break;
    }
    case "tool_approval_requested": {
      const expiresAt = optString(d.expires_at);
      const risk = parseRisk(d.risk);
      next.approval = {
        approvalId: optString(d.approval_id) ?? null,
        toolCallId: optString(d.tool_call_id) ?? "",
        name: optString(d.name) ?? "tool",
        arguments: d.arguments,
        ...(expiresAt ? { expiresAt } : {}),
        ...(risk ? { risk } : {}),
      };
      break;
    }
    case "tool_approval_extended": {
      const expiresAt = optString(d.expires_at);
      const approvalId = optString(d.approval_id);
      if (
        next.approval &&
        expiresAt &&
        (!approvalId || next.approval.approvalId === approvalId)
      ) {
        next.approval = { ...next.approval, expiresAt };
      }
      break;
    }
    case "tool_approval_resolved":
      next.approval = null;
      break;
    case "question_requested": {
      const card = parseQuestionCard(d);
      if (card) next.question = card;
      break;
    }
    case "question_resolved":
      next.question = null;
      break;
    case "budget_extension_requested":
      next.budgetRequest = {
        reason: optString(d.reason) ?? "",
        stepLimit: optNumber(d.stepLimit),
        toolCallLimit: optNumber(d.toolCallLimit),
      };
      break;
    case "budget_extension_resolved":
      next.budgetRequest = null;
      break;
    case "checkpoint_saved": {
      const id = optString(d.checkpoint_id);
      if (id && !next.checkpoints.includes(id)) {
        next.checkpoints = [...next.checkpoints, id];
      }
      break;
    }
    case "stagnation_detected":
      next.stagnation = optString(d.hint) ?? "";
      break;
    // The engine sends two shapes: a note that a destructive call just happened,
    // and a request that the agent go back and read the effect before
    // concluding. The second is the one the user needs to see.
    case "destructive_tool_called":
      next.verification = {
        tool: optString(d.tool) ?? "tool",
        reason: optString(d.reason) ?? "",
        outstanding: [],
      };
      break;
    case "verification_required":
      next.verification = {
        tool: optString(d.tool) ?? "tool",
        reason: optString(d.reason) ?? "",
        outstanding: Array.isArray(d.outstanding)
          ? (d.outstanding as unknown[]).filter(
              (x): x is string => typeof x === "string",
            )
          : [],
      };
      break;
    case "verification_failed":
      next.verificationFailed =
        optString(d.reason) ?? "an unconfirmed change was left";
      break;
    // Two shapes share this kind: retrieval statistics (`memories` /
    // `knowledge`, no compaction fields) and the mid-Run summary. Only the
    // latter belongs in the compaction timeline.
    case "context_summary": {
      if (d.messages === undefined && d.activeChars === undefined) break;
      next.contextCompactions = [
        ...next.contextCompactions,
        {
          at: event.created_at,
          compressed: d.compressed === true,
          activeChars: optNumber(d.activeChars) ?? 0,
          archiveRows: optNumber(d.archiveRows) ?? 0,
          messages: optNumber(d.messages) ?? 0,
          sourceMessages: optNumber(d.sourceMessages) ?? 0,
          evictedToolResults: optNumber(d.evictedToolResults) ?? 0,
        },
      ];
      break;
    }
    case "replay_truncated":
      next.replayTruncated = true;
      next.replayOmitted = optNumber(d.omitted) ?? null;
      break;
    case "todo_list": {
      const items = Array.isArray(d.todos) ? d.todos : [];
      next.todos = items
        .map((raw) => {
          const todo = record(raw);
          const id = typeof todo.id === "number" ? todo.id : null;
          const content = optString(todo.content);
          const status = optString(todo.status);
          if (id === null || content === undefined || !status) return null;
          return { id, content, status: status as TodoItem["status"] };
        })
        .filter((t): t is TodoItem => t !== null);
      break;
    }
    default:
      break;
  }
  return next;
}

/** Reduce a whole batch of events (history replay or a throttled flush). */
export function reduceRunEvents(
  runId: string,
  events: RunEventPayload[],
): RunTimeline {
  return events.reduce(
    (timeline, event) => applyRunEvent(timeline, event),
    createTimeline(runId),
  );
}

/** True when the tool is a file write that can be previewed as a diff. */
export function isFileWrite(tool: ToolActivity): boolean {
  const args = record(tool.arguments);
  if (tool.name === "files") {
    return (
      args.action === "write" &&
      typeof args.path === "string" &&
      typeof args.content === "string"
    );
  }
  // `edit` is now the primary way a change happens, so it needs the same
  // preview the whole-file write already had.
  if (tool.name === "edit") {
    return (
      typeof args.path === "string" &&
      typeof args.old_string === "string" &&
      typeof args.new_string === "string"
    );
  }
  return false;
}

/**
 * A short, human label for a tool call.
 *
 * The raw JSON arguments in the activity list are unreadable for anything but a
 * whole-file write, and the agent's most frequent calls — a search, a glob, a
 * one-line edit — are exactly the ones that need naming.
 */
export function describeToolCall(tool: ToolActivity): string {
  const args = record(tool.arguments);
  const str = (key: string): string | undefined =>
    typeof args[key] === "string" ? (args[key] as string) : undefined;
  switch (tool.name) {
    case "files":
      return [str("action"), str("path")].filter(Boolean).join(" · ");
    case "edit":
      return [str("action") ?? "replace", str("path")]
        .filter(Boolean)
        .join(" · ");
    case "glob":
      return str("pattern") ?? "glob";
    case "grep":
      return [str("pattern"), str("path")].filter(Boolean).join(" in ");
    case "terminal":
      return [
        str("command"),
        ...(Array.isArray(args.args)
          ? (args.args as unknown[]).map(argvToString)
          : []),
      ]
        .filter(Boolean)
        .join(" ");
    case "web_search":
    case "web_fetch":
      return str("url") ?? str("query") ?? tool.name;
    case "skill":
      return str("name") ?? "list skills";
    case "agent":
      return (
        [str("agent"), str("task")?.slice(0, 60)].filter(Boolean).join(": ") ||
        "list agents"
      );
    case "todo":
      return "checklist";
    case "user_plan":
      return str("title") ?? "plan";
    default:
      return tool.name;
  }
}

/**
 * One row of the Trajectory timeline: a timestamped, human-readable view of
 * a single Run event. Mirrors the backend `TrajectoryPoint`
 * (`core/src/runs/events.rs`) so the timeline view can render live streams
 * and persisted history through the same shape.
 */
export interface TrajectoryPoint {
  sequence: number;
  kind: string;
  createdAt: string;
  label: string;
  detail: string;
}

const TRAJECTORY_DETAIL_CHARS = 160;

function truncateDetail(text: string): string {
  const clipped = [...text].slice(0, TRAJECTORY_DETAIL_CHARS).join("");
  return [...text].length > TRAJECTORY_DETAIL_CHARS ? `${clipped}…` : clipped;
}

/** Short `(label, detail)` pair summarising one event for the timeline. */
export function summarizeRunEvent(
  kind: string,
  data: unknown,
): { label: string; detail: string } {
  const d = record(data);
  const field = (key: string): string => optString(d[key]) ?? "";
  switch (kind) {
    case "text":
    case "reasoning":
      return { label: kind, detail: truncateDetail(field("delta")) };
    case "status":
      return { label: "status", detail: field("status") };
    case "usage":
      return { label: "usage", detail: "token usage" };
    case "error":
      return { label: "error", detail: truncateDetail(field("error")) };
    case "tool_started": {
      const name = field("name") || "tool";
      const args = d.arguments !== undefined ? JSON.stringify(d.arguments) : "";
      return {
        label: `tool_started:${name}`,
        detail: field("tool_call_id") || truncateDetail(args),
      };
    }
    case "tool_result": {
      const name = field("name") || "tool";
      const error = field("error");
      return {
        label: `tool_result:${name}`,
        detail: error ? `error: ${truncateDetail(error)}` : "ok",
      };
    }
    case "tool_denied":
      return { label: "tool_denied", detail: field("reason") };
    case "tool_approval_requested":
      return { label: "tool_approval_requested", detail: field("name") };
    case "tool_approval_extended":
      return {
        label: "tool_approval_extended",
        detail: field("expires_at"),
      };
    case "tool_approval_resolved":
      return { label: "tool_approval_resolved", detail: "" };
    case "budget_extension_requested":
      return {
        label: "budget_extension_requested",
        detail: truncateDetail(field("reason")),
      };
    case "budget_extension_resolved":
      return { label: "budget_extension_resolved", detail: "" };
    case "checkpoint_saved":
      return {
        label: "checkpoint_saved",
        detail: field("checkpoint_id"),
      };
    case "stagnation_detected":
      return {
        label: "stagnation_detected",
        detail: truncateDetail(field("hint")),
      };
    case "verification_required":
      return {
        label: "verification_required",
        detail: truncateDetail(field("reason")),
      };
    case "verification_failed":
      return {
        label: "verification_failed",
        detail: truncateDetail(field("reason")),
      };
    case "destructive_tool_called":
      return { label: "destructive_tool_called", detail: field("tool") };
    case "todo_list":
      return { label: "todo_list", detail: "" };
    case "context_summary": {
      const messages = optNumber(d.messages);
      return {
        label: "context_summary",
        detail: messages !== undefined ? `${messages} messages` : "",
      };
    }
    case "replay_truncated": {
      const omitted = optNumber(d.omitted);
      return {
        label: "replay_truncated",
        detail: omitted !== undefined ? `${omitted} events omitted` : "",
      };
    }
    default:
      return { label: kind, detail: "" };
  }
}

/** Fold events into trajectory order (by sequence). */
export function buildTrajectory(events: RunEventPayload[]): TrajectoryPoint[] {
  return [...events]
    .sort((a, b) => a.sequence - b.sequence)
    .map((event) => {
      const { label, detail } = summarizeRunEvent(event.kind, event.data);
      return {
        sequence: event.sequence,
        kind: event.kind,
        createdAt: event.created_at,
        label,
        detail,
      };
    });
}

/**
 * Short transcript labels for tool calls ("9 読み込み、Shell、Grep" rows).
 * The desktop engine names (`terminal`, `edit`, `files`, …) differ from the
 * web API names, so this maps them separately from the web side.
 */
export function shortToolLabel(tool: ToolActivity): string {
  const args = record(tool.arguments);
  switch (tool.name) {
    case "terminal":
      return "Shell";
    case "edit":
      return "編集";
    case "files":
      return args.action === "write" ? "書き込み" : "読み込み";
    case "grep":
    case "glob":
    case "symbols":
      return "Grep";
    case "search":
      return "検索";
    case "web_fetch":
      return "読み込み";
    case "browser":
      return "ブラウザ";
    case "todo":
      return "計画";
    default:
      return tool.name;
  }
}

/**
 * One-line, user-safe preview of a tool call's arguments: the command for a
 * terminal call, the path for file calls, the pattern/query otherwise.
 * Contents, diffs and results are never included.
 */
export function toolPreview(tool: ToolActivity): string | undefined {
  const args = record(tool.arguments);
  const str = (key: string): string | undefined =>
    typeof args[key] === "string" && (args[key] as string).length > 0
      ? (args[key] as string)
      : undefined;
  switch (tool.name) {
    case "terminal": {
      const parts = [
        str("command"),
        ...(Array.isArray(args.args)
          ? (args.args as unknown[]).map(argvToString)
          : []),
      ].filter(Boolean);
      const command = parts.join(" ").trim();
      return command ? command.slice(0, 500) : undefined;
    }
    case "files":
    case "edit": {
      const path = str("path");
      return path ? path.slice(0, 300) : undefined;
    }
    case "grep":
      return (
        [str("pattern"), str("path")].filter(Boolean).join(" in ") || undefined
      );
    case "glob":
    case "symbols":
      return str("pattern");
    case "search":
      return str("query") ?? str("url");
    case "web_fetch":
      return str("url");
    case "browser":
      return str("selector") ?? str("url");
    default:
      return undefined;
  }
}

export type ToolGroup = {
  tools: ToolActivity[];
  /** 1-based number of the first call, shown as "4 編集" の "4". */
  startIndex: number;
};

/** Group burst-adjacent calls into one row. Mirrors the web transcript. */
export function groupTools(tools: ToolActivity[]): ToolGroup[] {
  const BURST_MS = 10_000;
  const sorted = [...tools].sort((a, b) => {
    const ta = a.startedAt ? Date.parse(a.startedAt) : Number.NaN;
    const tb = b.startedAt ? Date.parse(b.startedAt) : Number.NaN;
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return ta - tb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const groups: ToolGroup[] = [];
  for (const [index, tool] of sorted.entries()) {
    const last = groups.at(-1);
    const prev = last?.tools.at(-1);
    if (last && prev) {
      // gap判定不能時 (どちらかの startedAt 欠損) は隣接バーストとみなし
      // 同一グループへ畳む。ソート順は維持される。
      if (!prev.startedAt || !tool.startedAt) {
        last.tools.push(tool);
        continue;
      }
      const gap = Date.parse(tool.startedAt) - Date.parse(prev.startedAt);
      if (Number.isFinite(gap) && gap >= 0 && gap <= BURST_MS) {
        last.tools.push(tool);
        continue;
      }
    }
    groups.push({ tools: [tool], startIndex: index + 1 });
  }
  return groups;
}
