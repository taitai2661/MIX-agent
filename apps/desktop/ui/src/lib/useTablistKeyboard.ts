import type { KeyboardEvent, RefObject } from "react";

const NAV_KEYS = ["ArrowLeft", "ArrowRight", "Home", "End"] as const;

/**
 * The WAI-ARIA tabs keyboard model, shared by the right-panel tabs and the
 * browser's page tabs so both strips behave identically: arrows move between
 * tabs (wrapping at the ends), Home/End jump to the first/last, and selection
 * follows focus. Only one tab — the selected one, or the first live one while
 * the selection is exiting — is in the Tab order.
 *
 * Exiting tabs carry `data-exiting="true"` and are `disabled` while they fade;
 * they are skipped for both the tab stop and arrow navigation.
 */
export function useTablistKeyboard({
  listRef,
  activeId,
  liveIds,
  onSelect,
}: {
  listRef: RefObject<HTMLElement | null>;
  activeId: string | null;
  /** Live tab ids, in DOM order. */
  liveIds: readonly string[];
  onSelect: (id: string) => void;
}) {
  const tabIndexFor = (id: string): number => {
    const selectedLive = activeId !== null && liveIds.includes(activeId);
    const tabStop = selectedLive ? activeId : liveIds[0];
    return id === tabStop ? 0 : -1;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!NAV_KEYS.includes(event.key as (typeof NAV_KEYS)[number])) return;
    const buttons = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="tab"]:not([data-exiting="true"]):not(:disabled)',
      ) ?? [],
    );
    if (buttons.length === 0) return;
    const focusedId = document.activeElement?.getAttribute("data-tab");
    const focused = buttons.findIndex(
      (button) => button.dataset.tab === focusedId,
    );
    const selected = buttons.findIndex(
      (button) => button.dataset.tab === activeId,
    );
    const index = focused >= 0 ? focused : Math.max(0, selected);
    let next = index;
    if (event.key === "ArrowLeft") {
      next = index <= 0 ? buttons.length - 1 : index - 1;
    } else if (event.key === "ArrowRight") {
      next = index >= buttons.length - 1 ? 0 : index + 1;
    } else if (event.key === "Home") {
      next = 0;
    } else {
      next = buttons.length - 1;
    }
    event.preventDefault();
    const target = buttons[next];
    target.focus();
    if (target.dataset.tab) onSelect(target.dataset.tab);
  };

  return { onKeyDown, tabIndexFor };
}
