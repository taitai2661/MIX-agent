import { useEffect, useState } from "react";
import { prefersReducedMotion } from "./motion";

/** Default time an item stays mounted to play its CSS exit animation.
 *  Keep in sync with `--animate-tab-out` in tokens.css. */
export const PRESENCE_EXIT_MS = 160;
/** Reduced motion removes the fade entirely: no exit frame, no timer. */
const NO_EXIT_MS = 0;

export interface PresentItem<T> {
  item: T;
  /** Removed from the source list; kept mounted to play its exit animation. */
  exiting: boolean;
}

interface ExitRecord<T> {
  item: T;
  /** Index the item occupied in the previously *painted* row. */
  order: number;
  /** Wall-clock time at which the fade is over. */
  expiresAt: number;
}

interface PresenceState<T> {
  /** Id signature of the last live row we reconciled. */
  signature: string;
  /** Last live items, for the data snapshot of an item that disappears. */
  lastItems: readonly T[];
  /** Last *painted* order (live + exiting), so a later removal keeps its slot
   *  relative to tabs that are already fading out. */
  paintedOrder: string[];
  exiting: Map<string, ExitRecord<T>>;
}

function signatureOf(items: readonly { id: string }[]): string {
  return items.map((item) => item.id).join("\u0000");
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * Keep removed items in the DOM for one animation window so CSS can play an
 * exit transition, without making the source of truth (the store) wait.
 *
 * Both tab strips need this: the panel tabs lose their agent-only entries when
 * the surface changes, and browser page tabs disappear on close. Unmounting
 * them immediately made the neighbours jump to their new positions in a
 * single frame. Exiting items stay at their old slot (they are *not* appended
 * to the end of the row) and are marked `exiting`, so callers can hide them
 * from assistive tech and keyboard navigation while they fade out.
 */
export function usePresenceList<T extends { id: string }>(
  items: readonly T[],
  durationMs = PRESENCE_EXIT_MS,
): PresentItem<T>[] {
  const [, forceRender] = useState(0);
  const signature = signatureOf(items);
  // The derived snapshot lives in state, not in refs. Writing a ref during
  // render could poison a concurrent render React later throws away: a removal
  // from a discarded render would leave an exit record in the committed tree.
  // Setting state during render is the supported way to adjust derived state —
  // React re-renders this component with the new value before committing.
  const [state, setState] = useState<PresenceState<T>>(() => ({
    signature,
    lastItems: items,
    paintedOrder: items.map((item) => item.id),
    exiting: new Map(),
  }));

  const now = Date.now();
  const duration = prefersReducedMotion() ? NO_EXIT_MS : durationMs;
  const currentIds = new Set(items.map((item) => item.id));
  let nextSignature = state.signature;
  let lastItems = state.lastItems;
  let exiting = state.exiting;
  let changed = false;

  // Detect removals during render, not in an effect. The exiting copy has to
  // exist in the very commit that drops the live item; otherwise the row
  // reflows for one painted frame before the fade-out node appears.
  if (state.signature !== signature) {
    exiting = new Map(exiting);
    // An item that came back before its timer fired is live again. Drop the
    // leftover exit copy so it is not rendered twice / out of order.
    for (const id of exiting.keys()) {
      if (currentIds.has(id)) exiting.delete(id);
    }
    if (duration > NO_EXIT_MS) {
      const byId = new Map(lastItems.map((item) => [item.id, item]));
      state.paintedOrder.forEach((id, order) => {
        if (!currentIds.has(id) && !exiting.has(id)) {
          const item = byId.get(id);
          if (item) {
            exiting.set(id, { item, order, expiresAt: now + duration });
          }
        }
      });
    }
    nextSignature = signature;
    lastItems = items;
    changed = true;
  }

  // Expiry is decided by the clock, not by the timer callback: a timer that
  // fires late still prunes here, and any unrelated render prunes too.
  let hasExpired = false;
  for (const record of exiting.values()) {
    if (now >= record.expiresAt) {
      hasExpired = true;
      break;
    }
  }
  if (hasExpired) {
    exiting = new Map(exiting);
    for (const [id, record] of exiting) {
      if (now >= record.expiresAt) exiting.delete(id);
    }
    changed = true;
  }

  const result: PresentItem<T>[] = items.map((item) => ({
    item,
    exiting: false,
  }));
  const exits = [...exiting.values()].sort((a, b) => a.order - b.order);
  for (const record of exits) {
    // Insert at the slot the item held before removal. Ascending order means
    // earlier insertions cannot push later ones past their original slot.
    result.splice(Math.min(record.order, result.length), 0, {
      item: record.item,
      exiting: true,
    });
  }
  const paintedOrder = result.map((entry) => entry.item.id);
  if (!sameOrder(paintedOrder, state.paintedOrder)) changed = true;

  if (changed) {
    setState({
      signature: nextSignature,
      lastItems,
      paintedOrder,
      exiting,
    });
  }

  // One timer for the earliest expiry. Unrelated changes (a tab opening, a
  // title updating, another removal) must not restart it, or already-hidden
  // tabs keep occupying layout until the last change's timer fires.
  let nextExpiry = Infinity;
  for (const record of exiting.values()) {
    if (record.expiresAt < nextExpiry) nextExpiry = record.expiresAt;
  }
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(
      () => forceRender((count) => count + 1),
      Math.max(NO_EXIT_MS, nextExpiry - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [nextExpiry]);

  return result;
}
