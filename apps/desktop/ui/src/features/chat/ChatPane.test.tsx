/// Send / edit / retry coverage for `ChatPane` (`features/chat/ChatPane.tsx`).
///
/// The pane wires the composer to the run mutations; these tests pin that a
/// typed send reaches `sendMessage`, an inline edit reaches `editMessage` and
/// adopts the new run, and the failure alert's retry re-edits the last user
/// turn. The Tauri API surface is mocked; the real react-query cache, ui
/// store and run store drive the flow.

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { useRunEvents } from "@/lib/runStore";
import { createTimeline } from "@/lib/runEvents";
import { api } from "@/lib/api";
import { DEFAULT_SETTINGS, SETTINGS_QUERY_KEY } from "@/lib/settings";
import { CONVERSATIONS_QUERY_KEY } from "@/lib/queries";
import type { MessageView, SettingsView } from "@/lib/types";
import { ChatPane } from "./ChatPane";

vi.mock("@/lib/api", () => ({
  api: {
    listMessages: vi.fn(),
    listRuns: vi.fn(),
    latestConversation: vi.fn(async () => null),
    getConversation: vi.fn(async () => null),
    conversationStats: vi.fn(async () => ({
      count: 0,
      message_count: 0,
      last_activity_at: null,
    })),
    listModels: vi.fn(),
    listProviders: vi.fn(),
    listProjects: vi.fn(),
    localRuntimeSnapshot: vi.fn(async () => []),
    createConversation: vi.fn(),
    sendMessage: vi.fn(),
    editMessage: vi.fn(),
    rollbackToMessage: vi.fn(),
    cancelRun: vi.fn(),
    deleteConversation: vi.fn(),
    getSettings: vi.fn(),
  },
}));

const mocked = vi.mocked(api, true);

function userMessage(
  id: string,
  content: string,
  runId: string | null = null,
): MessageView {
  return {
    id,
    role: "user",
    content,
    reasoning: null,
    model_id: "auto",
    run_id: runId,
    kind: "user",
    created_at: new Date().toISOString(),
    attachments: [],
    seq: 1,
  };
}

function conversationSummary(id: string) {
  return {
    id,
    title: "既存のスレッド",
    mode: "chat",
    model_id: "auto",
    updated_at: new Date().toISOString(),
    cursor: new Date().toISOString(),
    preview: null,
    message_count: 1,
    project_id: null,
    workspace_id: null,
  };
}

function runView(id: string, error: string | null = null) {
  return {
    id,
    conversation_id: "conv-1",
    mode: "chat",
    status: error ? "failed" : "done",
    model_id: "auto",
    step_count: 1,
    tool_call_count: 0,
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    summary: "",
    budget: null,
    error,
  };
}

async function renderPane(
  overrides: Partial<SettingsView> = {},
  seedSettings = true,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  // Seed the shared settings cache so other consumers of the row see a
  // resolved value. Pass `seedSettings: false` to observe the loading state.
  if (seedSettings) {
    client.setQueryData(SETTINGS_QUERY_KEY, {
      ...DEFAULT_SETTINGS,
      ...overrides,
    });
  }
  let result!: ReturnType<typeof render>;
  // Queries resolve on microtasks after mount; flushing them inside `act`
  // keeps React's async updates out of the test runner's stderr.
  await act(async () => {
    result = render(
      <QueryClientProvider client={client}>
        <ChatPane />
      </QueryClientProvider>,
    );
  });
  return { ...result, client };
}

// jsdom reports en-US; pin the language so the labels are deterministic.
beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  // Store writes notify mounted components from the previous test. Wrap them
  // so the reset cannot produce act(...) warnings in the next test.
  act(() => {
    useUi.setState({
      conversationId: "conv-1",
      modelId: "auto",
      mode: "chat",
      surface: "chat",
      activeProjectId: null,
      newThreadDraft: false,
      activityRunId: null,
      runId: null,
    });
    useRunEvents.getState().clear();
  });
  mocked.listMessages.mockResolvedValue([]);
  mocked.listRuns.mockResolvedValue([]);
  mocked.latestConversation.mockResolvedValue(null);
  mocked.listModels.mockResolvedValue([]);
  mocked.listProviders.mockResolvedValue([]);
  mocked.listProjects.mockResolvedValue([]);
  mocked.getSettings.mockResolvedValue(DEFAULT_SETTINGS);
});

afterEach(() => {
  act(() => useRunEvents.getState().clear());
  // The loading-state test installs a never-resolving implementation; restore
  // it so the order in which these tests run cannot affect the next one.
  mocked.getSettings.mockResolvedValue(DEFAULT_SETTINGS);
});

describe("ChatPane send/edit/retry", () => {
  it("sends the composer draft through sendMessage and adopts the run", async () => {
    mocked.sendMessage.mockResolvedValue({ run_id: "run-1" });
    const user = userEvent.setup();
    await renderPane();

    const box = await screen.findByPlaceholderText("MIX-agent に話しかける…");
    await user.type(box, "こんにちは{Enter}");

    await waitFor(() =>
      expect(mocked.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          conversation_id: "conv-1",
          content: "こんにちは",
          model_id: "auto",
          mode: "chat",
        }),
      ),
    );
    expect(useRunEvents.getState().liveRunId).toBe("run-1");
  });

  it("edits a user turn through editMessage and adopts the new run", async () => {
    mocked.listMessages.mockResolvedValue([
      userMessage("m-1", "元のメッセージ"),
    ]);
    mocked.editMessage.mockResolvedValue({ run_id: "run-2" });
    const user = userEvent.setup();
    await renderPane();

    await user.click(
      await screen.findByRole("button", { name: "メッセージを編集" }),
    );
    const box = screen.getByRole("textbox", { name: "メッセージを編集" });
    await user.clear(box);
    await user.type(box, "直したメッセージ");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(mocked.editMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          message_id: "m-1",
          content: "直したメッセージ",
        }),
      ),
    );
    expect(useRunEvents.getState().liveRunId).toBe("run-2");
  });

  it("resends the exact payload when the send itself failed", async () => {
    mocked.sendMessage
      .mockRejectedValueOnce(new Error("provider exploded"))
      .mockResolvedValueOnce({ run_id: "run-2" });
    const user = userEvent.setup();
    await renderPane();

    const box = await screen.findByPlaceholderText("MIX-agent に話しかける…");
    await user.type(box, "送り直す{Enter}");

    const retry = await screen.findByRole("button", { name: "再送信" });
    await user.click(retry);

    await waitFor(() => expect(mocked.sendMessage).toHaveBeenCalledTimes(2));
    expect(mocked.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        conversation_id: "conv-1",
        content: "送り直す",
      }),
    );
    // A send retry must never re-edit (and truncate) an older turn.
    expect(mocked.editMessage).not.toHaveBeenCalled();
  });

  it("retries a failed run by re-editing the last user turn", async () => {
    mocked.listMessages.mockResolvedValue([
      userMessage("m-1", "失敗した質問", "run-9"),
    ]);
    mocked.listRuns.mockResolvedValue([runView("run-9", "provider exploded")]);
    mocked.editMessage.mockResolvedValue({ run_id: "run-10" });
    const user = userEvent.setup();
    await renderPane();

    // The orphan run error renders under the user turn that started it.
    const retry = await screen.findByRole("button", { name: "再試行" });
    await user.click(retry);

    await waitFor(() =>
      expect(mocked.editMessage).toHaveBeenCalledWith(
        expect.objectContaining({ message_id: "m-1", content: "失敗した質問" }),
      ),
    );
  });

  it("creates a new conversation on first send after New chat", async () => {
    mocked.latestConversation.mockResolvedValue(conversationSummary("conv-1"));
    mocked.createConversation.mockResolvedValue(
      conversationSummary("conv-new"),
    );
    mocked.sendMessage.mockResolvedValue({ run_id: "run-new" });
    const user = userEvent.setup();
    await renderPane();

    // New chat opens a blank draft. The pane must not immediately adopt the
    // newest existing thread, or the next message would be appended there.
    act(() => useUi.getState().startNewThread());
    await waitFor(() => expect(useUi.getState().newThreadDraft).toBe(true));
    expect(useUi.getState().conversationId).toBeNull();

    const box = await screen.findByPlaceholderText("MIX-agent に話しかける…");
    await user.type(box, "新しいチャット{Enter}");

    await waitFor(() =>
      expect(mocked.createConversation).toHaveBeenCalledTimes(1),
    );
    expect(mocked.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation_id: "conv-new",
        content: "新しいチャット",
      }),
    );
    expect(mocked.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ conversation_id: "conv-1" }),
    );
  });

  it("shows the empty state instead of a skeleton for a new chat", async () => {
    mocked.latestConversation.mockResolvedValue(conversationSummary("conv-1"));
    const { container } = await renderPane();

    await screen.findByPlaceholderText("MIX-agent に話しかける…");
    act(() => useUi.getState().startNewThread());

    // A draft has no conversation, so there is no history to wait for. The
    // disabled query reports `isPending` forever; feeding that to the
    // transcript left every new chat stuck on the loading skeleton.
    expect(
      await screen.findByText("モデル提供元が接続されていません"),
    ).toBeInTheDocument();
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("rolls back, invalidates related queries, clears the deleted run selection and disables actions while pending", async () => {
    mocked.listMessages.mockResolvedValue([
      userMessage("m-1", "元に戻すメッセージ", "run-1"),
    ]);
    let resolveRollback!: (value: {
      reverted_runs: number;
      git_baselines: number;
      removed_messages: number;
    }) => void;
    mocked.rollbackToMessage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRollback = resolve;
        }),
    );
    act(() => {
      useUi.setState({
        conversationId: "conv-1",
        activityRunId: "run-1",
        runId: "run-1",
      });
    });
    const user = userEvent.setup();
    const { client } = await renderPane();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    const rollbackButton = await screen.findByRole("button", {
      name: "このメッセージまで巻き戻す",
    });
    await user.click(rollbackButton);
    await user.click(await screen.findByRole("button", { name: "巻き戻す" }));
    await waitFor(() =>
      expect(mocked.rollbackToMessage).toHaveBeenCalledWith("conv-1", "m-1"),
    );
    expect(rollbackButton).toBeDisabled();

    await act(async () => {
      resolveRollback({
        reverted_runs: 1,
        git_baselines: 1,
        removed_messages: 1,
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(useUi.getState().activityRunId).toBeNull());
    expect(useUi.getState().runId).toBeNull();
    const keys = invalidate.mock.calls.map(([options]) => options?.queryKey);
    expect(keys).toEqual(
      expect.arrayContaining([
        ["messages", "conv-1"],
        ["runs", "conv-1"],
        ["conversation_tool_calls", "conv-1"],
        CONVERSATIONS_QUERY_KEY,
        ["usage_summary"],
        ["diagnostics"],
        ["git_status"],
        ["git_diff"],
      ]),
    );
  });

  it("keeps a blank draft when the first send fails", async () => {
    mocked.latestConversation.mockResolvedValue(conversationSummary("conv-1"));
    mocked.createConversation.mockResolvedValue(
      conversationSummary("conv-new"),
    );
    mocked.sendMessage.mockRejectedValue(new Error("provider exploded"));
    const user = userEvent.setup();
    await renderPane();

    act(() => useUi.getState().startNewThread());
    await waitFor(() => expect(useUi.getState().newThreadDraft).toBe(true));

    const box = await screen.findByPlaceholderText("MIX-agent に話しかける…");
    await user.type(box, "失敗する質問{Enter}");

    await waitFor(() =>
      expect(mocked.deleteConversation).toHaveBeenCalledWith("conv-new"),
    );
    // Clearing only the id would end draft mode and the auto-select effect
    // would adopt `conv-1`, making the retry jump to an unrelated thread.
    expect(useUi.getState().newThreadDraft).toBe(true);
    expect(useUi.getState().conversationId).toBeNull();
  });
});

describe("ChatPane approval surface", () => {
  function setWaitingApproval() {
    const timeline = createTimeline("run-1");
    Object.assign(timeline, {
      status: "waiting_approval",
      approval: {
        approvalId: "approval-1",
        toolCallId: "tool-1",
        name: "terminal",
        arguments: {},
      },
    });
    act(() => {
      useRunEvents.setState({
        liveRunId: "run-1",
        conversationId: "conv-1",
        byConversation: { "conv-1": { runId: "run-1", timeline } },
      });
    });
  }

  it("offers one approval entry in the status bar alongside the in-flow card", async () => {
    setWaitingApproval();
    await renderPane();
    expect(
      await screen.findByRole("button", { name: "承認一覧を開く" }),
    ).toBeInTheDocument();
    // The card stays for context and for dangerous-command acknowledgement,
    // but it is not a second entry point.
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("shows the status-bar action without waiting on the settings row", async () => {
    setWaitingApproval();
    await renderPane({}, false);
    expect(
      await screen.findByRole("button", { name: "承認一覧を開く" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });
});
