/// Live run block: the streaming answer plus its tool activity, approval and
/// budget cards. Extracted from `Transcript.tsx` so the transcript file owns
/// only persisted history.
///
/// Accessibility: terminal states (error) render with `role="status"` so
/// assistive tech announces the outcome without the transcript container
/// needing an aggressive live region.

import { memo, useEffect, useMemo, useState } from "react";
import {
  Brain,
  ChevronRight,
  ListChecks,
  MessageCircleQuestion,
  ShieldAlert,
} from "lucide-react";
import { ToolGroups } from "./ToolGroupRow";
import { Markdown } from "@/components/Markdown";
import { stripLeakedMarkup } from "@/lib/format";
import { t, tf } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/api";
import {
  isBusy,
  type RunTimeline,
  type TodoItem,
  type ToolActivity,
} from "@/lib/runEvents";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { CopyButton } from "@/components/CopyButton";
import { ErrorBadge } from "@/components/shared";
import { ApprovalCard } from "./ApprovalCard";
import { QuestionCard } from "./QuestionCard";
import { ContextCompactionNotice } from "./ContextCompaction";
import { TodoListItems, todoProgress } from "./TodoListItems";
import { TurnRail } from "./TurnRail";
import { useThrottledValue } from "@/lib/useThrottledValue";

export const Reasoning = memo(function Reasoning({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const [open, setOpen] = useState(streaming);
  useEffect(() => {
    if (streaming) setOpen(true);
  }, [streaming]);

  return (
    <details
      open={open}
      onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
      className="group/reason"
    >
      <summary className="flex w-fit max-w-full cursor-pointer list-none items-center gap-1.5 rounded-md py-0.5 text-xs text-muted transition-colors duration-(--duration-feedback) hover:text-fg [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={12}
          aria-hidden="true"
          className="shrink-0 text-faint transition-transform duration-(--duration-feedback) ease-(--ease) group-open/reason:rotate-90"
        />
        <Brain
          size={12}
          className={cn("shrink-0", streaming && "text-brand")}
          aria-hidden="true"
        />
        <span className="font-medium">{t("思考プロセス")}</span>
        {streaming ? (
          <span className="flex items-center gap-1 text-2xs text-brand">
            <Spinner size={10} />
            <span>{t("思考中…")}</span>
          </span>
        ) : (
          <span className="text-2xs text-faint">
            {text.length.toLocaleString()} {t("文字")}
          </span>
        )}
        {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions */}
        <span
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          className="ms-0.5 shrink-0 opacity-0 transition-opacity group-hover/reason:opacity-100 focus-within:opacity-100"
        >
          <CopyButton value={text} label={t("思考プロセスをコピー")} />
        </span>
      </summary>
      <div className="mt-1 ms-1.5 max-h-72 overflow-y-auto border-s border-line py-1 ps-3.5 text-xs leading-6 text-muted whitespace-pre-wrap select-text">
        {text}
      </div>
    </details>
  );
});

/** Compact, inline view of the tool calls the agent made in this run:
 *  numbered ledger rows with per-call command/path previews. */
const InlineTools = memo(function InlineTools({
  tools,
}: {
  tools: ToolActivity[];
}) {
  return <ToolGroups tools={tools} />;
});

/** Compact inline checklist of the agent's active plan. */
const InlineTodoList = memo(function InlineTodoList({
  todos,
}: {
  todos: TodoItem[];
}) {
  const done = todoProgress(todos);
  const current =
    todos.find((i) => i.status === "in_progress") ??
    todos.find((i) => i.status === "pending");

  return (
    <details className="group/todo overflow-hidden rounded-lg border border-line bg-surface text-xs shadow-xs">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 transition-colors duration-(--duration-feedback) hover:bg-hover [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={12}
          aria-hidden="true"
          className="shrink-0 text-faint transition-transform duration-(--duration-feedback) ease-(--ease) group-open/todo:rotate-90"
        />
        <ListChecks
          size={13}
          className="shrink-0 text-muted"
          aria-hidden="true"
        />
        <span className="shrink-0 font-medium text-fg">{t("計画")}</span>
        <span
          className={cn(
            "shrink-0 font-mono text-2xs tabular-nums",
            done === todos.length ? "text-success" : "text-faint",
          )}
        >
          {done}/{todos.length}
        </span>
        {current && (
          <span className="min-w-0 flex-1 truncate text-2xs text-muted">
            {current.content}
          </span>
        )}
      </summary>
      <div className="border-t border-line p-2.5">
        <TodoListItems items={todos} dense />
      </div>
    </details>
  );
});

export const LiveBlock = memo(function LiveBlock({
  live,
}: {
  live: RunTimeline;
}) {
  // Waiting on an approval is still "in flight": the spinner has to stay, and
  // the transcript must not be retired while a card is waiting for an answer.
  const busy = isBusy(live.status);
  // Re-parsing accumulated Markdown 16×/s gets more expensive as the answer
  // grows; 120 ms still reads as "live" while halving the parse work.
  const renderedText = useThrottledValue(live.text, 120);
  const activeTool = useMemo(
    () =>
      [...live.tools].reverse().find((tool) => tool.status === "running") ??
      null,
    [live.tools],
  );
  const waitingApproval = !!live.approval || live.status === "waiting_approval";
  const waitingQuestion = !!live.question || live.status === "waiting_question";
  const budgetPending =
    !!live.budgetRequest || live.status === "budget_extension_pending";
  const blocked = waitingApproval || waitingQuestion || budgetPending;
  const label = waitingApproval
    ? t("承認待ち")
    : waitingQuestion
      ? t("質問があります")
      : budgetPending
        ? t("予算延長待ち")
        : activeTool
          ? tf("{tool} を実行中…", { tool: activeTool.name })
          : live.status === "queued"
            ? t("待機中…")
            : renderedText
              ? t("応答を生成中…")
              : live.reasoning
                ? t("考え中…")
                : t("実行中…");

  return (
    <div
      className="relative flex gap-2.5 sm:gap-3 animate-rise"
      data-live-block
    >
      <TurnRail live={busy} blocked={blocked} />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        {busy && (
          <div className="flex min-h-5 min-w-0 items-center gap-2 text-xs">
            {waitingApproval ? (
              <ShieldAlert
                size={13}
                className="shrink-0 text-warning"
                aria-hidden="true"
              />
            ) : waitingQuestion ? (
              <MessageCircleQuestion
                size={13}
                className="shrink-0 text-muted"
                aria-hidden="true"
              />
            ) : (
              <Spinner size={12} />
            )}
            <span
              role="status"
              aria-live="polite"
              className={cn(
                "min-w-0 truncate font-medium",
                blocked ? "text-warning" : "text-muted",
              )}
            >
              {label}
            </span>
          </div>
        )}
        {live.error && (
          <Alert tone="danger" role="status">
            <strong className="block font-medium">
              {t("実行に失敗しました")}
            </strong>
            <span className="whitespace-pre-wrap break-words">
              {live.error}
            </span>
          </Alert>
        )}
        {live.stagnation && (
          <Alert tone="warning" role="status">
            <strong className="block font-medium">
              {t("停滞を検出しました")}
            </strong>
            <span>{live.stagnation}</span>
          </Alert>
        )}
        {live.verification && (
          <Alert tone="danger" role="status">
            <strong className="block font-medium">{t("検証が必要です")}</strong>
            <span>
              {tf(
                "破壊的ツール {tool} が実行されました。確認の読み取りが期待されます。",
                { tool: live.verification.tool },
              )}
            </span>
          </Alert>
        )}
        {live.budgetRequest && <BudgetBanner live={live} />}
        {live.approval && <ApprovalCard live={live} />}
        {live.question && <QuestionCard live={live} />}
        {live.reasoning && (
          <Reasoning text={live.reasoning} streaming={busy && !live.text} />
        )}
        {live.todos && live.todos.length > 0 && (
          <InlineTodoList todos={live.todos} />
        )}
        {live.contextCompactions.length > 0 && (
          <ContextCompactionNotice items={live.contextCompactions} />
        )}
        {live.tools.length > 0 && <InlineTools tools={live.tools} />}
        {renderedText ? (
          <div className="min-w-0 text-fg">
            <Markdown>{stripLeakedMarkup(renderedText)}</Markdown>
          </div>
        ) : (
          busy &&
          !blocked && (
            <div className="flex items-center gap-1.5 py-0.5 text-xs text-faint">
              <Spinner size={12} />
              {t("思考中…")}
            </div>
          )
        )}
        {live.verificationFailed && (
          <Alert tone="warning" hideIcon role="status">
            <span className="inline-flex items-start gap-2">
              <ShieldAlert
                size={13}
                className="mt-0.5 shrink-0"
                aria-hidden="true"
              />
              <span>{live.verificationFailed}</span>
            </span>
          </Alert>
        )}
      </div>
    </div>
  );
});

function BudgetBanner({ live }: { live: RunTimeline }) {
  const request = live.budgetRequest;
  if (!request) return null;
  return (
    <Alert tone="warning" className="flex-col items-start" role="status">
      <strong className="block font-medium">{t("予算を使い切りました")}</strong>
      <span>
        {tf("ステップ上限 {steps} / ツール上限 {calls} に到達しました。", {
          steps: request.stepLimit ?? "?",
          calls: request.toolCallLimit ?? "?",
        })}{" "}
        {request.reason}
      </span>
      <div className="mt-2 flex items-center gap-2">
        <BudgetButtons runId={live.runId} request={request} />
      </div>
    </Alert>
  );
}

const BudgetButtons = memo(function BudgetButtons({
  runId,
  request,
}: {
  runId: string;
  request: { stepLimit?: number; toolCallLimit?: number };
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decide = async (grant: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await api.budgetExtension({
        id: runId,
        grant,
        step_limit: grant ? (request.stepLimit ?? null) : null,
        tool_call_limit: grant ? (request.toolCallLimit ?? null) : null,
        wall_clock_minutes: grant ? 30 : null,
      });
    } catch (err) {
      // A rejected answer used to vanish: the buttons simply re-enabled and the
      // run stayed blocked with no explanation.
      setError(errorMessage(err) || t("エラー"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button
        variant="primary"
        size="sm"
        disabled={busy}
        onClick={() => void decide(true)}
      >
        {t("延長する")}
      </Button>
      <Button size="sm" disabled={busy} onClick={() => void decide(false)}>
        {t("ここで終了する")}
      </Button>
      {error && (
        <span role="status">
          <ErrorBadge error={error} />
        </span>
      )}
    </>
  );
});
