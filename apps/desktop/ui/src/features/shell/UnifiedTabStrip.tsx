import { useEffect, useRef } from "react";
import {
  Activity,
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
import { useUi } from "@/lib/ui";
import { useBrowser } from "@/features/browser/BrowserProvider";
import { tabAvatar } from "@/lib/tabAvatar";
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
  const { onKeyDown, tabIndexFor } = useTablistKeyboard({
    listRef,
    activeId,
    liveIds,
    onSelect: (id) => {
      const item = items.find((entry) => entry.id === id);
      if (!item) return;
      if (item.browserId) {
        void browser.switchTab(item.browserId);
        openBrowserPanel("user");
      } else if (item.storedId) {
        activateUnifiedTab(item.storedId);
      }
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
        className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {entries.map(({ item: tab, exiting }) => {
          const Icon = tab.icon;
          const avatar =
            tab.kind === "browser" ? tabAvatar(tab.url ?? null) : null;
          const selected = tab.id === activeId && !exiting;
          return (
            <div
              key={tab.id}
              data-exiting={exiting || undefined}
              aria-hidden={exiting || undefined}
              className={cn(
                "group flex h-6 min-w-20 max-w-52 shrink items-center gap-1.5 rounded-md border px-2 text-2xs transition-colors",
                exiting
                  ? "pointer-events-none animate-tab-out"
                  : "animate-tab-in",
                selected
                  ? "border-line bg-surface text-fg shadow-xs"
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
                id={tab.browserId ? "panel-tab-browser" : `panel-tab-${tab.id}`}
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
                onClick={() => {
                  if (tab.browserId) {
                    void browser.switchTab(tab.browserId);
                    openBrowserPanel("user");
                  } else if (tab.storedId) {
                    activateUnifiedTab(tab.storedId);
                  }
                }}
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
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              title={t("タブを追加")}
              aria-label={t("タブを追加")}
              className="sticky right-0 z-10 shrink-0 bg-inset"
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
      </div>
    </div>
  );
}
