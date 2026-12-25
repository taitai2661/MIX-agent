import {
  Fragment,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AppWindow,
  ArrowLeft,
  ArrowRight,
  Bot,
  CornerDownLeft,
  FileCode,
  FolderTree,
  GitCompareArrows,
  Globe,
  Keyboard,
  MessageSquare,
  PanelLeft,
  Plus,
  Search,
  Settings2,
  Sparkles,
  SquareTerminal,
} from "lucide-react";
import { api } from "@/lib/api";
import { isImeConfirm } from "@/lib/ime";
import { t } from "@/lib/i18n";
import { chord, isMacPlatform } from "@/lib/platform";
import {
  MODELS_QUERY_KEY,
  useActiveProject,
  useConversationSearch,
  useRecentConversations,
} from "@/lib/queries";
import { useThrottledValue } from "@/lib/useThrottledValue";
import {
  loadPaletteUsage,
  rankByFrecency,
  recordPaletteUse,
  type PaletteUsage,
} from "@/lib/paletteRecency";
import {
  surfaceForMode,
  useUi,
  type SettingsTab,
  type Surface,
  type View,
} from "@/lib/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { ListRow, Kbd, SectionLabel } from "@/components/layout";
import { ListboxSkeleton } from "@/components/common";
import { EmptyState } from "@/components/shared";

interface PaletteItem {
  id: string;
  label: string;
  hint?: string;
  /** A keyboard shortcut, rendered as a `Kbd` chip rather than plain text. */
  keys?: string;
  icon: React.ReactNode;
  kind:
    | "action"
    | "surface"
    | "view"
    | "settings"
    | "model"
    | "thread"
    | "message"
    | "file";
  run: () => void;
}

const KIND_LABEL: Record<PaletteItem["kind"], string> = {
  action: "アクション",
  surface: "ワークスペース",
  view: "表示",
  settings: "設定",
  model: "モデル",
  thread: "スレッド",
  message: "メッセージ",
  file: "ファイル",
};

/** Subsequence fuzzy match: `mdl` matches "model". Case-insensitive. */
function fuzzyMatch(haystack: string, needle: string): boolean {
  if (!needle) return true;
  let j = 0;
  for (let i = 0; i < haystack.length && j < needle.length; i += 1) {
    if (haystack[i] === needle[j]) j += 1;
  }
  return j === needle.length;
}

// `chat` is deliberately absent: the palette already has a "チャット"
// workspace row, so listing it as a view too produced two identical rows that
// did different things. The bare "エージェント" label is the workspace;
// the management page is "エージェント設定" (a profile list).
const VIEW_LABELS: Partial<Record<View, string>> = {
  agents: "エージェント設定",
  projects: "プロジェクト",
  schedules: "スケジュール",
  settings: "設定",
};

/** Jump commands that open the Settings pane on a specific tab. */
const SETTINGS_TARGETS: { tab: SettingsTab; label: string }[] = [
  { tab: "appearance", label: "外観" },
  { tab: "general", label: "一般" },
  { tab: "updates", label: "アップデート" },
  { tab: "backup", label: "バックアップ" },
  { tab: "spotlight", label: "Spotlight" },
  { tab: "providers", label: "プロバイダー" },
  { tab: "models", label: "モデル" },
  { tab: "tools", label: "ツール" },
  { tab: "mcp", label: "MCP" },
  { tab: "memory", label: "メモリ" },
  { tab: "knowledge", label: "ナレッジ" },
  { tab: "skills", label: "スキル" },
  { tab: "browser", label: "ブラウザ" },
  { tab: "diagnostics", label: "診断" },
];

export function CommandPalette() {
  const deletingIds = useUi((s) => s.deletingIds);
  const open = useUi((s) => s.paletteOpen);
  const setOpen = useUi((s) => s.setPaletteOpen);
  const setView = useUi((s) => s.setView);
  const setConversationId = useUi((s) => s.setConversationId);
  const setModelId = useUi((s) => s.setModelId);
  const openSettings = useUi((s) => s.openSettings);
  const setSurface = useUi((s) => s.setSurface);
  const setShortcutsOpen = useUi((s) => s.setShortcutsOpen);
  const setRightPanel = useUi((s) => s.setRightPanel);
  const openBrowserPanel = useUi((s) => s.openBrowserPanel);
  const addUnifiedTab = useUi((s) => s.addUnifiedTab);
  const toggleSidebar = useUi((s) => s.toggleSidebar);
  const toggleFileTree = useUi((s) => s.toggleFileTree);
  const goBack = useUi((s) => s.goBack);
  const goForward = useUi((s) => s.goForward);
  const canGoBack = useUi((s) => s.navPast.length > 0);
  const canGoForward = useUi((s) => s.navFuture.length > 0);
  const locale = useUi((s) => s.locale);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [usage, setUsage] = useState<PaletteUsage>(() => loadPaletteUsage());
  const deferredQuery = useDeferredValue(query);
  // Files come from the active project's workspace. The walk is throttled and
  // only runs for a non-empty query so opening the palette stays instant.
  const activeProject = useActiveProject();
  const rootPath = activeProject?.rootPath ?? null;
  const trimmedQuery = deferredQuery.trim();
  const fileQuery = useThrottledValue(trimmedQuery, 140);
  const workspaceFiles = useQuery({
    queryKey: ["palette_workspace_files", rootPath, fileQuery],
    queryFn: () => api.findWorkspaceFiles(rootPath!, fileQuery, 12),
    enabled: open && !!rootPath && fileQuery.length > 0,
    staleTime: 5_000,
  });

  // Title search is server-side, so it covers every thread rather than the
  // first page the palette happened to receive. With no query the recent
  // first page is enough to offer "continue where you left off".
  const titleSearch = useConversationSearch(open ? deferredQuery : "");
  const recent = useRecentConversations(50, open);
  const models = useQuery({
    queryKey: MODELS_QUERY_KEY,
    queryFn: () => api.listModels(),
    enabled: open,
  });
  // Transcript search is dormant until the query is long enough for the
  // trigram index (3+ characters), which is also why short queries still get
  // the client-side title filter below.
  const messageSearch = useQuery({
    queryKey: ["message-search", deferredQuery],
    queryFn: () => api.searchMessages(deferredQuery, 20),
    enabled: open && deferredQuery.trim().length >= 3,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelected(0);
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    // `t()` reads the display language from module state, so mention `locale`
    // to recompute the labels on a language switch.
    void locale;
    const views: PaletteItem[] = (Object.keys(VIEW_LABELS) as View[]).map(
      (id) => ({
        id: `view:${id}`,
        label: t(VIEW_LABELS[id]!),
        icon: <Search size={15} />,
        kind: "view",
        run: () => setView(id),
      }),
    );
    const settingsTabs: PaletteItem[] = SETTINGS_TARGETS.filter(
      ({ tab }) => tab !== "spotlight" || isMacPlatform(),
    ).map(({ tab, label }) => ({
      id: `settings:${tab}`,
      label: t(label),
      hint: t("設定"),
      icon: <Settings2 size={15} />,
      kind: "settings",
      run: () => openSettings(tab),
    }));
    // The palette is the advertised search surface: a query is resolved by
    // SQLite over every title, while an empty query shows the newest page.
    const threadRows = deferredQuery.trim()
      ? (titleSearch.data ?? [])
      : (recent.data?.items ?? []);
    const threads: PaletteItem[] = threadRows
      .filter((c) => !deletingIds.has(c.id))
      .map((c) => ({
        id: `thread:${c.id}`,
        label: c.title,
        hint: t(
          c.mode === "agent"
            ? "自動実行"
            : c.mode === "plan"
              ? "計画"
              : c.mode === "thinking"
                ? "思考"
                : "チャット",
        ),
        icon: <MessageSquare size={15} />,
        kind: "thread",
        run: () => {
          setSurface(surfaceForMode(c.mode));
          setConversationId(c.id);
          setView("chat");
        },
      }));
    // Full-text hits are only shown once the query is indexable; otherwise the
    // title filter still gives immediate feedback while typing.
    const messageHits: PaletteItem[] =
      deferredQuery.trim().length >= 3
        ? (messageSearch.data ?? [])
            .filter((hit) => !deletingIds.has(hit.conversation_id))
            .map((hit) => ({
              id: `message:${hit.message_id}`,
              label:
                hit.excerpt.replace(/\s+/g, " ").trim().slice(0, 96) ||
                hit.conversation_title,
              hint: hit.conversation_title,
              icon: <MessageSquare size={15} />,
              kind: "message",
              run: () => {
                setSurface(surfaceForMode(hit.conversation_mode));
                setConversationId(hit.conversation_id);
                setView("chat");
              },
            }))
        : [];
    const fileHits: PaletteItem[] =
      rootPath && fileQuery.length > 0 && fileQuery === trimmedQuery
        ? (workspaceFiles.data ?? []).slice(0, 12).map((path) => {
            const slash = path.lastIndexOf("/");
            const name = slash >= 0 ? path.slice(slash + 1) : path;
            const dir = slash > 0 ? path.slice(0, slash) : "";
            return {
              id: `file:${path}`,
              label: name,
              hint: dir || activeProject?.name,
              icon: <FileCode size={15} />,
              kind: "file" as const,
              run: () => {
                // A file preview lives on the agent workspace; opening one
                // from Chat switches there so the panel is actually rendered.
                if (useUi.getState().surface !== "desktop-agent") {
                  setSurface("desktop-agent");
                }
                if (useUi.getState().view !== "chat") setView("chat");
                useUi.getState().openFilePreview(path);
              },
            };
          })
        : [];
    const surfaces: PaletteItem[] = (
      ["chat", "desktop-agent"] as Surface[]
    ).map((id) => ({
      id: `surface:${id}`,
      label: id === "chat" ? t("チャット") : t("エージェント"),
      hint: t("ワークスペースを切り替え"),
      icon: id === "chat" ? <MessageSquare size={15} /> : <Bot size={15} />,
      kind: "surface",
      run: () => setSurface(id),
    }));
    const modelItems: PaletteItem[] = (models.data ?? [])
      .slice(0, 30)
      .map((m) => ({
        id: `model:${m.id}`,
        label: m.label,
        hint: t("モデル"),
        icon: <Sparkles size={15} />,
        kind: "model",
        run: () => {
          setModelId(m.id);
          setView("chat");
        },
      }));
    return [
      ...(canGoBack
        ? [
            {
              id: "action:back",
              label: t("前の画面に戻る"),
              keys: chord("Mod", "["),
              icon: <ArrowLeft size={15} />,
              kind: "action" as const,
              run: goBack,
            },
          ]
        : []),
      ...(canGoForward
        ? [
            {
              id: "action:forward",
              label: t("次の画面に進む"),
              keys: chord("Mod", "]"),
              icon: <ArrowRight size={15} />,
              kind: "action" as const,
              run: goForward,
            },
          ]
        : []),
      {
        id: "action:new-thread",
        label: t("新規スレッド"),
        keys: chord("Mod", "N"),
        icon: <Plus size={15} />,
        kind: "action",
        run: () => {
          setView("chat");
          window.dispatchEvent(new CustomEvent("mix:new-thread"));
        },
      },
      {
        id: "action:toggle-sidebar",
        label: t("サイドバー切り替え"),
        keys: chord("Mod", "B"),
        icon: <PanelLeft size={15} />,
        kind: "action",
        run: () => toggleSidebar(),
      },
      {
        id: "action:toggle-file-tree",
        label: t("ファイルツリー表示切替"),
        keys: chord("Mod", "Shift", "E"),
        icon: <FolderTree size={15} />,
        kind: "action",
        run: () => toggleFileTree(),
      },
      {
        id: "action:review-changes",
        label: t("変更を確認"),
        icon: <GitCompareArrows size={15} />,
        kind: "action",
        run: () => {
          // File changes are an agent-workspace target; the chat surface has
          // no workspace.
          setSurface("desktop-agent");
          setRightPanel("changes");
        },
      },
      {
        id: "action:open-browser",
        label: t("ブラウザを表示"),
        keys: chord("Mod", "Shift", "B"),
        icon: <Globe size={15} />,
        kind: "action",
        run: () => {
          setSurface("desktop-agent");
          setView("chat");
          openBrowserPanel("user");
        },
      },
      {
        id: "action:new-terminal",
        label: t("新しいターミナル"),
        keys: chord("Mod", "Shift", "`"),
        icon: <SquareTerminal size={15} />,
        kind: "action",
        run: () => {
          setSurface("desktop-agent");
          setView("chat");
          addUnifiedTab("terminal");
        },
      },
      {
        id: "action:new-window",
        label: t("新しいウィンドウ"),
        keys: chord("Mod", "Shift", "N"),
        icon: <AppWindow size={15} />,
        kind: "action",
        run: () => {
          void api.newWindow();
        },
      },
      {
        id: "action:settings",
        label: t("設定を開く"),
        keys: chord("Mod", ","),
        icon: <Settings2 size={15} />,
        kind: "action",
        run: () => openSettings(),
      },
      {
        id: "action:shortcuts",
        label: t("ショートカット一覧"),
        keys: "?",
        icon: <Keyboard size={15} />,
        kind: "action",
        run: () => setShortcutsOpen(true),
      },
      // Recent threads directly after the primary actions: opening ⌘K used to
      // show five commands and two workspace switches while the history — the
      // thing users actually search for — sat below the fold.
      ...threads,
      ...fileHits,
      ...messageHits,
      ...surfaces,
      ...views,
      ...settingsTabs,
      ...modelItems,
    ];
  }, [
    deletingIds,
    titleSearch.data,
    recent.data?.items,
    messageSearch.data,
    deferredQuery,
    models.data,
    openSettings,
    setConversationId,
    setModelId,
    setView,
    setSurface,
    setShortcutsOpen,
    setRightPanel,
    openBrowserPanel,
    addUnifiedTab,
    toggleSidebar,
    toggleFileTree,
    goBack,
    goForward,
    canGoBack,
    canGoForward,
    rootPath,
    activeProject?.name,
    fileQuery,
    trimmedQuery,
    workspaceFiles.data,
    locale,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    // No query: learn the user's habits. `rankByFrecency` only promotes a
    // capped number of previously-used rows, so the primary actions stay near
    // the top even after months of use.
    if (!q) return rankByFrecency(items, usage).slice(0, 12);
    // Full-text message hits and workspace file hits are already matched by
    // their source. Applying the generic substring/fuzzy test again dropped OR
    // hits whose excerpt or directory did not contain the whole query. Keep
    // them out of that filter and append them after exact command/title matches.
    const searchHits = items.filter(
      (item) => item.kind === "message" || item.kind === "file",
    );
    // Substring matches rank first, subsequence fuzzy matches follow — a
    // short typo-tolerant query still finds the row instead of an empty list.
    const exact: PaletteItem[] = [];
    const fuzzy: PaletteItem[] = [];
    for (const item of items) {
      if (item.kind === "message" || item.kind === "file") continue;
      const label = item.label.toLowerCase();
      if (
        label.includes(q) ||
        actionAliases[item.id]?.some((alias) => alias.includes(q))
      )
        exact.push(item);
      else if (fuzzyMatch(label, q)) fuzzy.push(item);
      if (exact.length + fuzzy.length >= 20) break;
    }
    // Keep a slot budget for the backend-matched file and message hits so a
    // broad query with many command matches cannot crowd them out entirely.
    return [...exact.slice(0, 10), ...searchHits, ...fuzzy].slice(0, 20);
  }, [items, query, usage]);

  // Record the activation before running it: a command that opens another
  // view can unmount this palette immediately, and the write must not depend
  // on surviving that.
  const activate = (item: PaletteItem) => {
    setUsage(recordPaletteUse(item.id));
    item.run();
    setOpen(false);
  };

  useEffect(() => {
    setSelected(0);
  }, [query]);

  // `filtered` also shrinks when async title/message searches arrive after the
  // query changed. Without clamping, `selected` pointed at a row that no
  // longer existed and Enter did nothing.
  useEffect(() => {
    setSelected((current) =>
      Math.min(current, Math.max(0, filtered.length - 1)),
    );
  }, [filtered.length]);

  // Keep the keyboard-highlighted row inside the scroll viewport. Guarded for
  // jsdom, where `scrollIntoView` is not implemented.
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector<HTMLElement>(`#palette-option-${selected}`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [selected, open]);

  if (!open) return null;

  // Pending → empty: while the lists load the rows would otherwise render the
  // "no match" message for a list that simply has not arrived yet.
  const threadPending = deferredQuery.trim()
    ? titleSearch.isPending
    : recent.isPending;
  const filePending =
    !!rootPath &&
    trimmedQuery.length > 0 &&
    (fileQuery !== trimmedQuery || workspaceFiles.isPending);
  const pending =
    threadPending || models.isPending || (filtered.length === 0 && filePending);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((s) =>
        filtered.length ? Math.min(s + 1, filtered.length - 1) : 0,
      );
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((s) => Math.max(s - 1, 0));
    } else if (e.key === "Enter") {
      // Japanese input: Enter confirms the conversion, it must not run the
      // highlighted command as well.
      if (isImeConfirm(e)) return;
      e.preventDefault();
      const item = filtered[selected] ?? filtered[0];
      if (item) activate(item);
    } else if (e.key === "Escape") {
      setOpen(false);
    }
    // Tab is deliberately not swallowed: Radix traps it inside the dialog, so
    // keyboard users can reach the close button instead of being locked in the
    // query field with no visible way out.
  };

  const activeId = `palette-option-${selected}`;

  return (
    // A real dialog rather than a hand-rolled `fixed inset-0` overlay: the old
    // one had no focus trap, no portal, and no `inert` background, which is why
    // it had to swallow Tab itself and hand focus back by hand.
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        aria-label={t("コマンドパレット")}
        className="top-[12vh] flex max-h-[60vh] w-full max-w-xl -translate-y-0 flex-col overflow-hidden p-0"
      >
        <DialogTitle className="sr-only">{t("コマンドパレット")}</DialogTitle>
        <DialogDescription className="sr-only">
          {t(
            rootPath
              ? "コマンドやスレッド、ファイルを検索します。"
              : "コマンドやスレッドを検索します。",
          )}
        </DialogDescription>
        <div className="flex shrink-0 items-center gap-2.5 border-b border-line bg-inset px-3.5">
          <Search
            size={15}
            className="shrink-0 text-faint"
            aria-hidden="true"
          />
          <input
            // APG dialog pattern: the palette opens for typing; focus must
            // start in the query, not on the body behind it.
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-listbox"
            aria-activedescendant={filtered.length > 0 ? activeId : undefined}
            aria-autocomplete="list"
            aria-label={t(
              rootPath
                ? "スレッド・メッセージ・コマンド・ファイルを検索…"
                : "スレッド・メッセージ・コマンドを検索…",
            )}
            placeholder={t(
              rootPath
                ? "スレッド・メッセージ・コマンド・ファイルを検索…"
                : "スレッド・メッセージ・コマンドを検索…",
            )}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
            className="h-11 min-w-0 flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-faint"
          />
          <Kbd className="hidden sm:inline-flex">Esc</Kbd>
        </div>
        <div
          id="palette-listbox"
          ref={listRef}
          role="listbox"
          aria-label={t("コマンドパレット")}
          className="flex min-h-0 flex-col gap-0.5 overflow-y-auto p-1.5"
        >
          {query.trim().length > 0 && query.trim().length < 3 && (
            <p className="px-2 py-1 text-2xs text-faint" role="note">
              {t(
                "本文検索は3文字以上です。タイトルとコマンドを検索しています。",
              )}
            </p>
          )}
          {pending ? (
            <ListboxSkeleton />
          ) : (
            <>
              {filtered.map((item, i) => {
                const showGroup =
                  i === 0 || filtered[i - 1]?.kind !== item.kind;
                return (
                  <Fragment key={item.id}>
                    {showGroup && (
                      <div role="presentation">
                        <SectionLabel className="px-2 pt-2 pb-0.5">
                          {t(KIND_LABEL[item.kind])}
                        </SectionLabel>
                      </div>
                    )}
                    <ListRow
                      role="option"
                      id={`palette-option-${i}`}
                      // The combobox drives selection through
                      // `aria-activedescendant`; options must not also be
                      // tab stops (20 rows = 20 stops before the close button).
                      tabIndex={-1}
                      aria-selected={i === selected}
                      selected={i === selected}
                      onMouseEnter={() => setSelected(i)}
                      onFocus={() => setSelected(i)}
                      onClick={() => activate(item)}
                    >
                      <span className="shrink-0 text-faint" aria-hidden="true">
                        {item.icon}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-sm">
                        {item.label}
                      </span>
                      {item.keys ? (
                        <Kbd className="ms-auto shrink-0">{item.keys}</Kbd>
                      ) : item.hint ? (
                        <span className="ms-auto shrink-0 text-xs text-faint">
                          {item.hint}
                        </span>
                      ) : (
                        <span className="ms-auto shrink-0 text-2xs text-faint">
                          {t(KIND_LABEL[item.kind])}
                        </span>
                      )}
                      {i === selected && (
                        <CornerDownLeft
                          size={12}
                          className="shrink-0 text-faint"
                          aria-hidden="true"
                        />
                      )}
                    </ListRow>
                  </Fragment>
                );
              })}
              {filtered.length === 0 && (
                <EmptyState
                  compact
                  title={t("一致する項目がありません")}
                  sub={
                    query.trim()
                      ? t("別のキーワードで検索してください")
                      : undefined
                  }
                />
              )}
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-3 border-t border-line bg-surface px-3 py-1.5 text-2xs text-faint">
          <span className="inline-flex items-center gap-1" aria-hidden="true">
            <Kbd>↑↓</Kbd> {t("移動")}
          </span>
          <span className="inline-flex items-center gap-1" aria-hidden="true">
            <Kbd>Enter</Kbd> {t("開く")}
          </span>
          <span className="inline-flex items-center gap-1" aria-hidden="true">
            <Kbd>Esc</Kbd> {t("閉じる")}
          </span>
          <span className="ms-auto font-mono tabular-nums">
            {filtered.length} {t("件")}
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const actionAliases: Record<string, string[]> = {
  "action:review-changes": ["差分", "変更", "diff", "git", "changes"],
  "action:new-thread": ["チャット", "会話", "new chat", "thread"],
  "action:toggle-sidebar": ["sidebar", "サイドバー"],
  "action:toggle-file-tree": ["explorer", "ファイル", "file tree"],
  "action:open-browser": ["web", "ブラウザ", "browser"],
  "action:new-terminal": ["shell", "terminal", "シェル", "端末"],
  "action:settings": ["環境設定", "preferences", "settings"],
  "action:shortcuts": ["キー操作", "keybindings", "shortcuts"],
  "action:new-window": ["window", "ウィンドウ"],
};
