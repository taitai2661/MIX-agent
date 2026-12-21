import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, History, RotateCcw, X } from "lucide-react";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { t, tf } from "@/lib/i18n";
import { surfaceForMode, useUi } from "@/lib/ui";
import { useRunEvents } from "@/lib/runStore";
import { Button } from "@/components/ui/button";
import { ErrorBox } from "@/components/shared";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { InterruptedRunView } from "@/lib/types";

/** Runs the user chose to leave alone for now. Session-scoped on purpose: a
 *  fresh launch should still surface work that is genuinely unfinished. */
const dismissed = new Set<string>();

/**
 * Interrupted-run inbox.
 *
 * The old full-width peach banner pushed the whole workspace down for seven
 * mostly unrelated runs. This is a single quiet status row: one-click resume
 * for the first run that has a checkpoint, and a menu that keeps every other
 * run reachable without ever hiding the shell behind a second stack of cards.
 */
export function RecoveryBanner() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["interrupted-runs"],
    queryFn: api.listInterruptedRuns,
    staleTime: 0,
    retry: false,
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);

  const runs = (query.data ?? []).filter((run) => !dismissed.has(run.run_id));
  if (hidden || runs.length === 0) return null;

  const resumable = runs.find((run) => run.checkpoint_id) ?? null;

  const resume = async (run: InterruptedRunView) => {
    if (!run.checkpoint_id) return;
    setBusyId(run.run_id);
    setError(null);
    try {
      await api.resumeRun({
        id: run.run_id,
        from_checkpoint: run.checkpoint_id,
        unknown_actions: [],
      });
      useRunEvents.getState().startRun(run.run_id, run.conversation_id);
      const ui = useUi.getState();
      ui.setSurface(surfaceForMode(run.mode));
      ui.setConversationId(run.conversation_id);
      ui.setView("chat");
      dismissed.add(run.run_id);
      void queryClient.invalidateQueries({ queryKey: ["interrupted-runs"] });
      void queryClient.invalidateQueries({
        queryKey: ["runs", run.conversation_id],
      });
      void queryClient.invalidateQueries({
        queryKey: ["messages", run.conversation_id],
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const openActivity = (run: InterruptedRunView) => {
    const ui = useUi.getState();
    ui.setSurface(surfaceForMode(run.mode));
    ui.setConversationId(run.conversation_id);
    ui.setView("chat");
    ui.setActivityRunId(run.run_id);
    ui.setRightPanel("activity");
    dismissed.add(run.run_id);
  };

  return (
    <div className="shrink-0 border-b border-line bg-warning-soft px-3 text-2xs text-warning-on-soft">
      <div className="flex h-7 items-center gap-2">
        {/* Only the announcement is live; the controls are siblings so screen
            readers do not re-read the row whenever focus moves. */}
        <div role="status" className="flex min-w-0 items-center gap-1.5">
          <History size={12} aria-hidden="true" className="shrink-0" />
          <span className="truncate font-medium">
            {tf("{count} 件の実行が中断されています", { count: runs.length })}
          </span>
        </div>
        <span className="flex-1" />
        {error && <ErrorBox error={error} variant="warning" />}
        {resumable && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busyId !== null}
            title={t("チェックポイントから再開")}
            onClick={() => void resume(resumable)}
          >
            <RotateCcw size={12} />
            {busyId === resumable.run_id ? t("再開中…") : t("再開")}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="sm"
              variant="ghost"
              title={t("中断された実行を表示")}
              aria-label={t("中断された実行を表示")}
            >
              {t("一覧")}
              <ChevronDown size={11} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-72">
            <DropdownMenuLabel>{t("中断された実行")}</DropdownMenuLabel>
            {runs.map((run) => {
              const step =
                run.checkpoint_step != null
                  ? run.checkpoint_step
                  : run.step_count;
              return (
                <DropdownMenuItem
                  key={run.run_id}
                  onSelect={() => openActivity(run)}
                  className="flex-col items-start gap-0.5"
                >
                  <span className="w-full truncate font-medium">
                    {run.title || t("無題のスレッド")}
                  </span>
                  <span className="w-full truncate font-mono text-2xs text-faint">
                    {tf("ステップ {step}", { step })}
                  </span>
                </DropdownMenuItem>
              );
            })}
            <DropdownMenuSeparator />
            {runs.map((run) => (
              <DropdownMenuItem
                key={`resume:${run.run_id}`}
                disabled={busyId !== null || !run.checkpoint_id}
                title={
                  run.checkpoint_id
                    ? t("チェックポイントから再開")
                    : t("再開できるチェックポイントがありません")
                }
                onSelect={() => void resume(run)}
              >
                <RotateCcw size={12} className="text-muted" />
                <span className="flex-1 truncate">
                  {run.title || t("無題のスレッド")}
                </span>
                <span className="text-2xs text-muted">{t("再開")}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          size="icon-sm"
          variant="ghost"
          className="text-warning hover:bg-warning/10 hover:text-warning"
          title={t("閉じる")}
          aria-label={t("閉じる")}
          onClick={() => setHidden(true)}
        >
          <X size={12} />
        </Button>
      </div>
    </div>
  );
}
