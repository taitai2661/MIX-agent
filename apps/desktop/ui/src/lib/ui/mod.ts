import { create } from "zustand";
import { ACCENT_STORAGE_KEY, storedAccent } from "../accent";
import { getBoolean } from "../storage";
import {
  createSurfaceSlice,
  readSettingsTab,
  readSurface,
  readThreadFilter,
  SURFACE_KEY,
  THREAD_FILTER_KEY,
  type SurfaceSlice,
} from "./surface";
import {
  AGENT_CONVERSATION_KEY,
  CHAT_CONVERSATION_KEY,
  createThreadSlice,
  readStoredConversation,
  type ThreadSlice,
} from "./thread";
import {
  ACTIVE_PROJECT_KEY,
  BROWSER_AUTO_OPEN_KEY,
  createPanelSlice,
  FILE_TREE_KEY,
  readActiveProject,
  readRightPanel,
  readRightPanelDocked,
  readRightPanelRatio,
  readRightPanelWidth,
  readSidePanelMode,
  RIGHT_PANEL_DOCKED_KEY,
  RIGHT_PANEL_KEY,
  RIGHT_PANEL_RATIO_KEY,
  RIGHT_PANEL_WIDTH_KEY,
  SIDE_PANEL_MODE_KEY,
  type PanelSlice,
} from "./panel";
import {
  applyDisplayPrefs,
  CODE_WRAP_KEY,
  createDisplaySlice,
  readSendShortcut,
  readZoom,
  REDUCE_MOTION_KEY,
  SEND_SHORTCUT_KEY,
  ZOOM_KEY,
  type DisplaySlice,
} from "./display";
import { createPaletteSlice, type PaletteSlice } from "./palette";
import { createUnifiedTabsSlice, type UnifiedTabsSlice } from "./tabs";
import { createNavSlice, type NavSlice } from "./nav";
import {
  ACTIVE_TAB_KEY,
  readActiveTabId,
  readStoredTabs,
  UNIFIED_TABS_KEY,
} from "../unifiedTabs";

export type UiState = SurfaceSlice &
  ThreadSlice &
  PanelSlice &
  DisplaySlice &
  PaletteSlice &
  UnifiedTabsSlice &
  NavSlice;

export const useUi = create<UiState>()((...a) => ({
  ...createSurfaceSlice(...a),
  ...createThreadSlice(...a),
  ...createPanelSlice(...a),
  ...createDisplaySlice(...a),
  ...createPaletteSlice(...a),
  ...createUnifiedTabsSlice(...a),
  ...createNavSlice(...a),
}));

/**
 * Drop a persisted `activeProjectId` that no longer names a known project
 * (e.g. the project was deleted from another window or device). Call this
 * once the project list has loaded; it clears both the store and the key so
 * a stale id can never resurface on the next boot.
 */
export function pruneStaleActiveProject(knownIds: readonly string[]): void {
  const current = useUi.getState().activeProjectId;
  if (current !== null && !knownIds.includes(current)) {
    useUi.getState().setActiveProjectId(null);
  }
}

// Cross-tab sync: another tab changing persisted UI state should reflect
// here instead of going stale until reload. `storage` events only fire in
// tabs that did *not* make the change, so echoing through the setters below
// cannot loop. Each branch re-reads through the validated reader and only
// writes back when the value actually differs.
const SYNCED_KEYS: ReadonlySet<string> = new Set([
  "mix-agent-sidebar-open",
  RIGHT_PANEL_KEY,
  FILE_TREE_KEY,
  ACTIVE_PROJECT_KEY,
  "mix-agent-settings-tab",
  SURFACE_KEY,
  THREAD_FILTER_KEY,
  SEND_SHORTCUT_KEY,
  RIGHT_PANEL_WIDTH_KEY,
  RIGHT_PANEL_RATIO_KEY,
  RIGHT_PANEL_DOCKED_KEY,
  UNIFIED_TABS_KEY,
  ACTIVE_TAB_KEY,
  CHAT_CONVERSATION_KEY,
  AGENT_CONVERSATION_KEY,
  ZOOM_KEY,
  CODE_WRAP_KEY,
  REDUCE_MOTION_KEY,
  ACCENT_STORAGE_KEY,
]);

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (!event.key || !SYNCED_KEYS.has(event.key)) return;
    const state = useUi.getState();
    switch (event.key) {
      case CHAT_CONVERSATION_KEY: {
        const next = readStoredConversation(CHAT_CONVERSATION_KEY);
        if (next !== state.chatConversationId)
          state.setChatConversationId(next);
        break;
      }
      case AGENT_CONVERSATION_KEY: {
        const next = readStoredConversation(AGENT_CONVERSATION_KEY);
        if (next !== state.agentConversationId)
          state.setAgentConversationId(next);
        break;
      }
      case "mix-agent-settings-tab": {
        const next = readSettingsTab();
        if (next !== state.settingsTab) state.setSettingsTab(next);
        break;
      }
      case SURFACE_KEY: {
        // `setSurface` also snaps `mode` into the surface's allowed set.
        const next = readSurface();
        if (next !== state.surface) state.setSurface(next);
        break;
      }
      case THREAD_FILTER_KEY: {
        const next = readThreadFilter();
        if (next !== state.threadFilter) state.setThreadFilter(next);
        break;
      }
      case "mix-agent-sidebar-open": {
        const next = getBoolean("mix-agent-sidebar-open", true);
        if (next !== state.sidebarOpen) state.toggleSidebar();
        break;
      }
      case FILE_TREE_KEY: {
        const next = getBoolean(FILE_TREE_KEY, false);
        if (next !== state.fileTreeOpen) state.toggleFileTree();
        break;
      }
      case SEND_SHORTCUT_KEY: {
        const next = readSendShortcut();
        if (next !== state.sendShortcut) state.setSendShortcut(next);
        break;
      }
      case RIGHT_PANEL_WIDTH_KEY: {
        const next = readRightPanelWidth();
        if (next !== state.rightPanelWidth) state.setRightPanelWidth(next);
        break;
      }
      case RIGHT_PANEL_RATIO_KEY: {
        const next = readRightPanelRatio();
        if (next !== state.rightPanelRatio) state.setRightPanelRatio(next);
        break;
      }
      case RIGHT_PANEL_DOCKED_KEY: {
        const next = readRightPanelDocked();
        if (next !== state.rightPanelDocked) state.setRightPanelDocked(next);
        break;
      }
      case RIGHT_PANEL_KEY: {
        const next = readRightPanel();
        if (next !== state.rightPanel) state.setRightPanel(next);
        break;
      }
      case UNIFIED_TABS_KEY: {
        const next = readStoredTabs();
        if (JSON.stringify(next) !== JSON.stringify(state.unifiedTabs))
          useUi.setState({ unifiedTabs: next });
        break;
      }
      case ACTIVE_TAB_KEY: {
        const next = readActiveTabId();
        if (next !== state.activeTabId) useUi.setState({ activeTabId: next });
        break;
      }
      case SIDE_PANEL_MODE_KEY: {
        const next = readSidePanelMode();
        if (next !== state.sidePanelMode) state.setSidePanelMode(next);
        break;
      }
      case BROWSER_AUTO_OPEN_KEY: {
        const next = getBoolean(BROWSER_AUTO_OPEN_KEY, true);
        if (next !== state.browserAutoOpen) state.setBrowserAutoOpen(next);
        break;
      }
      case ACTIVE_PROJECT_KEY: {
        // `null` covers both "removed" and "emptied" on the other side.
        const next = readActiveProject();
        if (next !== state.activeProjectId) state.setActiveProjectId(next);
        break;
      }
      case ACCENT_STORAGE_KEY: {
        const next = storedAccent();
        if (next !== state.accent) state.setAccent(next);
        break;
      }
      case ZOOM_KEY: {
        const next = readZoom();
        if (next !== state.zoom) state.setZoom(next);
        break;
      }
      case CODE_WRAP_KEY: {
        const next = getBoolean(CODE_WRAP_KEY, false);
        if (next !== state.codeWrap) state.setCodeWrap(next);
        break;
      }
      case REDUCE_MOTION_KEY: {
        const next = getBoolean(REDUCE_MOTION_KEY, false);
        if (next !== state.reduceMotion) state.setReduceMotion(next);
        break;
      }
    }
  });
}

// Apply once at boot, before the first interactive frame. `main.tsx` imports
// the store through App, so this runs before the shell paints.
applyDisplayPrefs(useUi.getState());

export * from "./surface";
export * from "./thread";
export * from "./panel";
export * from "./display";
export * from "./palette";
export * from "./nav";
