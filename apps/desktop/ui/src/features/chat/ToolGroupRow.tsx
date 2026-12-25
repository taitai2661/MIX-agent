import { memo, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, CircleAlert, GitMerge, Undo2 } from "lucide-react";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { useActiveRoot } from "@/lib/queries";
import { useToasts } from "@/lib/toast";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/dialog";
import { t, tf } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import {
  groupTools,
  shortToolLabel,
  toolPreview,
  type ToolActivity,
  type ToolGroup,
} from "@/lib/runEvents";
import { Spinner } from "@/components/ui/spinner";
import { ErrorBadge } from "@/components/shared";

export function groupStatus(
  tools: ToolActivity[],
): "running" | "error" | "done" {
  if (tools.some((tool) => tool.status === "error")) return "error";
  if (tools.some((tool) => tool.status === "running")) return "running";
  return "done";
}

/** `shortToolLabel()` のラベルから、辞書に実際に登録されている日本語キーへ
 *  の対応表。`toolLabel.*` は辞書に存在せず英語で生キーが出ていたため、
 *  既存キーへ写像する (Grep は辞書に無いのでフォールバックのまま)。 */
export const TOOL_LABEL_I18N: Record<string, string> = {
  Shell: "ターミナル",
  "編集": "編集",
  "書き込み": "書き込み",
  "読み込み": "読み込み",
  Grep: "Grep",
  "検索": "検索",
  "ブラウザ": "ブラウザ",
  "計画": "計画",
};

export function translateToolLabel(label: string): string {
  return t(TOOL_LABEL_I18N[label] ?? label);
}

const statusText = {
  running: "実行中",
  error: "失敗",
  done: "使用済み",
} as const;

function ToolGroupRow({
  group,
  userOpen,
  onOpenChange,
}: {
  group: ToolGroup;
  userOpen?: boolean | null;
  onOpenChange?: (open: boolean) => void;
}) {
  const [localOpen, setLocalOpen] = useState<boolean | null>(null);
  const effectiveUserOpen = userOpen !== undefined ? userOpen : localOpen;
  const setUserOpen = (open: boolean) => {
    if (onOpenChange) onOpenChange(open);
    else setLocalOpen(open);
  };
  const status = groupStatus(group.tools);
  const labels: string[] = [];
  for (const tool of group.tools) {
    const label = shortToolLabel(tool);
    if (!labels.includes(label)) labels.push(label);
  }
  // 同じ種類のプレビューは「読み込み a, b」のように1行へ畳む。
  const previewLines: { label: string; text: string }[] = [];
  for (const label of labels) {
    const texts = group.tools
      .filter((tool) => shortToolLabel(tool) === label)
      .flatMap((tool) => {
        const preview = toolPreview(tool);
        return preview ? [preview] : [];
      });
    if (texts.length > 0) previewLines.push({ label, text: texts.join(", ") });
  }
  const errors = group.tools.flatMap((tool) =>
    tool.error ? [{ id: tool.id, error: tool.error }] : [],
  );
  const hasWorktreeMerges = group.tools.some(
    (tool) => extractWorktreePatches(tool).length > 0,
  );
  const expandable =
    previewLines.length > 0 || errors.length > 0 || hasWorktreeMerges;
  const open = effectiveUserOpen ?? (status !== "done" || errors.length > 0);

  const marker =
    status === "running" ? (
      <Spinner size={11} />
    ) : status === "error" ? (
      <CircleAlert size={11} className="text-danger" aria-hidden="true" />
    ) : (
      <Check size={11} className="text-success" aria-hidden="true" />
    );

  const row = (
    <>
      <span className="w-5 shrink-0 text-end font-mono text-2xs text-faint tabular-nums">
        {group.startIndex}
      </span>
      <span className="grid size-4 shrink-0 place-items-center">{marker}</span>
      <span
        className={cn(
          "min-w-0 truncate font-medium",
          status === "running"
            ? "text-brand"
            : status === "error"
              ? "text-danger"
              : "text-muted",
        )}
      >
        {labels.map((label) => translateToolLabel(label)).join(t("、"))}
      </span>
      <span
        className={cn(
          "shrink-0 text-2xs",
          status === "error" ? "font-medium text-danger" : "text-faint",
        )}
      >
        {t(statusText[status])}
      </span>
    </>
  );

  return (
    <li>
      {expandable ? (
        <details
          open={open}
          onToggle={(e) => setUserOpen((e.target as HTMLDetailsElement).open)}
          className="group/step"
        >
          <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md px-1.5 py-1.5 text-xs transition-colors duration-(--duration-feedback) hover:bg-hover [&::-webkit-details-marker]:hidden">
            {row}
            <ChevronDown
              size={12}
              aria-hidden="true"
              className="ms-auto shrink-0 text-faint transition-transform duration-(--duration-feedback) ease-(--ease) group-open/step:rotate-180"
            />
          </summary>
          <div className="ms-5 mb-1.5 mt-0.5 flex flex-col gap-1.5 border-s border-line pb-0.5 ps-3">
            {previewLines.map((line) => (
              <p
                key={line.label}
                className="m-0 flex items-baseline gap-2 text-xs leading-5 break-all"
              >
                <span className="shrink-0 text-2xs text-muted">
                  {translateToolLabel(line.label)}
                </span>
                <span className="min-w-0 flex-1 font-mono text-2xs text-fg">
                  {line.text}
                </span>
              </p>
            ))}
            {errors.map((item) => (
              <ErrorBadge key={item.id} error={item.error} />
            ))}
            <WorktreeMerges tools={group.tools} />
          </div>
        </details>
      ) : (
        <div className="flex items-center gap-2 px-1.5 py-1.5 text-xs">
          {row}
        </div>
      )}
    </li>
  );
}

/** スクショ風のフラットなツール行。「4 編集 使用済み」「9 読み込み、Shell、Grep」。 */
export const ToolGroups = memo(function ToolGroups({
  tools,
}: {
  tools: ToolActivity[];
}) {
  const groups = groupTools(tools);
  // グループ再分割で開閉が飛ばないよう、key=先頭id で親にリフトする。
  const [openMap, setOpenMap] = useState<Map<string, boolean>>(new Map());
  if (groups.length === 0) return null;
  return (
    <ol className="m-0 flex list-none flex-col gap-px p-0">
      {groups.map((group) => {
        const key = group.tools[0].id;
        return (
          <ToolGroupRow
            key={key}
            group={group}
            userOpen={openMap.has(key) ? openMap.get(key)! : null}
            onOpenChange={(open) =>
              setOpenMap((prev) => {
                const next = new Map(prev);
                next.set(key, open);
                return next;
              })
            }
          />
        );
      })}
    </ol>
  );
});

interface WorktreePatch {
  key: string;
  agent: string;
  files: string[];
  diff: string;
  mergeable: boolean | null;
}

function extractWorktreePatches(tool: ToolActivity): WorktreePatch[] {
  if (tool.name !== "agent" || tool.status !== "done") return [];
  const result = tool.result;
  if (!result || typeof result !== "object") return [];
  const results = (result as { results?: unknown }).results;
  if (!Array.isArray(results)) return [];
  const patches: WorktreePatch[] = [];
  results.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const record = item as Record<string, unknown>;
    const diff = typeof record.diff === "string" ? record.diff : "";
    if (!diff.trim()) return;
    const files = Array.isArray(record.changed_files)
      ? record.changed_files.filter((f): f is string => typeof f === "string")
      : [];
    patches.push({
      key: `${tool.id}:${index}`,
      agent: typeof record.agent === "string" ? record.agent : tool.name,
      files,
      diff,
      mergeable:
        typeof record.mergeable === "boolean" ? record.mergeable : null,
    });
  });
  return patches;
}

/** Isolated sub-agent worktree diffs with an explicit Apply action. The agent
 *  tool never merges by itself, so this is where the parent user does. */
const WorktreeMerges = memo(function WorktreeMerges({
  tools,
}: {
  tools: ToolActivity[];
}) {
  const root = useActiveRoot();
  const queryClient = useQueryClient();
  const pushToast = useToasts((s) => s.push);
  const { confirm, dialog } = useConfirm();
  const storageKey = root ? `mix-agent-worktree-applied:${root}` : "";
  const [applied, setApplied] = useState<Set<string>>(() =>
    readApplied(storageKey),
  );
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [failed, setFailed] = useState<Record<string, string>>({});
  const patches = tools.flatMap(extractWorktreePatches);

  useEffect(() => {
    setApplied(readApplied(storageKey));
  }, [storageKey]);

  if (!root || patches.length === 0) return null;

  const clearFailed = (key: string) => {
    setFailed((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const apply = async (patch: WorktreePatch) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(patch.key);
    try {
      const ok = await confirm({
        title: t("変更を取り込みますか？"),
        description: tf(
          "サブエージェントの変更をワークスペースに適用します: {files}",
          { files: patch.files.join(", ") || patch.agent },
        ),
        confirmLabel: t("取り込む"),
      });
      if (!ok) return;
      clearFailed(patch.key);
      await api.gitApplyPatch(root, patch.diff, { reverse: false });
      setApplied((prev) => {
        const next = new Set(prev).add(patch.key);
        return next;
      });
      const next = new Set(applied).add(patch.key);
      if (!writeApplied(storageKey, next)) {
        setFailed((prev) => ({
          ...prev,
          [patch.key]: t(
            "適用状態を保存できませんでした。再起動後に状態を確認してください",
          ),
        }));
      }
      pushToast({ message: t("サブエージェントの変更を取り込みました") });
      void queryClient.invalidateQueries({ queryKey: ["git_status"] });
      void queryClient.invalidateQueries({ queryKey: ["git_diff"] });
    } catch (err) {
      setFailed((prev) => ({ ...prev, [patch.key]: errorMessage(err) }));
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const unapply = async (patch: WorktreePatch) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(patch.key);
    try {
      clearFailed(patch.key);
      await api.gitApplyPatch(root, patch.diff, { reverse: true });
      setApplied((prev) => {
        const next = new Set(prev);
        next.delete(patch.key);
        return next;
      });
      const next = new Set(applied);
      next.delete(patch.key);
      if (!writeApplied(storageKey, next)) {
        setFailed((prev) => ({
          ...prev,
          [patch.key]: t(
            "適用状態を保存できませんでした。再起動後に状態を確認してください",
          ),
        }));
      }
      pushToast({ message: t("取り込みを取り消しました") });
      void queryClient.invalidateQueries({ queryKey: ["git_status"] });
      void queryClient.invalidateQueries({ queryKey: ["git_diff"] });
    } catch (err) {
      setFailed((prev) => ({ ...prev, [patch.key]: errorMessage(err) }));
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  return (
    <div className="mt-1 flex flex-col gap-1.5 rounded-md border border-line bg-inset/60 p-2">
      {dialog}
      <p className="m-0 flex items-center gap-1.5 text-2xs font-medium text-muted">
        <GitMerge size={11} aria-hidden="true" />
        {t("サブエージェントの変更（worktree）")}
      </p>
      {patches.map((patch) => {
        const done = applied.has(patch.key);
        const error = failed[patch.key];
        return (
          <div key={patch.key} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate font-mono text-2xs text-fg">
                {patch.agent}
                {patch.files.length > 0 && (
                  <span className="text-faint">
                    {" · "}
                    {patch.files.join(", ")}
                  </span>
                )}
              </span>
              {patch.mergeable === false && !done && (
                <span className="text-2xs text-warning">
                  {t("競合の可能性")}
                </span>
              )}
              {done ? (
                <>
                  <span className="inline-flex items-center gap-1 text-2xs text-success">
                    <Check size={11} aria-hidden="true" />
                    {t("取り込み済み")}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy !== null}
                    onClick={() => void unapply(patch)}
                    title={t("取り込みを取り消す")}
                    aria-label={t("取り込みを取り消す")}
                  >
                    <Undo2 size={11} aria-hidden="true" />
                  </Button>
                </>
              ) : (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => void apply(patch)}
                >
                  {busy === patch.key ? t("適用中…") : t("変更を取り込む")}
                </Button>
              )}
            </div>
            <details className="group/diff text-2xs">
              <summary className="cursor-pointer select-none text-muted">
                {t("差分を表示")}
              </summary>
              <pre className="stable-scroll mt-1 max-h-48 overflow-auto rounded-md border border-line bg-bg p-2 font-mono text-2xs whitespace-pre text-fg">
                {patch.diff}
              </pre>
            </details>
            {error && (
              <p className="m-0 text-2xs break-words text-danger">{error}</p>
            )}
          </div>
        );
      })}
    </div>
  );
});

function readApplied(storageKey: string): Set<string> {
  if (!storageKey || typeof localStorage === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(storageKey);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

function writeApplied(storageKey: string, applied: Set<string>): boolean {
  if (!storageKey || typeof localStorage === "undefined") return false;
  try {
    localStorage.setItem(storageKey, JSON.stringify([...applied]));
    return true;
  } catch {
    return false;
  }
}
