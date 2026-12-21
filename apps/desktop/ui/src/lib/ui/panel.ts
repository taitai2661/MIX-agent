import type { StateCreator } from "zustand";
import { canFullView } from "../panelTabs";
import {
  getBoolean,
  getString,
  removeKey,
  setBoolean,
  setString,
} from "../storage";
import { readSurface } from "./surface";
import { isStoredTabKind } from "../unifiedTabs";
import type { UiState } from "./mod";

export type RightPanel =
  | "none"
  | "activity"
  | "usage"
  | "diff"
  | "changes"
  | "file"
  | "browser"
  | "terminal"
  | "problems"
  | "review";

/** How the thread side panel is presented. Codex calls these split/full view. */
export type SidePanelMode = "split" | "full";

/** Who opened the browser pane. Agent-opened panes must never steal focus. */
export type BrowserOpenedBy = "agent" | "user";

export interface DiffTarget {
  /** Workspace-relative path the `files` tool reported. */
  path: string;
  /** Proposed file content from the tool arguments (`files.write`). */
  content: string;
  /** For `edit`: the anchor and its replacement, applied to the file on disk. */
  oldString?: string;
  newString?: string;
  label: string;
}

export const SIDEBAR_KEY = "mix-agent-sidebar-open";
export const RIGHT_PANEL_KEY = "mix-agent-right-panel";
export const SIDE_PANEL_MODE_KEY = "mix-agent-side-panel-mode";
export const BROWSER_AUTO_OPEN_KEY = "mix-agent-browser-auto-open";
export const FILE_TREE_KEY = "mix-agent-file-tree-open";
export const ACTIVE_PROJECT_KEY = "mix-agent-active-project";
export const RIGHT_PANEL_WIDTH_KEY = "mix-agent-right-panel-width";
export const RIGHT_PANEL_RATIO_KEY = "mix-agent-right-panel-ratio";
export const RIGHT_PANEL_DOCKED_KEY = "mix-agent-right-panel-docked";

export const DEFAULT_RIGHT_PANEL_WIDTH = 380;
export const WIDE_RIGHT_PANEL_WIDTH = 560;
export const MIN_RIGHT_PANEL_WIDTH = 320;
export const MAX_RIGHT_PANEL_WIDTH = 1600;
export const DEFAULT_BROWSER_PANEL_RATIO = 0.5;
export const MIN_BROWSER_PANEL_RATIO = 0.2;
export const MAX_BROWSER_PANEL_RATIO = 0.85;

export function readActiveProject(): string | null {
  const stored = getString(ACTIVE_PROJECT_KEY);
  // An empty string is a tombstone of nothing: treat it as unset so callers
  // never try to resolve a project with no id.
  return stored ? stored : null;
}

function readBoolean(key: string, fallback: boolean): boolean {
  return getBoolean(key, fallback);
}

export function readRightPanel(): RightPanel {
  const stored = getString(RIGHT_PANEL_KEY);
  if (
    stored === "none" ||
    stored === "activity" ||
    stored === "usage" ||
    stored === "diff" ||
    stored === "changes" ||
    stored === "file" ||
    stored === "browser" ||
    stored === "terminal" ||
    stored === "problems" ||
    stored === "review"
  ) {
    return stored;
  }
  // Codex-like default: the centre column owns the full width until the user
  // explicitly opens a side panel. Defaulting to "activity" squeezed every
  // fresh install into a narrow transcript.
  return "none";
}

export function readRightPanelDocked(): boolean {
  return readBoolean(RIGHT_PANEL_DOCKED_KEY, true);
}

export function readSidePanelMode(): SidePanelMode {
  return getString(SIDE_PANEL_MODE_KEY) === "full" ? "full" : "split";
}

function readPanelWidthValue(stored: string | null): number {
  if (stored) {
    const val = Number(stored);
    if (
      !Number.isNaN(val) &&
      val >= MIN_RIGHT_PANEL_WIDTH &&
      val <= MAX_RIGHT_PANEL_WIDTH
    ) {
      return val;
    }
  }
  return DEFAULT_RIGHT_PANEL_WIDTH;
}

export function readRightPanelWidth(): number {
  return readPanelWidthValue(getString(RIGHT_PANEL_WIDTH_KEY));
}

/** Clamp a split ratio into the range the panel can render. */
export function clampBrowserPanelRatio(value: number): number {
  return Math.min(
    MAX_BROWSER_PANEL_RATIO,
    Math.max(MIN_BROWSER_PANEL_RATIO, value),
  );
}

/** Codex remembers the side-panel width per workspace; so do we. */
function workspaceWidthKey(workspaceId: string): string {
  return `${RIGHT_PANEL_WIDTH_KEY}:${workspaceId}`;
}

/** The split ratio is remembered per workspace as well. */
function workspaceRatioKey(workspaceId: string): string {
  return `${RIGHT_PANEL_RATIO_KEY}:${workspaceId}`;
}

function readRightPanelRatioValue(stored: string | null): number | null {
  if (!stored) return null;
  const value = Number(stored);
  if (!Number.isFinite(value)) return null;
  if (value < MIN_BROWSER_PANEL_RATIO || value > MAX_BROWSER_PANEL_RATIO) {
    return null;
  }
  return value;
}

export function readRightPanelRatio(): number | null {
  return readRightPanelRatioValue(getString(RIGHT_PANEL_RATIO_KEY));
}

export interface PanelSlice {
  sidebarOpen: boolean;
  toggleSidebar: () => void;
  fileTreeOpen: boolean;
  toggleFileTree: () => void;
  /** Project whose folder drives the file tree / diff scope. */
  activeProjectId: string | null;
  setActiveProjectId: (id: string | null) => void;
  /** Workspace the active conversation is bound to; drives the browser pane so
   * a manual sign-in lands in the same profile the agent uses. Restoring it
   * also restores the per-workspace panel width/ratio, so this lives on the
   * panel slice next to the keys it reads. */
  workspaceId: string | null;
  setWorkspaceId: (id: string | null) => void;
  rightPanel: RightPanel;
  setRightPanel: (panel: RightPanel) => void;
  /** Split (chat + panel) or full view (panel takes the centre column). */
  sidePanelMode: SidePanelMode;
  setSidePanelMode: (mode: SidePanelMode) => void;
  toggleSidePanelMode: () => void;
  /** Open the browser pane and remember whether the agent or the user did it.
   *
   * `options.ratio` is the agent's presentation hint: a 0.2–0.85 share of the
   * shell width. A user-opened pane keeps the remembered split; an agent-opened
   * pane defaults to 50% so a first browser run is readable. */
  openBrowserPanel: (
    by: BrowserOpenedBy,
    options?: { ratio?: number | null },
  ) => void;
  /** Close the browser pane and remember the run it was dismissed in. */
  dismissBrowserPanel: () => void;
  /**
   * Close whichever panel is open. The browser goes through
   * `dismissBrowserPanel` so an outside click or Escape records the dismissal
   * exactly like the panel's own close button does.
   */
  closeRightPanel: () => void;
  browserOpenedBy: BrowserOpenedBy | null;
  /** Run whose browser auto-open the user dismissed (null = none). */
  browserDismissedRunId: string | null;
  /** New-tab requests waiting for a mounted browser panel. The panel is lazy
   *  and unmounts after its close animation, so a window event fired at that
   *  moment would be lost; the store keeps the request until the panel mounts.
   *  A counter lets repeated requests be coalesced into one pending token. */
  pendingNewTab: number;
  requestBrowserNewTab: () => void;
  consumeBrowserNewTab: () => void;
  /** Auto-open the browser pane when the agent first uses the browser tool. */
  browserAutoOpen: boolean;
  setBrowserAutoOpen: (value: boolean) => void;
  /** Run whose activity is shown in the right panel (live run or history). */
  activityRunId: string | null;
  setActivityRunId: (id: string | null) => void;
  diffTarget: DiffTarget | null;
  openDiff: (target: DiffTarget) => void;
  /** Root-relative path shown in the read-only file preview. */
  filePreviewPath: string | null;
  /** One-based line to reveal when the preview opens (e.g. from Problems). */
  filePreviewLine: number | null;
  openFilePreview: (path: string, line?: number | null) => void;
  /** Git status entry whose diff is shown (set from the changes list). */
  gitDiffPath: string | null;
  setGitDiffPath: (path: string | null) => void;
  /** Whether the right panel is docked (split view) or floating overlay. */
  rightPanelDocked: boolean;
  setRightPanelDocked: (docked: boolean) => void;
  toggleRightPanelDocked: () => void;
  /** Right panel custom or toggled width in pixels. */
  rightPanelWidth: number;
  setRightPanelWidth: (width: number) => void;
  toggleRightPanelWidth: () => void;
  /** Share of the shell width used by the browser pane (0.2–0.85).
   *
   * `null` means "use `rightPanelWidth`". The agent sets this when it asks for
   * a specific split; a user drag writes the ratio back so the split survives
   * window resizes. Non-browser panels keep using pixels. */
  rightPanelRatio: number | null;
  setRightPanelRatio: (ratio: number | null) => void;
}

export const createPanelSlice: StateCreator<UiState, [], [], PanelSlice> = (
  set,
  get,
) => {
  const initialRightPanel = readRightPanel();
  // A persisted "full" may belong to a panel that the current surface cannot
  // show (e.g. the browser restored on the chat surface). Clamp it on boot so
  // the first render does not hide the chat behind a full-view panel.
  const rawSidePanelMode = readSidePanelMode();
  const initialSidePanelMode: SidePanelMode =
    rawSidePanelMode === "full" &&
    !canFullView(initialRightPanel, readSurface() === "desktop-agent")
      ? "split"
      : rawSidePanelMode;
  return {
    sidebarOpen: readBoolean(SIDEBAR_KEY, true),
    toggleSidebar: () =>
      set((state) => {
        const sidebarOpen = !state.sidebarOpen;
        setBoolean(SIDEBAR_KEY, sidebarOpen);
        return { sidebarOpen };
      }),
    fileTreeOpen: readBoolean(FILE_TREE_KEY, false),
    toggleFileTree: () =>
      set((state) => {
        const fileTreeOpen = !state.fileTreeOpen;
        setBoolean(FILE_TREE_KEY, fileTreeOpen);
        return { fileTreeOpen };
      }),
    activeProjectId: readActiveProject(),
    setActiveProjectId: (activeProjectId) => {
      if (activeProjectId === null) removeKey(ACTIVE_PROJECT_KEY);
      else setString(ACTIVE_PROJECT_KEY, activeProjectId);
      set({ activeProjectId });
    },
    workspaceId: null,
    setWorkspaceId: (workspaceId) =>
      set(() => {
        if (!workspaceId) return { workspaceId };
        const storedWidth = getString(workspaceWidthKey(workspaceId));
        const storedRatio = readRightPanelRatioValue(
          getString(workspaceRatioKey(workspaceId)),
        );
        if (storedWidth === null && storedRatio === null)
          return { workspaceId };
        return {
          workspaceId,
          rightPanelWidth:
            storedWidth === null
              ? get().rightPanelWidth
              : readPanelWidthValue(storedWidth),
          rightPanelRatio: storedRatio,
        };
      }),
    rightPanel: initialRightPanel,
    setRightPanel: (rightPanel) => {
      // Full view only makes sense while a pane that supports it is visible:
      // closing the panel or opening an agent-only target (diff/file) returns
      // to the split layout instead of leaving a hidden mode behind.
      const keepFull = canFullView(
        rightPanel,
        get().surface === "desktop-agent",
      );
      setString(RIGHT_PANEL_KEY, rightPanel);
      if (!keepFull) setString(SIDE_PANEL_MODE_KEY, "split");
      set((state) => ({
        rightPanel,
        sidePanelMode: keepFull ? state.sidePanelMode : "split",
      }));
      // Keep the unified strip's selection in step with every existing
      // `setRightPanel` caller (palette, agent events, browser tiles…).
      // Browser pages and non-tab targets have their own selection rules.
      if (isStoredTabKind(rightPanel)) {
        const id = get().ensureUnifiedTab(rightPanel);
        set({ activeTabId: id });
      } else {
        set({ activeTabId: null });
      }
    },
    sidePanelMode: initialSidePanelMode,
    setSidePanelMode: (sidePanelMode) => {
      setString(SIDE_PANEL_MODE_KEY, sidePanelMode);
      set({ sidePanelMode });
    },
    toggleSidePanelMode: () =>
      set((state) => {
        const sidePanelMode = state.sidePanelMode === "full" ? "split" : "full";
        setString(SIDE_PANEL_MODE_KEY, sidePanelMode);
        return { sidePanelMode };
      }),
    browserOpenedBy: null,
    browserDismissedRunId: null,
    pendingNewTab: 0,
    requestBrowserNewTab: () =>
      set((state) => ({ pendingNewTab: state.pendingNewTab + 1 })),
    consumeBrowserNewTab: () => set({ pendingNewTab: 0 }),
    openBrowserPanel: (browserOpenedBy, options = {}) => {
      setString(RIGHT_PANEL_KEY, "browser");
      // Resolve the requested ratio before `set` so the same render that opens
      // the pane already has the right width. An agent-open without a hint gets
      // the Codex-like 50% default; a user-open keeps the remembered split.
      let rightPanelRatio = get().rightPanelRatio;
      const requested = options.ratio;
      if (typeof requested === "number" && Number.isFinite(requested)) {
        rightPanelRatio = clampBrowserPanelRatio(requested);
        setString(RIGHT_PANEL_RATIO_KEY, String(rightPanelRatio));
        const workspaceId = get().workspaceId;
        if (workspaceId) {
          setString(workspaceRatioKey(workspaceId), String(rightPanelRatio));
        }
      } else if (browserOpenedBy === "agent" && rightPanelRatio === null) {
        rightPanelRatio = DEFAULT_BROWSER_PANEL_RATIO;
      }
      set((state) => ({
        rightPanel: "browser",
        browserOpenedBy,
        browserDismissedRunId: null,
        rightPanelRatio,
        activeTabId: null,
        // Full view is a transient expansion of an already-open pane. Opening
        // from closed (especially an agent auto-open) starts in split view so
        // the chat does not disappear.
        sidePanelMode:
          state.rightPanel === "none" ? "split" : state.sidePanelMode,
      }));
    },
    dismissBrowserPanel: () => {
      setString(RIGHT_PANEL_KEY, "none");
      setString(SIDE_PANEL_MODE_KEY, "split");
      set((state) => ({
        rightPanel: "none",
        sidePanelMode: "split",
        activeTabId: null,
        // A manual close is respected for the rest of this run. The next run has
        // a different id and may auto-open again; "manual" means no run was
        // active, so a later run is free to auto-open.
        browserDismissedRunId: state.runId ?? "manual",
      }));
    },
    closeRightPanel: () => {
      const state = get();
      if (state.rightPanel === "browser") state.dismissBrowserPanel();
      else state.setRightPanel("none");
    },
    browserAutoOpen: readBoolean(BROWSER_AUTO_OPEN_KEY, true),
    setBrowserAutoOpen: (browserAutoOpen) => {
      setBoolean(BROWSER_AUTO_OPEN_KEY, browserAutoOpen);
      set({ browserAutoOpen });
    },
    activityRunId: null,
    setActivityRunId: (activityRunId) => set({ activityRunId }),
    diffTarget: null,
    openDiff: (diffTarget) => {
      setString(SIDE_PANEL_MODE_KEY, "split");
      set({
        diffTarget,
        rightPanel: "diff",
        sidePanelMode: "split",
        activeTabId: null,
      });
    },
    filePreviewPath: null,
    filePreviewLine: null,
    openFilePreview: (filePreviewPath, filePreviewLine = null) => {
      setString(SIDE_PANEL_MODE_KEY, "split");
      set({
        filePreviewPath,
        filePreviewLine,
        rightPanel: "file",
        sidePanelMode: "split",
        activeTabId: null,
      });
    },
    gitDiffPath: null,
    setGitDiffPath: (gitDiffPath) => set({ gitDiffPath }),
    rightPanelDocked: readRightPanelDocked(),
    setRightPanelDocked: (rightPanelDocked) => {
      setBoolean(RIGHT_PANEL_DOCKED_KEY, rightPanelDocked);
      set({ rightPanelDocked });
    },
    toggleRightPanelDocked: () =>
      set((state) => {
        const next = !state.rightPanelDocked;
        setBoolean(RIGHT_PANEL_DOCKED_KEY, next);
        return { rightPanelDocked: next };
      }),
    rightPanelWidth: readRightPanelWidth(),
    setRightPanelWidth: (rightPanelWidth) => {
      setString(RIGHT_PANEL_WIDTH_KEY, String(rightPanelWidth));
      const workspaceId = get().workspaceId;
      if (workspaceId) {
        setString(workspaceWidthKey(workspaceId), String(rightPanelWidth));
      }
      set({ rightPanelWidth });
    },
    rightPanelRatio: readRightPanelRatio(),
    setRightPanelRatio: (rightPanelRatio) => {
      if (rightPanelRatio === null) {
        removeKey(RIGHT_PANEL_RATIO_KEY);
      } else {
        const ratio = clampBrowserPanelRatio(rightPanelRatio);
        setString(RIGHT_PANEL_RATIO_KEY, String(ratio));
        const workspaceId = get().workspaceId;
        if (workspaceId) {
          setString(workspaceRatioKey(workspaceId), String(ratio));
        }
        set({ rightPanelRatio: ratio });
        return;
      }
      const workspaceId = get().workspaceId;
      if (workspaceId) removeKey(workspaceRatioKey(workspaceId));
      set({ rightPanelRatio: null });
    },
    toggleRightPanelWidth: () => {
      const state = get();
      state.setRightPanelWidth(
        state.rightPanelWidth >= WIDE_RIGHT_PANEL_WIDTH
          ? DEFAULT_RIGHT_PANEL_WIDTH
          : WIDE_RIGHT_PANEL_WIDTH,
      );
    },
  };
};
