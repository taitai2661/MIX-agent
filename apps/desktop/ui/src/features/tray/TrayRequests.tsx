import { useState } from "react";
import {
  AlertTriangle,
  ExternalLink,
  MessageCircleQuestion,
  ShieldAlert,
} from "lucide-react";
import { api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/errors";
import { t, tf } from "@/lib/i18n";
import { isImeConfirm } from "@/lib/ime";
import type {
  AgentApprovalPrompt,
  AgentQuestionPrompt,
  AgentRunProgress,
} from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { describeToolArgs, formatRemainingTime } from "./agentStatus";

export function ApprovalBlock({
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

export function QuestionBlock({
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
