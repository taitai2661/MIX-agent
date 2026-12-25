import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Coins,
  FileDiff,
  Folder,
  GitBranch,
  ShieldCheck,
  ShieldAlert,
} from "lucide-react";
import { api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { t, tf, useT } from "@/lib/i18n";
import {
  useGitStatus,
  useModels,
  usePendingApprovals,
  useProjects,
} from "@/lib/queries";
import { SETTINGS_QUERY_OPTIONS } from "@/lib/settings";
import { useRunEvents } from "@/lib/runStore";
import { useUi } from "@/lib/ui";
import type { RunView } from "@/lib/types";
import { ContextMeter } from "@/features/chat/ContextMeter";

const CHIP =
  "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-2xs text-muted transition-colors duration-(--duration-feedback) hover:bg-hover hover:text-fg";

/**
 * The agent workbench's instrument strip.
 *
 * Sits at the top of the agent surface and keeps the four facts a coding
 * agent depends on visible without opening a panel: which project/branch is
 * in scope, how many files are modified, how edits/shells are guarded, and
 * how much of the context window and monthly budget is left. Each chip is a
 * shortcut to the pane that owns the setting.
 */
export function WorkbenchStrip() {
  useT();
  const activeProjectId = useUi((s) => s.activeProjectId);
  const conversationId = useUi((s) => s.conversationId);
  const modelId = useUi((s) => s.modelId);
  const setView = useUi((s) => s.setView);
  const setRightPanel = useUi((s) => s.setRightPanel);
  const setApprovalsOpen = useUi((s) => s.setApprovalsOpen);
  const openSettings = useUi((s) => s.openSettings);

  const projects = useProjects();
  const activeProject =
    projects.data?.find((project) => project.id === activeProjectId) ?? null;
  const rootPath = activeProject?.rootPath ?? null;
  const git = useGitStatus(rootPath);
  const changedFiles =
    git.data?.available === true ? git.data.entries.length : 0;
  const branch =
    git.data?.available === true && git.data.branch ? git.data.branch : null;

  const settings = useQuery(SETTINGS_QUERY_OPTIONS).data;
  const approvals = usePendingApprovals();
  const approvalCount = approvals.data?.length ?? 0;
  const models = useModels();

  const liveUsage = useRunEvents((s) =>
    conversationId
      ? (s.byConversation[conversationId]?.timeline.usage ?? null)
      : null,
  );
  // Same query key as ChatPane, so react-query shares one fetch per thread.
  const runs = useQuery({
    queryKey: ["runs", conversationId],
    queryFn: () => api.listRuns(conversationId!),
    enabled: !!conversationId,
  });
  const persistedUsage = useMemo(() => {
    let latest: RunView | null = null;
    for (const run of runs.data ?? []) {
      if (
        !latest ||
        Date.parse(run.updated_at) >= Date.parse(latest.updated_at)
      ) {
        latest = run;
      }
    }
    return latest?.usage ?? null;
  }, [runs.data]);
  const usage = liveUsage ?? persistedUsage;
  const activeModelId = modelId || "auto";
  const modelWindow =
    activeModelId === "auto"
      ? 0
      : (models.data?.find((model) => model.id === activeModelId)
          ?.context_window ?? 0);

  const monthlyBudget = settings?.monthly_budget_usd ?? null;
  const monthlySpend = useQuery({
    queryKey: ["monthly_spend"],
    queryFn: api.getMonthlySpend,
    enabled: monthlyBudget != null,
    staleTime: 60_000,
  });
  const monthSpendLabel = monthlySpend.isError
    ? "—"
    : `$${(monthlySpend.data ?? 0).toFixed(2)}`;

  const review = settings?.review_edits === true;
  const sandbox = settings?.sandbox_terminal === true;
  const safetyLabel = settings
    ? [
        review ? t("編集レビュー") : t("編集は即時"),
        sandbox ? t("シェル隔離") : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : t("安全設定");
  const safetyTitle = settings
    ? `${t("安全設定")} — ${review ? t("編集は承認後に反映") : t("編集は即時反映")} / ${sandbox ? t("シェルはサンドボックス内で実行") : t("シェルはサンドボックスなし")}`
    : t("安全設定");

  return (
    <div
      aria-label={t("ワークベンチ")}
      role="toolbar"
      className="flex h-9 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line bg-surface/60 px-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <button
        type="button"
        onClick={() => setView("projects")}
        title={
          activeProject
            ? (activeProject.rootPath ?? activeProject.name)
            : t("プロジェクトを選択")
        }
        className={cn(
          CHIP,
          !activeProject && "text-warning hover:text-warning",
        )}
      >
        <Folder size={13} aria-hidden="true" className="shrink-0" />
        <span className="max-w-44 truncate font-medium text-fg">
          {activeProject?.name ?? t("プロジェクト未選択")}
        </span>
        {branch && (
          <>
            <span aria-hidden="true" className="text-line-strong">
              ·
            </span>
            <GitBranch size={11} aria-hidden="true" className="shrink-0" />
            <span className="max-w-32 truncate font-mono">{branch}</span>
          </>
        )}
      </button>

      {activeProject && (
        <button
          type="button"
          onClick={() => setRightPanel("changes")}
          title={t("変更を確認")}
          className={CHIP}
        >
          <FileDiff size={13} aria-hidden="true" className="shrink-0" />
          <span className="tabular-nums">
            {tf("変更 {count}", { count: changedFiles })}
          </span>
        </button>
      )}

      <span aria-hidden="true" className="mx-1 h-3 w-px shrink-0 bg-line" />

      <button
        type="button"
        onClick={() => openSettings("general")}
        title={safetyTitle}
        className={CHIP}
      >
        <ShieldCheck size={13} aria-hidden="true" className="shrink-0" />
        <span className="truncate">{safetyLabel}</span>
      </button>

      <span className="min-w-2 flex-1" />

      {monthlyBudget != null && (
        <button
          type="button"
          onClick={() => setRightPanel("usage")}
          title={t("月次予算と使用状況")}
          className={CHIP}
        >
          <Coins size={13} aria-hidden="true" className="shrink-0" />
          <span className="font-mono tabular-nums">
            {monthSpendLabel} / ${monthlyBudget.toFixed(2)}
          </span>
        </button>
      )}

      <ContextMeter usage={usage} modelWindow={modelWindow} />

      {approvalCount > 0 && (
        <button
          type="button"
          onClick={() => setApprovalsOpen(true)}
          title={tf("承認待ちが{count}件あります", { count: approvalCount })}
          className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-warning/40 bg-warning-soft px-2 text-2xs font-medium text-warning transition-colors duration-(--duration-feedback) hover:bg-warning/20"
        >
          <ShieldAlert size={13} aria-hidden="true" className="shrink-0" />
          <span className="tabular-nums">{approvalCount}</span>
          <span>{t("承認待ち")}</span>
        </button>
      )}
    </div>
  );
}
