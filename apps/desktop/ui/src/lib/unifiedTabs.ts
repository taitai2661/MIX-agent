/// The right panel's unified tab model.
///
/// Browser pages are owned by Rust (one native child WebView per tab) and are
/// mirrored into the strip from `useWebviewBrowser`. Everything else (terminal,
/// review and the ordinary panel destinations) is a small UI-owned record that
/// survives restarts in localStorage, just like the rest of the panel state.

import { getJSON, setJSON } from "./storage";
import type { RightPanelTab } from "./panelTabs";

/** Panel destinations that can live in the unified tab strip. */
export type UnifiedTabKind = RightPanelTab | "review";

/** Browser pages are not stored here: Rust owns their ids and lifecycle. */
export type StoredTabKind = Exclude<UnifiedTabKind, "browser">;

export interface StoredUnifiedTab {
  id: string;
  kind: StoredTabKind;
  /** I18n key for the label. Defaults to the panel's own label. */
  label?: string;
}

export const UNIFIED_TABS_KEY = "mix-agent-unified-tabs";
export const ACTIVE_TAB_KEY = "mix-agent-active-tab";

const STORED_KINDS: readonly StoredTabKind[] = [
  "activity",
  "usage",
  "changes",
  "problems",
  "terminal",
  "review",
];

export function isStoredTabKind(value: unknown): value is StoredTabKind {
  return (
    typeof value === "string" && STORED_KINDS.includes(value as StoredTabKind)
  );
}

export function isStoredUnifiedTab(value: unknown): value is StoredUnifiedTab {
  if (!value || typeof value !== "object") return false;
  const tab = value as Partial<StoredUnifiedTab>;
  return (
    typeof tab.id === "string" &&
    tab.id.length > 0 &&
    isStoredTabKind(tab.kind) &&
    (tab.label === undefined || typeof tab.label === "string")
  );
}

function isStoredUnifiedTabs(value: unknown): value is StoredUnifiedTab[] {
  return Array.isArray(value) && value.every(isStoredUnifiedTab);
}

/** Tabs the bar starts with. The panel itself stays closed on a fresh install. */
export function defaultStoredTabs(): StoredUnifiedTab[] {
  return [
    { id: "tab-review", kind: "review" },
    { id: "tab-terminal", kind: "terminal", label: "ターミナル1" },
    // Labels are translated at creation time by `addUnifiedTab`; stored tabs
    // keep the label they were created with.
  ];
}

export function readStoredTabs(): StoredUnifiedTab[] {
  const tabs = getJSON<StoredUnifiedTab[]>(
    UNIFIED_TABS_KEY,
    defaultStoredTabs(),
    isStoredUnifiedTabs,
  );
  // An empty array is a deliberate "all tabs closed" state; keep it.
  return tabs.slice(0, 24);
}

export function writeStoredTabs(tabs: readonly StoredUnifiedTab[]): void {
  setJSON(UNIFIED_TABS_KEY, tabs.slice(0, 24));
}

export function readActiveTabId(): string | null {
  const raw = getJSON<string | null>(
    ACTIVE_TAB_KEY,
    null,
    (v): v is string | null =>
      v === null || (typeof v === "string" && v.length > 0),
  );
  return raw;
}

export function writeActiveTabId(id: string | null): void {
  if (id === null) setJSON(ACTIVE_TAB_KEY, null);
  else setJSON(ACTIVE_TAB_KEY, id);
}

let nextId = 0;

/** Unique within the lifetime of the app; the value is persisted with the tab. */
export function newTabId(kind: StoredTabKind): string {
  nextId += 1;
  return `tab-${kind}-${Date.now().toString(36)}-${nextId.toString(36)}`;
}

/** Label shown on a stored tab. Terminal keeps its numbered name. */
export function tabLabel(tab: StoredUnifiedTab, panelLabel: string): string {
  return tab.label ?? panelLabel;
}
