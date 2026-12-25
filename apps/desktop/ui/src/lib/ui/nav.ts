/// Browser-style Back / Forward history for the desktop shell.
///
/// Users jump between threads through the sidebar, the command palette, the
/// active-runs menu, tray notifications and Spotlight. Before this slice there
/// was no way back to what they were reading except finding the row again.
/// The history records the page-level location (surface, view, thread, blank
/// draft, settings tab) and ignores transient panels.
///
/// Slices report a mutation through `noteNavigation()`; the actual entry is
/// committed in a microtask so a burst of setters from one navigation
/// (`setSurface` → `setConversationId` → `setView`) becomes one stop instead
/// of three.

import type { StateCreator } from "zustand";
import { setNavDriver } from "../navBridge";
import {
  readSettingsTab,
  readSurface,
  type SettingsTab,
  type Surface,
  type View,
} from "./surface";
import {
  AGENT_CONVERSATION_KEY,
  CHAT_CONVERSATION_KEY,
  readStoredConversation,
} from "./thread";
import type { UiState } from "./mod";

export interface NavLocation {
  surface: Surface;
  view: View;
  conversationId: string | null;
  newThreadDraft: boolean;
  settingsTab: SettingsTab;
}

export const NAV_HISTORY_LIMIT = 50;

export interface NavSlice {
  deletingIds: ReadonlySet<string>;
  markDeleting: (id: string, pending: boolean) => void;
  navPast: NavLocation[];
  navFuture: NavLocation[];
  /** Last committed location. `null` only before the slice initializes. */
  navCurrent: NavLocation | null;
  jumpHistory: (offset: number) => void;
  goBack: () => void;
  goForward: () => void;
  /** Drop every history entry pointing at a thread that has been deleted. */
  forgetConversation: (id: string) => void;
  /** Clear the stack and make the current location the baseline (tests, HMR). */
  resetNavHistory: () => void;
}

function initialLocation(): NavLocation {
  const surface = readSurface();
  const conversationId =
    surface === "desktop-agent"
      ? readStoredConversation(AGENT_CONVERSATION_KEY)
      : readStoredConversation(CHAT_CONVERSATION_KEY);
  return {
    surface,
    view: "chat",
    conversationId,
    newThreadDraft: false,
    settingsTab: readSettingsTab(),
  };
}

function snapshot(state: UiState): NavLocation {
  return {
    surface: state.surface,
    view: state.view,
    conversationId: state.conversationId,
    newThreadDraft: state.newThreadDraft,
    settingsTab: state.settingsTab,
  };
}

function sameLocation(a: NavLocation, b: NavLocation): boolean {
  if (
    a.surface !== b.surface ||
    a.view !== b.view ||
    a.conversationId !== b.conversationId ||
    a.newThreadDraft !== b.newThreadDraft
  ) {
    return false;
  }
  // The settings tab only describes a location while Settings is on screen.
  return a.view !== "settings" || a.settingsTab === b.settingsTab;
}

/**
 * A blank thread or the boot placeholder becoming a real conversation is the
 * same stop — the first send creates the thread row in place. Recording it as
 * a new stop would make Back land on an empty draft.
 */
function isSameStop(prev: NavLocation, next: NavLocation): boolean {
  if (prev.view !== "chat" || next.view !== "chat") return false;
  if (prev.surface !== next.surface) return false;
  // A blank draft / boot placeholder turning into a conversation replaces the
  // current stop. Leaving a real conversation for a blank draft is a real
  // navigation and must stay in history.
  return prev.conversationId === null;
}

type SetState = (
  partial: Partial<UiState> | ((state: UiState) => Partial<UiState>),
) => void;
type GetState = () => UiState;

let applying = false;
let pending = false;
let epoch = 0;

function commitNow(set: SetState, get: GetState): void {
  const state = get();
  const next = snapshot(state);
  const prev = state.navCurrent;
  if (!prev) {
    set({ navCurrent: next });
    return;
  }
  if (sameLocation(prev, next) || isSameStop(prev, next)) {
    set({ navCurrent: next });
    return;
  }
  const keepPrev =
    !prev.conversationId || !state.deletingIds.has(prev.conversationId);
  set({
    navPast: (keepPrev ? [...state.navPast, prev] : state.navPast).slice(
      -NAV_HISTORY_LIMIT,
    ),
    navFuture: [],
    navCurrent: next,
  });
}

function flushPending(set: SetState, get: GetState): void {
  if (!pending) return;
  pending = false;
  commitNow(set, get);
}

function applyLocation(location: NavLocation, set: SetState, get: GetState) {
  applying = true;
  try {
    if (get().surface !== location.surface) {
      get().setSurface(location.surface);
    }
    if (location.newThreadDraft) {
      if (!get().newThreadDraft) get().startNewThread();
    } else if (
      get().conversationId !== location.conversationId ||
      get().newThreadDraft
    ) {
      get().setConversationId(location.conversationId);
    }
    if (
      location.view === "settings" &&
      get().settingsTab !== location.settingsTab
    ) {
      get().setSettingsTab(location.settingsTab);
    }
    if (get().view !== location.view) get().setView(location.view);
  } finally {
    applying = false;
  }
  // The getters above ran with `applying` set, so nothing was scheduled; pin
  // the committed location to the entry we just restored.
  set({ navCurrent: location });
}

export const createNavSlice: StateCreator<UiState, [], [], NavSlice> = (
  set,
  get,
) => {
  setNavDriver(() => {
    if (applying || pending) return;
    pending = true;
    const scheduledEpoch = epoch;
    queueMicrotask(() => {
      if (scheduledEpoch !== epoch) return;
      pending = false;
      if (applying) return;
      commitNow(set, get);
    });
  });

  return {
    deletingIds: new Set(),
    markDeleting: (id, pending) => {
      set((state) => {
        const deletingIds = new Set(state.deletingIds);
        if (pending) deletingIds.add(id);
        else deletingIds.delete(id);
        return { deletingIds };
      });
      if (pending) {
        if (get().conversationId === id) get().startNewThread();
        get().forgetConversation(id);
      }
    },
    navPast: [],
    navFuture: [],
    navCurrent: initialLocation(),
    goBack: () => get().jumpHistory(-1),
    goForward: () => get().jumpHistory(1),
    jumpHistory: (offset) => {
      flushPending(set, get);
      const state = get();
      const stack = [...state.navPast, snapshot(state), ...state.navFuture];
      const index = state.navPast.length + offset;
      const next = stack[index];
      if (!offset || !next) return;
      applyLocation(next, set, get);
      set({
        navPast: stack.slice(0, index).slice(-NAV_HISTORY_LIMIT),
        navCurrent: next,
        navFuture: stack.slice(index + 1, index + 1 + NAV_HISTORY_LIMIT),
      });
    },
    forgetConversation: (id) => {
      const state = get();
      if (state.conversationId === id) state.setConversationId(null);
      else if (state.chatConversationId === id)
        state.setChatConversationId(null);
      else if (state.agentConversationId === id)
        state.setAgentConversationId(null);
      set((state) => ({
        navCurrent:
          state.navCurrent?.conversationId === id
            ? snapshot(state)
            : state.navCurrent,
        navPast: state.navPast.filter((loc) => loc.conversationId !== id),
        navFuture: state.navFuture.filter((loc) => loc.conversationId !== id),
      }));
    },
    resetNavHistory: () => {
      epoch += 1;
      pending = false;

      set({
        navPast: [],
        navFuture: [],
        navCurrent: snapshot(get()),
      });
    },
  };
};
