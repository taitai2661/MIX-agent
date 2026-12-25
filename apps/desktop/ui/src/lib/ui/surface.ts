import type { StateCreator } from "zustand";
import { noteNavigation } from "../navBridge";
import { recordUxEvent } from "../uxEvents";
import { getString, setString } from "../storage";
import type { UiState } from "./mod";

export type View = "chat" | "agents" | "projects" | "schedules" | "settings";

/** Top-level UI surface the user is currently in.
 * - `chat`          — Simple Q&A experience (chat / thinking only, no workspace chrome)
 * - `desktop-agent` — Agentic workspace (agent mode, file tree, changes, activity)
 */
export type Surface = "chat" | "desktop-agent";

/** Run mode understood by the Rust Run Engine (see `core/src/mode.rs`). */
export type RunMode = "chat" | "thinking" | "agent" | "plan";

/** Canonical union for every run mode the engine understands.
 *
 * `RunMode` (above) is kept as an alias for existing imports. Backend
 * payloads (`ConversationSummary.mode`, …) stay `string`: the engine may
 * send a future mode this build does not know, and `surfaceForMode` maps
 * anything unknown to `chat` instead of throwing. */
export type Mode = RunMode;

/** Filter applied to the sidebar thread list. */
export type ThreadFilter = "all" | Surface;

/** Modes a surface allows the user to pick from in the Composer. */
export const SURFACE_MODES: Record<Surface, RunMode[]> = {
  chat: ["chat", "thinking"],
  // `plan` is the engine's read-only mode: it may read and search, refuses
  // every mutation, and proposes the change with `user_plan`. It lives on the
  // agent surface because it needs a workspace to investigate.
  "desktop-agent": ["agent", "plan"],
};

/** Tabs inside the Settings pane (see features/settings/SettingsPane.tsx). */
export type SettingsTab =
  | "appearance"
  | "general"
  | "updates"
  | "backup"
  | "spotlight"
  | "live-activity"
  | "providers"
  | "models"
  | "tools"
  | "mcp"
  | "memory"
  | "knowledge"
  | "skills"
  | "browser"
  | "diagnostics";

export const SURFACE_KEY = "mix-agent-surface";
export const THREAD_FILTER_KEY = "mix-agent-thread-filter";
const SETTINGS_TAB_KEY = "mix-agent-settings-tab";
const CHAT_MODE_KEY = "mix-agent-chat-mode";
const AGENT_MODE_KEY = "mix-agent-agent-mode";

const SURFACES: Surface[] = ["chat", "desktop-agent"];
const THREAD_FILTERS: ThreadFilter[] = ["all", "chat", "desktop-agent"];

const SETTING_TABS: SettingsTab[] = [
  "appearance",
  "general",
  "updates",
  "backup",
  "spotlight",
  "live-activity",
  "providers",
  "models",
  "tools",
  "mcp",
  "memory",
  "knowledge",
  "skills",
  "browser",
  "diagnostics",
];

export function readSettingsTab(): SettingsTab {
  const stored = getString(SETTINGS_TAB_KEY);
  if (stored && SETTING_TABS.includes(stored as SettingsTab))
    return stored as SettingsTab;
  return "appearance";
}

export function readSurface(): Surface {
  const stored = getString(SURFACE_KEY);
  if (stored && SURFACES.includes(stored as Surface)) return stored as Surface;
  return "chat";
}

export function readThreadFilter(): ThreadFilter {
  const stored = getString(THREAD_FILTER_KEY);
  if (stored && THREAD_FILTERS.includes(stored as ThreadFilter))
    return stored as ThreadFilter;
  return "all";
}

/**
 * Pick a default `mode` for a surface that the surface actually supports.
 * Used by `setSurface` to keep `mode` consistent across surfaces.
 */
export function defaultModeForSurface(surface: Surface): RunMode {
  return SURFACE_MODES[surface][0];
}

/** Read the last mode used on a surface, falling back to its default. Stored
 *  values are validated against `SURFACE_MODES` so a mode removed in a later
 *  build can never leak across the workspace split. */
function readModeForSurface(surface: Surface): RunMode {
  const key = surface === "chat" ? CHAT_MODE_KEY : AGENT_MODE_KEY;
  const stored = getString(key);
  if (stored && SURFACE_MODES[surface].includes(stored as RunMode)) {
    return stored as RunMode;
  }
  return defaultModeForSurface(surface);
}

/**
 * Which surface a conversation belongs to, derived from its run mode.
 *
 * `ConversationSummary` carries a `mode`, not a surface, so the sidebar's
 * thread filter has to map one back to the other. It is the inverse of
 * `SURFACE_MODES`: `agent` and `plan` runs live on the desktop-agent surface,
 * everything else (`chat`, `thinking`) is the chat surface.
 */
export function surfaceForMode(mode: Mode | (string & {})): Surface {
  return mode === "agent" || mode === "plan" ? "desktop-agent" : "chat";
}

export interface SurfaceSlice {
  view: View;
  setView: (view: View) => void;
  /** Active tab inside the Settings pane, shared so ⌘K / menu can target it. */
  settingsTab: SettingsTab;
  setSettingsTab: (tab: SettingsTab) => void;
  /** Navigate to the Settings pane, optionally opening a specific tab. */
  openSettings: (tab?: SettingsTab) => void;
  /** Top-level UI surface (chat vs. agent). Persisted to localStorage. */
  surface: Surface;
  setSurface: (surface: Surface) => void;
  /** Sidebar thread list filter. Persisted to localStorage. */
  threadFilter: ThreadFilter;
  setThreadFilter: (filter: ThreadFilter) => void;
  /** Active run mode. Kept in step with the per-surface memory below. */
  mode: RunMode;
  setMode: (mode: RunMode) => void;
  /** Last mode picked on each surface. Switching workspaces restores this
   *  instead of snapping to the surface default: a user who was planning on
   *  the coding surface should still be planning when they come back. */
  chatMode: RunMode;
  agentMode: RunMode;
}

export const createSurfaceSlice: StateCreator<UiState, [], [], SurfaceSlice> = (
  set,
  get,
) => {
  const initialSurface = readSurface();
  const initialChatMode = readModeForSurface("chat");
  const initialAgentMode = readModeForSurface("desktop-agent");
  const initialMode =
    initialSurface === "desktop-agent" ? initialAgentMode : initialChatMode;
  return {
    view: "chat",
    setView: (view) => {
      set({ view });
      noteNavigation();
    },
    settingsTab: readSettingsTab(),
    setSettingsTab: (settingsTab) => {
      recordUxEvent("settings_opened", { tab: settingsTab });
      setString(SETTINGS_TAB_KEY, settingsTab);
      set({ settingsTab });
      noteNavigation();
    },
    openSettings: (tab) => {
      set((state) => {
        const settingsTab = tab ?? state.settingsTab;
        recordUxEvent("settings_opened", { tab: settingsTab });
        // Persist the target tab: without this a reload always reopened the
        // default tab even when the user was deep in another section.
        setString(SETTINGS_TAB_KEY, settingsTab);
        return { view: "settings", settingsTab };
      });
      noteNavigation();
    },
    surface: initialSurface,
    setSurface: (surface) => {
      setString(SURFACE_KEY, surface);
      // Full view is a transient expansion of the current surface; carrying it
      // across a surface switch could hide the new surface's chat behind a
      // panel that merely survived the transition. Route through the panel
      // slice so the storage key stays owned in one place.
      get().setSidePanelMode("split");
      set((state) => {
        // Restore the mode last used on the target surface. Persisted state from
        // an older build (or a mode removed in an upgrade) may still be invalid,
        // so validate before applying and fall back to the surface default.
        const remembered =
          surface === "desktop-agent" ? state.agentMode : state.chatMode;
        const nextMode = SURFACE_MODES[surface].includes(remembered)
          ? remembered
          : defaultModeForSurface(surface);
        const targetConvId =
          surface === "desktop-agent"
            ? state.agentConversationId
            : state.chatConversationId;
        const draft =
          surface === "desktop-agent"
            ? state.agentNewThreadDraft
            : state.chatNewThreadDraft;
        return {
          surface,
          mode: nextMode,
          // Heal a stale remembered value so the next switch validates cleanly.
          ...(surface === "chat"
            ? { chatMode: nextMode }
            : { agentMode: nextMode }),
          conversationId: draft ? null : targetConvId,
          newThreadDraft: draft,
          view: "chat",
          activityRunId: null,
          diffTarget: null,
          filePreviewPath: null,
          filePreviewLine: null,
          sidePanelMode: "split",
        };
      });
      noteNavigation();
    },
    threadFilter: readThreadFilter(),
    setThreadFilter: (threadFilter) => {
      setString(THREAD_FILTER_KEY, threadFilter);
      set({ threadFilter });
    },
    mode: initialMode,
    chatMode: initialChatMode,
    agentMode: initialAgentMode,
    setMode: (mode) => {
      // Refuse modes that no active surface supports and snap to the surface
      // default instead. This keeps `mode` always within `SURFACE_MODES[surface]`
      // so the Composer never offers an unsupported choice.
      const surface = get().surface;
      if (!SURFACE_MODES[surface].includes(mode)) {
        set({ mode: defaultModeForSurface(surface) });
        return;
      }
      // Remember the pick per surface so switching workspaces is not a reset.
      setString(surface === "chat" ? CHAT_MODE_KEY : AGENT_MODE_KEY, mode);
      set(
        surface === "chat"
          ? { mode, chatMode: mode }
          : { mode, agentMode: mode },
      );
    },
  };
};
