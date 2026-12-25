import { memo, useEffect, useRef, useState } from "react";
import {
  Activity,
  Bot,
  CircleDollarSign,
  Database,
  Gauge,
  ListChecks,
  MessageCircleQuestion,
  ShieldAlert,
  Square,
} from "lucide-react";
import { api } from "@/lib/api";
import {
  contextMeter,
  contextTone,
  subagentWork,
  totalTokens,
  type RunPhase,
} from "@/lib/agentMetrics";
import { errorMessage } from "@/lib/errors";
import { formatCost, formatTokens } from "@/lib/format";
import { t, tf } from "@/lib/i18n";
import { prefersReducedMotion } from "@/lib/motion";
import { useToasts } from "@/lib/toast";
import { isBusy, type TodoItem, type ToolActivity } from "@/lib/runEvents";
import { useRunEvents } from "@/lib/runStore";
import { useUi } from "@/lib/ui";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/cn";
import { TodoListItems, todoProgress } from "./TodoListItems";

const EMPTY_TOOLS: ToolActivity[] = [];
const EMPTY_TODOS: TodoItem[] = [];
const PHASES: { id: RunPhase; label: string }[] = [
  { id: "plan", label: "計画" },
  { id: "run", label: "実行" },
  { id: "verify", label: "検証" },
];

/** Three-step rail: where the live Run is in its plan → act → verify loop. */
function PhaseRail({ phase }: { phase: RunPhase }) {
  const current = PHASES.findIndex((item) => item.id === phase);
  return (
    <ol
      aria-label={t("実行フェーズ")}
      className="hidden shrink-0 items-center gap-1.5 sm:flex"
    >
      {PHASES.map((item, index) => {
        const active = index === current;
        const done = index < current;
        return (
          <li
            key={item.id}
            aria-current={active ? "step" : undefined}
            className="flex items-center gap-1.5"
          >
            {index > 0 && (
              <span
                aria-hidden="true"
                className={cn(
                  "h-px w-3",
                  index <= current ? "bg-fg/40" : "bg-line-strong",
                )}
              />
            )}
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                active
                  ? "bg-brand"
                  : done
                    ? "bg-fg/40"
                    : "bg-line-strong",
              )}
            />
            <span
              className={cn(
                "text-2xs",
                active
                  ? "font-medium text-fg"
                  : done
                    ? "text-muted"
                    : "text-faint",
              )}
            >
              {t(item.label)}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The live Run console above the composer.
 *
 * It answers "is it working, on what, and how far along?" without opening the
 * Activity panel: the current phase, the agent's plan progress, parallel
 * sub-agents, context/token spend and the stop/approval controls all stay in
 * one strip while the user reads history or types guidance. It subscribes to
 * derived slices rather than the whole timeline, so streaming tokens do not
 * re-render it.
 */
export const RunStatusBar = memo(function RunStatusBar({
  conversationId,
  startedAt = null,
}: {
  conversationId: string | null;
  /** Persisted Run start time (ISO). Passing it keeps the elapsed label
   *  correct after switching back to a live thread or relaunching the app;
   *  the locally observed time is only a fallback while the row is loading. */
  startedAt?: string | null;
}) {
  const runId = useRunEvents((s) =>
    conversationId ? (s.byConversation[conversationId]?.runId ?? null) : null,
  );
  const status = useRunEvents((s) =>
    conversationId
      ? (s.byConversation[conversationId]?.timeline.status ?? null)
      : null,
  );
  const approval = useRunEvents((s) =>
    conversationId
      ? (s.byConversation[conversationId]?.timeline.approval ?? null)
      : null,
  );
  const tools = useRunEvents((s) =>
    conversationId
      ? (s.byConversation[conversationId]?.timeline.tools ?? EMPTY_TOOLS)
      : EMPTY_TOOLS,
  );
  const todos = useRunEvents((s) =>
    conversationId
      ? (s.byConversation[conversationId]?.timeline.todos ?? EMPTY_TODOS)
      : EMPTY_TODOS,
  );
  const usage = useRunEvents((s) =>
    conversationId
      ? (s.byConversation[conversationId]?.timeline.usage ?? null)
      : null,
  );
  const verifying = useRunEvents((s) => {
    if (!conversationId) return false;
    const timeline = s.byConversation[conversationId]?.timeline;
    return !!timeline && !!(timeline.verification || timeline.verificationFailed);
  });
  const budgetRequest = useRunEvents((s) =>
    conversationId
      ? (s.byConversation[conversationId]?.timeline.budgetRequest ?? null)
      : null,
  );
  // A structured question blocks the run just like an approval. Without this
  // subscription the bar kept saying "実行中…" while the user was expected
  // to answer a card further up the transcript.
  const question = useRunEvents((s) =>
    conversationId
      ? (s.byConversation[conversationId]?.timeline.question ?? null)
      : null,
  );
  // Subscribe to booleans, not the text itself: the selector result only
  // changes on the empty → non-empty transition, so streaming tokens do not
  // re-render this bar 16×/s.
  const hasText = useRunEvents((s) =>
    conversationId
      ? (s.byConversation[conversationId]?.timeline.text.length ?? 0) > 0
      : false,
  );
  const hasReasoning = useRunEvents((s) =>
    conversationId
      ? (s.byConversation[conversationId]?.timeline.reasoning.length ?? 0) > 0
      : false,
  );

  const [tick, setTick] = useState(0);
  const [stopping, setStopping] = useState(false);
  const setApprovalsOpen = useUi((s) => s.setApprovalsOpen);
  const setRightPanel = useUi((s) => s.setRightPanel);
  const started = useRef<{ runId: string; at: number } | null>(null);

  useEffect(() => {
    if (!runId) {
      started.current = null;
      return;
    }
    if (started.current?.runId !== runId) {
      started.current = { runId, at: Date.now() };
      setTick(0);
    }
    const timer = window.setInterval(() => setTick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [runId]);

  if (!runId || !status || !isBusy(status)) return null;

  const activeTool = [...tools]
    .reverse()
    .find((tool) => tool.status === "running");
  const waitingApproval = !!approval || status === "waiting_approval";
  const waitingQuestion = !!question || status === "waiting_question";
  const budgetPending =
    !!budgetRequest || status === "budget_extension_pending";
  const blocked = waitingApproval || waitingQuestion || budgetPending;
  // Order matters: a blocked run must say what it is waiting for, even while
  // an earlier tool is still marked "running" in the timeline.
  const label = waitingApproval
    ? t("承認待ち")
    : waitingQuestion
      ? t("質問があります")
      : budgetPending
        ? t("予算延長待ち")
        : activeTool
          ? tf("{tool} を実行中…", { tool: activeTool.name })
          : status === "queued"
            ? t("待機中…")
            : hasText
              ? t("応答を生成中…")
              : hasReasoning
                ? t("考え中…")
                : t("実行中…");

  const phase: RunPhase = verifying
    ? "verify"
    : tools.length > 0 ||
        hasText ||
        todos.some((item) => item.status !== "pending")
      ? "run"
      : "plan";
  const delegated = subagentWork(tools);
  const runningDelegates = delegated.filter(
    (item) => item.status === "running",
  );
  const doneTodos = todoProgress(todos);
  const currentTodo =
    todos.find((item) => item.status === "in_progress") ??
    todos.find((item) => item.status === "pending");
  const tokens = totalTokens(usage);
  const meter = contextMeter(usage);
  const cost = usage?.estimated_cost_usd ?? null;

  const persistedStart = startedAt ? Date.parse(startedAt) : Number.NaN;
  const elapsedFrom =
    Number.isFinite(persistedStart) && persistedStart > 0
      ? persistedStart
      : started.current?.runId === runId
        ? started.current.at
        : Date.now();
  const elapsed = Math.max(0, Math.floor((Date.now() - elapsedFrom) / 1000));
  void tick; // re-render every second so the elapsed label advances

  return (
    <div
      className="mx-auto w-full max-w-content shrink-0 px-4 pt-2 sm:px-6"
      data-run-status={status}
    >
      <div
        className={cn(
          "min-w-0 overflow-hidden rounded-xl border text-xs shadow-xs backdrop-blur-md",
          blocked
            ? "border-warning/35 bg-warning-soft"
            : "border-line bg-surface/95",
        )}
      >
        <div className="flex min-w-0 items-center gap-2 px-3 py-2">
          {waitingApproval ? (
            <ShieldAlert
              size={13}
              className="shrink-0 text-warning"
              aria-hidden="true"
            />
          ) : waitingQuestion ? (
            <MessageCircleQuestion
              size={13}
              className="shrink-0 text-warning"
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
              blocked ? "text-warning" : "text-fg",
            )}
          >
            {label}
          </span>

          <span className="ms-auto shrink-0" />
          <PhaseRail phase={phase} />

          {(tokens > 0 || meter || cost != null) && (
            <div
              className={cn(
                "hidden shrink-0 items-center gap-2 font-mono text-2xs tabular-nums md:flex",
                blocked ? "text-warning" : "text-faint",
              )}
            >
              {tokens > 0 && (
                <span
                  className="inline-flex items-center gap-1"
                  title={t("トークン使用量")}
                >
                  <Database size={11} aria-hidden="true" />
                  {formatTokens(tokens)}
                </span>
              )}
              {meter && (
                <span
                  className="inline-flex items-center gap-1"
                  title={tf("コンテキスト {percent}%", {
                    percent: meter.percent,
                  })}
                >
                  <Gauge size={11} aria-hidden="true" />
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-8 overflow-hidden rounded-full bg-inset"
                  >
                    <span
                      className={cn(
                        "block h-full rounded-full",
                        contextTone(meter.percent) === "danger"
                          ? "bg-danger"
                          : contextTone(meter.percent) === "warning"
                            ? "bg-warning"
                            : "bg-brand",
                      )}
                      style={{ width: `${meter.percent}%` }}
                    />
                  </span>
                  {meter.percent}%
                </span>
              )}
              {cost != null && (
                <span
                  className="inline-flex items-center gap-1"
                  title={t("推定コスト")}
                >
                  <CircleDollarSign size={11} aria-hidden="true" />
                  {formatCost(cost)}
                </span>
              )}
            </div>
          )}

          <span
            aria-hidden="true"
            className={cn(
              "shrink-0 font-mono text-2xs tabular-nums",
              blocked ? "text-warning" : "text-muted",
            )}
            title={t("このRunの経過時間")}
          >
            {formatElapsed(elapsed)}
          </span>
          {waitingApproval && (
            <Button
              size="xs"
              variant="default"
              onClick={() => setApprovalsOpen(true)}
              className="shrink-0 rounded-full"
            >
              <ShieldAlert size={11} aria-hidden="true" />
              {t("承認一覧を開く")}
            </Button>
          )}
          {waitingQuestion && (
            <Button
              size="xs"
              variant="default"
              onClick={() => {
                // The card is mounted in the transcript; move the viewport to
                // it without stealing focus from the composer.
                const card = document.querySelector<HTMLElement>(
                  "[data-question-card]",
                );
                card?.scrollIntoView?.({
                  block: "center",
                  behavior: prefersReducedMotion() ? "auto" : "smooth",
                });
              }}
              className="shrink-0 rounded-full"
            >
              <MessageCircleQuestion size={11} aria-hidden="true" />
              {tf("{name} を開く", { name: t("質問があります") })}
            </Button>
          )}
          <Button
            size="icon-sm"
            variant="ghost"
            title={t("アクティビティを開く")}
            aria-label={t("アクティビティを開く")}
            onClick={() => setRightPanel("activity")}
            className="shrink-0"
          >
            <Activity size={13} aria-hidden="true" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            title={t("実行を停止")}
            aria-label={t("実行を停止")}
            disabled={stopping}
            onClick={async () => {
              setStopping(true);
              try {
                await api.cancelRun(runId);
              } catch (err) {
                useToasts.getState().push({ message: errorMessage(err) });
              } finally {
                setStopping(false);
              }
            }}
            className="shrink-0 text-muted hover:text-fg"
          >
            <Square size={10} aria-hidden="true" />
          </Button>
        </div>

        {todos.length > 0 && (
          <details className="group/todo border-t border-line">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-1.5 text-2xs text-muted transition-colors hover:bg-hover [&::-webkit-details-marker]:hidden">
              <ListChecks size={11} aria-hidden="true" className="shrink-0" />
              <span className="shrink-0 font-medium text-fg">
                {tf("計画 {done}/{total}", {
                  done: doneTodos,
                  total: todos.length,
                })}
              </span>
              <span
                aria-hidden="true"
                className="h-1 w-16 shrink-0 overflow-hidden rounded-full bg-inset"
              >
                <span
                  className={cn(
                    "block h-full rounded-full",
                    doneTodos === todos.length ? "bg-success" : "bg-brand",
                  )}
                  style={{ width: `${(doneTodos / todos.length) * 100}%` }}
                />
              </span>
              {currentTodo && (
                <span className="min-w-0 flex-1 truncate text-muted">
                  {currentTodo.content}
                </span>
              )}
            </summary>
            <div className="border-t border-line px-3 py-2">
              <TodoListItems items={todos} dense />
            </div>
          </details>
        )}

        {runningDelegates.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-line px-3 py-1.5 text-2xs text-muted">
            <Bot size={11} aria-hidden="true" className="shrink-0" />
            <span className="shrink-0">
              {tf("サブエージェント {count} 件が並行実行中", {
                count: runningDelegates.length,
              })}
            </span>
            {runningDelegates.slice(0, 3).map((item) => (
              <span
                key={item.id}
                className="inline-flex max-w-52 items-center gap-1 rounded-md border border-line bg-surface px-1.5 py-0.5 text-fg"
                title={item.task}
              >
                <Spinner size={10} />
                <span className="shrink-0 font-mono">
                  {item.agent || t("エージェント")}
                </span>
                {item.task && (
                  <span className="truncate text-muted">{item.task}</span>
                )}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
});

function formatElapsed(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}
