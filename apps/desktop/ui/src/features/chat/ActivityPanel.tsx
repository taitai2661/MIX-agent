import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  ClipboardList,
  Code2,
  Clock3,
  Download,
  FileText,
  Globe2,
  History,
  ListChecks,
  Pencil,
  RotateCcw,
  Search,
  ShieldAlert,
  Terminal,
  Undo2,
  Upload,
  Wrench,
} from "lucide-react";
import { api } from "@/lib/api";
import type { RunEventPayload } from "@/lib/api";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/errors";
import { t, tf } from "@/lib/i18n";
import { formatDuration, shortId } from "@/lib/format";
import {
  describeToolCall,
  isFileWrite,
  optString,
  record,
  shortToolLabel,
  buildTrajectory,
  reduceRunEvents,
  type TodoItem,
  type ToolActivity,
  type TrajectoryPoint,
} from "@/lib/runEvents";
import { useRunEvents } from "@/lib/runStore";
import { useTablistKeyboard } from "@/lib/useTablistKeyboard";
import { Card, PanelHeader, PANEL_BODY } from "@/components/layout";
import { useUi } from "@/lib/ui";
import { Alert } from "@/components/ui/alert";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import {
  EmptyState,
  ErrorBadge,
  ErrorBox,
  ListSkeleton,
  payloadBlock,
} from "@/components/shared";
import { TerminalResultView } from "./TerminalResultView";
import { translateToolLabel } from "./ToolGroupRow";
import { ContextCompactionNotice } from "./ContextCompaction";
import { TodoListItems, todoProgress } from "./TodoListItems";

function toolIcon(name: string) {
  if (name === "files") return FileText;
  if (name === "edit") return Pencil;
  if (name === "terminal") return Terminal;
  if (name === "web_search") return Search;
  if (name === "network") return Globe2;
  if (name === "todo") return ListChecks;
  if (name === "user_plan") return ClipboardList;
  if (name === "lsp") return Code2;
  return Wrench;
}

function statusOf(tool: ToolActivity): {
  label: string;
  Icon: typeof CheckCircle2;
  spin: boolean;
  tone: NonNullable<BadgeProps["tone"]>;
} {
  if (tool.status === "running") {
    return {
      label: t("実行中"),
      Icon: CheckCircle2,
      spin: true,
      tone: "warning",
    };
  }
  if (tool.status === "error") {
    return { label: t("失敗"), Icon: CircleAlert, spin: false, tone: "danger" };
  }
  return { label: t("成功"), Icon: CheckCircle2, spin: false, tone: "success" };
}

function ToolRow({ tool }: { tool: ToolActivity }) {
  const openDiff = useUi((s) => s.openDiff);
  const Icon = toolIcon(tool.name);
  const status = statusOf(tool);
  const StatusIcon = status.Icon;
  // Shared `record`/`optString` guards (see `lib/runEvents.ts`): the ad-hoc
  // `as Record<…>` cast plus per-field `typeof` checks used to live here.
  const args = record(tool.arguments);
  const start = tool.startedAt
    ? new Date(tool.startedAt).getTime()
    : Number.NaN;
  const finish = tool.finishedAt
    ? new Date(tool.finishedAt).getTime()
    : Number.NaN;
  // Invalid or out-of-order stamps are as unknown as missing ones: both hide
  // the duration instead of rendering `formatDuration`'s "0ms" fallback.
  const elapsed =
    Number.isFinite(start) && Number.isFinite(finish) && finish >= start
      ? finish - start
      : null;

  // `files.write` carries the whole new content. `edit` does not: its
  // `result.preview` is a `@@ line N @@` region, and falling back to
  // `String(args.content)` produced the literal string "undefined" — either way
  // the diff was nonsense. Hand the anchor and its replacement over instead and
  // let the backend apply them to the file on disk. A non-string path hides
  // the button entirely instead of opening a diff for `"undefined"`.
  const rawPath = optString(args.path);
  const writeInfo: {
    path: string;
    content: string;
    oldString?: string;
    newString?: string;
  } | null =
    isFileWrite(tool) && rawPath
      ? tool.name === "edit"
        ? {
            path: rawPath,
            content: "",
            oldString: optString(args.old_string) ?? "",
            newString: optString(args.new_string) ?? "",
          }
        : (() => {
            const content = optString(args.content);
            return content !== undefined ? { path: rawPath, content } : null;
          })()
      : null;

  // One call for both the tooltip and the body: it formats every argument of
  // the call, and it was being run twice per row on every render.
  const description = describeToolCall(tool);

  // The row itself is the disclosure: identity, status and elapsed time stay
  // on one line, while the description and the per-call details fold beneath
  // it. Nested `<details>` are unaffected — a native `<summary>` keeps the
  // keyboard/a11y behaviour of the old always-open card.
  return (
    <details className="group/row">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 transition-colors hover:bg-hover-subtle">
        <ChevronRight
          size={12}
          aria-hidden="true"
          className="shrink-0 text-faint transition-transform group-open/row:rotate-90"
        />
        <Icon size={13} className="shrink-0 text-faint" />
        <span
          className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-fg"
          title={description}
        >
          {translateToolLabel(shortToolLabel(tool))}
        </span>
        <Badge tone={status.tone} size="sm" className="shrink-0">
          {status.spin ? (
            <Spinner size={10} className="text-inherit" />
          ) : (
            <StatusIcon size={10} />
          )}
          {status.label}
        </Badge>
        {elapsed != null && (
          <span
            className="shrink-0 font-mono text-2xs text-faint"
            title={t("所要時間")}
          >
            {formatDuration(elapsed)}
          </span>
        )}
      </summary>
      <div className="flex flex-col gap-1 px-3 pb-2 pl-9">
        <span className="break-all text-xs text-muted">{description}</span>
        {writeInfo && (
          <button
            type="button"
            onClick={() =>
              openDiff({
                path: writeInfo.path,
                content: writeInfo.content,
                oldString: writeInfo.oldString,
                newString: writeInfo.newString,
                label: writeInfo.path,
              })
            }
            className={cn(
              "inline-flex w-fit max-w-full items-center gap-1 rounded-md border border-line",
              "bg-inset px-1.5 py-0.5 text-xs text-muted",
              "transition-colors hover:border-line-strong hover:text-fg",
            )}
          >
            <FileText size={12} className="shrink-0" />
            <span className="truncate">{writeInfo.path}</span>
            <ChevronDown size={12} className="shrink-0" />
          </button>
        )}
        {tool.arguments != null && (
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center gap-1 text-xs text-faint transition-colors hover:text-muted">
              <ChevronRight
                size={12}
                aria-hidden="true"
                className="shrink-0 transition-transform group-open:rotate-90"
              />
              {t("引数")}
            </summary>
            <pre className={cn("mt-1 max-h-52", payloadBlock)}>
              {safeJson(tool.arguments)}
            </pre>
          </details>
        )}
        {tool.error && <ErrorBadge error={tool.error} />}
        {tool.result != null && (
          <details className="group" open={tool.name === "terminal"}>
            <summary className="flex cursor-pointer list-none items-center gap-1 text-xs text-faint transition-colors hover:text-muted">
              <ChevronRight
                size={12}
                aria-hidden="true"
                className="shrink-0 transition-transform group-open:rotate-90"
              />
              {t("結果")}
            </summary>
            <div className="mt-1">
              {tool.name === "terminal" && typeof tool.result === "object" ? (
                <TerminalResultView
                  result={tool.result as Record<string, unknown>}
                />
              ) : (
                <pre className={cn("max-h-52", payloadBlock)}>
                  {safeJson(tool.result)}
                </pre>
              )}
            </div>
          </details>
        )}
      </div>
    </details>
  );
}

/** The agent's current plan, so the user can see what it thinks it is doing. */
function TodoList({ items }: { items: TodoItem[] }) {
  const done = todoProgress(items);
  return (
    <Card
      title={t("計画")}
      icon={<ListChecks size={13} />}
      action={
        <span className="font-mono text-xs font-normal text-faint">
          {done}/{items.length}
        </span>
      }
      bodyClassName="gap-0 p-2.5"
    >
      <TodoListItems items={items} />
    </Card>
  );
}

/** Stable empty fallback so the trajectory memo does not rebuild. */
const EMPTY_EVENTS: RunEventPayload[] = [];

/** Chronological event list backing the Trajectory tab: every event in
 *  sequence order with a one-line summary, filterable by kind and text. */
function TrajectoryView({ points }: { points: TrajectoryPoint[] }) {
  const [kind, setKind] = useState("all");
  const [query, setQuery] = useState("");
  const kinds = useMemo(
    () => [...new Set(points.map((p) => p.kind))].sort(),
    [points],
  );
  // Elapsed is the gap from the previous event in the run's own chronology —
  // not from the previous *filtered* row, so picking a chip never changes a
  // duration. A missing/unparseable timestamp yields no entry at all: never
  // invent a "0ms" for a record whose timing is unknown.
  const elapsedBySequence = useMemo(() => {
    const elapsed = new Map<number, number>();
    let previous: number | null = null;
    for (const point of points) {
      const at = new Date(point.createdAt).getTime();
      if (!Number.isFinite(at)) continue;
      if (previous !== null && at >= previous) {
        elapsed.set(point.sequence, at - previous);
      }
      if (previous === null || at > previous) previous = at;
    }
    return elapsed;
  }, [points]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return points.filter(
      (p) =>
        (kind === "all" || p.kind === kind) &&
        (q === "" ||
          p.label.toLowerCase().includes(q) ||
          p.detail.toLowerCase().includes(q) ||
          p.kind.toLowerCase().includes(q)),
    );
  }, [points, kind, query]);

  return (
    <div className="flex flex-col gap-2">
      <div className="relative min-w-0">
        <Search
          size={12}
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-faint"
        />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("イベントを検索")}
          className="w-full rounded-md border border-line bg-inset py-1 pr-2 pl-7 text-xs text-fg placeholder:text-faint"
        />
      </div>
      {/* Chips replace the old kind `<select>`: each is a real toggle button
          with `aria-pressed` (the app's documented filter pattern), so every
          option stays a tab stop and its state is announced on the button. */}
      <div
        role="group"
        aria-label={t("種類で絞り込み")}
        className="flex flex-wrap gap-1"
      >
        <Button
          size="xs"
          selected={kind === "all"}
          onClick={() => setKind("all")}
        >
          {t("すべて")}
        </Button>
        {kinds.map((k) => (
          <Button
            key={k}
            size="xs"
            selected={kind === k}
            onClick={() => setKind(k)}
          >
            {k}
          </Button>
        ))}
      </div>
      {filtered.length === 0 ? (
        <EmptyState compact title={t("イベントはありません")} />
      ) : (
        <ol className="flex max-h-96 flex-col gap-px overflow-y-auto rounded-lg border border-line bg-surface p-1 shadow-xs">
          {filtered.map((p) => {
            const elapsed = elapsedBySequence.get(p.sequence);
            return (
              <li
                key={p.sequence}
                className="flex items-baseline gap-2 rounded-md px-1.5 py-1 text-xs"
              >
                <span className="shrink-0 font-mono text-2xs text-faint">
                  #{p.sequence}
                </span>
                <span className="shrink-0 font-mono text-2xs text-faint">
                  {new Date(p.createdAt).toLocaleTimeString()}
                </span>
                <span
                  className="min-w-0 flex-1 truncate"
                  title={p.detail || p.kind}
                >
                  <span className="font-mono font-medium text-fg">
                    {p.label}
                  </span>
                  {p.detail && (
                    <span className="text-muted"> — {p.detail}</span>
                  )}
                </span>
                {elapsed != null && (
                  <span
                    className="shrink-0 font-mono text-2xs text-faint"
                    title={t("所要時間")}
                  >
                    {formatDuration(elapsed)}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      )}
      <p className="m-0 text-xs text-faint">
        {tf("{count} 件のイベント", { count: filtered.length })}
      </p>
    </div>
  );
}

/** Export (JSONL/Markdown) and import (JSONL) for one run's event log. */
/** Toned status line: a success and a failure must not read the same. */
type Note = { text: string; tone: "success" | "danger" };

function RunIoCard({ runId }: { runId: string }) {
  const [note, setNote] = useState<Note | null>(null);
  const [busy, setBusy] = useState<"jsonl" | "md" | "import" | null>(null);
  const queryClient = useQueryClient();

  const save = async (format: "jsonl" | "md") => {
    setBusy(format);
    setNote(null);
    try {
      const content =
        format === "jsonl"
          ? await api.exportRunEventsJsonl(runId)
          : await api.exportRunMarkdown(runId);
      const ext = format === "jsonl" ? "jsonl" : "md";
      const path = await api.pickSaveFile({
        title: t("Runのエクスポート"),
        defaultName: `run-${shortId(runId)}.${ext}`,
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
      });
      if (!path) return;
      await api.saveTextFile(path, content);
      setNote({ text: t("エクスポートしました。"), tone: "success" });
    } catch (err) {
      setNote({ text: errorMessage(err) || t("エラー"), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const load = async () => {
    setBusy("import");
    setNote(null);
    try {
      const paths = await api.pickOpenFile({
        title: t("Runのインポート"),
        filters: [{ name: "JSONL", extensions: ["jsonl"] }],
      });
      const path = paths?.[0];
      if (!path) return;
      const count = await api.importRunEventsFile(runId, path);
      setNote({
        text: tf("{count} 件のイベントを取り込みました。", { count }),
        tone: "success",
      });
      void queryClient.invalidateQueries({ queryKey: ["run_events", runId] });
    } catch (err) {
      setNote({ text: errorMessage(err) || t("エラー"), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card
      title={t("エクスポート / インポート")}
      icon={<Download size={13} />}
      bodyClassName="p-2.5"
    >
      <div className="flex flex-wrap gap-1.5">
        <Button
          size="sm"
          disabled={busy !== null}
          onClick={() => void save("jsonl")}
        >
          <Download size={12} /> JSONL
        </Button>
        <Button
          size="sm"
          disabled={busy !== null}
          onClick={() => void save("md")}
        >
          <Download size={12} /> Markdown
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy !== null}
          onClick={() => void load()}
        >
          <Upload size={12} /> {t("取り込み")}
        </Button>
      </div>
      {note && (
        <Alert tone={note.tone} className="m-0 mt-2 text-xs">
          {note.text}
        </Alert>
      )}
    </Card>
  );
}

function safeJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2) ?? "";
  return text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
}

/** Right-panel activity view: live run or a historical run's replayed events. */
export function ActivityPanel({
  embedded = false,
}: { embedded?: boolean } = {}) {
  const conversationId = useUi((s) => s.conversationId);
  const liveEntry = useRunEvents((s) =>
    conversationId ? s.byConversation[conversationId] : undefined,
  );
  const liveRunId = liveEntry?.runId ?? null;
  const liveTimeline = liveEntry?.timeline ?? null;
  const activityRunId = useUi((s) => s.activityRunId);
  const closeRightPanel = useUi((s) => s.closeRightPanel);
  const setActivityRunId = useUi((s) => s.setActivityRunId);

  const runId = activityRunId ?? liveRunId;
  const isLive = runId != null && runId === liveRunId;
  const startRun = useRunEvents((s) => s.startRun);
  const activeConversationId = conversationId;
  const queryClient = useQueryClient();

  const history = useQuery({
    queryKey: ["run_events", runId],
    queryFn: () => api.listRunEvents(runId!),
    enabled: !!runId && !isLive,
    staleTime: Infinity,
  });

  const [revertNote, setRevertNote] = useState<Note | null>(null);
  const { confirm, dialog } = useConfirm();
  const workspaceChanges = useQuery({
    queryKey: ["run_workspace_changes", runId],
    queryFn: () => api.runWorkspaceChanges(runId!),
    enabled: !!runId && !isLive,
    staleTime: 5_000,
  });
  const revert = useMutation({
    mutationFn: (id: string) => api.revertRunWorkspace(id),
    onSuccess: (count) => {
      setRevertNote({
        text: tf("{count} 件のファイルを実行前の内容に戻しました。", {
          count,
        }),
        tone: "success",
      });
      void queryClient.invalidateQueries({ queryKey: ["file_diff"] });
      void queryClient.invalidateQueries({ queryKey: ["git_status"] });
      void queryClient.invalidateQueries({
        queryKey: ["run_workspace_changes", runId],
      });
      void queryClient.invalidateQueries({ queryKey: ["checkpoints", runId] });
    },
    onError: (error) =>
      setRevertNote({
        text: errorMessage(error) || t("エラー"),
        tone: "danger",
      }),
  });
  const revertPaths = useMutation({
    mutationFn: (paths: string[]) => api.revertRunWorkspacePaths(runId!, paths),
    onSuccess: (count) => {
      setRevertNote({
        text: tf("{count} 件のファイルを実行前の内容に戻しました。", {
          count,
        }),
        tone: "success",
      });
      void queryClient.invalidateQueries({ queryKey: ["file_diff"] });
      void queryClient.invalidateQueries({ queryKey: ["git_status"] });
      void queryClient.invalidateQueries({
        queryKey: ["run_workspace_changes", runId],
      });
    },
    onError: (error) =>
      setRevertNote({
        text: errorMessage(error) || t("エラー"),
        tone: "danger",
      }),
  });
  const checkpoints = useQuery({
    queryKey: ["checkpoints", runId],
    queryFn: () => api.listCheckpoints(runId!),
    enabled: !!runId && !isLive,
    staleTime: Infinity,
  });

  // Replaying the persisted log is O(events), and this component also
  // subscribes to the live stream — so doing it in the render body meant that
  // viewing one run while another streamed re-folded the whole history on
  // every 60ms flush.
  const replayed = useMemo(
    () => (history.data ? reduceRunEvents(runId!, history.data) : null),
    [history.data, runId],
  );
  const timeline = isLive ? liveTimeline : replayed;
  const empty = !runId || (timeline && timeline.tools.length === 0);

  // Trajectory tab: raw chronology for the timeline view. Live runs read the
  // bounded buffer the store keeps per run; finished runs read the persisted
  // history query both tabs already share.
  const [tab, setTab] = useState<"activity" | "trajectory">("activity");
  // Same WAI-ARIA tab model as the right-panel switcher: arrows wrap, Home/End
  // jump to the ends, and only the selected tab is in the Tab order.
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const tabIds = ["activity", "trajectory"] as const;
  const { onKeyDown, tabIndexFor } = useTablistKeyboard({
    listRef: tablistRef,
    activeId: tab,
    liveIds: tabIds,
    onSelect: (id) => {
      if (id === "activity" || id === "trajectory") setTab(id);
    },
  });
  const liveEvents = liveEntry?.events ?? EMPTY_EVENTS;
  const rawEvents = isLive ? liveEvents : (history.data ?? EMPTY_EVENTS);
  const points = useMemo(
    () => (runId ? buildTrajectory(rawEvents) : []),
    [runId, rawEvents],
  );

  // Resuming a checkpoint used to reject unhandled: the button never disabled
  // and the panel silently stayed on the pre-resume snapshot.
  const [resumingId, setResumingId] = useState<string | null>(null);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const resumeFromCheckpoint = async (id: string, checkpointId: string) => {
    setResumingId(checkpointId);
    setResumeError(null);
    try {
      await api.resumeRun({
        id,
        from_checkpoint: checkpointId,
        unknown_actions: [],
      });
      // Track the resumed run. Without this every event it emitted was dropped
      // (`run_id !== liveRunId`) and the history query — `staleTime: Infinity`
      // — was never refetched, so the panel froze on the pre-resume snapshot.
      startRun(id, activeConversationId);
      void queryClient.invalidateQueries({ queryKey: ["run_events", id] });
      void queryClient.invalidateQueries({ queryKey: ["checkpoints", id] });
    } catch (err) {
      setResumeError(errorMessage(err) || t("エラー"));
    } finally {
      setResumingId(null);
    }
  };

  return (
    <>
      {!embedded && (
        <PanelHeader
          icon={<Wrench size={14} />}
          title={t("このRunのアクティビティ")}
          trailing={runId ? <Badge size="sm">{shortId(runId)}</Badge> : null}
          onClose={() => {
            setActivityRunId(null);
            closeRightPanel();
          }}
        />
      )}

      {/* `[&>*]:shrink-0` (part of `PANEL_BODY`) is load-bearing. This column has
          a definite height (it scrolls), so its children are flex items that
          shrink to fit it — and a child with `overflow: hidden`, which every
          `Card` has, has no automatic minimum size to fall back on. The cards
          were silently squashed and cut off instead of the column scrolling. */}
      <div className={PANEL_BODY}>
        {runId && (
          <div
            ref={tablistRef}
            className="flex gap-1 rounded-lg border border-line bg-inset p-0.5"
            role="tablist"
            aria-label={t("アクティビティ")}
            aria-orientation="horizontal"
            tabIndex={-1}
            onKeyDown={onKeyDown}
          >
            {(
              [
                ["activity", t("アクティビティ")],
                ["trajectory", t("時系列")],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                id={`activity-tab-${key}`}
                data-tab={key}
                tabIndex={tabIndexFor(key)}
                aria-selected={tab === key}
                aria-controls="activity-panel-body"
                onClick={() => setTab(key)}
                className={cn(
                  "flex-1 rounded-md px-2 py-1 text-xs transition-colors",
                  tab === key
                    ? "bg-surface font-medium text-fg shadow-xs"
                    : "text-faint hover:text-muted",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <div
          id="activity-panel-body"
          role={runId ? "tabpanel" : undefined}
          aria-labelledby={runId ? `activity-tab-${tab}` : undefined}
          className="flex min-w-0 flex-col gap-3 [&>*]:shrink-0"
        >
          {tab === "trajectory" ? (
            <>
              {runId && <TrajectoryView points={points} />}
              {runId && <RunIoCard runId={runId} />}
            </>
          ) : (
            <>
              {runId && !history.isError && !timeline && (
                <ListSkeleton rows={1} />
              )}
              {runId && history.isError && <ErrorBox error={history.error} />}
              {resumeError && <ErrorBox error={resumeError} />}
              {empty && (
                <EmptyState compact title={t("アクティビティはありません")} />
              )}

              {runId && timeline && timeline.tools.length > 0 && (
                <div className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface shadow-xs">
                  {timeline.tools.map((tool) => (
                    <ToolRow key={tool.id} tool={tool} />
                  ))}
                </div>
              )}

              {runId && timeline && timeline.todos.length > 0 && (
                <TodoList items={timeline.todos} />
              )}

              {runId && timeline && timeline.contextCompactions.length > 0 && (
                <ContextCompactionNotice items={timeline.contextCompactions} />
              )}

              {runId && timeline?.verificationFailed && (
                <Card
                  className="border-danger"
                  title={t("検証に失敗しました")}
                  icon={<ShieldAlert size={13} className="text-danger" />}
                  bodyClassName="p-2.5"
                >
                  <p className="m-0 text-xs text-muted">
                    {timeline.verificationFailed}
                  </p>
                </Card>
              )}

              {runId &&
                timeline?.verification &&
                !timeline.verificationFailed && (
                  <Card
                    title={t("変更の確認中")}
                    icon={<ShieldAlert size={13} />}
                    bodyClassName="p-2.5"
                  >
                    <p className="m-0 text-xs text-muted">
                      {timeline.verification.reason ||
                        timeline.verification.tool}
                    </p>
                  </Card>
                )}

              {runId && !isLive && (checkpoints.data?.length ?? 0) > 0 && (
                <Card
                  title={t("チェックポイント")}
                  icon={<History size={13} />}
                  bodyClassName="gap-0 p-0"
                >
                  <ul className="flex flex-col divide-y divide-line">
                    {(checkpoints.data ?? []).map((c) => (
                      <li
                        key={c.id}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5"
                      >
                        <span className="flex items-center gap-1.5 text-xs text-muted">
                          <Clock3 size={13} /> {t("ステップ")} {c.step_index}
                        </span>
                        <Button
                          size="sm"
                          disabled={resumingId === c.id}
                          onClick={() => void resumeFromCheckpoint(runId, c.id)}
                        >
                          <RotateCcw size={12} /> {t("再開")}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </Card>
              )}

              {runId && !isLive && (
                <Card
                  title={t("実行の取り消し")}
                  icon={<Undo2 size={13} />}
                  bodyClassName="p-2.5"
                >
                  <p className="m-0 text-xs text-muted">
                    {workspaceChanges.data?.available
                      ? t(
                          "このRunの変更をGitのスナップショットまで戻します。edit / files に加え、ターミナルが作成・変更したファイルも対象です。Run終了後に手で加えた変更も失われます。",
                        )
                      : t(
                          "このRunが edit / files で変更したファイルを、実行前の内容に戻します。ターミナル経由の変更は対象外です。",
                        )}
                  </p>
                  {workspaceChanges.data?.available &&
                    workspaceChanges.data.files.length > 0 && (
                      <details className="group text-xs">
                        <summary className="cursor-pointer list-none text-faint transition-colors hover:text-muted">
                          {tf("{count} 件の変更を確認", {
                            count: workspaceChanges.data.files.length,
                          })}
                        </summary>
                        <ul className="mt-1 flex max-h-40 list-none flex-col gap-0.5 overflow-y-auto p-0 font-mono text-2xs text-muted">
                          {workspaceChanges.data.files.map((file) => (
                            <li
                              key={file.path}
                              className="flex items-center gap-1.5"
                            >
                              <span className="w-4 shrink-0 text-faint">
                                {file.status}
                              </span>
                              <span
                                className="min-w-0 flex-1 truncate"
                                title={file.path}
                              >
                                {file.path}
                              </span>
                              <Button
                                variant="ghost"
                                size="xs"
                                className="shrink-0 gap-1 px-1.5 text-2xs"
                                disabled={revertPaths.isPending}
                                title={tf("{path} を実行前に戻す", {
                                  path: file.path,
                                })}
                                onClick={async () => {
                                  if (
                                    await confirm({
                                      title:
                                        t(
                                          "このファイルの変更を取り消しますか？",
                                        ),
                                      description: t(
                                        "選択したファイルだけを実行前の内容に戻します。Run終了後にこのファイルへ手で加えた変更も失われます。",
                                      ),
                                      confirmLabel: t("戻す"),
                                      tone: "danger",
                                    })
                                  ) {
                                    revertPaths.mutate([file.path]);
                                  }
                                }}
                              >
                                <Undo2 size={11} aria-hidden="true" />
                                {t("戻す")}
                              </Button>
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  <Button
                    variant="ghost-danger"
                    size="sm"
                    disabled={revert.isPending}
                    onClick={async () => {
                      if (
                        await confirm({
                          title: t("このRunの変更を取り消しますか？"),
                          description: t(
                            "実行前の内容に上書きします。取り消し後に手で加えた変更も失われます。",
                          ),
                          confirmLabel: t("取り消す"),
                          tone: "danger",
                        })
                      ) {
                        revert.mutate(runId);
                      }
                    }}
                  >
                    <Undo2 size={12} /> {t("実行前の状態に戻す")}
                  </Button>
                  {revertNote && (
                    <Alert tone={revertNote.tone} className="m-0 text-xs">
                      {revertNote.text}
                    </Alert>
                  )}
                  {dialog}
                </Card>
              )}
              {runId && <RunIoCard runId={runId} />}
            </>
          )}
        </div>
      </div>
    </>
  );
}
