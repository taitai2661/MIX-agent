import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NAV_HISTORY_LIMIT, useUi } from "./mod";

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

function reset() {
  localStorage.clear();
  useUi.setState({
    surface: "chat",
    view: "chat",
    conversationId: null,
    chatConversationId: null,
    agentConversationId: null,
    newThreadDraft: false,
    chatNewThreadDraft: false,
    agentNewThreadDraft: false,
    settingsTab: "appearance",
    rightPanel: "none",
  });
  useUi.getState().resetNavHistory();
}

describe("navigation history", () => {
  beforeEach(reset);
  afterEach(reset);

  it("moves back and forward between threads", async () => {
    const ui = useUi.getState();
    ui.setConversationId("c1");
    await flush();
    useUi.getState().setConversationId("c2");
    await flush();

    expect(useUi.getState().navPast.map((l) => l.conversationId)).toEqual([
      "c1",
    ]);

    useUi.getState().goBack();
    expect(useUi.getState().conversationId).toBe("c1");
    expect(useUi.getState().navPast).toHaveLength(0);
    expect(useUi.getState().navFuture.map((l) => l.conversationId)).toEqual([
      "c2",
    ]);

    useUi.getState().goForward();
    expect(useUi.getState().conversationId).toBe("c2");
    expect(useUi.getState().navFuture).toHaveLength(0);
  });

  it("coalesces a synchronous surface/thread/view navigation into one stop", async () => {
    useUi.getState().setConversationId("chat-1");
    await flush();

    // The command palette and tray do this in one handler.
    useUi.getState().setSurface("desktop-agent");
    useUi.getState().setConversationId("agent-1");
    useUi.getState().setView("chat");
    await flush();

    expect(useUi.getState().navPast).toHaveLength(1);
    useUi.getState().goBack();
    const state = useUi.getState();
    expect(state.surface).toBe("chat");
    expect(state.conversationId).toBe("chat-1");
    expect(state.view).toBe("chat");

    useUi.getState().goForward();
    expect(useUi.getState().surface).toBe("desktop-agent");
    expect(useUi.getState().conversationId).toBe("agent-1");
  });

  it("replaces the blank draft stop when the first message creates the thread", async () => {
    useUi.getState().setConversationId("c1");
    await flush();
    useUi.getState().startNewThread();
    await flush();

    expect(useUi.getState().navPast.map((l) => l.conversationId)).toEqual([
      "c1",
    ]);
    expect(useUi.getState().navCurrent?.newThreadDraft).toBe(true);

    useUi.getState().setConversationId("created");
    await flush();
    expect(useUi.getState().navCurrent).toMatchObject({
      conversationId: "created",
      newThreadDraft: false,
    });
    // Still one stop back: the existing thread, not the empty draft.
    expect(useUi.getState().navPast.map((l) => l.conversationId)).toEqual([
      "c1",
    ]);
    useUi.getState().goBack();
    expect(useUi.getState().conversationId).toBe("c1");
    expect(useUi.getState().newThreadDraft).toBe(false);
  });

  it("is a no-op when there is no history in that direction", () => {
    useUi.getState().goBack();
    useUi.getState().goForward();
    expect(useUi.getState().conversationId).toBeNull();
  });

  it("restores the settings view and its selected tab", async () => {
    useUi.getState().setConversationId("c1");
    await flush();
    useUi.getState().openSettings("providers");
    await flush();
    useUi.getState().setSettingsTab("models");
    await flush();

    useUi.getState().setConversationId("c2");
    useUi.getState().setView("chat");
    await flush();

    useUi.getState().goBack();
    expect(useUi.getState().view).toBe("settings");
    expect(useUi.getState().settingsTab).toBe("models");
    useUi.getState().goBack();
    expect(useUi.getState().view).toBe("settings");
    expect(useUi.getState().settingsTab).toBe("providers");
    useUi.getState().goBack();
    expect(useUi.getState().view).toBe("chat");
    expect(useUi.getState().conversationId).toBe("c1");
  });

  it("drops history entries for deleted threads", async () => {
    useUi.getState().setConversationId("c1");
    await flush();
    useUi.getState().setConversationId("c2");
    await flush();
    useUi.getState().setConversationId("c3");
    await flush();

    useUi.getState().forgetConversation("c1");
    useUi.getState().forgetConversation("c2");
    useUi.getState().goBack();
    // Both earlier stops pointed at deleted threads, so there is nowhere to go.
    expect(useUi.getState().conversationId).toBe("c3");
    expect(useUi.getState().navPast).toHaveLength(0);
  });

  it("blocks pending deletion, allows undo and preserves the next selection", async () => {
    const ui = useUi.getState();
    ui.setConversationId("a");
    await flush();
    ui.markDeleting("a", true);
    ui.setConversationId("a");
    expect(useUi.getState().conversationId).toBeNull();
    ui.markDeleting("a", false);
    ui.setConversationId("a");
    await flush();
    ui.markDeleting("a", true);
    ui.setConversationId("b");
    await flush();
    ui.forgetConversation("a");
    ui.markDeleting("a", false);
    expect(useUi.getState().conversationId).toBe("b");
    expect(useUi.getState().deletingIds.size).toBe(0);
    expect(
      useUi.getState().navPast.some((loc) => loc.conversationId === "a"),
    ).toBe(false);
  });
  it("jumps multiple stops without losing intermediate entries", async () => {
    const ui = useUi.getState();
    for (const id of ["a", "b", "c"]) {
      ui.setConversationId(id);
      await flush();
    }
    ui.jumpHistory(-2);
    expect(useUi.getState().conversationId).toBe("a");
    ui.goForward();
    expect(useUi.getState().conversationId).toBe("b");
  });
  it("caps the remembered history", async () => {
    for (let i = 0; i < NAV_HISTORY_LIMIT + 5; i += 1) {
      useUi.getState().setConversationId(`c${i}`);
      await flush();
    }
    expect(useUi.getState().navPast).toHaveLength(NAV_HISTORY_LIMIT);
  });
});
