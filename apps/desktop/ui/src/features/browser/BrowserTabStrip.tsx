import { useEffect, useRef } from "react";
import { Globe, Plus, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { BrowserTabView } from "@/lib/types";
import { Spinner } from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import { usePresenceList } from "@/lib/usePresenceList";
import { useTablistKeyboard } from "@/lib/useTablistKeyboard";

interface BrowserTabStripProps {
  tabs: BrowserTabView[];
  /** A navigation/tab action is in flight; show a spinner on the active tab. */
  loading?: boolean;
  onSwitch: (id: string) => void;
  onClose: (id: string) => void;
  onNew: () => void;
}

const AVATAR_TONES = [
  "bg-avatar-1",
  "bg-avatar-2",
  "bg-avatar-3",
  "bg-avatar-4",
  "bg-avatar-5",
  "bg-avatar-6",
];

/** One deterministic letter + colour per host; no network favicon fetch.
 *
 *  Fetching `/favicon.ico` from the WebView would bypass the browser's egress
 *  gate, so a page could make the app dial a private address via
 *  `<link rel="icon">`. The host text is enough to tell tabs apart.
 */
export function tabAvatar(url: string | null): {
  label: string;
  tone: string;
} {
  if (!url || url === "about:blank") return { label: "", tone: "" };
  let host = url;
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    // Keep the raw string; a malformed URL still gets a stable avatar.
  }
  const label = (host[0] ?? "?").toUpperCase();
  let hash = 0;
  for (let i = 0; i < host.length; i += 1) {
    hash = (hash * 31 + host.charCodeAt(i)) >>> 0;
  }
  return { label, tone: AVATAR_TONES[hash % AVATAR_TONES.length] };
}

/** Native WebView tabs, driven by the backend's `tabs` / `new_tab` actions.
 *
 *  Page tabs are a second row under the unified panel tab bar. The panel owns
 *  the close/full controls, so this strip only handles the pages themselves.
 */
export function BrowserTabStrip({
  tabs,
  loading = false,
  onSwitch,
  onClose,
  onNew,
}: BrowserTabStripProps) {
  // A closed tab fades out before the row reflows, instead of yanking its
  // neighbours sideways in one frame.
  const entries = usePresenceList(tabs);
  const listRef = useRef<HTMLDivElement | null>(null);
  const focusedTabRef = useRef<string | null>(null);
  const activeId = tabs.find((tab) => tab.active)?.id ?? null;
  const liveIds = entries
    .filter((entry) => !entry.exiting)
    .map((entry) => entry.item.id);
  const liveKey = liveIds.join("\u0000");
  const { onKeyDown, tabIndexFor } = useTablistKeyboard({
    listRef,
    activeId,
    liveIds,
    onSelect: onSwitch,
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
      // Focus is on a real control elsewhere; leave it alone.
      return;
    }
    // Disabling an exiting tab's buttons blurs them to <body>; reduced motion
    // unmounts the row outright. Move focus to the newly active page tab (or
    // the first live one) so closing a tab never drops the keyboard user out.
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

  return (
    <div className="flex h-8 shrink-0 items-center gap-1 border-b border-line bg-inset px-2">
      <div
        ref={listRef}
        role="tablist"
        aria-label={t("ブラウザ")}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {entries.map(({ item: tab, exiting }) => {
          const label = tab.title?.trim() || tab.url || t("新しいタブ");
          const avatar = tabAvatar(tab.url);
          return (
            <div
              key={tab.id}
              data-exiting={exiting || undefined}
              aria-hidden={exiting || undefined}
              className={cn(
                "group flex h-6 min-w-24 max-w-52 shrink items-center gap-1.5 rounded-md border px-2 text-2xs transition-colors",
                exiting
                  ? "pointer-events-none animate-tab-out"
                  : "animate-tab-in",
                tab.active
                  ? "border-line bg-surface text-fg shadow-xs"
                  : "border-transparent text-muted hover:border-line hover:bg-hover hover:text-fg",
              )}
            >
              {tab.active && loading ? (
                <Spinner size={11} />
              ) : avatar.label ? (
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
                <Globe size={11} className="shrink-0 text-faint" />
              )}
              <button
                type="button"
                role="tab"
                data-tab={tab.id}
                aria-selected={tab.active && !exiting}
                tabIndex={exiting ? -1 : tabIndexFor(tab.id)}
                // Disabling blurs a focused tab (and its close button), so no
                // focusable descendant is left inside the aria-hidden row.
                disabled={exiting}
                onFocus={() => {
                  focusedTabRef.current = tab.id;
                }}
                onClick={() => onSwitch(tab.id)}
                onKeyDown={(event) => {
                  // The close button is deliberately outside the Tab order;
                  // Delete on the focused tab is the keyboard equivalent.
                  if (event.key === "Delete" || event.key === "Backspace") {
                    event.preventDefault();
                    onClose(tab.id);
                  }
                }}
                onAuxClick={(event) => {
                  // Middle-click closes, as in Chrome.
                  if (event.button === 1) {
                    event.preventDefault();
                    onClose(tab.id);
                  }
                }}
                className="flex min-w-0 flex-1 items-center text-start"
                aria-keyshortcuts="Delete Backspace"
                title={`${tab.url ?? label} · Delete`}
              >
                <span className="truncate">{label}</span>
              </button>
              <Button
                variant="ghost"
                size="icon-xs"
                // Only the tab itself is a tab stop; the close button is a
                // secondary control, reachable by Delete on the focused tab
                // (as well as by pointer), not a second stop in the tablist.
                tabIndex={-1}
                disabled={exiting}
                data-tab={tab.id}
                onFocus={() => {
                  focusedTabRef.current = tab.id;
                }}
                onClick={() => onClose(tab.id)}
                title={`${t("タブを閉じる")}: ${label}`}
                aria-label={`${t("タブを閉じる")}: ${label}`}
                className={cn(
                  "shrink-0 transition-opacity",
                  tab.active
                    ? "opacity-100"
                    : "opacity-60 group-hover:opacity-100 focus-visible:opacity-100",
                )}
              >
                <X size={10} />
              </Button>
            </div>
          );
        })}
        <button
          type="button"
          onClick={onNew}
          title={t("新しいタブ")}
          aria-label={t("新しいタブ")}
          className="sticky right-0 z-10 grid size-6 shrink-0 place-items-center rounded-md bg-inset text-faint transition-colors hover:bg-hover hover:text-fg"
        >
          <Plus size={13} />
        </button>
      </div>
    </div>
  );
}
