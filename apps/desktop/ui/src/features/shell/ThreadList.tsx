import { useState } from "react";
import {
  Archive,
  Star,
  ChevronRight,
  Plus,
  Folder,
  Download,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Trash2,
} from "lucide-react";
import { t, tf } from "@/lib/i18n";
import { absoluteTime, relativeTime } from "@/lib/format";
import type { ConversationSummary } from "@/lib/types";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SectionLabel, SELECTED_ROW } from "@/components/layout";
import { SearchEmptyState } from "@/components/common";
import { EmptyState, ErrorBox, ListSkeleton } from "@/components/shared";
import { Spinner } from "@/components/ui/spinner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  GROUP_LABEL,
  GROUP_ORDER,
  type ExtendedThreadGroup,
} from "./threadGroups";

export interface ThreadListProps {
  projects?: { id: string; name: string }[];
  onProjectThread?: (id: string) => void;
  onProjects?: () => void;
  collections?: { favorites: string[]; archive: string[] };
  onCollection?: (key: "favorites" | "archive", id: string) => void;
  groups: Map<ExtendedThreadGroup, ConversationSummary[]>;
  selectedId: string | null;
  pinned: Set<string>;
  running: Set<string>;
  /** Threads with a pending tool approval — shown as the approval dot. */
  approvals: Set<string>;
  /** Threads whose runs were interrupted — a static, non-pulsing dot.
   *  Optional so callers without recovery state keep rendering unchanged. */
  interrupted?: Set<string>;
  renamingId: string | null;
  renameDraft: string;
  onRenameDraftChange: (value: string) => void;
  onCancelRename: () => void;
  onStartRename: (thread: ConversationSummary) => void;
  onCommitRename: (id: string, title: string) => void;
  onOpen: (thread: ConversationSummary) => void;
  onTogglePin: (id: string) => void;
  onExport: (thread: ConversationSummary) => void;
  onRemove: (thread: ConversationSummary) => void;
  removePending: boolean;
  now: number;
  isAgent: boolean;
  searching: boolean;
  serverSearchPending: boolean;
  /** A status filter (running / approval) is active. */
  filtering?: boolean;
  onClearFilter?: () => void;
  filteredCount: number;
  showThreadList: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onClearSearch: () => void;
  conversationsError: unknown;
  conversationsPending: boolean;
  otherSurfaceLabel: string;
  onSwitchSurface: () => void;
}

/** Stable empty set for callers that do not supply recovery state. */
const NO_INTERRUPTED = new Set<string>();

export function ThreadList(props: ThreadListProps) {
  const {
    groups,
    selectedId,
    pinned,
    running,
    approvals,
    interrupted = NO_INTERRUPTED,
    renamingId,
    renameDraft,
    onRenameDraftChange,
    onCancelRename,
    onStartRename,
    onCommitRename,
    onOpen,
    onTogglePin,
    onExport,
    onRemove,
    removePending,
    now,
    isAgent,
    searching,
    serverSearchPending,
    filtering = false,
    onClearFilter,
    filteredCount,
    showThreadList,
    hasMore,
    loadingMore,
    onLoadMore,
    onClearSearch,
    conversationsError,
    conversationsPending,
    otherSurfaceLabel,
    onSwitchSurface,
  } = props;
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const sections: {
    key: string;
    label: string;
    project?: string;
    items: ConversationSummary[];
  }[] = [];
  const byProject = new Map<string, ConversationSummary[]>();
  const projects = new Map(props.projects?.map((p) => [p.id, p.name]));
  for (const group of GROUP_ORDER) {
    const items = groups.get(group) ?? [];
    const rest = items.filter((item) => {
      if (
        !isAgent ||
        group === "pinned" ||
        !item.project_id ||
        !projects.has(item.project_id)
      )
        return true;
      const bucket = byProject.get(item.project_id) ?? [];
      bucket.push(item);
      byProject.set(item.project_id, bucket);
      return false;
    });
    if (rest.length)
      sections.push({ key: group, label: t(GROUP_LABEL[group]), items: rest });
  }
  sections.splice(
    sections[0]?.key === "pinned" ? 1 : 0,
    0,
    ...Array.from(byProject, ([project, items]) => ({
      key: "project:" + project,
      label: projects.get(project)!,
      project,
      items,
    })),
  );

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- key delegation over native buttons
    <div
      onKeyDown={(event) => {
        if (
          event.key !== "ArrowDown" &&
          event.key !== "ArrowUp" &&
          event.key !== "Home" &&
          event.key !== "End"
        ) {
          return;
        }
        const target = event.target as HTMLElement;
        if (!target.matches("[data-thread-open]")) return;
        const buttons = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>(
            "[data-thread-open]",
          ),
        );
        const index = buttons.indexOf(target as HTMLButtonElement);
        if (index === -1) return;
        event.preventDefault();
        const last = buttons.length - 1;
        const next =
          event.key === "ArrowDown"
            ? Math.min(index + 1, last)
            : event.key === "ArrowUp"
              ? Math.max(index - 1, 0)
              : event.key === "Home"
                ? 0
                : last;
        buttons[next]?.focus();
      }}
      onScroll={(event) => {
        const el = event.currentTarget;
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 160) {
          onLoadMore();
        }
      }}
      className="stable-scroll flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 pt-1.5"
    >
      {showThreadList ? (
        <>
          {sections.map(({ key, label, project, items }) => {
            const folded =
              !!project && collapsed.has(project) && !searching && !filtering;
            return (
              <section key={key}>
                {project ? (
                  <div className="group/folder flex items-center gap-1">
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-2 text-xs font-medium text-muted hover:bg-hover"
                      aria-expanded={!folded}
                      disabled={searching || filtering}
                      onClick={() => {
                        const next = new Set(collapsed);
                        if (folded) next.delete(project);
                        else next.add(project);
                        setCollapsed(next);
                      }}
                    >
                      <ChevronRight
                        size={13}
                        className={cn("shrink-0", !folded && "rotate-90")}
                      />
                      <Folder size={14} className="shrink-0" />
                      <span className="truncate">{label}</span>
                    </button>
                    <div className="flex opacity-0 group-hover/folder:opacity-100 group-focus-within/folder:opacity-100 [@media(hover:none)]:opacity-100">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={label + " · " + t("新規スレッド")}
                        title={t("新規スレッド")}
                        onClick={() => props.onProjectThread?.(project)}
                      >
                        <Plus size={14} />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t("プロジェクトを変更")}
                        title={t("プロジェクトを変更")}
                        onClick={props.onProjects}
                      >
                        <MoreHorizontal size={14} />
                      </Button>
                    </div>
                  </div>
                ) : (
                  <SectionLabel
                    trailing={
                      <span className="font-mono font-normal text-2xs text-faint">
                        {items.length}
                      </span>
                    }
                  >
                    {label}
                  </SectionLabel>
                )}
                {!folded && (
                  <ul
                    className={cn(
                      "flex flex-col gap-0.5",
                      project && "ms-3 border-s border-line ps-1",
                    )}
                  >
                    {items.map((thread) => (
                      <li
                        key={thread.id}
                        className="[content-visibility:auto] [contain-intrinsic-size:auto_64px]"
                      >
                        <div
                          className={cn(
                            "group relative flex flex-col gap-0.5 rounded-lg py-1.5 pe-9 ps-2.5",
                            "transition-colors duration-(--duration-feedback) hover:bg-hover",
                            // The only emphasis on a selected row comes from
                            // SELECTED_ROW; the title itself stays unweighted.
                            selectedId === thread.id && SELECTED_ROW,
                          )}
                        >
                          {renamingId === thread.id ? (
                            <Input
                              className="h-7 px-2 text-sm"
                              value={renameDraft}
                              // Mounted only while renaming: focus must enter the
                              // field or keyboard users are stranded.
                              // eslint-disable-next-line jsx-a11y/no-autofocus
                              autoFocus
                              onChange={(e) =>
                                onRenameDraftChange(e.target.value)
                              }
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === "Enter" && renameDraft.trim()) {
                                  // Commit through blur so Enter + blur cannot
                                  // fire the rename twice.
                                  e.currentTarget.blur();
                                }
                                if (e.key === "Escape") onCancelRename();
                              }}
                              onBlur={() =>
                                onCommitRename(thread.id, thread.title)
                              }
                            />
                          ) : (
                            <>
                              <button
                                type="button"
                                data-thread-open
                                onClick={() => onOpen(thread)}
                                aria-current={
                                  selectedId === thread.id ? "true" : undefined
                                }
                                className="flex min-w-0 items-center gap-2 text-start after:absolute after:inset-0 after:z-0 after:content-['']"
                              >
                                {/* One slot at the start of the row keeps all
                                  status markers together, separate from the
                                  title; `empty:hidden` avoids a phantom gap
                                  on rows with no status at all. */}
                                <span className="flex shrink-0 items-center gap-1 empty:hidden">
                                  {thread.project_id && !project && (
                                    <span
                                      className="size-1.5 shrink-0 rounded-full bg-line-strong"
                                      aria-hidden="true"
                                      title={t("プロジェクト紐付けあり")}
                                    />
                                  )}
                                  {running.has(thread.id) && (
                                    // A quiet "there is a run here" marker, not a
                                    // live/streaming indicator: `animate-pulse`
                                    // is the subdued loop (also used by
                                    // skeletons). Streaming output uses
                                    // `animate-mix-pulse`.
                                    <span
                                      role="img"
                                      aria-label={t("実行中")}
                                      title={t("実行中")}
                                      className="size-1.5 shrink-0 animate-pulse rounded-full bg-success"
                                    />
                                  )}
                                  {approvals.has(thread.id) && (
                                    // The same amber the header approval chip
                                    // uses: a thread can need a decision even
                                    // while idle.
                                    <span
                                      role="img"
                                      aria-label={t("承認待ち")}
                                      title={t("承認待ち")}
                                      className="size-1.5 shrink-0 rounded-full bg-warning"
                                    />
                                  )}
                                  {interrupted.has(thread.id) && (
                                    // Deliberately static: unlike a live run,
                                    // an interrupted one is a settled state.
                                    <span
                                      role="img"
                                      aria-label={t("中断された実行")}
                                      title={t("中断された実行")}
                                      className="size-1.5 shrink-0 rounded-full bg-danger"
                                    />
                                  )}
                                </span>
                                <span
                                  className="truncate text-sm text-fg"
                                  title={thread.title}
                                >
                                  {thread.title}
                                </span>
                                {props.collections?.favorites.includes(
                                  thread.id,
                                ) && (
                                  <Star
                                    size={11}
                                    aria-label={t("お気に入り")}
                                    className="shrink-0 text-brand"
                                  />
                                )}
                                {pinned.has(thread.id) && (
                                  <Pin
                                    size={12}
                                    className="shrink-0 text-faint"
                                    aria-hidden="true"
                                  />
                                )}
                              </button>
                              <time
                                dateTime={thread.updated_at}
                                title={absoluteTime(thread.updated_at)}
                                className="pointer-events-none text-2xs text-faint"
                              >
                                {relativeTime(thread.updated_at, new Date(now))}
                              </time>

                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    title={t("スレッド操作")}
                                    aria-label={t("スレッド操作")}
                                    className={cn(
                                      "absolute end-1 top-1.5 z-10 bg-sidebar/90 shadow-xs backdrop-blur-sm",
                                      "opacity-0 transition-opacity duration-(--duration-feedback)",
                                      "group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100",
                                      "[@media(hover:none)]:opacity-100",
                                      selectedId === thread.id && "opacity-100",
                                    )}
                                  >
                                    <MoreHorizontal size={14} />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent
                                  align="end"
                                  className="min-w-44"
                                >
                                  {props.onCollection && (
                                    <>
                                      <DropdownMenuItem
                                        onSelect={() =>
                                          props.onCollection?.(
                                            "favorites",
                                            thread.id,
                                          )
                                        }
                                      >
                                        <Star size={13} />
                                        {props.collections?.favorites.includes(
                                          thread.id,
                                        )
                                          ? t("お気に入りから外す")
                                          : t("お気に入りに追加")}
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        onSelect={() =>
                                          props.onCollection?.(
                                            "archive",
                                            thread.id,
                                          )
                                        }
                                      >
                                        <Archive size={13} />
                                        {props.collections?.archive.includes(
                                          thread.id,
                                        )
                                          ? t("アーカイブから戻す")
                                          : t("アーカイブ")}
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                  <DropdownMenuItem
                                    onSelect={() => onTogglePin(thread.id)}
                                  >
                                    {pinned.has(thread.id) ? (
                                      <PinOff
                                        size={13}
                                        className="text-muted"
                                      />
                                    ) : (
                                      <Pin size={13} className="text-muted" />
                                    )}
                                    <span className="flex-1">
                                      {pinned.has(thread.id)
                                        ? t("ピン留めを解除")
                                        : t("ピン留め")}
                                    </span>
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    onSelect={() => onStartRename(thread)}
                                  >
                                    <Pencil size={13} className="text-muted" />
                                    <span className="flex-1">
                                      {t("名前を変更")}
                                    </span>
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    onSelect={() => onExport(thread)}
                                  >
                                    <Download
                                      size={13}
                                      className="text-muted"
                                    />
                                    <span className="flex-1">
                                      {t("エクスポート")}
                                    </span>
                                  </DropdownMenuItem>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem
                                    disabled={removePending}
                                    onSelect={() => onRemove(thread)}
                                    className="text-danger focus:bg-danger-soft focus:text-danger"
                                  >
                                    <Trash2 size={13} />
                                    <span className="flex-1">
                                      {removePending ? t("削除中…") : t("削除")}
                                    </span>
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
          {filteredCount === 0 && searching && serverSearchPending && (
            <ListSkeleton rows={2} label={t("読み込み中…")} />
          )}
          {filteredCount === 0 &&
            (!searching || !serverSearchPending) &&
            (!hasMore || searching || filtering) && (
              <SearchEmptyState
                compact
                title={
                  filtering && !searching
                    ? t("該当するスレッドがありません")
                    : t("一致するスレッドがありません")
                }
                onClear={
                  filtering && !searching
                    ? (onClearFilter ?? onClearSearch)
                    : onClearSearch
                }
              />
            )}
          {hasMore && !searching && (
            <div className="flex justify-center pt-1">
              <Button
                size="sm"
                variant="ghost"
                onClick={onLoadMore}
                disabled={loadingMore}
                className="text-muted"
              >
                {loadingMore ? (
                  <Spinner size={11} label={t("読み込み中…")} />
                ) : (
                  t("以前のスレッドを読み込む")
                )}
              </Button>
            </div>
          )}
        </>
      ) : conversationsError ? (
        <ErrorBox error={conversationsError || t("エラー")} />
      ) : conversationsPending ? (
        <ListSkeleton rows={3} label={t("読み込み中…")} />
      ) : (
        <EmptyState
          compact
          title={t("スレッド履歴がありません")}
          sub={t("新しいスレッドを始めましょう")}
          action={
            <Button size="sm" variant="ghost" onClick={onSwitchSurface}>
              {tf("{label}の履歴を見る", { label: otherSurfaceLabel })}
            </Button>
          }
        />
      )}
    </div>
  );
}
