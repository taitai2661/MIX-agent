import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Activity,
  Check,
  ListFilter,
  CircleAlert,
  ClipboardCheck,
  Gauge,
  GitBranch,
  Globe,
  Plus,
  SquareTerminal,
  X,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import {
  RIGHT_PANEL_TABS,
  isPanelAvailable,
  type RightPanelTab,
} from "@/lib/panelTabs";
import { tabLabel, type UnifiedTabKind } from "@/lib/unifiedTabs";
import { usePresenceList } from "@/lib/usePresenceList";
import { useTablistKeyboard } from "@/lib/useTablistKeyboard";
import { useTabPill } from "./useTabPill";
import { useUi } from "@/lib/ui";
import { useBrowser } from "@/features/browser/BrowserProvider";
import { tabAvatar } from "@/lib/tabAvatar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

interface TabItem {
  id: string;
  kind: UnifiedTabKind;
  label: string;
  icon: LucideIcon;
  url?: string | null;
  browserId?: string;
  storedId?: string;
  count?: number;
}

const TAB_ICONS: Record<UnifiedTabKind, LucideIcon> = {
  activity: Activity,
  usage: Gauge,
  changes: GitBranch,
  problems: CircleAlert,
  browser: Globe,
  terminal: SquareTerminal,
  review: ClipboardCheck,
};

const PANEL_LABELS: Record<RightPanelTab, string> = Object.fromEntries(
  RIGHT_PANEL_TABS.map((tab) => [tab.value, tab.label]),
) as Record<RightPanelTab, string>;

/** Browser pages, terminals and reviews are workspaces of their own and keep
 *  a top-level tab. The observation panels (activity/usage/changes/problems)
 *  are docked surfaces of the right sidebar instead — one tablist per concern. */
const NEW_TAB_KINDS: readonly RightPanelTab[] = [
  "browser",
  "terminal",
  "review",
];

const TOP_LEVEL_KINDS = new Set<string>(NEW_TAB_KINDS);

/**
 * The one and only tab bar. Browser pages (native child WebViews), terminal
 * and review tabs share a single strip docked at the top of the right panel,
 * so it stops at the panel's left edge instead of spanning the chat column.
 * No second tablist is rendered inside the panel body or browser pane.
 */
export function UnifiedTabStrip({
  changedFiles = 0,
}: {
  changedFiles?: number;
}) {
  const browser = useBrowser();
  const rightPanel = useUi((s) => s.rightPanel);
  const surface = useUi((s) => s.surface);
  const unifiedTabs = useUi((s) => s.unifiedTabs);
  const activeTabId = useUi((s) => s.activeTabId);
  const openBrowserPanel = useUi((s) => s.openBrowserPanel);
  const addUnifiedTab = useUi((s) => s.addUnifiedTab);
  const activateUnifiedTab = useUi((s) => s.activateUnifiedTab);
  const closeUnifiedTab = useUi((s) => s.closeUnifiedTab);
  const isAgentSurface = surface === "desktop-agent";

  const items: TabItem[] = [
    ...browser.tabs.map((tab) => ({
      id: `b:${tab.id}`,
      kind: "browser" as const,
      label: tab.title?.trim() || tab.url || t("新しいタブ"),
      icon: Globe,
      url: tab.url,
      browserId: tab.id,
    })),
    ...unifiedTabs
      .filter(
        (tab) =>
          TOP_LEVEL_KINDS.has(tab.kind) &&
          isPanelAvailable(tab.kind, isAgentSurface),
      )
      .map((tab) => ({
        id: tab.id,
        kind: tab.kind,
        label: tabLabel(
          tab,
          t(tab.kind === "review" ? "レビュー" : PANEL_LABELS[tab.kind]),
        ),
        icon: TAB_ICONS[tab.kind],
        storedId: tab.id,
        count: tab.kind === "changes" ? changedFiles : 0,
      })),
  ];

  const activeBrowserId = browser.tabs.find((tab) => tab.active)?.id ?? null;
  const activeId =
    rightPanel === "browser" && activeBrowserId
      ? `b:${activeBrowserId}`
      : activeTabId;

  const entries = usePresenceList(items);
  const listRef = useRef<HTMLDivElement | null>(null);
  const focusedTabRef = useRef<string | null>(null);
  const liveIds = entries
    .filter((entry) => !entry.exiting)
    .map((entry) => entry.item.id);
  const liveKey = liveIds.join("\u0000");
  // Any structural or label change can move the selected tab (or the slots
  // around it), so include the painted order and labels in the pill guard.
  const pillLayoutKey = entries
    .map(
      ({ item, exiting }) =>
        `${item.id}:${exiting ? "out" : "in"}:${item.label}:${item.count ?? ""}`,
    )
    .join("\u0000");
  const pill = useTabPill(listRef, activeId, pillLayoutKey);
  useLayoutEffect(() => {
    const list = listRef.current;
    const selected = list?.querySelector<HTMLElement>(
      '[aria-selected="true"]',
    )?.parentElement;
    if (!list || !selected) return;
    const reveal = () => {
      const bounds = list.getBoundingClientRect();
      const tab = selected.getBoundingClientRect();
      if (tab.left < bounds.left) list.scrollLeft += tab.left - bounds.left;
      else if (tab.right > bounds.right)
        list.scrollLeft += tab.right - bounds.right;
    };
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [activeId, pillLayoutKey]);

  const select = (item: TabItem) => {
    if (item.browserId) {
      void browser.switchTab(item.browserId);
      openBrowserPanel("user");
    } else if (item.storedId) {
      activateUnifiedTab(item.storedId);
    }
  };
  const { onKeyDown, tabIndexFor } = useTablistKeyboard({
    listRef,
    activeId,
    liveIds,
    onSelect: (id) => {
      const item = items.find((entry) => entry.id === id);
      if (item) select(item);
    },
  });

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const focused = document.activeElement;
    const inside = focused instanceof HTMLElement && list.contains(focused);
    if (inside && focused instanceof HTMLElement) {
      const id = focused.dataset.tab;
      if (id) focusedTabRef.current = id;
      if (!focused.closest('[data-exiting="true"]')) return;
    } else if (focused !== document.body) {
      return;
    }
    if (!focusedTabRef.current) return;
    const buttons = Array.from(
      list.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)'),
    );
    const target =
      buttons.find((button) => button.dataset.tab === activeId) ?? buttons[0];
    if (target && target.dataset.tab !== focusedTabRef.current) {
      target.focus();
      focusedTabRef.current = target.dataset.tab ?? null;
    }
  }, [activeId, liveKey]);

  const close = (item: TabItem) => {
    if (item.browserId) void browser.closeTab(item.browserId);
    else if (item.storedId) closeUnifiedTab(item.storedId);
  };

  return (
    <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-line bg-inset px-2">
      <div
        ref={listRef}
        role="tablist"
        aria-label={t("パネル切り替え")}
        aria-orientation="horizontal"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="relative flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {pill && (
          <span
            aria-hidden="true"
            data-tab-pill-indicator
            className="pointer-events-none absolute top-0 left-0 z-0 rounded-md border border-line bg-surface shadow-xs transition-[transform,width,height] duration-(--duration-panel) ease-(--ease) motion-reduce:transition-none"
            style={{
              width: pill.width,
              height: pill.height,
              transform: `translate3d(${pill.left}px, ${pill.top}px, 0)`,
            }}
          />
        )}
        {entries.map(({ item: tab, exiting }) => {
          const Icon = tab.icon;
          const avatar =
            tab.kind === "browser" ? tabAvatar(tab.url ?? null) : null;
          const selected = tab.id === activeId && !exiting;
          return (
            <div
              key={tab.id}
              data-exiting={exiting || undefined}
              data-tab-pill={tab.id}
              aria-hidden={exiting || undefined}
              className={cn(
                "group relative z-10 flex h-7 min-w-20 max-w-60 flex-1 items-center gap-1.5 rounded-md border px-2 text-2xs transition-colors",
                exiting
                  ? "pointer-events-none animate-tab-out"
                  : "animate-tab-in",
                selected
                  ? "border-transparent text-fg"
                  : "border-transparent text-muted hover:bg-hover hover:text-fg",
              )}
            >
              {tab.id === activeId &&
              browser.navigating &&
              tab.kind === "browser" ? (
                <Spinner size={11} />
              ) : avatar?.label ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "grid size-3.5 shrink-0 place-items-center rounded-sm text-3xs font-semibold text-avatar-fg",
                    avatar.tone,
                  )}
                >
                  {avatar.label}
                </span>
              ) : (
                <Icon
                  size={11}
                  className="shrink-0 text-faint"
                  aria-hidden="true"
                />
              )}
              <button
                type="button"
                role="tab"
                id={
                  tab.browserId && selected
                    ? "panel-tab-browser"
                    : `panel-tab-${tab.id}`
                }
                data-tab={tab.id}
                aria-selected={selected}
                aria-controls={
                  rightPanel === "none" ? undefined : "right-panel-body"
                }
                tabIndex={exiting ? -1 : tabIndexFor(tab.id)}
                disabled={exiting}
                onFocus={() => {
                  focusedTabRef.current = tab.id;
                }}
                onClick={() => select(tab)}
                onKeyDown={(event) => {
                  if (event.key === "Delete" || event.key === "Backspace") {
                    event.preventDefault();
                    close(tab);
                  }
                }}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    close(tab);
                  }
                }}
                className="flex min-w-0 flex-1 items-center text-start"
                aria-keyshortcuts="Delete Backspace"
                title={tab.label}
              >
                <span className="truncate">{tab.label}</span>
              </button>
              {!!tab.count && (
                <span className="shrink-0 font-mono text-3xs text-faint">
                  {tab.count > 99 ? "99+" : tab.count}
                </span>
              )}
              <Button
                variant="ghost"
                size="icon-xs"
                tabIndex={-1}
                disabled={exiting}
                data-tab={tab.id}
                onFocus={() => {
                  focusedTabRef.current = tab.id;
                }}
                onClick={() => close(tab)}
                title={`${t("タブを閉じる")}: ${tab.label}`}
                aria-label={`${t("タブを閉じる")}: ${tab.label}`}
                className={cn(
                  "shrink-0 transition-opacity",
                  selected
                    ? "opacity-100"
                    : "opacity-60 group-hover:opacity-100 focus-visible:opacity-100",
                )}
              >
                <X size={10} />
              </Button>
            </div>
          );
        })}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            title={t("タブを追加")}
            aria-label={t("タブを追加")}
            className="shrink-0"
          >
            <Plus size={13} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-52">
          <DropdownMenuLabel>{t("タブを追加")}</DropdownMenuLabel>
          {NEW_TAB_KINDS.map((kind) => (
            <DropdownMenuItem
              key={kind}
              disabled={!isPanelAvailable(kind, isAgentSurface)}
              onSelect={() => {
                if (kind === "browser") {
                  void browser.newTab();
                  openBrowserPanel("user");
                } else {
                  addUnifiedTab(kind);
                }
              }}
            >
              {kind === "browser" ? (
                <Globe size={13} className="text-muted" />
              ) : kind === "terminal" ? (
                <SquareTerminal size={13} className="text-muted" />
              ) : kind === "review" ? (
                <ClipboardCheck size={13} className="text-muted" />
              ) : (
                <span className="size-3" aria-hidden="true" />
              )}
              <span className="flex-1">
                {t(kind === "terminal" ? "ターミナル1" : PANEL_LABELS[kind])}
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {items.length > 1 && (
        <TabPicker items={items} activeId={activeId} select={select} />
      )}
    </div>
  );
}

function TabPicker({
  items,
  activeId,
  select,
}: {
  items: TabItem[];
  activeId: string | null;
  select: (item: TabItem) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const matches = items.filter((item) =>
    [item.label, item.url, t(PANEL_LABELS[item.kind])].some((value) =>
      value?.toLowerCase().includes(term),
    ),
  );
  const choose = (item: TabItem) => {
    setOpen(false);
    setQuery("");
    select(item);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          className="shrink-0"
          title={t("タブを検索")}
          aria-label={t("タブを検索")}
        >
          <ListFilter size={13} />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label={t("タブを検索")}
        className="w-72 border border-line p-1"
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          const controls = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>("input,button"),
          );
          const index = controls.indexOf(event.target as HTMLElement);
          controls[
            (index + (event.key === "ArrowDown" ? 1 : -1) + controls.length) %
              controls.length
          ]?.focus();
        }}
      >
        <input
          type="text"
          aria-label={t("タブを検索")}
          placeholder={t("タイトル・URL・種類で検索")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.nativeEvent.isComposing &&
              matches[0]
            ) {
              event.preventDefault();
              choose(matches[0]);
            }
          }}
          className="w-full border-b border-line bg-transparent px-2 py-2 text-xs text-fg outline-none"
        />
        <div className="max-h-[min(18rem,50vh)] overflow-y-auto pt-1">
          {!matches.length && (
            <p role="status" className="p-3 text-xs text-muted">
              {t("一致するタブがありません")}
            </p>
          )}
          {matches.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={item.id === activeId}
                onClick={() => choose(item)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-xs text-fg hover:bg-hover focus-visible:bg-hover"
              >
                <Icon size={14} className="shrink-0 text-muted" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{item.label}</span>
                  {item.url && (
                    <span className="block truncate text-2xs text-muted">
                      {tabLocation(item.url)}
                    </span>
                  )}
                </span>
                {item.id === activeId && <Check size={13} />}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function tabLocation(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.host ? parsed.host + parsed.pathname : url;
  } catch {
    return url;
  }
}
