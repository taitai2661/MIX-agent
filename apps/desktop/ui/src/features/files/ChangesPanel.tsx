import { memo, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Columns2,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  Minus,
  Plus,
  Rows,
  Undo2,
} from "lucide-react";
import { api } from "@/lib/api";
import { t, tf } from "@/lib/i18n";
import { isImeComposing } from "@/lib/ime";
import { useToasts } from "@/lib/toast";
import { useUi } from "@/lib/ui";
import {
  collapseWhitespace,
  DiffLines,
  parseUnifiedDiff,
} from "@/features/chat/DiffView";
import { GitMenu } from "./GitMenu";
import { useActiveRoot, useGitStatus } from "@/lib/queries";
import { ListRow, PanelHeader, PANEL_BODY } from "@/components/layout";
import { Button } from "@/components/ui/button";
import {
  EmptyState,
  ErrorAlert,
  ErrorBadge,
  ErrorBox,
  ListSkeleton,
} from "@/components/shared";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useConfirm,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/input";
import { Segmented, SegmentedOption } from "@/components/ui/segmented";
import { GitStatusBadge } from "@/components/ui/status";
import { gitStatusLabel, gitStatusLetter, gitStatusTone } from "@/lib/git";

type Scope = "unstaged" | "staged";

/** Rendering every file in a large diff froze the panel; the rest is reported
 *  with an explicit omission count instead of silently disappearing. */
const MAX_DIFF_BLOCKS = 50;

/** Which side of git's XY pair belongs to the selected list. Older backend
 *  builds only sent the trimmed two-letter status, so fall back to that. */
export function entryMatchesScope(
  entry: { status: string; index_status?: string; worktree_status?: string },
  scope: Scope,
): boolean {
  const trimmed = entry.status.trim();
  const index = entry.index_status ?? trimmed.slice(0, 1);
  const worktree = entry.worktree_status ?? trimmed.slice(-1);
  if (scope === "staged") return index !== " " && index !== "?" && index !== "";
  return worktree !== " " || entry.status.includes("?");
}

/** Render a `git diff` payload: split into per-file blocks for headers. */
export const GitDiffBody = memo(function GitDiffBody({
  unified,
  root,
  scope,
}: {
  unified: string;
  root?: string | null;
  scope?: Scope;
}) {
  const { blocks, omitted } = useMemo(() => {
    const seen = new Map<string, number>();
    const all = unified.split(/^diff --git /m).filter((b) => b.trim());
    return {
      blocks: all.slice(0, MAX_DIFF_BLOCKS).map((block) => {
        // `GitDiffBlock` keeps local state (split view, expansion). An index
        // key moved that state to another file whenever a file was added or
        // removed above it. Derive the key from the diff header instead.
        const header = block.split("\n")[0] ?? "";
        const path = header.match(/b\/(.+?)(?:\s|$)/)?.[1] ?? header;
        const occurrence = (seen.get(path) ?? 0) + 1;
        seen.set(path, occurrence);
        return { key: occurrence > 1 ? `${path}#${occurrence}` : path, block };
      }),
      omitted: Math.max(0, all.length - MAX_DIFF_BLOCKS),
    };
  }, [unified]);
  if (!unified.trim()) {
    return <EmptyState title={t("差分はありません")} />;
  }
  return (
    <div className="flex flex-col gap-2.5">
      {omitted > 0 && (
        <p className="m-0 text-xs text-faint">
          {tf("{count}件を省略しました", { count: omitted })}
        </p>
      )}
      {blocks.map(({ key, block }) => (
        <GitDiffBlock key={key} block={block} root={root} scope={scope} />
      ))}
    </div>
  );
});

/**
 * Split one file block into its shared header and each hunk body.
 *
 * `git apply` needs the file header (`diff --git …`, mode/index, ---/+++) plus
 * exactly one `@@` body. Keeping the raw text (rather than re-rendering from
 * the parsed lines) preserves "\ No newline at end of file" and any extended
 * header lines the UI does not understand.
 */
export function splitDiffHunks(block: string): {
  header: string;
  hunks: string[];
} {
  const lines = block.split("\n");
  const first = lines.findIndex((line) => line.startsWith("@@"));
  if (first < 0) return { header: `diff --git ${block}`, hunks: [] };
  const header = `diff --git ${lines.slice(0, first).join("\n")}`;
  const hunks: string[] = [];
  let current: string[] = [];
  for (const line of lines.slice(first)) {
    if (line.startsWith("@@") && current.length > 0) {
      hunks.push(current.join("\n"));
      current = [];
    }
    current.push(line);
  }
  if (current.length > 0) hunks.push(current.join("\n"));
  return { header, hunks };
}

const GitDiffBlock = memo(function GitDiffBlock({
  block,
  root,
  scope,
}: {
  block: string;
  root?: string | null;
  scope?: Scope;
}) {
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [split, setSplit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const label = useMemo(() => {
    const firstLine = block.split("\n")[0];
    const pathMatch = /\b(?:a|b)\/(.+?)\s+b\/(.+)$/.exec(firstLine);
    return pathMatch ? pathMatch[2] : firstLine.trim();
  }, [block]);

  const { lines, capped } = useMemo(() => {
    const parsed = parseUnifiedDiff(`diff --git ${block}`);
    return { lines: parsed.slice(0, 2000), capped: parsed.length > 2000 };
  }, [block]);
  const [hideSpace, setHideSpace] = useState(false);
  const compact = useMemo(() => collapseWhitespace(lines), [lines]);
  const hunks = useMemo(() => splitDiffHunks(block), [block]);

  const handleRestore = async () => {
    if (!root || busy) return;
    const ok = await confirm({
      title: t("変更を元に戻す"),
      description: `${label} ${t("の未コミット変更を破棄します。元に戻せません。")}`,
      confirmLabel: t("元に戻す"),
      tone: "danger",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await api.gitRestore(root, label, scope === "staged");
      void queryClient.invalidateQueries({ queryKey: ["git_status"] });
      void queryClient.invalidateQueries({ queryKey: ["git_diff"] });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRevertHunk = async (index: number) => {
    if (!root || busy) return;
    const hunk = hunks.hunks[index];
    if (!hunk) return;
    const ok = await confirm({
      title: t("この差分を元に戻す"),
      description: t("このハンクだけを元に戻します。ほかの変更は残ります。"),
      confirmLabel: t("元に戻す"),
      tone: "danger",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await api.gitApplyPatch(root, `${hunks.header}\n${hunk}\n`, {
        reverse: true,
        // Reverting a staged hunk must touch the index only; the working tree
        // still contains the change, so it simply becomes unstaged.
        cached: scope === "staged",
      });
      void queryClient.invalidateQueries({ queryKey: ["git_status"] });
      void queryClient.invalidateQueries({ queryKey: ["git_diff"] });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleStage = async () => {
    if (!root || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.gitStage(root, label, scope === "staged");
      void queryClient.invalidateQueries({ queryKey: ["git_status"] });
      void queryClient.invalidateQueries({ queryKey: ["git_diff"] });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface p-2 shadow-xs">
      <div className="flex items-center justify-between gap-1.5 border-b border-line pb-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <FileDiff size={13} className="shrink-0 text-muted" />
          <span
            className="min-w-0 truncate font-mono text-xs font-medium text-fg"
            title={label}
          >
            {label}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setSplit(!split)}
            title={split ? t("統合表示") : t("2画面並列表示")}
            aria-label={split ? t("統合表示") : t("2画面並列表示")}
          >
            {split ? <Rows size={12} /> : <Columns2 size={12} />}
          </Button>
          {root && (
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={busy}
                onClick={() => void handleStage()}
                title={
                  scope === "staged" ? t("ステージ解除") : t("ステージに追加")
                }
                aria-label={
                  scope === "staged" ? t("ステージ解除") : t("ステージに追加")
                }
              >
                {scope === "staged" ? <Minus size={12} /> : <Plus size={12} />}
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={busy}
                onClick={() => void handleRestore()}
                title={t("変更を元に戻す")}
                aria-label={t("変更を元に戻す")}
                className="hover:text-danger"
              >
                <Undo2 size={12} />
              </Button>
            </>
          )}
        </div>
      </div>
      {error !== null && (
        <div className="px-1">
          <ErrorBadge error={error} />
        </div>
      )}
      {!capped && compact.count > 0 && (
        <label className="flex items-center gap-1 text-xs">
          <input
            type="checkbox"
            checked={hideSpace}
            onChange={(e) => setHideSpace(e.target.checked)}
          />
          {tf("空白・改行のみの変更を隠す（{count}行）", {
            count: compact.count,
          })}
        </label>
      )}
      <DiffLines
        lines={hideSpace && !capped ? compact.result : lines}
        split={split}
        hunkAction={
          root && !(hideSpace && compact.count && !capped)
            ? (index) => (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  disabled={busy}
                  onClick={() => void handleRevertHunk(index)}
                  title={t("この差分を元に戻す")}
                  aria-label={t("この差分を元に戻す")}
                  className="shrink-0 text-muted hover:text-danger"
                >
                  <Undo2 size={10} />
                </Button>
              )
            : undefined
        }
      />
      {capped && (
        <p className="text-xs text-faint">
          {t("大きな差分のため先頭2000行のみ表示します")}
        </p>
      )}
      {dialog}
    </div>
  );
});

/** Right-panel list of git changes with a per-file diff drill-down. */
export function ChangesPanel({
  embedded = false,
}: { embedded?: boolean } = {}) {
  const root = useActiveRoot();
  const closeRightPanel = useUi((s) => s.closeRightPanel);
  const setView = useUi((s) => s.setView);
  const gitDiffPath = useUi((s) => s.gitDiffPath);
  const setGitDiffPath = useUi((s) => s.setGitDiffPath);
  const [scope, setScope] = useState<Scope>("unstaged");
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const pushToast = useToasts((s) => s.push);
  const queryClient = useQueryClient();

  // The changes list needs one row per file, including files inside untracked
  // directories; the tree and titlebar use the collapsed (`-unormal`) form.
  const status = useGitStatus(root, true);
  const stagedCount = (status.data?.entries ?? []).filter((entry) =>
    entryMatchesScope(entry, "staged"),
  ).length;

  const stagedFiles = (status.data?.entries ?? []).filter((entry) =>
    entryMatchesScope(entry, "staged"),
  );
  const commitDiff = useQuery({
    queryKey: ["git_diff", root, "staged", null],
    queryFn: () => api.gitDiff(root!, "staged", null),
    enabled: !!root && commitOpen,
  });
  const commit = useMutation({
    mutationFn: () => api.gitCommit(root!, commitMessage.trim()),
    onSuccess: () => {
      setCommitOpen(false);
      setCommitMessage("");
      pushToast({ message: t("コミットしました") });
      void queryClient.invalidateQueries({ queryKey: ["git_status"] });
      void queryClient.invalidateQueries({ queryKey: ["git_diff"] });
    },
  });

  const diff = useQuery({
    queryKey: ["git_diff", root, scope, gitDiffPath],
    queryFn: () => api.gitDiff(root!, scope, gitDiffPath),
    enabled: !!root && !!gitDiffPath,
    staleTime: 5_000,
  });

  // Closing a preview/panel closes it. Swapping to Activity made the X look
  // like it had opened something else, and left the panel occupying width.
  const close = closeRightPanel;

  if (!root) {
    return (
      <>
        {!embedded && (
          <PanelHeader
            icon={<GitBranch size={14} />}
            title={t("変更")}
            onClose={close}
          />
        )}
        <div className={PANEL_BODY}>
          <EmptyState
            title={t("プロジェクトにフォルダを設定してください")}
            action={
              <Button size="sm" onClick={() => setView("projects")}>
                {t("プロジェクト")}
              </Button>
            }
          />
        </div>
      </>
    );
  }

  if (gitDiffPath) {
    return (
      <>
        <PanelHeader
          icon={<GitBranch size={14} />}
          title={gitDiffPath}
          onClose={close}
          onBack={() => setGitDiffPath(null)}
        />
        <div className={PANEL_BODY}>
          {diff.isPending ? (
            <ListSkeleton rows={1} />
          ) : diff.isError ? (
            <ErrorAlert error={diff.error} />
          ) : !diff.data?.available ? (
            <ErrorBox
              error={diff.data?.unified_diff || t("git を利用できません")}
            />
          ) : diff.data.unified_diff.trim() ? (
            <GitDiffBody
              unified={diff.data.unified_diff}
              root={root}
              scope={scope}
            />
          ) : (
            <EmptyState
              title={t("差分はありません")}
              sub={t("未追跡ファイルは差分に含まれません")}
            />
          )}
        </div>
      </>
    );
  }

  // The scope control chooses which set of changes is listed. It used to only
  // change the diff/stage actions, so both tabs showed every file; clicking an
  // unstaged row in the staged tab then produced an empty diff.
  const entries = (status.data?.entries ?? []).filter((entry) =>
    entryMatchesScope(entry, scope),
  );
  return (
    <>
      {!embedded && (
        <PanelHeader
          icon={<GitBranch size={14} />}
          title={t("変更")}
          onClose={close}
        />
      )}
      <div className={PANEL_BODY}>
        <div className="flex min-w-0 items-center gap-1.5">
          {/* Which set of changes is listed, not a panel switch: a radiogroup,
              matching every other filter in the app. */}
          <Segmented aria-label={t("変更")} className="min-w-0 flex-1">
            <SegmentedOption
              value="unstaged"
              label={t("作業ツリー")}
              selected={scope === "unstaged"}
              onSelect={setScope}
            >
              {t("作業ツリー")}
            </SegmentedOption>
            <SegmentedOption
              value="staged"
              label={t("ステージ済み")}
              selected={scope === "staged"}
              onSelect={setScope}
            >
              {t("ステージ済み")}
            </SegmentedOption>
          </Segmented>
          {status.data?.available && <GitMenu root={root} />}
          {stagedCount > 0 && (
            <Button
              size="xs"
              variant="ghost"
              className="shrink-0"
              onClick={() => {
                commit.reset();
                setCommitOpen(true);
              }}
              title={tf("{count}件のステージ済み変更をコミット", {
                count: stagedCount,
              })}
            >
              <GitCommitHorizontal size={12} />
              {t("コミット")}
            </Button>
          )}
        </div>

        {status.isPending ? (
          <ListSkeleton rows={1} />
        ) : status.isError ? (
          <ErrorBox error={status.error} />
        ) : !status.data?.available ? (
          <EmptyState title={t("git リポジトリではありません")} />
        ) : entries.length === 0 ? (
          <EmptyState title={t("変更はありません")} />
        ) : (
          <ul className="flex flex-col gap-0.5">
            {entries.map((entry) => (
              <li key={entry.path}>
                <ListRow onClick={() => setGitDiffPath(entry.path)}>
                  <GitStatusBadge
                    letter={gitStatusLetter(entry.status)}
                    label={gitStatusLabel(entry.status)}
                    tone={gitStatusTone(entry.status)}
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">
                    {entry.path}
                  </span>
                  <span className="shrink-0 text-xs text-faint">
                    {gitStatusLabel(entry.status)}
                  </span>
                </ListRow>
              </li>
            ))}
          </ul>
        )}
      </div>
      <Dialog
        open={commitOpen}
        onOpenChange={(open) => {
          if (!commit.isPending) setCommitOpen(open);
        }}
      >
        <DialogContent className="max-w-3xl max-h-[90vh] overflow-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <GitCommitHorizontal size={16} className="text-faint" />
              {t("変更をコミット")}
            </DialogTitle>
            <DialogDescription>
              {tf("{count}件のステージ済み変更をコミットします。", {
                count: stagedCount,
              })}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[32vh] overflow-auto text-xs">
            {stagedFiles.map((entry) => (
              <details
                key={entry.path}
                open={previewPath === entry.path}
                onToggle={(event) => {
                  const opened = event.currentTarget.open;
                  setPreviewPath((current) =>
                    opened
                      ? entry.path
                      : current === entry.path
                        ? null
                        : current,
                  );
                }}
              >
                <summary className="cursor-pointer break-all py-1 font-mono">
                  {entry.path}{" "}
                  {entryMatchesScope(entry, "unstaged") && (
                    <span className="text-warning">
                      {t("未ステージの変更あり")}
                    </span>
                  )}
                </summary>
                {previewPath === entry.path && (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <CommitPatch root={root} path={entry.path} scope="staged" />
                    {entryMatchesScope(entry, "unstaged") && (
                      <CommitPatch
                        root={root}
                        path={entry.path}
                        scope="unstaged"
                      />
                    )}
                  </div>
                )}
              </details>
            ))}
          </div>
          <Button
            size="sm"
            disabled={
              !!commitMessage.trim() ||
              !commitDiff.data?.unified_diff ||
              commitDiff.isFetching ||
              commitDiff.isError ||
              commitDiff.data.truncated
            }
            onClick={() => {
              const lines = parseUnifiedDiff(commitDiff.data!.unified_diff);
              const stats =
                "+" +
                lines.filter((l) => l.kind === "add").length +
                " −" +
                lines.filter((l) => l.kind === "del").length;
              setCommitMessage(
                tf("{file} を更新", { file: stagedFiles[0]?.path ?? "" }) +
                  " (" +
                  stats +
                  ")\n\n" +
                  stagedFiles.map((e) => "- " + e.path).join("\n"),
              );
            }}
          >
            {t("ステージ済み差分から下書き")}
          </Button>
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted">
              {t("コミットメッセージ")}
            </span>
            <Textarea
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              placeholder={t("変更内容を一言で説明…")}
              rows={4}
              // A commit dialog is a typed answer, not a menu: focus the field.
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
              onKeyDown={(e) => {
                // Cmd/Ctrl+Enter commits without reaching for the mouse, but
                // during IME conversion Enter confirms the typed candidate.
                if (isImeComposing(e)) return;
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  if (commitMessage.trim() && !commit.isPending) {
                    commit.mutate();
                  }
                }
              }}
            />
          </label>
          {commit.isError && <ErrorBadge error={commit.error} />}
          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setCommitOpen(false)}
              disabled={commit.isPending}
            >
              {t("キャンセル")}
            </Button>
            <Button
              size="sm"
              onClick={() => commit.mutate()}
              disabled={!commitMessage.trim() || commit.isPending}
            >
              {commit.isPending ? t("コミット中…") : t("コミット")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
export { FilePreviewPanel } from "./FilePreviewPanel";

function CommitPatch({
  root,
  path,
  scope,
}: {
  root: string;
  path: string;
  scope: Scope;
}) {
  const diff = useQuery({
    queryKey: ["git_diff", root, scope, path],
    queryFn: () => api.gitDiff(root, scope, path),
  });
  return (
    <section className="min-w-0">
      <h4>{scope === "staged" ? t("ステージ済み") : t("作業ツリー")}</h4>
      {diff.isPending ? (
        <span>…</span>
      ) : diff.isError ? (
        <ErrorBadge error={diff.error} />
      ) : (
        <pre className="overflow-auto">
          {diff.data.unified_diff}
          {diff.data.truncated ? "…" : ""}
        </pre>
      )}
    </section>
  );
}
