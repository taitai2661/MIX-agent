import { useEffect, useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { sendNotification } from "@tauri-apps/plugin-notification";
import { api, listenRunEvents } from "@/lib/api";
import { conversationForRun, useRunEvents } from "@/lib/runStore";
import { isTerminal } from "@/lib/runEvents";
import {
  CONVERSATIONS_QUERY_KEY,
  PENDING_APPROVALS_QUERY_KEY,
} from "@/lib/queries";
import { surfaceForMode, useUi, type SettingsTab, type View } from "@/lib/ui";
import { t } from "@/lib/i18n";
import { recordUxEvent } from "@/lib/uxEvents";
import type { OpenTarget, SpotlightTarget } from "@/lib/types";

/** Read the browser tool's optional presentation hint.
 *
 * The tool schema advertises `split_ratio` as a 0.2–0.8 share of the shell
 * width. It is not an action and the backend ignores it; the UI applies it
 * when the agent opens the pane. A missing/invalid value means "leave the
 * user's remembered split alone".
 */
export function browserSplitRatio(argumentsValue: unknown): number | null {
  if (!argumentsValue || typeof argumentsValue !== "object") return null;
  const raw = (argumentsValue as Record<string, unknown>).split_ratio;
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(value)) return null;
  return Math.min(0.8, Math.max(0.2, value));
}

/** Navigate to the Run / thread carried by a tray or notification target. */
export function applyOpenTarget(target: OpenTarget) {
  const state = useUi.getState();
  const hasConversation =
    typeof target.conversation_id === "string" &&
    target.conversation_id.length > 0;
  if (hasConversation) {
    state.setSurface(surfaceForMode(target.mode ?? "chat"));
    state.setConversationId(target.conversation_id as string);
  } else if (typeof target.mode === "string" && target.mode.length > 0) {
    state.setSurface(surfaceForMode(target.mode));
  }
  if (hasConversation || target.run_id) {
    state.setView("chat");
  }
  if (target.run_id) {
    state.setActivityRunId(target.run_id);
    state.setRightPanel("activity");
  }
  if (target.approval_id) {
    state.setApprovalsOpen(true);
  }
}

/** Navigate to the target carried by a Spotlight result click. */
function applySpotlightTarget(target: SpotlightTarget) {
  const state = useUi.getState();
  switch (target.kind) {
    case "conversation":
      state.setSurface(surfaceForMode(target.mode ?? "chat"));
      state.setConversationId(target.id);
      state.setView("chat");
      break;
    case "project":
      state.setActiveProjectId(target.id);
      state.setView("projects");
      break;
    case "knowledge":
      state.openSettings("knowledge");
      break;
  }
}

/**
 * Open a blank chat without creating an empty conversation row.
 *
 * The backend conversation is created on first send by `ChatPane`, so clicking
 * 新規チャット three times no longer leaves three untitled rows behind.
 */
export function useNewThread() {
  const startNewThread = useUi((s) => s.startNewThread);
  const setView = useUi((s) => s.setView);
  return () => {
    recordUxEvent("new_thread", { surface: useUi.getState().surface });
    startNewThread();
    setView("chat");
  };
}

/** Create a thread from whatever mode / model / project is selected *now*.
 *
 * Shared by the header, the sidebar and the menu so the three paths cannot
 * drift — they used to each build their own mutation with their own closure,
 * which meant a menu-triggered thread could inherit a stale mode.
 */
export function useCreateThread() {
  const queryClient = useQueryClient();
  const setConversationId = useUi((s) => s.setConversationId);
  const setView = useUi((s) => s.setView);
  return useMutation({
    mutationFn: () => {
      const { surface, mode, modelId, activeProjectId } = useUi.getState();
      const isAgent = surface === "desktop-agent";
      const threadMode = isAgent
        ? mode
        : mode === "thinking"
          ? "thinking"
          : "chat";
      const projectId = isAgent ? activeProjectId : null;
      return api.createConversation({
        mode: threadMode,
        model_id: modelId,
        title: null,
        workspace_id: null,
        project_id: projectId,
      });
    },
    onSuccess: (created) => {
      recordUxEvent("new_thread", {
        surface: useUi.getState().surface,
        created: true,
      });
      void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_QUERY_KEY });
      setConversationId(created.id);
      setView("chat");
    },
  });
}

/** Tauri menu events, the run-event bridge and cache invalidations.
 *
 * Split out of `App` so the component stops owning eight listeners; the hook
 * takes callbacks instead of reading the store itself, which keeps it
 * independent of what a menu item happens to target. */
export function useShellEvents(handlers: {
  newThread: () => void;
  openView: (view: View) => void;
  openSettingsTab: (tab: SettingsTab) => void;
}) {
  const pushEvent = useRunEvents((s) => s.push);
  const queryClient = useQueryClient();

  // Keep the latest callbacks without re-subscribing on every render.
  // Written in an effect rather than during render: a render that React throws
  // away must not be able to leave a ref pointing at handlers from a tree that
  // was never committed.
  const handlersRef = useRef(handlers);
  useEffect(() => {
    handlersRef.current = handlers;
  });

  useEffect(() => {
    let active = true;
    const offs: Array<() => void> = [];
    const clearTimers = new Set<number>();
    const track = (p: Promise<() => void>) => {
      p.then((un) => (active ? offs.push(un) : un()));
    };

    track(
      listenRunEvents((evt) => {
        if (!active) return;
        pushEvent(evt);
        // Codex-like: the browser pane appears when the agent starts browsing,
        // without stealing focus. It never replaces another pane the user is
        // reading, and a manual close is respected until the next run event.
        if (evt.kind === "tool_started") {
          const data = (evt.data ?? {}) as {
            name?: unknown;
            arguments?: unknown;
          };
          if (data.name === "browser") {
            const state = useUi.getState();
            const requestedRatio = browserSplitRatio(data.arguments);
            // A presentation hint is only meaningful while the browser owns
            // the panel. Do not replace a diff/usage pane the user is reading.
            if (requestedRatio !== null && state.rightPanel === "browser") {
              state.setRightPanelRatio(requestedRatio);
            }
            const conversation = conversationForRun(evt.run_id);
            if (
              state.browserAutoOpen &&
              state.view === "chat" &&
              state.surface === "desktop-agent" &&
              state.rightPanel === "none" &&
              state.browserDismissedRunId !== evt.run_id &&
              conversation === state.conversationId
            ) {
              state.openBrowserPanel(
                "agent",
                requestedRatio !== null ? { ratio: requestedRatio } : undefined,
              );
            }
          }
        }
        // Approval cards are pushed as run events, so the pending list can be
        // invalidated on the signal that actually changes it rather than only
        // re-read on a timer.
        if (
          evt.kind === "tool_approval_requested" ||
          evt.kind === "tool_approval_resolved" ||
          // Another window extended the deadline. The mutation in the window
          // that clicked "+5分" updates its own view, but the approval inbox
          // otherwise kept the old countdown until its 4s poll.
          evt.kind === "tool_approval_extended"
        ) {
          void queryClient.invalidateQueries({
            queryKey: PENDING_APPROVALS_QUERY_KEY,
          });
        }
        // A run can finish while the user is reading another thread. The chat
        // pane only watches the active conversation, so without this its
        // sidebar marker stayed "running" forever and its transcript stayed
        // stale until the thread was opened again.
        if (evt.kind === "status") {
          const status = (evt.data as { status?: unknown })?.status;
          if (typeof status === "string" && isTerminal(status)) {
            const conversationId = conversationForRun(evt.run_id);
            if (conversationId) {
              void queryClient.invalidateQueries({
                queryKey: ["messages", conversationId],
              });
              void queryClient.invalidateQueries({
                queryKey: ["runs", conversationId],
              });
              void queryClient.invalidateQueries({
                queryKey: CONVERSATIONS_QUERY_KEY,
              });
            }
            void queryClient.invalidateQueries({
              queryKey: ["usage_summary"],
            });
            const timer = window.setTimeout(() => {
              clearTimers.delete(timer);
              useRunEvents.getState().clearRun(evt.run_id);
            }, 1500);
            clearTimers.add(timer);
          }
        }
      }),
    );

    // Global quick input (Cmd/Ctrl+Shift+Space). Rust brings the window up and
    // emits this; the palette is the fastest place to start a thread or jump
    // somewhere without hunting for the right view first.
    track(
      listen("shortcut://quick-input", () => {
        if (active) useUi.getState().setPaletteOpen(true);
      }),
    );

    track(
      listen("menu://settings", () => {
        if (active) handlersRef.current.openView("settings");
      }),
    );
    const MENU_SETTINGS_TABS: Record<string, SettingsTab> = {
      "menu://backup": "backup",
      "menu://diagnostics": "diagnostics",
    };
    for (const [event, tab] of Object.entries(MENU_SETTINGS_TABS)) {
      track(
        listen(event, () => {
          if (active) handlersRef.current.openSettingsTab(tab);
        }),
      );
    }
    track(
      listen("menu://new-chat", () => {
        if (!active) return;
        handlersRef.current.openView("chat");
        window.dispatchEvent(new CustomEvent("mix:new-thread"));
      }),
    );
    track(
      listen("app://hidden-to-tray", () => {
        if (!active) return;
        try {
          sendNotification({
            title: "MIX-agent",
            body: t(
              "実行はバックグラウンドで継続しています。トレイから再表示できます。",
            ),
          });
        } catch {
          // Notification permission may be denied; the tray icon is still there.
        }
      }),
    );
    // DOM-level event so the command palette can trigger the same flow.
    const onNewThread = () => {
      if (active) handlersRef.current.newThread();
    };
    window.addEventListener("mix:new-thread", onNewThread);
    track(
      listen("scheduled_runs_started", () => {
        if (active)
          void queryClient.invalidateQueries({
            queryKey: CONVERSATIONS_QUERY_KEY,
          });
      }),
    );
    track(
      listen("mcp_oauth_complete", () => {
        if (active) void queryClient.invalidateQueries({ queryKey: ["mcp"] });
      }),
    );

    // A Spotlight result click arrives as the identifier's navigation target.
    // The event and the pending drain cover the two races: the app is already
    // running, or the click cold-started it before this listener existed.
    track(
      listen<SpotlightTarget>("spotlight://open", (event) => {
        if (!active) return;
        applySpotlightTarget(event.payload);
        // The event and the pending slot are two delivery paths for one click;
        // once the event arrived, clear the cold-start copy so a WebView remount
        // does not replay the navigation.
        void api.spotlightTakePending().catch(() => undefined);
      }),
    );
    void api
      .spotlightTakePending()
      .then((target) => {
        if (active && target) applySpotlightTarget(target);
      })
      .catch(() => {
        // Older builds without the command simply never produce a target.
      });

    // Tray menu / popover / notification clicks ask the main window to open a
    // specific thread. Both the live event and the pending drain cover the
    // two races: the WebView is already mounted, or the click happened while
    // the window was hidden at login / before this listener existed.
    track(
      listen<OpenTarget>("tray://open-run", (event) => {
        if (!active) return;
        applyOpenTarget(event.payload);
        void api.agentStatusTakePendingOpen().catch(() => undefined);
      }),
    );
    void api
      .agentStatusTakePendingOpen()
      .then((target) => {
        if (active && target) applyOpenTarget(target);
      })
      .catch(() => {
        // Older builds without the command simply never produce a target.
      });

    return () => {
      active = false;
      offs.forEach((un) => un());
      clearTimers.forEach((id) => window.clearTimeout(id));
      clearTimers.clear();
      window.removeEventListener("mix:new-thread", onNewThread);
    };
  }, [pushEvent, queryClient]);
}

/** Whether a key event is targeting a rich text / code editor that owns its
 *  own save shortcut (CodeMirror keymap, contenteditable editors). */
function isEditorTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(".cm-editor")) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return !!target.closest(
    '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
  );
}

/** Whether a key event is targeting a field that owns text editing keys. */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(".cm-editor")) return true;
  return !!target.closest(
    "input, textarea, select, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only']",
  );
}

/** Whether a modal or popup above the right panel owns Escape right now.
 *
 * The side panel itself is a `role="dialog"` while it animates out, so it has
 * to be excluded or its own Escape branch is never reached. Only Radix dialogs
 * (which carry `data-state`) and popper menus count as overlays above it. */
function hasOpenOverlay(): boolean {
  return !!document.querySelector(
    '[role="dialog"][data-state="open"]:not([data-side-panel="right"]), [data-radix-popper-content-wrapper]',
  );
}

/** Global keyboard shortcuts. */
export function useAppShortcuts(enabled = true) {
  const setPaletteOpen = useUi((s) => s.setPaletteOpen);
  const toggleFileTree = useUi((s) => s.toggleFileTree);
  const toggleSidebar = useUi((s) => s.toggleSidebar);
  const openSettings = useUi((s) => s.openSettings);
  const closeRightPanel = useUi((s) => s.closeRightPanel);
  const setSurface = useUi((s) => s.setSurface);
  const setShortcutsOpen = useUi((s) => s.setShortcutsOpen);
  const setApprovalsOpen = useUi((s) => s.setApprovalsOpen);
  const setters = useRef({
    setPaletteOpen,
    toggleFileTree,
    toggleSidebar,
    openSettings,
    closeRightPanel,
    setSurface,
    setShortcutsOpen,
    setApprovalsOpen,
  });
  useEffect(() => {
    setters.current = {
      setPaletteOpen,
      toggleFileTree,
      toggleSidebar,
      openSettings,
      closeRightPanel,
      setSurface,
      setShortcutsOpen,
      setApprovalsOpen,
    };
  });

  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const {
        setPaletteOpen: palette,
        toggleFileTree: tree,
        toggleSidebar: sidebar,
        closeRightPanel: closePanel,
        setSurface: surface,
        setShortcutsOpen: shortcuts,
        setApprovalsOpen: approvals,
      } = setters.current;

      const isMod = e.metaKey || e.ctrlKey;

      // Text scaling for low-vision users / small laptop panels. WebView zoom
      // is not exposed by the platform menu, so keep the standard chords here.
      if (isMod && !e.altKey && (e.key === "=" || e.key === "+")) {
        e.preventDefault();
        const state = useUi.getState();
        state.setZoom(state.zoom + 0.1);
        return;
      }
      if (isMod && !e.altKey && e.key === "-") {
        e.preventDefault();
        const state = useUi.getState();
        state.setZoom(state.zoom - 0.1);
        return;
      }
      if (isMod && !e.altKey && e.key === "0") {
        e.preventDefault();
        useUi.getState().setZoom(1);
        return;
      }

      // Navigation history: Mod+[ / Mod+] on every platform, plus Alt+←/→ as
      // the Windows / Linux browser convention. Alt+Arrow is skipped while a
      // text field or editor has focus so word motion and selection stay
      // intact. Overlays own their keys, so Back never fires behind a dialog.
      if (!e.defaultPrevented && !hasOpenOverlay()) {
        const bracketBack =
          isMod &&
          !e.shiftKey &&
          !e.altKey &&
          (e.key === "[" || e.code === "BracketLeft");
        const bracketForward =
          isMod &&
          !e.shiftKey &&
          !e.altKey &&
          (e.key === "]" || e.code === "BracketRight");
        const altBack =
          !isMod &&
          e.altKey &&
          e.key === "ArrowLeft" &&
          !isTypingTarget(e.target);
        const altForward =
          !isMod &&
          e.altKey &&
          e.key === "ArrowRight" &&
          !isTypingTarget(e.target);
        if (bracketBack || altBack) {
          const state = useUi.getState();
          if (state.navPast.length > 0) {
            e.preventDefault();
            state.goBack();
            return;
          }
        } else if (bracketForward || altForward) {
          const state = useUi.getState();
          if (state.navFuture.length > 0) {
            e.preventDefault();
            state.goForward();
            return;
          }
        }
      }
      // Settings save automatically, so ⌘S has nothing to trigger. Swallow it
      // anyway so the WebView's own "Save page" dialog never opens — except
      // inside the code editor / contenteditable, which owns Mod+S itself.
      if (isMod && !e.altKey && e.key.toLowerCase() === "s") {
        if (isEditorTarget(e.target)) return;
        e.preventDefault();
        return;
      }
      if (isMod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        palette(true);
        return;
      }
      if (isMod && !e.shiftKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        sidebar();
        return;
      }
      if (isMod && e.shiftKey && e.key.toLowerCase() === "e") {
        e.preventDefault();
        tree();
        return;
      }
      // ⌘⇧` — open a new terminal tab in the agent workspace. The tab strip
      // lives inside the right panel, so this also opens the panel.
      if (isMod && e.shiftKey && (e.key === "`" || e.code === "Backquote")) {
        e.preventDefault();
        const state = useUi.getState();
        if (state.surface !== "desktop-agent")
          state.setSurface("desktop-agent");
        if (state.view !== "chat") state.setView("chat");
        state.addUnifiedTab("terminal");
        return;
      }
      // ⌘⇧B — Codex's browser shortcut. It also brings the agent workspace
      // into view, so the pane is actually rendered (the browser pane is still
      // an agent-only target even though the side panel itself exists in chat).
      if (isMod && e.shiftKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        const state = useUi.getState();
        if (state.surface !== "desktop-agent")
          state.setSurface("desktop-agent");
        if (state.view !== "chat") state.setView("chat");
        if (state.rightPanel !== "browser") {
          state.openBrowserPanel("user");
        } else if (state.sidePanelMode === "full") {
          state.setSidePanelMode("split");
        } else {
          state.closeRightPanel();
        }
        return;
      }
      // Browser-focused shortcuts. They only fire while the browser pane is
      // visible; otherwise ⌘T / ⌘L / ⌘R keep the platform's meaning. While
      // the user is typing in the composer, those keys must stay with the
      // editor unless focus is already inside the browser pane.
      if (isMod && !e.shiftKey && !e.altKey) {
        const state = useUi.getState();
        const active = document.activeElement as HTMLElement | null;
        const typing =
          !!active &&
          (active.tagName === "INPUT" ||
            active.tagName === "TEXTAREA" ||
            active.isContentEditable);
        const insideBrowser = !!active?.closest("[data-browser-pane]");
        const browserVisible =
          state.rightPanel === "browser" && (!typing || insideBrowser);
        if (browserVisible && e.key.toLowerCase() === "l") {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent("mix:browser-focus-address"));
          return;
        }
        if (browserVisible && e.key.toLowerCase() === "t") {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent("mix:browser-new-tab"));
          return;
        }
        if (browserVisible && e.key.toLowerCase() === "r") {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent("mix:browser-reload"));
          return;
        }
      }
      // Surface shortcuts: ⌘⇧C → chat, ⌘⇧D → desktop-agent.
      if (isMod && e.shiftKey && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === "c") {
          e.preventDefault();
          surface("chat");
          return;
        } else if (key === "d") {
          e.preventDefault();
          surface("desktop-agent");
          return;
        }
      }
      // Esc: close the right panel only when nothing above it owns Escape.
      // The previous guard read the store *after* the palette/dialog had
      // already handled the same key, so dismissing ⌘K also closed the panel
      // behind it. Capture phase lets us see the layers still open, and
      // `defaultPrevented` covers a danger confirm that refuses to close.
      if (
        e.key === "Escape" &&
        !isMod &&
        !e.shiftKey &&
        !e.altKey &&
        !e.defaultPrevented
      ) {
        // A menu/dialog stacked above the approval drawer owns Escape too.
        const overlayOwnsEscape = hasOpenOverlay();
        const state = useUi.getState();
        if (state.approvalsOpen && !overlayOwnsEscape) {
          e.preventDefault();
          approvals(false);
          return;
        }
        if (
          state.rightPanel !== "none" &&
          !state.paletteOpen &&
          !state.shortcutsOpen &&
          !overlayOwnsEscape
        ) {
          e.preventDefault();
          closePanel();
          return;
        }
      }
      // `?` (Shift+/) — only when the user is not typing into a field, so a
      // question mark can still be typed into a prompt. `e.target` is not
      // always an Element (a key on the window/document is possible), and only
      // Elements have `closest`.
      if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const target = e.target;
        if (
          target instanceof Element &&
          target.closest("input, textarea, select, [contenteditable='true']")
        ) {
          return;
        }
        e.preventDefault();
        shortcuts(true);
      }
    };
    // Capture: React/Radix handlers run before a window bubble listener, so by
    // the time Escape reached us the dialog had unmounted and its "was open"
    // state was already false.
    window.addEventListener("keydown", onKey, true);
    const onMouse = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        (event.button !== 3 && event.button !== 4) ||
        hasOpenOverlay()
      )
        return;
      event.preventDefault();
      const state = useUi.getState();
      if (event.button === 3) state.goBack();
      else state.goForward();
    };
    window.addEventListener("mouseup", onMouse);
    return () => {
      window.removeEventListener("mouseup", onMouse);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [enabled]);
}
