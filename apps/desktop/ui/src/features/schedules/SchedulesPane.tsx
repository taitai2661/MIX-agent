import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock3, Pause, Pencil, Play, X, Zap } from "lucide-react";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { t, tf } from "@/lib/i18n";
import { absoluteTime } from "@/lib/format";
import type { Mode } from "@/lib/ui";
import { Card, DataTable, Page, Row, td, tdStrong } from "@/components/layout";
import {
  EmptyState,
  ErrorBadge,
  ErrorBox,
  TableSkeleton,
} from "@/components/shared";
import { DeleteIconButton, SectionHeading } from "@/components/common";
import { Button } from "@/components/ui/button";
import { YesNo } from "@/components/ui/status";
import { Input, Select, Textarea } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Alert } from "@/components/ui/alert";
import { CONVERSATIONS_QUERY_KEY, useModels } from "@/lib/queries";
import { useUi } from "@/lib/ui";
import type { ScheduleJobView } from "@/lib/types";

/** Labels are translated at render, not at module scope: a module-level `t()`
 *  captures whatever language happened to be active when the bundle was first
 *  evaluated and never updates. */
const PRESETS: Array<{ label: string; cron: string }> = [
  { label: "毎時 (0 * * * *)", cron: "0 * * * *" },
  { label: "毎日 9:00", cron: "0 9 * * *" },
  { label: "平日 9:00 (0 9 * * mon-fri)", cron: "0 9 * * mon-fri" },
  { label: "毎週月曜 8:00", cron: "0 8 * * mon" },
  { label: "毎15分 (*/15 * * * *)", cron: "*/15 * * * *" },
];

export function SchedulesPane() {
  const queryClient = useQueryClient();
  const openSettings = useUi((s) => s.openSettings);
  const autostart = useQuery({
    queryKey: ["autostart"],
    queryFn: api.getAutostart,
    staleTime: Infinity,
  });
  const jobs = useQuery({
    queryKey: ["schedule_jobs"],
    queryFn: api.listScheduleJobs,
  });
  const activeRuns = useQuery({
    queryKey: ["active-runs"],
    queryFn: api.listActiveRuns,
    refetchInterval: 5_000,
    refetchIntervalInBackground: false,
  });
  const models = useModels();
  const [draftName, setDraftName] = useState("");
  const [draftCron, setDraftCron] = useState("0 9 * * *");
  const [draftPrompt, setDraftPrompt] = useState("");
  const [draftModel, setDraftModel] = useState("");
  const [draftMode, setDraftMode] = useState<Mode>("chat");
  const [preview, setPreview] = useState<string[] | null>(null);
  const [cronError, setCronError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [started, setStarted] = useState<string | null>(null);

  const resetDraft = () => {
    setEditingId(null);
    setDraftName("");
    setDraftCron("0 9 * * *");
    setDraftPrompt("");
    setDraftModel("");
    setDraftMode("chat");
  };

  // Live preview of the expression as the user types. The AbortController
  // drops a slower earlier response so it cannot overwrite the newest preview.
  useEffect(() => {
    const controller = new AbortController();
    const handle = setTimeout(() => {
      if (!draftCron.trim()) {
        setPreview(null);
        setCronError(null);
        return;
      }
      api.previewCron(draftCron).then(
        (times) => {
          if (!controller.signal.aborted) {
            setPreview(times);
            setCronError(null);
          }
        },
        (e) => {
          if (!controller.signal.aborted) {
            setPreview(null);
            setCronError(errorMessage(e));
          }
        },
      );
    }, 300);
    return () => {
      controller.abort();
      clearTimeout(handle);
    };
  }, [draftCron]);

  const create = useMutation({
    mutationFn: () =>
      api.createScheduleJob({
        name: draftName,
        cron: draftCron,
        prompt: draftPrompt,
        conversation_id: null,
        model_id: draftModel || null,
        mode: draftMode,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["schedule_jobs"] });
      setDraftName("");
      setDraftPrompt("");
    },
  });

  const update = useMutation({
    mutationFn: () =>
      api.updateScheduleJob({
        id: editingId!,
        name: draftName,
        cron: draftCron,
        prompt: draftPrompt,
        // The form has no conversation picker; keep the thread the job has
        // been posting into instead of silently detaching it on every edit.
        conversation_id:
          (jobs.data ?? []).find((job) => job.id === editingId)
            ?.conversation_id ?? null,
        model_id: draftModel || null,
        mode: draftMode,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["schedule_jobs"] });
      resetDraft();
    },
  });

  const runNow = useMutation({
    mutationFn: (id: string) => api.runScheduleJobNow(id),
    onSuccess: (_runId, id) => {
      const name = (jobs.data ?? []).find((job) => job.id === id)?.name ?? "";
      setStarted(name);
      queryClient.invalidateQueries({ queryKey: ["schedule_jobs"] });
      queryClient.invalidateQueries({ queryKey: CONVERSATIONS_QUERY_KEY });
    },
  });

  const toggle = useMutation({
    mutationFn: (args: { id: string; enabled: boolean }) =>
      api.setScheduleJobEnabled(args.id, args.enabled),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["schedule_jobs"] }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteScheduleJob(id),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["schedule_jobs"] }),
  });

  const disabled =
    !draftName.trim() ||
    !draftCron.trim() ||
    !draftPrompt.trim() ||
    !!cronError;

  const jobList = jobs.data ?? [];
  const enabledCount = jobList.filter((job) => job.enabled).length;
  const stoppedCount = jobList.length - enabledCount;
  const nextRuns = jobList
    .filter((job) => job.enabled && job.next_run_at)
    .map((job) => Date.parse(job.next_run_at!))
    .filter((at) => Number.isFinite(at))
    .sort((a, b) => a - b);
  const nextRunLabel =
    nextRuns.length > 0
      ? absoluteTime(new Date(nextRuns[0]).toISOString())
      : "—";
  const runningCount = activeRuns.data?.length ?? 0;

  return (
    <Page
      title={t("スケジュール")}
      sub={t(
        "Cron で定期実行。アプリ起動中 (および次回起動時に 1 回) 自動実行されます。",
      )}
    >
      {autostart.data === false && (
        <Alert tone="info">
          <div className="flex flex-wrap items-center gap-2">
            <span>
              {t("アプリを終了している間はスケジュールが実行されません。")}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => openSettings("general")}
            >
              {t("ログイン時に起動を有効にする")}
            </Button>
          </div>
        </Alert>
      )}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="flex flex-col gap-1 rounded-xl border border-line bg-surface px-4 py-3 shadow-xs">
          <span className="text-2xs text-faint">{t("有効なジョブ")}</span>
          <span className="font-mono text-2xl leading-tight tabular-nums text-fg">
            {enabledCount}
          </span>
        </div>
        <div className="flex flex-col gap-1 rounded-xl border border-line bg-surface px-4 py-3 shadow-xs">
          <span className="text-2xs text-faint">{t("停止中")}</span>
          <span className="font-mono text-2xl leading-tight tabular-nums text-fg">
            {stoppedCount}
          </span>
        </div>
        <div className="flex flex-col gap-1 rounded-xl border border-line bg-surface px-4 py-3 shadow-xs">
          <span className="text-2xs text-faint">{t("次回の実行")}</span>
          <span className="truncate text-sm leading-7 font-medium text-fg">
            {nextRunLabel}
          </span>
        </div>
        <div className="flex flex-col gap-1 rounded-xl border border-line bg-surface px-4 py-3 shadow-xs">
          <span className="text-2xs text-faint">{t("実行中のRun")}</span>
          <span className="font-mono text-2xl leading-tight tabular-nums text-fg">
            {runningCount}
          </span>
        </div>
      </div>
      <Card
        title={editingId ? t("ジョブを編集") : t("定期ジョブを追加")}
        icon={<Clock3 size={13} />}
      >
        <div className="grid gap-2 sm:grid-cols-2">
          <Input
            placeholder={t("ジョブ名")}
            aria-label={t("ジョブ名")}
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
          />
          <Input
            className="font-mono"
            placeholder={t("Cron式 (例: 0 9 * * *)")}
            aria-label={t("Cron式")}
            value={draftCron}
            onChange={(e) => setDraftCron(e.target.value)}
          />
        </div>

        <Row className="gap-1.5">
          {PRESETS.map((p) => (
            <Button
              key={p.cron}
              size="sm"
              selected={draftCron === p.cron}
              onClick={() => setDraftCron(p.cron)}
            >
              {t(p.label)}
            </Button>
          ))}
        </Row>

        {cronError && <ErrorBox error={cronError} />}
        {preview && (
          <p className="m-0 text-xs text-muted">
            {t("次回")} ({Intl.DateTimeFormat().resolvedOptions().timeZone}):{" "}
            {preview
              .slice(0, 3)
              .map((ts) => {
                const date = new Date(ts);
                return Number.isNaN(date.getTime())
                  ? "—"
                  : date.toLocaleString(undefined, {
                      year: "numeric",
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                      timeZoneName: "short",
                    });
              })
              .join(" · ")}
          </p>
        )}

        <Textarea
          placeholder={t("実行プロンプト…")}
          value={draftPrompt}
          onChange={(e) => setDraftPrompt(e.target.value)}
        />
        <div className="grid gap-2 sm:grid-cols-2">
          <Select
            aria-label={t("モード")}
            value={draftMode}
            onChange={(e) => setDraftMode(e.target.value as Mode)}
          >
            <option value="chat">{t("チャット")}</option>
            <option value="thinking">{t("思考")}</option>
            <option value="agent">{t("自動実行")}</option>
          </Select>
          <Select
            aria-label={t("モデル")}
            value={draftModel}
            onChange={(e) => setDraftModel(e.target.value)}
          >
            <option value="">{t("モデル: スレッドの既定")}</option>
            {(models.data ?? []).map((m) => (
              <option key={m.id} value={m.id}>
                {m.label ?? m.id}
              </option>
            ))}
          </Select>
        </div>
        <Row>
          <Button
            variant="primary"
            disabled={disabled || create.isPending || update.isPending}
            onClick={() => (editingId ? update.mutate() : create.mutate())}
          >
            {create.isPending || update.isPending ? (
              <Spinner size={12} />
            ) : (
              <Clock3 size={12} />
            )}{" "}
            {editingId ? t("保存") : t("追加する")}
          </Button>
          {editingId && (
            <Button size="sm" onClick={resetDraft}>
              <X size={12} /> {t("キャンセル")}
            </Button>
          )}
          {create.isError && <ErrorBadge error={create.error} />}
          {update.isError && <ErrorBadge error={update.error} />}
        </Row>
      </Card>

      <SectionHeading>{t("保存済みジョブ")}</SectionHeading>
      {runNow.isError && <ErrorBox error={runNow.error} />}
      {(toggle.isError || remove.isError) && (
        <ErrorBox error={toggle.error ?? remove.error} />
      )}
      {started && !runNow.isPending && (
        <Alert tone="success">
          {tf("{name} を今すぐ実行しました。", { name: started })}
        </Alert>
      )}
      {jobs.isPending ? (
        <TableSkeleton />
      ) : jobs.isError ? (
        <ErrorBox error={jobs.error} />
      ) : (jobs.data ?? []).length === 0 ? (
        <EmptyState
          icon={<Clock3 size={22} />}
          title={t("ジョブはまだありません")}
        />
      ) : (
        <DataTable
          caption={t("スケジュール")}
          columns={[t("名前"), "Cron", t("状態"), t("次回"), t("最終実行"), ""]}
          rows={jobs.data ?? []}
          rowKey={(j: ScheduleJobView) => j.id}
        >
          {(j) => (
            <>
              <td className={tdStrong}>
                <span className="block">{j.name}</span>
                <span
                  className="block max-w-72 truncate text-2xs font-normal text-faint"
                  title={j.prompt}
                >
                  <span className="me-1 rounded-md bg-inset px-1 py-0.5 font-mono">
                    {t(
                      j.mode === "agent"
                        ? "自動実行"
                        : j.mode === "thinking"
                          ? "思考"
                          : "チャット",
                    )}
                  </span>
                  {j.prompt}
                </span>
              </td>
              <td className={`${td} font-mono`}>{j.cron}</td>
              <td className={td}>
                <YesNo
                  value={j.enabled}
                  onLabel={t("有効")}
                  offLabel={t("停止中")}
                  trueTone="success"
                />
              </td>
              <td className={td}>
                {(() => {
                  if (!j.next_run_at) return "—";
                  const d = new Date(j.next_run_at);
                  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
                })()}
              </td>
              <td className={td}>
                {(() => {
                  if (!j.last_run_at) return "—";
                  const d = new Date(j.last_run_at);
                  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
                })()}
              </td>
              <td className={`${td} w-24`}>
                <Row align="end" className="flex-nowrap gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    title={t("今すぐ実行")}
                    aria-label={tf("{name} を今すぐ実行", { name: j.name })}
                    disabled={runNow.isPending || !j.prompt.trim()}
                    onClick={() => {
                      setStarted(null);
                      runNow.mutate(j.id);
                    }}
                  >
                    <Zap size={13} />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    title={t("編集")}
                    aria-label={tf("{name} を編集", { name: j.name })}
                    onClick={() => {
                      setEditingId(j.id);
                      setDraftName(j.name);
                      setDraftCron(j.cron);
                      setDraftPrompt(j.prompt);
                      setDraftModel(j.model_id ?? "");
                      setDraftMode(
                        (j.mode === "agent" || j.mode === "thinking"
                          ? j.mode
                          : "chat") as Mode,
                      );
                    }}
                  >
                    <Pencil size={13} />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    title={j.enabled ? t("停止") : t("有効にする")}
                    aria-label={
                      j.enabled
                        ? tf("{name}を停止", { name: j.name })
                        : tf("{name}を有効にする", { name: j.name })
                    }
                    onClick={() =>
                      toggle.mutate({ id: j.id, enabled: !j.enabled })
                    }
                  >
                    {j.enabled ? <Pause size={13} /> : <Play size={13} />}
                  </Button>
                  <DeleteIconButton
                    title={t("ジョブを削除しますか？")}
                    description={j.name}
                    pending={remove.isPending}
                    onDelete={() => remove.mutate(j.id)}
                  />
                </Row>
              </td>
            </>
          )}
        </DataTable>
      )}
    </Page>
  );
}
