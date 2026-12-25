import { beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setLanguage } from "@/lib/i18n";
import type { MessageView } from "@/lib/types";
import { Transcript } from "./Transcript";

function userMessage(content: string, id = "m-1"): MessageView {
  return {
    id,
    role: "user",
    content,
    reasoning: null,
    model_id: "p:model",
    run_id: "run-1",
    kind: "user",
    created_at: new Date().toISOString(),
    attachments: [],
    seq: 1,
  };
}

// jsdom reports en-US; pin the language so the labels are deterministic.
beforeAll(() => setLanguage("ja"));

describe("Transcript user-message editing", () => {
  it("restores a scroll made just before switching threads", () => {
    const pane = (id: string) => (
      <Transcript
        key={id}
        conversationId={id}
        messages={[userMessage("hello")]}
        runs={new Map()}
        liveRunId={null}
        liveConversationId={null}
      />
    );
    const { rerender } = render(pane("read-a"));
    const scroller = () => screen.getByRole("log").parentElement!;
    Object.defineProperty(scroller(), "scrollHeight", { value: 1200 });
    scroller().scrollTop = 310;
    fireEvent.scroll(scroller());
    rerender(pane("read-b"));
    rerender(pane("read-a"));
    expect(scroller().scrollTop).toBe(310);
  });
  it("edits a user turn in place and hands the new text to the caller", async () => {
    const onEditMessage = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <Transcript
        messages={[userMessage("元のメッセージ")]}
        runs={new Map()}
        liveRunId={null}
        liveConversationId={null}
        onEditMessage={onEditMessage}
      />,
    );

    await user.click(screen.getByRole("button", { name: "メッセージを編集" }));
    const box = screen.getByRole("textbox", { name: "メッセージを編集" });
    // The editor opens with the persisted text, not an empty draft.
    expect(box).toHaveValue("元のメッセージ");

    await user.clear(box);
    await user.type(box, "直したメッセージ");
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(onEditMessage).toHaveBeenCalledWith("m-1", "直したメッセージ");
    // On success the editor closes and the read-only bubble comes back.
    expect(
      screen.queryByRole("textbox", { name: "メッセージを編集" }),
    ).toBeNull();
    expect(screen.getByText("元のメッセージ")).toBeInTheDocument();
  });

  it("discards the draft on cancel without calling the caller", async () => {
    const onEditMessage = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <Transcript
        messages={[userMessage("元のメッセージ")]}
        runs={new Map()}
        liveRunId={null}
        liveConversationId={null}
        onEditMessage={onEditMessage}
      />,
    );

    await user.click(screen.getByRole("button", { name: "メッセージを編集" }));
    await user.clear(screen.getByRole("textbox", { name: "メッセージを編集" }));
    await user.type(
      screen.getByRole("textbox", { name: "メッセージを編集" }),
      "破棄される",
    );
    await user.click(screen.getByRole("button", { name: "キャンセル" }));

    expect(onEditMessage).not.toHaveBeenCalled();
    expect(screen.getByText("元のメッセージ")).toBeInTheDocument();
  });

  it("hides the affordance while a run is in flight", () => {
    render(
      <Transcript
        messages={[userMessage("元のメッセージ")]}
        runs={new Map()}
        liveRunId={null}
        liveConversationId={null}
        onEditMessage={() => Promise.resolve()}
        editDisabled
      />,
    );
    expect(
      screen.getByRole("button", { name: "メッセージを編集" }),
    ).toBeDisabled();
  });

  it("keeps the editor open when the caller rejects", async () => {
    const onEditMessage = vi.fn().mockRejectedValue(new Error("実行中"));
    const user = userEvent.setup();
    render(
      <Transcript
        messages={[userMessage("元のメッセージ")]}
        runs={new Map()}
        liveRunId={null}
        liveConversationId={null}
        onEditMessage={onEditMessage}
      />,
    );

    await user.click(screen.getByRole("button", { name: "メッセージを編集" }));
    await user.clear(screen.getByRole("textbox", { name: "メッセージを編集" }));
    await user.type(
      screen.getByRole("textbox", { name: "メッセージを編集" }),
      "残したい",
    );
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(onEditMessage).toHaveBeenCalled();
    // The typed text survives a failed save instead of being thrown away.
    expect(
      screen.getByRole("textbox", { name: "メッセージを編集" }),
    ).toHaveValue("残したい");
  });

  it("offers a retry on a failed run", async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    const failed = {
      id: "run-1",
      conversation_id: "c-1",
      mode: "chat",
      status: "failed",
      model_id: "p:model",
      step_count: 1,
      tool_call_count: 0,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      summary: "",
      budget: null,
      error: "boom",
    };
    render(
      <Transcript
        messages={[
          { ...userMessage("質問"), id: "m-1", run_id: "run-1" },
          {
            id: "m-2",
            role: "assistant",
            content: "途中まで",
            reasoning: null,
            model_id: "p:model",
            run_id: "run-1",
            kind: "assistant",
            created_at: new Date().toISOString(),
            attachments: [],
            seq: 2,
          },
        ]}
        runs={new Map([["run-1", failed]])}
        liveRunId={null}
        liveConversationId={null}
        onEditMessage={() => Promise.resolve()}
        onRetry={onRetry}
      />,
    );
    await user.click(screen.getByRole("button", { name: "再試行" }));
    expect(onRetry).toHaveBeenCalled();
  });

  it("confirms before an edit deletes the messages after it", async () => {
    const onEditMessage = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    const assistant: MessageView = {
      ...userMessage("回答"),
      id: "m-2",
      role: "assistant",
      run_id: "run-1",
    };
    render(
      <Transcript
        messages={[userMessage("元のメッセージ"), assistant]}
        runs={new Map()}
        liveRunId={null}
        liveConversationId={null}
        onEditMessage={onEditMessage}
      />,
    );

    await user.click(screen.getByRole("button", { name: "メッセージを編集" }));
    await user.clear(screen.getByRole("textbox", { name: "メッセージを編集" }));
    await user.type(
      screen.getByRole("textbox", { name: "メッセージを編集" }),
      "直したメッセージ",
    );
    await user.click(screen.getByRole("button", { name: "保存" }));

    // Nothing is sent until the destructive tail is acknowledged.
    expect(onEditMessage).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("1件");

    await user.click(screen.getByRole("button", { name: "削除して保存" }));
    expect(onEditMessage).toHaveBeenCalledWith("m-1", "直したメッセージ");
  });

  it("marks a stopped run and offers a rerun", async () => {
    const onRetry = vi.fn();
    const user = userEvent.setup();
    const cancelled = {
      id: "run-1",
      conversation_id: "c-1",
      mode: "chat",
      status: "cancelled",
      model_id: "p:model",
      step_count: 1,
      tool_call_count: 0,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      summary: "",
      budget: null,
      error: null,
    };
    render(
      <Transcript
        messages={[
          userMessage("質問"),
          {
            id: "m-2",
            role: "assistant",
            content: "途中まで",
            reasoning: null,
            model_id: "p:model",
            run_id: "run-1",
            kind: "assistant",
            created_at: new Date().toISOString(),
            attachments: [],
            seq: 2,
          },
        ]}
        runs={new Map([["run-1", cancelled]])}
        liveRunId={null}
        liveConversationId={null}
        onRetry={onRetry}
      />,
    );
    expect(screen.getAllByText("停止しました").length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: "再実行" }));
    expect(onRetry).toHaveBeenCalled();
  });

  it("offers an older-page control only when older rows exist", () => {
    const onLoadOlder = vi.fn();
    render(
      <Transcript
        messages={[userMessage("最近のメッセージ")]}
        runs={new Map()}
        liveRunId={null}
        liveConversationId={null}
        hasOlder={false}
        onLoadOlder={onLoadOlder}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "以前のメッセージを読み込む" }),
    ).toBeNull();
  });

  it("loads an older page when the control is clicked", async () => {
    const user = userEvent.setup();
    const onLoadOlder = vi.fn();
    render(
      <Transcript
        messages={[userMessage("最近のメッセージ")]}
        runs={new Map()}
        liveRunId={null}
        liveConversationId={null}
        hasOlder
        onLoadOlder={onLoadOlder}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "以前のメッセージを読み込む" }),
    );
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });
});

describe("Transcript in-thread find", () => {
  it("opens with Mod+F, counts matches, and moves to the next one", async () => {
    const user = userEvent.setup();
    render(
      <Transcript
        messages={[
          userMessage("alpha one", "m-1"),
          userMessage("beta alpha two", "m-2"),
        ]}
        runs={new Map()}
        liveRunId={null}
        liveConversationId={null}
      />,
    );

    fireEvent.keyDown(window, { key: "f", metaKey: true });
    const input = screen.getByRole("textbox", { name: "スレッド内を検索" });
    await user.type(input, "alpha");

    expect(screen.getByText("1/2")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "次の一致" }));
    expect(screen.getByText("2/2")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("textbox", { name: "スレッド内を検索" }),
    ).toBeNull();
  });
});
