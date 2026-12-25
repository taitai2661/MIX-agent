import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, Square } from "lucide-react";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { t, tf } from "@/lib/i18n";
import { useToasts } from "@/lib/toast";
import { surfaceForMode, useUi } from "@/lib/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ActiveRunView } from "@/lib/types";

const STATUS_LABEL: Record<string, string> = {
  queued: "待機中",
  running: "実行中",
  waiting_approval: "承認待ち",
  waiting_question: "質問待ち",
  paused: "一時停止中",
  budget_extension_pending: "予算延長待ち",
};

/** Statuses that need a human before the Run can continue. */
const ATTENTION = new Set([
  "waiting_approval",
  "waiting_question",
  "budget_extension_pending",
  "paused",
]);

/**
 * Global inbox for live Runs.
 *
 * A background Run in another thread used to be only a dot in the sidebar:
 * there was no one place to see what was running, jump to it, or stop it. The
 * header chip stays out of the way when nothing is running and names the count
 * when something is.
 */
export function ActiveRunsIndicator() {
  const queryClient = useQueryClient();
  const setSurface = useUi((s) => s.setSurface);
  const setConversationId = useUi((s) => s.setConversationId);
  const setView = useUi((s) => s.setView);
  const setActivityRunId = useUi((s) => s.setActivityRunId);
  const setRightPanel = useUi((s) => s.setRightPanel);
  const query = useQuery({
    queryKey: ["active-runs"],
    queryFn: api.listActiveRuns,
    refetchInterval: 5_000,
    refetchIntervalInBackground: false,
  });
  const runs = query.data ?? [];
  if (runs.length === 0) return null;
  const attentionCount = runs.filter((run) => ATTENTION.has(run.status)).length;

  const openRun = (run: ActiveRunView) => {
    setSurface(surfaceForMode(run.mode));
    setConversationId(run.conversation_id);
    setView("chat");
    setActivityRunId(run.run_id);
    setRightPanel("activity");
  };

  const stopRun = async (run: ActiveRunView) => {
    try {
      await api.cancelRun(run.run_id);
    } catch (err) {
      useToasts.getState().push({ message: errorMessage(err) });
    } finally {
      void queryClient.invalidateQueries({ queryKey: ["active-runs"] });
    }
  };

  const label = tf("{count} 件実行中", { count: runs.length });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="gap-1 rounded-md border border-line bg-surface px-2 text-fg shadow-xs hover:bg-inset"
          title={label}
          aria-label={label}
        >
          <Activity size={13} className="text-brand" aria-hidden="true" />
          <span className="hidden font-mono text-2xs tabular-nums sm:inline">
            {runs.length}
          </span>
          {attentionCount > 0 && (
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-warning"
            />
          )}
          <span className="hidden text-2xs sm:inline">{t("実行中")}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-80">
        <DropdownMenuLabel>{t("実行中")}</DropdownMenuLabel>
        {runs.map((run) => (
          <div key={run.run_id} className="flex items-center gap-1 px-1">
            <DropdownMenuItem
              className="min-w-0 flex-1"
              onSelect={() => openRun(run)}
            >
              <span className="min-w-0 flex-1 truncate text-fg">
                {run.title || t("無題のスレッド")}
              </span>
              <Badge
                size="sm"
                tone={ATTENTION.has(run.status) ? "warning" : "neutral"}
              >
                {t(STATUS_LABEL[run.status] ?? run.status)}
              </Badge>
              <span className="shrink-0 font-mono text-2xs text-faint">
                {tf("ステップ {step}", { step: run.step_count })}
              </span>
            </DropdownMenuItem>
            {/* A plain Button inside a Radix menu is skipped by arrow-key
                navigation: only `Item`s are in the menu's roving tab order.
                Making stop an item keeps the destructive action reachable. */}
            <DropdownMenuItem
              className="justify-center px-2 text-faint hover:text-danger"
              onSelect={() => void stopRun(run)}
              aria-label={t("実行を停止")}
            >
              <Square size={10} aria-hidden="true" />
            </DropdownMenuItem>
          </div>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => setView("chat")}>
          {t("スレッドに戻る")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setView("schedules")}>
          {t("スケジュール")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
