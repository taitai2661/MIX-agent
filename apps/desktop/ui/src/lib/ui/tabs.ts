import type { StateCreator } from "zustand";
import { tf } from "@/lib/i18n";
import {
  newTabId,
  readActiveTabId,
  readStoredTabs,
  writeActiveTabId,
  writeStoredTabs,
  type StoredTabKind,
  type StoredUnifiedTab,
} from "../unifiedTabs";
import type { UiState } from "./mod";

export interface UnifiedTabsSlice {
  /** Non-browser tabs. Browser pages come from `useWebviewBrowser`. */
  unifiedTabs: StoredUnifiedTab[];
  /** Active non-browser tab, or null when a browser page / non-tab target is active. */
  activeTabId: string | null;
  /** Find an existing tab of a kind or create one; does not change selection. */
  ensureUnifiedTab: (kind: StoredTabKind) => string;
  addUnifiedTab: (kind: StoredTabKind) => string;
  activateUnifiedTab: (id: string) => void;
  closeUnifiedTab: (id: string) => void;
}

export const createUnifiedTabsSlice: StateCreator<
  UiState,
  [],
  [],
  UnifiedTabsSlice
> = (set, get) => {
  const unifiedTabs = readStoredTabs();
  const storedActive = readActiveTabId();
  return {
    unifiedTabs,
    // A tab can be removed in another window while this one is closed; never
    // restore a selection that no longer names a live tab.
    activeTabId:
      storedActive && unifiedTabs.some((tab) => tab.id === storedActive)
        ? storedActive
        : null,
    ensureUnifiedTab: (kind) => {
      const existing = get().unifiedTabs.find((tab) => tab.kind === kind);
      if (existing) return existing.id;
      const tab: StoredUnifiedTab = {
        id: newTabId(kind),
        kind,
        ...(kind === "terminal" ? { label: "ターミナル1" } : {}),
      };
      const unifiedTabs = [...get().unifiedTabs, tab];
      writeStoredTabs(unifiedTabs);
      set({ unifiedTabs });
      return tab.id;
    },
    addUnifiedTab: (kind) => {
      // Terminals are separate PTY sessions per tab, so every request opens a
      // new numbered tab. Observation panels stay singletons.
      if (kind !== "terminal") {
        const id = get().ensureUnifiedTab(kind);
        get().setRightPanel(kind);
        writeActiveTabId(id);
        set({ activeTabId: id });
        return id;
      }
      // Number from the highest existing suffix rather than the tab count, so
      // closing terminal 1 of 2 and adding a new tab cannot duplicate the
      // remaining "2".
      const highest = get().unifiedTabs.reduce((max, entry) => {
        if (entry.kind !== "terminal" || !entry.label) return max;
        const match = entry.label.match(/(\d+)\s*$/);
        return match ? Math.max(max, Number(match[1])) : max;
      }, 0);
      const tab: StoredUnifiedTab = {
        id: newTabId(kind),
        kind,
        label: tf("ターミナル{count}", { count: highest + 1 }),
      };
      const all = [...get().unifiedTabs, tab];
      const overflow = all.slice(0, Math.max(0, all.length - 24));
      const unifiedTabs = all.slice(-24);
      if (overflow.length > 0) {
        // Tabs dropped by the 24-tab cap must release their backend PTY; they
        // are no longer reachable in the strip and would otherwise leak
        // against the server's 32-session limit.
        const droppedTerminalIds = overflow
          .filter((entry) => entry.kind === "terminal")
          .map((entry) => entry.id);
        if (droppedTerminalIds.length > 0) {
          void import("@/lib/api")
            .then(({ api }) =>
              Promise.all(
                droppedTerminalIds.map((id) =>
                  api.ptyClose(id).catch(() => undefined),
                ),
              ),
            )
            .catch(() => undefined);
        }
      }
      writeStoredTabs(unifiedTabs);
      get().setRightPanel(kind);
      writeActiveTabId(tab.id);
      set({ unifiedTabs, activeTabId: tab.id });
      return tab.id;
    },
    activateUnifiedTab: (id) => {
      const tab = get().unifiedTabs.find((entry) => entry.id === id);
      if (!tab) return;
      get().setRightPanel(tab.kind);
      writeActiveTabId(id);
      set({ activeTabId: id });
    },
    closeUnifiedTab: (id) => {
      const state = get();
      const index = state.unifiedTabs.findIndex((tab) => tab.id === id);
      if (index < 0) return;
      const closing = state.unifiedTabs[index];
      if (closing.kind === "terminal") {
        // Closing the tab is what releases its backend PTY; switching away
        // from the terminal pane must leave the shell running.
        void import("@/lib/api")
          .then(({ api }) => api.ptyClose(id))
          .catch(() => undefined);
      }
      const unifiedTabs = state.unifiedTabs.filter((tab) => tab.id !== id);
      writeStoredTabs(unifiedTabs);
      if (state.activeTabId !== id) {
        set({ unifiedTabs });
        return;
      }
      const next = unifiedTabs[index] ?? unifiedTabs[index - 1] ?? null;
      if (next) {
        writeActiveTabId(next.id);
        state.setRightPanel(next.kind);
        set({ unifiedTabs, activeTabId: next.id });
        return;
      }
      writeActiveTabId(null);
      state.setRightPanel("none");
      set({ unifiedTabs, activeTabId: null });
    },
  };
};
