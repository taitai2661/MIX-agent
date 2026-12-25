/// Tray popover panel: the rich "what are my agents doing?" surface.
///
/// Rendered in its own frameless WebView (`index.html?window=tray-panel`). It
/// reads one snapshot from Rust (`agent_status_snapshot`), listens for
/// `agent_status://changed`, and sends every action back through the same
/// commands as the main window (so approval / question rules cannot drift).

import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleSlash,
  Clock3,
  ExternalLink,
  Hourglass,
  ListTodo,
  Loader2,
  MessageCircleQuestion,
  ShieldAlert,
  Square,
  Wrench,
  XCircle,
} from "lucide-react";
import { api, listenAgentStatus } from "@/lib/api";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/errors";
import {
  formatCost,
  formatTokens,
  relativeTime,
  shortModelId,
} from "@/lib/format";
import { t, tf, useLanguage } from "@/lib/i18n";
import { isImeConfirm } from "@/lib/ime";
import type {
  AgentApprovalPrompt,
  AgentQuestionPrompt,
  AgentRunProgress,
  AgentStatusSnapshot,
} from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  describeToolArgs,
  finishedDetail,
  formatElapsedDuration,
  formatRemainingTime,
  headerSummary,
  modeLabel,
  phaseLabel,
  phaseNeedsAttention,
  phaseTone,
  runTitle,
  todoProgress,
  totalTokens,
  type StatusTone,
} from "./agentStatus";

const TONE_TEXT: Record<StatusTone, string> = {
  neutral: "text-muted",
  brand: "text-brand-text",
  success: "text-success-on-soft",
  warning: "text-warning-on-soft",
  danger: "text-danger-on-soft",
  info: "text-info-on-soft",
};

const TONE_CHIP: Record<StatusTone, string> = {
  neutral: "bg-inset text-muted",
  brand: "bg-brand-soft text-brand-on-soft",
  success: "bg-success-soft text-success-on-soft",
  warning: "bg-warning-soft text-warning-on-soft",
  danger: "bg-danger-soft text-danger-on-soft",
  info: "bg-info-soft text-info-on-soft",
};

const TONE_DOT: Record<StatusTone, string> = {
  neutral: "bg-faint",
  brand: "bg-brand",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
  info: "bg-info",
};

const TONE_BAR: Record<StatusTone, string> = {
  neutral: "bg-faint",
  brand: "bg-brand",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
  info: "bg-info",
};

function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function PhaseIcon({
  run,
  size = 14,
}: {
  run: AgentRunProgress;
  size?: number;
}) {
  switch (run.phase) {
    case "waiting_approval":
      return <ShieldAlert size={size} aria-hidden="true" />;
    case "waiting_question":
      return <MessageCircleQuestion size={size} aria-hidden="true" />;
    case "budget_extension_pending":
      return <Hourglass size={size} aria-hidden="true" />;
    case "running_tool":
      return <Wrench size={size} aria-hidden="true" />;
    case "thinking":
      return (
        <Loader2
          size={size}
          className="motion-safe:animate-spin"
          aria-hidden="true"
        />
      );
    case "queued":
      return <Clock3 size={size} aria-hidden="true" />;
    case "completed":
      return <CheckCircle2 size={size} aria-hidden="true" />;
    case "failed":
      return <XCircle size={size} aria-hidden="true" />;
    case "cancelled":
    case "interrupted":
      return <CircleSlash size={size} aria-hidden="true" />;
    case "generating":
    default:
      return <Activity size={size} aria-hidden="true" />;
  }
}

function ApprovalBlock({
  run,
  prompt,
  now,
}: {
  run: AgentRunProgress;
  prompt: AgentApprovalPrompt;
  now: number;
}) {
  const [busy, setBusy] = useState<"allow" | "allow_always" | "deny" | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [ack, setAck] = useState(false);
  const dangerous = prompt.risk?.level === "dangerous";
  const remaining = formatRemainingTime(prompt.expires_at, now);
  const argsText = describeToolArgs(prompt.tool_name, prompt.arguments);
  const reasons = prompt.risk?.reasons ?? [];

  const decide = async (
    grant: boolean,
    remember = false,
    rememberSession = false,
  ) => {
    if (busy || remaining.expired) return;
    if (dangerous && grant && !ack) return;
    setBusy(remember ? "allow_always" : grant ? "allow" : "deny");
    setError(null);
    try {
      await api.decideApproval({
        id: prompt.approval_id,
        grant,
        remember,
        rememberSession,
        ...(dangerous && grant ? { acknowledgeRisk: true } : {}),
      });
    } catch (err) {
      setError(errorMessage(err) || t("エラー"));
      setBusy(null);
    }
  };

  const openFull = () => {
    void api
      .agentStatusOpenRun(run.run_id)
      .catch((err) => setError(errorMessage(err) || t("エラー")));
  };

  return (
    <div className="mt-2 rounded-lg border border-warning/35 bg-warning-soft p-2 text-xs">
      <div className="flex items-center gap-1.5 font-medium text-warning-on-soft">
        <ShieldAlert size={14} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">{t("承認が必要です")}</span>
        {prompt.expires_at && (
          <span
            className={cn(
              "shrink-0 font-mono text-2xs tabular-nums",
              remaining.expired ? "font-semibold" : "opacity-80",
            )}
          >
            {remaining.expired
              ? t("期限切れ")
              : tf("残り {time}", { time: remaining.clock })}
          </span>
        )}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        <code className="rounded-sm bg-surface/80 px-1.5 py-0.5 font-mono text-2xs text-fg">
          {prompt.tool_name}
        </code>
        {dangerous && (
          <Badge tone="danger" size="sm">
            <AlertTriangle size={10} aria-hidden="true" />
            {t("危険なコマンドです")}
          </Badge>
        )}
      </div>
      {argsText && (
        <pre className="mt-1 max-h-16 overflow-y-auto rounded-md border border-line bg-surface/85 px-1.5 py-1 font-mono text-2xs leading-relaxed break-all whitespace-pre-wrap text-fg">
          {argsText}
        </pre>
      )}
      {dangerous && reasons.length > 0 && (
        <p className="mt-1 text-2xs leading-snug text-warning-on-soft">
          {reasons
            .slice(0, 2)
            .map((reason) => reason.detail)
            .join(" · ")}
        </p>
      )}
      {dangerous && (
        <label className="mt-1.5 flex cursor-pointer items-start gap-1.5 text-2xs text-fg">
          <input
            type="checkbox"
            className="mt-0.5 accent-warning"
            checked={ack}
            disabled={busy !== null || remaining.expired}
            onChange={(event) => setAck(event.target.checked)}
          />
          <span>{t("危険性を理解しました")}</span>
        </label>
      )}
      {remaining.expired && (
        <p className="mt-1 text-2xs font-medium text-danger-on-soft">
          {t("期限が切れたため、この操作は拒否されました。")}
        </p>
      )}
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={openFull}
          className="inline-flex items-center gap-1 rounded-sm text-2xs text-muted transition-colors hover:text-fg"
        >
          <ExternalLink size={10} aria-hidden="true" />
          {t("開いて確認")}
        </button>
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="ghost"
            disabled={busy !== null || remaining.expired}
            onClick={() => void decide(false)}
          >
            {t("許可しない")}
          </Button>
          {!dangerous && (
            <Button
              size="xs"
              variant="default"
              disabled={busy !== null || remaining.expired}
              title={t("このプロジェクトでこのツールを常に許可します")}
              onClick={() => void decide(true, true)}
            >
              {t("常に許可")}
            </Button>
          )}
          <Button
            size="xs"
            variant="primary"
            disabled={busy !== null || remaining.expired || (dangerous && !ack)}
            onClick={() => void decide(true)}
          >
            {t("今回のみ許可")}
          </Button>
        </div>
      </div>
      {error && (
        <p role="alert" className="mt-1.5 text-2xs text-danger-on-soft">
          {error}
        </p>
      )}
    </div>
  );
}

function QuestionBlock({
  run,
  prompt,
}: {
  run: AgentRunProgress;
  prompt: AgentQuestionPrompt;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const multi = prompt.multi_select;

  const toggle = (label: string) => {
    setSelected((prev) =>
      multi
        ? prev.includes(label)
          ? prev.filter((item) => item !== label)
          : [...prev, label]
        : [label],
    );
  };

  const canSubmit = !busy && (selected.length > 0 || note.trim() !== "");
  const answer = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const accepted = await api.answerQuestion({
        runId: run.run_id,
        questionId: prompt.question_id,
        selected,
        freeText: note.trim() === "" ? null : note.trim(),
      });
      if (!accepted) {
        setError(
          t(
            "実行が終了したため回答は届きませんでした。もう一度送信してください。",
          ),
        );
      }
    } catch (err) {
      setError(errorMessage(err) || t("エラー"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2 rounded-lg border border-info/30 bg-info-soft p-2 text-xs">
      <div className="flex items-center gap-1.5 font-medium text-info-on-soft">
        <MessageCircleQuestion
          size={14}
          className="shrink-0"
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1">{t("質問があります")}</span>
        {multi && (
          <Badge size="sm" tone="brand">
            {t("複数選択可")}
          </Badge>
        )}
      </div>
      <p className="mt-1 leading-snug font-medium text-fg">{prompt.question}</p>
      {prompt.options.length > 0 && (
        <div className="mt-1.5 flex flex-col gap-1">
          {prompt.options.map((option) => {
            const checked = selected.includes(option.label);
            const recommended = prompt.recommended === option.label;
            return (
              <label
                key={option.label}
                className={cn(
                  "flex cursor-pointer items-start gap-2 rounded-md border bg-surface px-2 py-1 transition-colors",
                  checked
                    ? "border-brand/60 bg-brand-soft/50"
                    : "border-line hover:bg-hover",
                )}
              >
                <input
                  type={multi ? "checkbox" : "radio"}
                  name={`tray-question-${prompt.question_id}`}
                  className="mt-0.5 shrink-0 accent-brand"
                  checked={checked}
                  disabled={busy}
                  onChange={() => toggle(option.label)}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5 font-medium text-fg">
                    {option.label}
                    {recommended && (
                      <Badge size="sm" tone="success">
                        {t("おすすめ")}
                      </Badge>
                    )}
                  </span>
                  {option.description !== "" && (
                    <span className="block text-2xs leading-snug text-muted">
                      {option.description}
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </div>
      )}
      <label className="mt-1.5 block">
        <span className="sr-only">{t("補足（任意）")}</span>
        <input
          type="text"
          value={note}
          disabled={busy}
          onChange={(event) => setNote(event.target.value)}
          onKeyDown={(event) => {
            if (isImeConfirm(event)) return;
            if (event.key === "Enter" && canSubmit) void answer();
          }}
          placeholder={t("選択肢にない希望があれば書いてください")}
          className="h-7 w-full rounded-md border border-line bg-surface px-2 text-xs text-fg transition-colors placeholder:text-faint hover:border-line-strong focus:border-brand focus:ring-2 focus:ring-focus-solid focus:outline-none disabled:opacity-45"
        />
      </label>
      <div className="mt-1.5 flex items-center justify-end gap-2">
        {error && (
          <p
            role="alert"
            className="me-auto min-w-0 text-2xs text-danger-on-soft"
          >
            {error}
          </p>
        )}
        <Button
          size="xs"
          variant="primary"
          disabled={!canSubmit}
          onClick={() => void answer()}
        >
          {t("回答する")}
        </Button>
      </div>
    </div>
  );
}

function BudgetBlock({ run }: { run: AgentRunProgress }) {
  const [error, setError] = useState<string | null>(null);
  const openFull = () => {
    void api
      .agentStatusOpenRun(run.run_id)
      .catch((err) => setError(errorMessage(err) || t("エラー")));
  };
  return (
    <div className="mt-2 rounded-lg border border-warning/35 bg-warning-soft p-2 text-xs">
      <div className="flex items-center gap-1.5 font-medium text-warning-on-soft">
        <Hourglass size={14} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">{t("予算延長待ち")}</span>
      </div>
      {run.budget_reason && (
        <p className="mt-1 leading-snug text-fg">{run.budget_reason}</p>
      )}
      <p className="mt-1 text-2xs text-muted">
        {t("延長するかどうかは詳細画面で判断できます。")}
      </p>
      <div className="mt-1.5 flex items-center justify-end">
        <Button size="xs" variant="primary" onClick={openFull}>
          <ExternalLink size={12} aria-hidden="true" />
          {t("開いて判断")}
        </Button>
      </div>
      {error && (
        <p role="alert" className="mt-1.5 text-2xs text-danger-on-soft">
          {error}
        </p>
      )}
    </div>
  );
}

function RunCard({ run, now }: { run: AgentRunProgress; now: number }) {
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tone = phaseTone(run.phase);
  const attention = phaseNeedsAttention(run.phase);
  const title = runTitle(run);
  const elapsed = formatElapsedDuration(
    run.started_at ?? run.updated_at,
    now,
    run.finished_at,
  );
  const progress = todoProgress(run);
  const tokens = totalTokens(run);
  const model = shortModelId(run.model_id);

  const openRun = () => {
    void api
      .agentStatusOpenRun(run.run_id)
      .catch((err) => setError(errorMessage(err) || t("エラー")));
  };

  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    setError(null);
    try {
      await api.cancelRun(run.run_id);
    } catch (err) {
      setError(errorMessage(err) || t("エラー"));
      setStopping(false);
    }
  };

  return (
    <article
      aria-label={title}
      className={cn(
        "rounded-xl border bg-elevated p-2.5 shadow-xs transition-colors",
        attention ? "border-warning/40" : "border-line",
      )}
    >
      <div className="flex items-start gap-2">
        <span
          className={cn(
            "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm",
            TONE_CHIP[tone],
          )}
        >
          <PhaseIcon run={run} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <h3
              className="min-w-0 flex-1 truncate text-sm leading-5 font-medium text-fg"
              title={title}
            >
              {title}
            </h3>
            <span
              className="shrink-0 font-mono text-2xs tabular-nums text-faint"
              title={t("経過時間")}
            >
              {elapsed}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 font-medium",
                TONE_TEXT[tone],
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  TONE_DOT[tone],
                  !attention &&
                    run.phase !== "queued" &&
                    "motion-safe:animate-pulse",
                )}
              />
              {phaseLabel(run)}
            </span>
            {run.mode && (
              <>
                <span className="text-faint" aria-hidden="true">
                  ·
                </span>
                <span className="text-muted">{modeLabel(run.mode)}</span>
              </>
            )}
            {run.step_count > 0 && (
              <>
                <span className="text-faint" aria-hidden="true">
                  ·
                </span>
                <span className="text-muted">
                  {tf("ステップ {step}", { step: run.step_count })}
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      {progress.total > 0 && (
        <div className="mt-2 rounded-lg border border-line bg-inset px-2 py-1.5">
          <div className="flex items-center justify-between gap-2 text-2xs">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-fg">
              <ListTodo size={12} className="shrink-0" aria-hidden="true" />
              {tf("Todo {done}/{total}", {
                done: progress.done,
                total: progress.total,
              })}
            </span>
            <span className="shrink-0 font-mono tabular-nums text-faint">
              {progress.percent}%
            </span>
          </div>
          <div
            className="mt-1 h-1 overflow-hidden rounded-full bg-line"
            role="progressbar"
            aria-label={t("Todo の進捗")}
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.done}
          >
            <div
              className={cn(
                "h-full rounded-full transition-[width] duration-300 ease-(--ease)",
                TONE_BAR[tone],
              )}
              style={{ width: `${progress.percent}%` }}
            />
          </div>
          {progress.current && (
            <p className="mt-1 flex items-start gap-1.5 text-2xs leading-snug text-muted">
              <span
                aria-hidden="true"
                className={cn(
                  "mt-1 size-1.5 shrink-0 rounded-full",
                  TONE_DOT[tone],
                )}
              />
              <span className="min-w-0 flex-1 truncate text-fg">
                {progress.current.content}
              </span>
            </p>
          )}
        </div>
      )}

      {run.phase === "waiting_approval" && run.pending_approval && (
        <ApprovalBlock
          key={`${run.pending_approval.approval_id}:${JSON.stringify(run.pending_approval.arguments)}`}
          run={run}
          prompt={run.pending_approval}
          now={now}
        />
      )}
      {run.phase === "waiting_question" && run.pending_question && (
        <QuestionBlock
          key={run.pending_question.question_id}
          run={run}
          prompt={run.pending_question}
        />
      )}
      {run.phase === "budget_extension_pending" && <BudgetBlock run={run} />}

      <div className="mt-2 flex items-center gap-1.5">
        <span
          className="min-w-0 flex-1 truncate font-mono text-2xs text-faint"
          title={model || undefined}
        >
          {model}
          {tokens > 0 && (
            <>
              {model ? " · " : ""}
              {formatTokens(tokens)} tok
            </>
          )}
          {run.estimated_cost_usd != null && (
            <> · {formatCost(run.estimated_cost_usd)}</>
          )}
        </span>
        <Button
          size="xs"
          variant="ghost"
          onClick={openRun}
          title={t("スレッドを開く")}
        >
          <ExternalLink size={12} aria-hidden="true" />
          {t("開く")}
        </Button>
        <Button
          size="xs"
          variant="ghost-danger"
          disabled={stopping}
          onClick={() => void stop()}
          title={t("実行を停止")}
        >
          <Square size={10} aria-hidden="true" />
          {stopping ? t("停止中…") : t("停止")}
        </Button>
      </div>
      {error && (
        <p role="alert" className="mt-1.5 text-2xs text-danger-on-soft">
          {error}
        </p>
      )}
    </article>
  );
}

function RecentRow({ run, now }: { run: AgentRunProgress; now: number }) {
  const [error, setError] = useState<string | null>(null);
  const tone = phaseTone(run.phase);
  const title = runTitle(run);
  const finished = run.finished_at ?? run.updated_at;
  const finishedLabel = relativeTime(finished, new Date(now));
  const open = () => {
    void api
      .agentStatusOpenRun(run.run_id)
      .catch((err) => setError(errorMessage(err) || t("エラー")));
  };
  return (
    <div>
      <button
        type="button"
        onClick={open}
        className="group flex w-full items-start gap-2 rounded-xl border border-line bg-elevated/70 px-2.5 py-1.5 text-start transition-colors hover:bg-hover"
      >
        <span
          className={cn(
            "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm",
            TONE_CHIP[tone],
          )}
        >
          <PhaseIcon run={run} size={12} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg">
              {title}
            </span>
            <span className="shrink-0 font-mono text-2xs text-faint">
              {finishedLabel}
            </span>
          </span>
          <span className="mt-0.5 flex items-baseline gap-1.5 text-2xs">
            <span className={cn("shrink-0 font-medium", TONE_TEXT[tone])}>
              {phaseLabel(run)}
            </span>
            <span className="min-w-0 flex-1 truncate text-muted">
              {finishedDetail(run)}
            </span>
          </span>
        </span>
        <ChevronRight
          size={13}
          className="mt-1 shrink-0 text-faint transition-opacity group-hover:opacity-100 sm:opacity-0"
          aria-hidden="true"
        />
      </button>
      {error && (
        <p role="alert" className="mt-1 px-1 text-2xs text-danger-on-soft">
          {error}
        </p>
      )}
    </div>
  );
}

function EmptyState({ onOpenApp }: { onOpenApp: () => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 py-8 text-center">
      <div className="mb-3 flex size-12 items-center justify-center rounded-xl border border-line bg-inset text-muted">
        <Bot size={14} aria-hidden="true" />
      </div>
      <h2 className="text-sm font-medium text-fg">
        {t("エージェントは待機中です")}
      </h2>
      <p className="mt-1 max-w-60 text-xs leading-relaxed text-muted">
        {t(
          "スレッドでエージェントを実行すると、ここに進捗・承認待ち・質問が表示されます。",
        )}
      </p>
      <Button size="sm" variant="primary" className="mt-3" onClick={onOpenApp}>
        <ArrowUpRight size={13} aria-hidden="true" />
        {t("MIX-agent を開く")}
      </Button>
    </div>
  );
}

export function TrayPanel() {
  useLanguage();
  const [snapshot, setSnapshot] = useState<AgentStatusSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const now = useNow(1000);

  const load = useCallback(() => {
    let cancelled = false;
    api
      .agentStatusSnapshot()
      .then((next) => {
        if (cancelled) return;
        setSnapshot(next);
        setLoadError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(errorMessage(err) || t("エラー"));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const cancelLoad = load();
    let active = true;
    let unlisten: (() => void) | null = null;
    void listenAgentStatus((next) => {
      if (!active) return;
      setSnapshot(next);
      setLoadError(null);
    })
      .then((un) => {
        if (active) unlisten = un;
        else un();
      })
      .catch(() => undefined);
    const onFocus = () => {
      load();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        void api.agentStatusHidePanel().catch(() => undefined);
      }
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("keydown", onKey);
    return () => {
      active = false;
      cancelLoad();
      unlisten?.();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("keydown", onKey);
    };
  }, [load]);

  const openApp = () => {
    void api
      .agentStatusOpenRun()
      .catch((err) => setLoadError(errorMessage(err) || t("エラー")));
  };

  const attention = snapshot?.attention_count ?? 0;
  const running = snapshot?.running_count ?? 0;
  const runs = snapshot?.runs ?? [];
  const recent = snapshot?.recent ?? [];

  return (
    <div className="h-full w-full p-1.5">
      <div
        className="animate-fade flex h-full w-full flex-col overflow-hidden rounded-xl border border-line-strong bg-surface text-fg shadow-pop"
        data-tray-panel
      >
        <header className="flex items-center gap-2 border-b border-line px-3 py-2">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-fg text-bg">
            <Bot size={14} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h1 className="text-sm leading-5 font-semibold text-fg">
                {t("エージェント")}
              </h1>
              {snapshot ? (
                attention > 0 ? (
                  <Badge tone="warning" size="sm">
                    {tf("要対応 {count}", { count: attention })}
                  </Badge>
                ) : running > 0 ? (
                  <Badge tone="brand" size="sm">
                    {tf("実行中 {count}", { count: running })}
                  </Badge>
                ) : (
                  <Badge tone="neutral" size="sm">
                    {t("待機中")}
                  </Badge>
                )
              ) : null}
            </div>
            <p className="truncate text-2xs text-faint">
              {snapshot ? headerSummary(snapshot) : t("読み込み中…")}
            </p>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={openApp}
            title={t("MIX-agent を開く")}
            aria-label={t("MIX-agent を開く")}
          >
            <ArrowUpRight size={14} aria-hidden="true" />
          </Button>
        </header>

        {snapshot === null && !loadError ? (
          <div className="flex flex-1 items-center justify-center">
            <Spinner size={13} label={t("読み込み中…")} />
          </div>
        ) : snapshot === null && loadError ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
            <AlertTriangle
              size={16}
              className="text-warning"
              aria-hidden="true"
            />
            <p role="alert" className="text-xs text-muted">
              {loadError}
            </p>
            <Button size="sm" variant="default" onClick={() => load()}>
              {t("再試行")}
            </Button>
          </div>
        ) : snapshot ? (
          <>
            <div className="stable-scroll flex-1 overflow-y-auto px-2.5 py-2">
              {loadError && (
                <p
                  role="alert"
                  className="mb-2 rounded-md bg-danger-soft px-2.5 py-1.5 text-2xs text-danger-on-soft"
                >
                  {loadError}
                </p>
              )}
              {runs.length === 0 && recent.length === 0 ? (
                <EmptyState onOpenApp={openApp} />
              ) : (
                <div className="flex flex-col gap-2.5">
                  {runs.length > 0 && (
                    <section aria-label={t("実行中")}>
                      <div className="mb-1 flex items-center justify-between px-1">
                        <h2 className="text-xs font-medium text-muted">
                          {t("実行中")}
                        </h2>
                        <span className="font-mono text-2xs tabular-nums text-faint">
                          {runs.length}
                        </span>
                      </div>
                      <div className="flex flex-col gap-1.5">
                        {runs.map((run) => (
                          <RunCard key={run.run_id} run={run} now={now} />
                        ))}
                      </div>
                    </section>
                  )}
                  {recent.length > 0 && (
                    <section aria-label={t("最近の実行")}>
                      <div className="mb-1 flex items-center justify-between px-1">
                        <h2 className="text-xs font-medium text-muted">
                          {t("最近の実行")}
                        </h2>
                        <span className="font-mono text-2xs tabular-nums text-faint">
                          {recent.length}
                        </span>
                      </div>
                      <div className="flex flex-col gap-1">
                        {recent.slice(0, 5).map((run) => (
                          <RecentRow key={run.run_id} run={run} now={now} />
                        ))}
                      </div>
                    </section>
                  )}
                </div>
              )}
            </div>
            <footer className="flex items-center justify-between gap-2 border-t border-line px-3 py-2">
              <span className="inline-flex items-center gap-1.5 text-2xs text-faint">
                <kbd className="rounded-sm border border-line bg-inset px-1 py-0.5 font-mono text-3xs text-muted">
                  Esc
                </kbd>
                {t("閉じる")}
              </span>
              <Button size="sm" variant="default" onClick={openApp}>
                <ArrowUpRight size={13} aria-hidden="true" />
                {t("アプリを開く")}
              </Button>
            </footer>
          </>
        ) : null}
      </div>
    </div>
  );
}
