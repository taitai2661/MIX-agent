/// Pure display helpers for the tray popover. Kept free of React and Tauri so
/// phase labels, time formatting and tool-argument summarising can be unit
/// tested directly.

import { t, tf } from "@/lib/i18n";
import type {
  AgentPhase,
  AgentRunProgress,
  AgentStatusSnapshot,
} from "@/lib/types";

export type StatusTone =
  | "neutral"
  | "brand"
  | "success"
  | "warning"
  | "danger"
  | "info";

export function phaseNeedsAttention(phase: AgentPhase): boolean {
  return (
    phase === "waiting_approval" ||
    phase === "waiting_question" ||
    phase === "budget_extension_pending"
  );
}

export function phaseTone(phase: AgentPhase): StatusTone {
  switch (phase) {
    case "waiting_approval":
    case "waiting_question":
    case "budget_extension_pending":
      return "warning";
    case "running_tool":
    case "generating":
    case "thinking":
    case "queued":
      return "brand";
    case "completed":
      return "success";
    case "failed":
      return "danger";
    case "cancelled":
    case "interrupted":
    default:
      return "neutral";
  }
}

export function phaseLabel(run: AgentRunProgress): string {
  switch (run.phase) {
    case "queued":
      return t("待機中");
    case "thinking":
      return t("考え中");
    case "generating":
      return t("応答を生成中");
    case "running_tool":
      return run.current_tool
        ? tf("{tool} を実行中", { tool: run.current_tool })
        : t("ツールを実行中");
    case "waiting_approval":
      return t("承認待ち");
    case "waiting_question":
      return t("質問があります");
    case "budget_extension_pending":
      return t("予算延長待ち");
    case "completed":
      return t("完了");
    case "failed":
      return t("失敗");
    case "cancelled":
      return t("停止しました");
    case "interrupted":
      return t("中断されました");
    default:
      return run.phase;
  }
}

export function modeLabel(mode: string): string {
  switch (mode) {
    case "agent":
      return t("エージェント");
    case "plan":
      return t("計画");
    case "thinking":
      return t("思考");
    case "chat":
      return t("チャット");
    default:
      return mode;
  }
}

export function runTitle(run: AgentRunProgress): string {
  const title = run.title.trim();
  return title || t("無題のスレッド");
}

export function totalTokens(run: AgentRunProgress): number {
  return (
    run.input_tokens +
    run.output_tokens +
    run.cache_read_tokens +
    run.cache_write_tokens
  );
}

export function todoProgress(run: AgentRunProgress): {
  done: number;
  total: number;
  percent: number;
  current: AgentRunProgress["todos"][number] | null;
} {
  const total = run.todos.length;
  const done = run.todos.filter((item) => item.status === "completed").length;
  const current =
    run.todos.find((item) => item.status === "in_progress") ??
    run.todos.find((item) => item.status !== "completed") ??
    null;
  const percent = total > 0 ? Math.round((done / total) * 100) : 0;
  return { done, total, percent, current };
}

function toMillis(iso: string | null): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : null;
}

/** `m:ss` / `h:mm:ss` elapsed clock, frozen at `finishedAt` once terminal. */
export function formatElapsedDuration(
  startedAt: string | null,
  nowMs: number,
  finishedAt: string | null = null,
): string {
  const start = toMillis(startedAt);
  if (start === null) return "0:00";
  const end = finishedAt ? (toMillis(finishedAt) ?? nowMs) : nowMs;
  const totalSeconds = Math.max(0, Math.floor((end - start) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const ss = String(seconds).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${ss}`;
  }
  return `${minutes}:${ss}`;
}

export interface RemainingTime {
  expired: boolean;
  seconds: number;
  /** `mm:ss` or `h:mm:ss`; empty when no deadline exists. */
  clock: string;
}

export function formatRemainingTime(
  expiresAt: string | null,
  nowMs: number,
): RemainingTime {
  const expires = toMillis(expiresAt);
  if (expires === null) {
    return { expired: false, seconds: 0, clock: "" };
  }
  const seconds = Math.floor((expires - nowMs) / 1000);
  if (seconds <= 0) {
    return { expired: true, seconds: 0, clock: "0:00" };
  }
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  const ss = String(secs).padStart(2, "0");
  const clock =
    hours > 0
      ? `${hours}:${String(minutes).padStart(2, "0")}:${ss}`
      : `${minutes}:${ss}`;
  return { expired: false, seconds, clock };
}

function clip(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(collapsed);
  if (chars.length <= max) return collapsed;
  return `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * One readable preview of a tool call's (already redacted) arguments.
 * Prefers the field a human recognises per tool instead of dumping raw JSON.
 */
export function describeToolArgs(
  _toolName: string,
  args: unknown,
  max = 240,
): string {
  if (args == null) return "";
  if (typeof args === "string") return clip(args, max);
  if (typeof args !== "object") return clip(String(args), max);
  const record = args as Record<string, unknown>;
  const pick = (...keys: string[]): string | null => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.trim() !== "") return value;
    }
    return null;
  };
  const preferred =
    pick("command", "cmd") ??
    pick("path", "file_path", "filePath") ??
    pick("query", "pattern") ??
    pick("url", "uri") ??
    pick("prompt") ??
    (Array.isArray(record.paths)
      ? (record.paths as unknown[])
          .filter((item): item is string => typeof item === "string")
          .join(", ")
      : null) ??
    (typeof record.action === "string" &&
    (typeof record.path === "string" || typeof record.target === "string")
      ? `${record.action} ${String(record.path ?? record.target)}`
      : null);
  if (preferred) return clip(preferred, max);
  try {
    return clip(JSON.stringify(args), max);
  } catch {
    return clip(String(args), max);
  }
}

/** Short one-line subtitle for the panel header. */
export function headerSummary(snapshot: AgentStatusSnapshot): string {
  if (snapshot.attention_count > 0) {
    return tf("{count} 件があなたの対応を待っています", {
      count: snapshot.attention_count,
    });
  }
  if (snapshot.running_count > 0) {
    return tf("{count} 件のエージェントが実行中です", {
      count: snapshot.running_count,
    });
  }
  if (snapshot.recent.length > 0) {
    return t("すべての実行が完了しました");
  }
  return t("実行中のエージェントはありません");
}

/** Summary line under a recently-finished run. */
export function finishedDetail(run: AgentRunProgress): string {
  if (run.phase === "failed") {
    return clip(run.last_error?.trim() || t("失敗しました"), 120);
  }
  if (run.summary && run.summary.trim() !== "") {
    return clip(run.summary, 120);
  }
  if (run.phase === "cancelled") return t("実行を停止しました");
  if (run.phase === "interrupted") return t("実行が中断されました");
  return t("完了しました");
}
