import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ChevronRight,
  FileDiff,
  ListChecks,
  RotateCcw,
  ShieldCheck,
  Undo2,
} from "lucide-react";
import { formatDuration } from "@/lib/format";
import { api } from "@/lib/api";
import { worktreePatchCount } from "@/lib/agentMetrics";
import { reduceRunEvents } from "@/lib/runEvents";
import { errorMessage } from "@/lib/errors";
import { useToasts } from "@/lib/toast";
import { useRunEvents } from "@/lib/runStore";
import { CONVERSATIONS_QUERY_KEY } from "@/lib/queries";
import { useConfirm } from "@/components/ui/dialog";
import { t, tf } from "@/lib/i18n";
import type { RunView } from "@/lib/types";
import { ToolGroups } from "./ToolGroupRow";
import { useUi } from "@/lib/ui";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { TodoListItems, todoProgress } from "./TodoListItems";

/**
 * One quiet run-log disclosure per answered turn: the summary answers how much
 * work happened (tool count, failures, plan progress); expanding shows the
 * plan and the grouped tool rows that used to be splayed out under every message.
 */
export function MessageRunLog({
  run,
  elapsed,
  failedCount: runFailedCount,
  onOpenActivity,
}: {
  run: RunView;
  elapsed: number | null;
  failedCount: number;
  onOpenActivity: () => void;
}) {
  const runId = run.id;
  const queryClient = useQueryClient();
  const setRightPanel = useUi((s) => s.setRightPanel);
  const setGitDiffPath = useUi((s) => s.setGitDiffPath);
  const setActivityRunId = useUi((s) => s.setActivityRunId);
  const pushToast = useToasts((s) => s.push);
  const { confirm, dialog } = useConfirm();
  const [open, setOpen] = useState(false);
  const events = useQuery({
    queryKey: ["run_events", runId],
    queryFn: () => api.listRunEvents(runId),
    staleTime: Infinity,
  });

  const timeline = useMemo(
    () => (events.data ? reduceRunEvents(runId, events.data) : null),
    [events.data, runId],
  );

  // The receipt shows what the Run actually touched. Query it in parallel
  // with the event log; both are already cached under the same keys the
  // Activity panel uses, so opening one does not refetch the other.
  const changes = useQuery({
    queryKey: ["run_workspace_changes", runId],
    queryFn: () => api.runWorkspaceChanges(runId),
    enabled: run.status !== "running" && run.tool_call_count > 0,
    staleTime: 5_000,
  });
  const changedFiles =
    changes.data?.available === true ? changes.data.files : [];
  const revert = useMutation({
    mutationFn: () =>
      changes.data?.available
        ? api.revertRunWorkspace(runId)
        : api.revertRun(runId),
    onSuccess: (count) => {
      pushToast({
        message: tf("{count} 件のファイルを実行前の内容に戻しました。", {
          count,
        }),
      });
      void queryClient.invalidateQueries({ queryKey: ["file_diff"] });
      void queryClient.invalidateQueries({ queryKey: ["git_status"] });
      void queryClient.invalidateQueries({
        queryKey: ["run_workspace_changes", runId],
      });
      void queryClient.invalidateQueries({ queryKey: ["checkpoints", runId] });
    },
    onError: (error) => pushToast({ message: errorMessage(error) }),
  });

  const resume = useMutation({
    mutationFn: (checkpointId: string) =>
      api.resumeRun({
        id: runId,
        from_checkpoint: checkpointId,
        unknown_actions: [],
      }),
    onSuccess: () => {
      useRunEvents.getState().startRun(runId, run.conversation_id);
      pushToast({ message: t("実行を再開しました") });
      void queryClient.invalidateQueries({ queryKey: ["run_events", runId] });
      void queryClient.invalidateQueries({ queryKey: ["checkpoints", runId] });
      void queryClient.invalidateQueries({
        queryKey: ["runs", run.conversation_id],
      });
      void queryClient.invalidateQueries({
        queryKey: ["messages", run.conversation_id],
      });
      void queryClient.invalidateQueries({
        queryKey: CONVERSATIONS_QUERY_KEY,
      });
    },
    onError: (error) => pushToast({ message: errorMessage(error) }),
  });

  // A failed, interrupted or cancelled Run can pick up from its newest saved
  // checkpoint without hunting through the Activity panel.
  const resumableStatus =
    run.status === "failed" ||
    run.status === "interrupted" ||
    run.status === "cancelled";
  const checkpoints = useQuery({
    queryKey: ["checkpoints", runId],
    queryFn: () => api.listCheckpoints(runId),
    enabled: resumableStatus,
    staleTime: Infinity,
  });
  const latestCheckpoint = useMemo(() => {
    const list = [...(checkpoints.data ?? [])];
    list.sort((a, b) => b.step_index - a.step_index);
    return list[0] ?? null;
  }, [checkpoints.data]);

  const todos = timeline?.todos ?? [];
  const completedCount = todoProgress(todos);
  const toolCount = timeline?.tools.length || run.tool_call_count;
  const failedCount =
    timeline != null
      ? timeline.tools.filter((tool) => tool.status === "error").length
      : runFailedCount;
  const worktreePatches = timeline ? worktreePatchCount(timeline.tools) : 0;
  const verificationFailed = timeline?.verificationFailed ?? null;
  const hasReceipt =
    changedFiles.length > 0 ||
    !!verificationFailed ||
    !!timeline?.verification ||
    worktreePatches > 0 ||
    !!latestCheckpoint;

  const askRevert = async () => {
    if (revert.isPending) return;
    const ok = await confirm({
      title: t("このRunの変更を取り消しますか？"),
      description: t(
        "実行前の内容に上書きします。取り消し後に手で加えた変更も失われます。",
      ),
      confirmLabel: t("取り消す"),
      tone: "danger",
    });
    if (ok) revert.mutate();
  };

  const askResume = async () => {
    if (!latestCheckpoint || resume.isPending) return;
    const ok = await confirm({
      title: t("このRunを再開しますか？"),
      description: tf(
        "最新のチェックポイント（ステップ {step}）から実行を続けます。",
        { step: latestCheckpoint.step_index },
      ),
      confirmLabel: t("再開する"),
    });
    if (ok) resume.mutate(latestCheckpoint.id);
  };

  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group/run rounded-xl open:bg-hover-subtle"
    >
      {dialog}
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-muted transition-colors duration-(--duration-feedback) hover:bg-hover hover:text-fg [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={12}
          aria-hidden="true"
          className="shrink-0 text-faint transition-transform duration-(--duration-feedback) ease-(--ease) group-open/run:rotate-90"
        />
        <ListChecks
          size={13}
          aria-hidden="true"
          className="shrink-0 text-faint"
        />
        <span className="font-medium text-fg">{t("実行ログ")}</span>
        {elapsed != null && (
          <span className="tabular-nums" title={t("実行時間")}>
            {formatDuration(elapsed)}
          </span>
        )}
        <span>{tf("ツール {count}", { count: toolCount })}</span>
        {failedCount > 0 && (
          <span className="font-medium text-danger">
            {tf("{count}件失敗", { count: failedCount })}
          </span>
        )}
        {todos.length > 0 && (
          <span className="tabular-nums">
            {tf("計画 {done}/{total}", {
              done: completedCount,
              total: todos.length,
            })}
          </span>
        )}
        {changedFiles.length > 0 && (
          <span className="tabular-nums">
            {tf("変更 {count}", { count: changedFiles.length })}
          </span>
        )}
        {verificationFailed && (
          <span className="inline-flex items-center gap-1 font-medium text-warning">
            <AlertTriangle size={11} aria-hidden="true" />
            {t("検証に失敗しました")}
          </span>
        )}
      </summary>
      <div className="mt-0.5 flex flex-col gap-2 border-t border-line px-2.5 py-2 text-xs">
        {hasReceipt && (
          <section
            aria-label={t("変更と検証")}
            className="flex flex-col gap-2 rounded-lg border border-line bg-bg p-2.5"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="inline-flex items-center gap-1.5 font-medium text-fg">
                <ShieldCheck size={13} aria-hidden="true" />
                {t("変更と検証")}
              </span>
              {verificationFailed ? (
                <span className="text-2xs font-medium text-warning">
                  {t("検証に失敗しました")}
                </span>
              ) : timeline?.verification ? (
                <span className="text-2xs text-muted">{t("変更の確認中")}</span>
              ) : changedFiles.length > 0 ? (
                <span className="text-2xs text-muted">
                  {tf("{count} 件のファイルが変更されました", {
                    count: changedFiles.length,
                  })}
                </span>
              ) : null}
            </div>

            {changedFiles.length > 0 && (
              <>
                <div className="flex flex-wrap gap-1">
                  {changedFiles.slice(0, 6).map((file) => (
                    <button
                      type="button"
                      onClick={() => {
                        setGitDiffPath(file.path);
                        setRightPanel("changes");
                      }}
                      key={file.path}
                      title={file.path}
                      className="inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-surface px-1.5 py-0.5 font-mono text-2xs text-muted"
                    >
                      <span className="shrink-0 text-faint">{file.status}</span>
                      <span className="truncate">{file.path}</span>
                    </button>
                  ))}
                  {changedFiles.length > 6 && (
                    <span className="self-center text-2xs text-faint">
                      {tf("他 {count} 件", {
                        count: changedFiles.length - 6,
                      })}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setActivityRunId(runId);
                      setRightPanel("changes");
                    }}
                  >
                    <FileDiff size={11} aria-hidden="true" />
                    {t("変更を確認")}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost-danger"
                    disabled={revert.isPending || run.status === "running"}
                    onClick={() => void askRevert()}
                  >
                    {revert.isPending ? (
                      <Spinner size={11} />
                    ) : (
                      <Undo2 size={11} aria-hidden="true" />
                    )}
                    {t("実行前の状態に戻す")}
                  </Button>
                </div>
              </>
            )}

            {worktreePatches > 0 && (
              <p className="m-0 text-2xs leading-5 text-muted">
                {tf(
                  "サブエージェントの分離変更が {count} 件あります。下の実行ログから取り込めます。",
                  { count: worktreePatches },
                )}
              </p>
            )}
            {latestCheckpoint && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="xs"
                  variant="primary"
                  disabled={resume.isPending}
                  onClick={() => void askResume()}
                >
                  {resume.isPending ? (
                    <Spinner size={11} />
                  ) : (
                    <RotateCcw size={11} aria-hidden="true" />
                  )}
                  {t("最新のチェックポイントから再開")}
                </Button>
                <span className="text-2xs text-faint">
                  {tf("ステップ {step} の状態に戻って続行します", {
                    step: latestCheckpoint.step_index,
                  })}
                </span>
              </div>
            )}
            {revert.isError && (
              <Alert tone="danger" className="m-0 text-xs">
                {errorMessage(revert.error) || t("エラー")}
              </Alert>
            )}
            {resume.isError && (
              <Alert tone="danger" className="m-0 text-xs">
                {errorMessage(resume.error) || t("エラー")}
              </Alert>
            )}
          </section>
        )}

        <div
          role="status"
          className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted"
        >
          <span>{tf("実行ツール {count}件", { count: toolCount })}</span>
          {failedCount > 0 && (
            <span className="font-medium text-danger">
              {tf("失敗 {count}件", { count: failedCount })}
            </span>
          )}
          {todos.length > 0 && (
            <span>
              {tf("計画 {done}/{total}", {
                done: completedCount,
                total: todos.length,
              })}
            </span>
          )}
        </div>
        {events.isLoading && (
          <div className="flex items-center gap-1.5 py-1 text-faint">
            <Spinner size={12} />
            <span>{t("読み込み中…")}</span>
          </div>
        )}
        {timeline?.replayTruncated && (
          <div className="rounded-md border border-line bg-bg p-2 text-2xs text-muted">
            {timeline.replayOmitted
              ? tf("{count}件のイベントを省略しました", {
                  count: timeline.replayOmitted.toLocaleString(),
                })
              : t(
                  "イベント数が上限を超えたため、この実行のログの一部は省略されています。",
                )}
          </div>
        )}
        {todos.length > 0 && (
          <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-bg p-2.5">
            <div className="flex items-center gap-1.5 font-medium text-fg">
              <ListChecks size={13} className="text-muted" aria-hidden="true" />
              <span>{t("計画")}</span>
              <span className="font-mono text-2xs text-faint tabular-nums">
                {completedCount}/{todos.length}
              </span>
            </div>
            <TodoListItems items={todos} dense />
          </div>
        )}
        {timeline && <ToolGroups tools={timeline.tools} />}
        <button
          type="button"
          onClick={onOpenActivity}
          className="self-start rounded-md px-1 text-2xs text-faint transition-colors hover:text-fg"
        >
          {t("アクティビティを開く")}
        </button>
      </div>
    </details>
  );
}
