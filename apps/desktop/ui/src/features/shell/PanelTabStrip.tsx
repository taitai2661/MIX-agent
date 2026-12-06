import { useLayoutEffect, useRef, useState } from "react";
import {
  Activity,
  CircleAlert,
  Gauge,
  GitBranch,
  Globe,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import {
  RIGHT_PANEL_TABS,
  isPanelAvailable,
  isRightPanelTab,
  type RightPanelTab,
} from "@/lib/panelTabs";
import { usePresenceList } from "@/lib/usePresenceList";
import { useTablistKeyboard } from "@/lib/useTablistKeyboard";
import { useUi } from "@/lib/ui";

const TAB_ICONS: Record<RightPanelTab, LucideIcon> = {
  activity: Activity,
  usage: Gauge,
  changes: GitBranch,
  problems: CircleAlert,
  browser: Globe,
  terminal: SquareTerminal,
};

/**
 * Approximate width of one labelled tab. When the strip is narrower than
 * `tabs × this`, unselected labels collapse to icons instead of pushing tabs
 * into a hidden scrollbar.
 */
const COMPACT_TAB_WIDTH = 100;

/**
 * Always-visible panel switcher below the title bar.
 *
 * This is the only panel tab strip: choosing a destination needs no menu and
 * works while the panel is closed. The right panel's own header keeps only the
 * full-view / width / dock / close controls. Agent-only tabs appear and leave
 * with the surface; removed tabs stay mounted for one exit animation so the
 * remaining ones slide into place instead of jumping.
 */
export function PanelTabStrip({ changedFiles = 0 }: { changedFiles?: number }) {
  const storedPanel = useUi((s) => s.rightPanel);
  const surface = useUi((s) => s.surface);
  const setRightPanel = useUi((s) => s.setRightPanel);
  const openBrowserPanel = useUi((s) => s.openBrowserPanel);
  const isAgentSurface = surface === "desktop-agent";
  const active = isRightPanelTab(storedPanel) ? storedPanel : null;
  const listRef = useRef<HTMLDivElement | null>(null);
  const focusedTabRef = useRef<string | null>(null);
  const [indicator, setIndicator] = useState<{
    left: number;
    width: number;
  } | null>(null);
  const [listWidth, setListWidth] = useState<number | null>(null);

  const selectTab = (tab: RightPanelTab) => {
    if (tab === "browser") {
      if (storedPanel !== "browser") openBrowserPanel("user");
      return;
    }
    setRightPanel(tab);
  };

  const tabs = RIGHT_PANEL_TABS.filter((tab) =>
    isPanelAvailable(tab.value, isAgentSurface),
  ).map((tab) => ({ ...tab, id: tab.value }));
  // Agent-only tabs come and go when the surface changes. Keep them mounted
  // for the length of their fade-out so the remaining tabs slide into place.
  const entries = usePresenceList(tabs);
  const tabKey = tabs.map((tab) => tab.id).join("\u0000");
  const liveTabs = entries
    .filter((entry) => !entry.exiting)
    .map((entry) => entry.item);
  const { onKeyDown, tabIndexFor } = useTablistKeyboard({
    listRef,
    activeId: active,
    liveIds: liveTabs.map((tab) => tab.id),
    onSelect: (tab) => {
      if (isRightPanelTab(tab)) selectTab(tab);
    },
  });
  const exitingKey = entries
    .filter((entry) => entry.exiting)
    .map((entry) => entry.item.id)
    .join("\u0000");

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measure = () => {
      // A hidden or not-yet-laid-out strip reports 0. Leave the width unknown
      // so the labels stay expanded instead of collapsing on a bad measurement.
      setListWidth(list.clientWidth > 0 ? list.clientWidth : null);
      const selected = list.querySelector<HTMLElement>(
        '[role="tab"][aria-selected="true"]:not([data-exiting="true"])',
      );
      if (!selected) {
        setIndicator(null);
        return;
      }
      const next = {
        left: selected.offsetLeft,
        width: selected.offsetWidth,
      };
      setIndicator((current) =>
        current?.left === next.left && current.width === next.width
          ? current
          : next,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // Labels collapse at the compact threshold and the panel can be resized,
    // so observe the buttons as well as the strip: the pill follows the
    // selected tab instead of snapping to a stale measurement.
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(list);
    for (const tab of list.querySelectorAll('[role="tab"]')) {
      observer.observe(tab);
    }
    return () => {
      observer.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [active, tabKey, entries.length]);

  // Disabling an exiting tab blurs it to <body>; with reduced motion it is
  // unmounted outright. Hand focus to the newly active tab (or the first live
  // one) before paint, so keyboard users stay inside the strip instead of
  // starting over at the top of the document.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const focused = document.activeElement;
    const inside = focused instanceof HTMLElement && list.contains(focused);
    if (inside && focused instanceof HTMLElement) {
      const id = focused.dataset.tab;
      if (id) focusedTabRef.current = id;
      if (
        !focused.hasAttribute("disabled") &&
        focused.dataset.exiting !== "true"
      ) {
        return;
      }
    } else if (focused !== document.body) {
      // Focus left the strip for a real control elsewhere; do not pull it back.
      return;
    }
    if (!focusedTabRef.current) return;
    const buttons = Array.from(
      list.querySelectorAll<HTMLButtonElement>(
        '[role="tab"]:not([data-exiting="true"])',
      ),
    );
    const target =
      buttons.find((button) => button.dataset.tab === active) ?? buttons[0];
    if (target && target.dataset.tab !== focusedTabRef.current) {
      target.focus();
      focusedTabRef.current = target.dataset.tab ?? null;
    }
  }, [active, exitingKey, tabKey]);

  const compact =
    listWidth !== null && listWidth < tabs.length * COMPACT_TAB_WIDTH;

  return (
    <div className="flex h-8 shrink-0 items-center border-b border-line bg-bg px-2">
      <div
        ref={listRef}
        role="tablist"
        aria-label={t("パネル切り替え")}
        aria-orientation="horizontal"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="relative flex h-7 min-w-0 flex-1 items-center gap-0.5 overflow-x-auto rounded-md border border-line bg-inset p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {indicator && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-0.5 bottom-0.5 left-0 rounded-sm bg-surface shadow-xs will-change-transform transition-[transform,width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
            style={{
              transform: `translateX(${indicator.left}px)`,
              width: indicator.width,
            }}
          />
        )}
        {entries.map(({ item: tab, exiting }) => {
          const Icon = TAB_ICONS[tab.value];
          const selected = active === tab.value && !exiting;
          const showLabel = !compact || selected;
          const label = t(tab.label);
          const count = tab.value === "changes" ? changedFiles : 0;
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              id={exiting ? undefined : `panel-tab-${tab.value}`}
              data-tab={tab.value}
              data-exiting={exiting || undefined}
              // The keyboard hook's contract is to hide exiting entries from
              // assistive tech; `disabled` keeps them out of the tab order too.
              aria-hidden={exiting || undefined}
              aria-selected={selected}
              aria-label={count > 0 ? `${label} ${count}` : label}
              aria-controls={
                exiting || storedPanel === "none"
                  ? undefined
                  : "right-panel-body"
              }
              tabIndex={exiting ? -1 : tabIndexFor(tab.value)}
              title={label}
              disabled={exiting}
              onFocus={() => {
                focusedTabRef.current = tab.value;
              }}
              onClick={() => selectTab(tab.value)}
              className={cn(
                "relative z-10 inline-flex h-full shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-sm text-2xs font-medium whitespace-nowrap transition-colors duration-100",
                compact ? "px-2" : "min-w-20 px-2.5",
                exiting
                  ? "pointer-events-none animate-tab-out"
                  : "animate-tab-in",
                selected
                  ? "text-fg"
                  : "text-muted hover:bg-hover/60 hover:text-fg",
              )}
            >
              <Icon
                size={11}
                className={cn(
                  "shrink-0",
                  selected ? "text-brand" : "text-faint",
                )}
                aria-hidden="true"
              />
              {showLabel && <span className="min-w-0 truncate">{label}</span>}
              {count > 0 && (
                <span className="shrink-0 font-mono text-3xs text-faint">
                  {count > 99 ? "99+" : count}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
