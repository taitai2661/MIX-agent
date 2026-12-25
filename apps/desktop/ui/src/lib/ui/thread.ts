import type { StateCreator } from "zustand";
import { noteNavigation } from "../navBridge";
import { getString, removeKey, setString } from "../storage";
import { readSurface } from "./surface";
import type { UiState } from "./mod";

export const CHAT_CONVERSATION_KEY = "mix-agent-chat-conversation-id";
export const AGENT_CONVERSATION_KEY = "mix-agent-agent-conversation-id";

export function readStoredConversation(key: string): string | null {
  const stored = getString(key);
  return stored ? stored : null;
}

export interface ThreadSlice {
  conversationId: string | null;
  setConversationId: (id: string | null) => void;
  /** True while the user is composing a thread that has no row yet.
   *
   * A new chat deliberately keeps `conversationId` null and only creates the
   * backend conversation on first send. This flag distinguishes that blank
   * thread from "nothing selected yet" (boot, deleted thread), which otherwise
   * makes the chat pane adopt the newest existing thread. */
  newThreadDraft: boolean;
  /** Open a blank thread. The conversation row is created on first send. */
  startNewThread: () => void;
  /** Per-surface draft flags. Switching workspaces must not drop a blank
   *  "new thread" on the other side — the composer draft is saved separately,
   *  but `newThreadDraft` decides whether that draft is shown at all. */
  chatNewThreadDraft: boolean;
  agentNewThreadDraft: boolean;
  chatConversationId: string | null;
  setChatConversationId: (id: string | null) => void;
  agentConversationId: string | null;
  setAgentConversationId: (id: string | null) => void;
  runId: string | null;
  setRunId: (id: string | null) => void;
  modelId: string;
  setModelId: (model: string) => void;
}

export const createThreadSlice: StateCreator<UiState, [], [], ThreadSlice> = (
  set,
  get,
) => {
  const initialSurface = readSurface();
  const initialChatConv = readStoredConversation(CHAT_CONVERSATION_KEY);
  const initialAgentConv = readStoredConversation(AGENT_CONVERSATION_KEY);
  const initialConv =
    initialSurface === "desktop-agent" ? initialAgentConv : initialChatConv;
  return {
    conversationId: initialConv,
    chatConversationId: initialChatConv,
    agentConversationId: initialAgentConv,
    setConversationId: (id) => {
      if (id && get().deletingIds.has(id)) return;
      set((state) => {
        // The Activity/Diff/File panels describe one thread. Leaving their
        // targets in place while switching threads showed the previous task's
        // tools and files beside the new one — and a "close" that acted on the
        // wrong conversation.
        const cleared = {
          activityRunId: null,
          diffTarget: null,
          filePreviewPath: null,
          filePreviewLine: null,
        };
        if (state.surface === "desktop-agent") {
          if (id) setString(AGENT_CONVERSATION_KEY, id);
          else removeKey(AGENT_CONVERSATION_KEY);
          return {
            conversationId: id,
            agentConversationId: id,
            agentNewThreadDraft: false,
            newThreadDraft: false,
            ...cleared,
          };
        } else {
          if (id) setString(CHAT_CONVERSATION_KEY, id);
          else removeKey(CHAT_CONVERSATION_KEY);
          return {
            conversationId: id,
            chatConversationId: id,
            chatNewThreadDraft: false,
            newThreadDraft: false,
            ...cleared,
          };
        }
      });
      noteNavigation();
    },
    newThreadDraft: false,
    chatNewThreadDraft: false,
    agentNewThreadDraft: false,
    startNewThread: () => {
      set((state) => {
        const cleared = {
          activityRunId: null,
          diffTarget: null,
          filePreviewPath: null,
          filePreviewLine: null,
        };
        if (state.surface === "desktop-agent") {
          removeKey(AGENT_CONVERSATION_KEY);
          return {
            conversationId: null,
            agentConversationId: null,
            agentNewThreadDraft: true,
            newThreadDraft: true,
            ...cleared,
          };
        }
        removeKey(CHAT_CONVERSATION_KEY);
        return {
          conversationId: null,
          chatConversationId: null,
          chatNewThreadDraft: true,
          newThreadDraft: true,
          ...cleared,
        };
      });
      noteNavigation();
    },
    setChatConversationId: (id) => {
      if (id && get().deletingIds.has(id)) return;
      if (id) setString(CHAT_CONVERSATION_KEY, id);
      else removeKey(CHAT_CONVERSATION_KEY);
      set((state) => ({
        chatConversationId: id,
        chatNewThreadDraft: false,
        newThreadDraft: state.surface === "chat" ? false : state.newThreadDraft,
        conversationId: state.surface === "chat" ? id : state.conversationId,
      }));
      noteNavigation();
    },
    setAgentConversationId: (id) => {
      if (id && get().deletingIds.has(id)) return;
      if (id) setString(AGENT_CONVERSATION_KEY, id);
      else removeKey(AGENT_CONVERSATION_KEY);
      set((state) => ({
        agentConversationId: id,
        agentNewThreadDraft: false,
        newThreadDraft:
          state.surface === "desktop-agent" ? false : state.newThreadDraft,
        conversationId:
          state.surface === "desktop-agent" ? id : state.conversationId,
      }));
      noteNavigation();
    },
    runId: null,
    setRunId: (id) => set({ runId: id }),
    modelId: "",
    setModelId: (model) => set({ modelId: model }),
  };
};
