import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setLanguage } from "@/lib/i18n";
import { loadComposerDraft } from "@/lib/drafts";
import { Composer } from "./Composer";

const models = [
  {
    id: "p:vision",
    label: "Vision Model",
    provider_id: "p",
    context_window: 128000,
    supports_vision: true,
    supports_tool_calling: true,
    supports_reasoning: true,
    auto_candidate: true,
  },
  {
    id: "p:text",
    label: "Text Model",
    provider_id: "p",
    context_window: 128000,
    supports_vision: false,
    supports_tool_calling: true,
    supports_reasoning: true,
    auto_candidate: true,
  },
];

// jsdom reports en-US; pin the language so placeholders are deterministic.
beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  localStorage.clear();
});

describe("Composer", () => {
  it("groups attachment tools and returns mention input to the editor", async () => {
    const user = userEvent.setup();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Composer
          mode="chat"
          setMode={vi.fn()}
          models={models}
          modelId="p:text"
          setModelId={vi.fn()}
          busy={false}
          onSend={vi.fn()}
          onStop={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByText("画像を添付")).toBeNull();
    await user.click(screen.getByRole("button", { name: "添付と参照" }));
    expect(screen.getByText("画像を添付")).toBeInTheDocument();
    await user.click(screen.getByText("ファイル・スキルを参照"));
    const box = screen.getByPlaceholderText("MIX-agent に話しかける…");
    await waitFor(() => expect(box).toHaveValue("@"));
    await waitFor(() => expect(box).toHaveFocus());
  });

  it("sends on Enter and clears the draft", async () => {
    const onSend = vi.fn();
    const user = userEvent.setup();
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={onSend}
        onStop={() => {}}
      />,
    );
    const box = screen.getByPlaceholderText("MIX-agent に話しかける…");
    await user.type(box, "こんにちは{Enter}");
    expect(onSend).toHaveBeenCalledWith("こんにちは", [], {
      temporaryMode: false,
      allowTools: false,
    });
    expect((box as HTMLTextAreaElement).value).toBe("");
  });

  it("inserts a newline on Shift+Enter instead of sending", async () => {
    const onSend = vi.fn();
    const user = userEvent.setup();
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={onSend}
        onStop={() => {}}
      />,
    );
    await user.type(
      screen.getByPlaceholderText("MIX-agent に話しかける…"),
      "a{Shift>}{Enter}{/Shift}b",
    );
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText("MIX-agent に話しかける…")).toHaveValue(
      "a\nb",
    );
  });

  it("does not send while busy and shows stop", async () => {
    const onSend = vi.fn();
    const user = userEvent.setup();
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy
        onSend={onSend}
        onStop={() => {}}
      />,
    );
    await user.type(
      screen.getByPlaceholderText("MIX-agent に話しかける…"),
      "x{Enter}",
    );
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /停止/ })).toBeInTheDocument();
  });

  it("disables send when no model is configured", () => {
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={[]}
        modelId=""
        setModelId={() => {}}
        busy={false}
        onSend={() => {}}
        onStop={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: /送信/ })).toBeDisabled();
  });

  // The selected model is gone because its provider was deleted. Sending would
  // queue a run against a model id nothing can serve, so the composer blocks it
  // and says why instead of letting the run fail downstream.
  it("blocks sending when the selected model is no longer in the list", async () => {
    const onSend = vi.fn();
    const user = userEvent.setup();
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:deleted"
        setModelId={() => {}}
        busy={false}
        onSend={onSend}
        onStop={() => {}}
      />,
    );
    await user.type(
      screen.getByPlaceholderText("MIX-agent に話しかける…"),
      "hello{Enter}",
    );
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /送信/ })).toBeDisabled();
    expect(
      screen.getByText(
        "選択したモデルのプロバイダーが削除されています。モデルを再選択してください。",
      ),
    ).toBeInTheDocument();
  });

  // An empty list is "nothing is configured yet", not "the selection went
  // stale" — the two states need different copy, and the fresh-load state must
  // not claim a provider was deleted.
  it("does not report a stale model while the list is still empty", () => {
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={[]}
        modelId="p:deleted"
        setModelId={() => {}}
        busy={false}
        onSend={() => {}}
        onStop={() => {}}
      />,
    );
    expect(screen.queryByText("選択したモデルが利用できません")).toBeNull();
  });

  // `auto` is resolved server-side, so it is never stale and never blocked —
  // even with an empty model list the send path stays enabled (the backend
  // reports "no Auto candidates" if there really is nothing to serve).
  it("allows sending with Auto even when the model list is empty", async () => {
    const onSend = vi.fn();
    const user = userEvent.setup();
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={[]}
        modelId="auto"
        setModelId={() => {}}
        busy={false}
        onSend={onSend}
        onStop={() => {}}
      />,
    );
    await user.type(
      screen.getByPlaceholderText("MIX-agent に話しかける…"),
      "hello{Enter}",
    );
    expect(onSend).toHaveBeenCalledWith("hello", [], {
      temporaryMode: false,
      allowTools: false,
    });
  });

  it("renders a static mode badge when only one mode is allowed (desktop-agent surface)", () => {
    render(
      <Composer
        mode="agent"
        setMode={() => {}}
        allowedModes={["agent"]}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={() => {}}
        onStop={() => {}}
      />,
    );
    // The badge text appears but no trigger button is present.
    expect(screen.getByText("自動実行")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "モード" })).toBeNull();
  });

  it("renders the mode dropdown trigger when more than one mode is allowed", () => {
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        allowedModes={["chat", "thinking"]}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={() => {}}
        onStop={() => {}}
      />,
    );
    // Trigger button is a plain <button> with aria-label="モード".
    expect(screen.getByRole("button", { name: "モード" })).toBeInTheDocument();
  });

  it("hides the project picker on the chat surface", () => {
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        allowedModes={["chat", "thinking"]}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        projects={[
          {
            id: "p1",
            name: "demo",
            instructions: "",
            rootPath: "/tmp/demo",
            additionalPaths: [],
            sources: [],
            verifyCommand: null,
            formatCommand: null,
            verifyCandidates: [],
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ]}
        projectId={null}
        onProjectChange={() => {}}
        busy={false}
        onSend={() => {}}
        onStop={() => {}}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "プロジェクトを選択" }),
    ).toBeNull();
  });

  it("shows the project picker on the desktop-agent surface", () => {
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Composer
          mode="agent"
          setMode={() => {}}
          allowedModes={["agent"]}
          models={models}
          modelId="p:text"
          setModelId={() => {}}
          projects={[
            {
              id: "p1",
              name: "demo",
              instructions: "",
              rootPath: "/tmp/demo",
              additionalPaths: [],
              sources: [],
              verifyCommand: null,
              formatCommand: null,
              verifyCandidates: [],
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            },
          ]}
          projectId="p1"
          onProjectChange={() => {}}
          busy={false}
          onSend={() => {}}
          onStop={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(
      screen.getByRole("button", { name: "プロジェクトを選択" }),
    ).toBeInTheDocument();
  });

  it("sends on Cmd+Enter even with Shift held", async () => {
    const onSend = vi.fn();
    const user = userEvent.setup();
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={onSend}
        onStop={() => {}}
      />,
    );
    const box = screen.getByPlaceholderText("MIX-agent に話しかける…");
    await user.type(box, "hello");
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true, metaKey: true });
    expect(onSend).toHaveBeenCalledWith("hello", [], {
      temporaryMode: false,
      allowTools: false,
    });
  });

  it("scopes drafts per conversation key", async () => {
    const user = userEvent.setup();
    const { rerender, unmount } = render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={() => {}}
        onStop={() => {}}
        draftKey="thread-a"
      />,
    );
    await user.type(
      screen.getByPlaceholderText("MIX-agent に話しかける…"),
      "draft-a",
    );
    rerender(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={() => {}}
        onStop={() => {}}
        draftKey="thread-b"
      />,
    );
    expect(screen.getByPlaceholderText("MIX-agent に話しかける…")).toHaveValue(
      "",
    );
    rerender(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={() => {}}
        onStop={() => {}}
        draftKey="thread-a"
      />,
    );
    expect(screen.getByPlaceholderText("MIX-agent に話しかける…")).toHaveValue(
      "draft-a",
    );
    unmount();
  });

  it("keeps a separate blank draft for each workspace", async () => {
    const user = userEvent.setup();
    const renderComposer = (draftKey: string) => (
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={() => {}}
        onStop={() => {}}
        draftKey={draftKey}
      />
    );
    const { rerender } = render(renderComposer("new:chat"));
    const box = screen.getByPlaceholderText("MIX-agent に話しかける…");
    await user.type(box, "chat draft");
    expect(box).toHaveValue("chat draft");

    // Both workspaces can hold a blank thread at once. The coding draft must
    // not inherit the chat text (the old shared "none" slot did).
    rerender(renderComposer("new:desktop-agent"));
    expect(box).toHaveValue("");
    await user.type(box, "agent draft");
    expect(box).toHaveValue("agent draft");

    rerender(renderComposer("new:chat"));
    expect(box).toHaveValue("chat draft");
  });

  it("does not send when Enter is pressed right after IME composition", async () => {
    const onSend = vi.fn();
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={onSend}
        onStop={() => {}}
      />,
    );
    const box = screen.getByPlaceholderText("MIX-agent に話しかける…");
    fireEvent.change(box, { target: { value: "日本語入力" } });
    fireEvent.compositionStart(box);
    fireEvent.compositionEnd(box);
    // Enter pressed immediately on IME confirmation
    fireEvent.keyDown(box, { key: "Enter", keyCode: 13 });
    expect(onSend).not.toHaveBeenCalled();
    expect(box).toHaveValue("日本語入力");
  });

  it("supports modifier-based send shortcut (Cmd+Enter sends, Enter breaks)", async () => {
    const onSend = vi.fn();
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={onSend}
        onStop={() => {}}
        sendShortcut="modifier"
      />,
    );
    const box = screen.getByPlaceholderText("MIX-agent に話しかける…");
    fireEvent.change(box, { target: { value: "first line" } });
    // Normal Enter should NOT send in modifier mode
    fireEvent.keyDown(box, { key: "Enter", keyCode: 13 });
    expect(onSend).not.toHaveBeenCalled();

    // Cmd+Enter sends in modifier mode
    fireEvent.keyDown(box, { key: "Enter", keyCode: 13, metaKey: true });
    expect(onSend).toHaveBeenCalledWith("first line", [], {
      temporaryMode: false,
      allowTools: false,
    });
    expect(box).toHaveValue("");
  });

  it("navigates prompt history with ArrowUp and ArrowDown", async () => {
    const onSend = vi.fn();
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={onSend}
        onStop={() => {}}
      />,
    );
    const box = screen.getByPlaceholderText("MIX-agent に話しかける…");

    // Send first message
    fireEvent.change(box, { target: { value: "first message" } });
    fireEvent.keyDown(box, { key: "Enter", keyCode: 13 });
    expect(box).toHaveValue("");

    // Send second message
    fireEvent.change(box, { target: { value: "second message" } });
    fireEvent.keyDown(box, { key: "Enter", keyCode: 13 });
    expect(box).toHaveValue("");

    // ArrowUp recalls second message
    fireEvent.keyDown(box, { key: "ArrowUp" });
    expect(box).toHaveValue("second message");

    // ArrowUp again recalls first message
    fireEvent.keyDown(box, { key: "ArrowUp" });
    expect(box).toHaveValue("first message");

    // ArrowDown goes back to second message
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(box).toHaveValue("second message");

    // ArrowDown again restores empty draft
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(box).toHaveValue("");
  });

  it("handles dragging and dropping files into composer", async () => {
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={vi.fn()}
        onStop={() => {}}
      />,
    );
    const box = screen.getByPlaceholderText("MIX-agent に話しかける…");
    const file = new File(["hello world"], "test.txt", { type: "text/plain" });

    fireEvent.dragOver(box, {
      dataTransfer: { types: ["Files"] },
    });
    fireEvent.drop(box, {
      dataTransfer: { files: [file] },
    });
  });

  it("keeps text typed while a send is still in flight", async () => {
    let resolveSend: (() => void) | undefined;
    const onSend = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const user = userEvent.setup();
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={onSend}
        onStop={() => {}}
      />,
    );
    const box = screen.getByPlaceholderText("MIX-agent に話しかける…");
    await user.type(box, "first{Enter}");
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    // The box stays editable during the request; this is the next message.
    await user.clear(box);
    await user.type(box, "second");
    await act(async () => {
      resolveSend?.();
    });

    // The send resolves after the user started typing again. Clearing the
    // composer unconditionally used to erase "second".
    await waitFor(() => expect(box).toHaveValue("second"));
  });

  it("does not leave a sent first message in the new-chat draft slot", async () => {
    let resolveSend: (() => void) | undefined;
    const onSend = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const renderComposer = (draftKey: string) => (
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={onSend}
        onStop={() => {}}
        draftKey={draftKey}
      />
    );
    const user = userEvent.setup();
    const { rerender } = render(renderComposer("none"));
    const box = screen.getByPlaceholderText("MIX-agent に話しかける…");
    await user.type(box, "first{Enter}");
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    // The pane adopts the new conversation while the send is still pending.
    rerender(renderComposer("thread-1"));
    await act(async () => {
      resolveSend?.();
    });

    await waitFor(() => expect(loadComposerDraft("none")).toBe(""));
    await waitFor(() => expect(loadComposerDraft("thread-1")).toBe(""));
    expect(box).toHaveValue("");
  });

  it("clamps the slash-command highlight instead of sending the raw query", async () => {
    const onSend = vi.fn();
    const user = userEvent.setup();
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={onSend}
        onStop={() => {}}
      />,
    );
    const box = screen.getByPlaceholderText("MIX-agent に話しかける…");
    await user.type(box, "/");
    await screen.findByRole("listbox", { name: "クイックコマンド" });

    // Six commands exist; walk well past the end.
    for (let i = 0; i < 8; i += 1) {
      await user.keyboard("{ArrowDown}");
    }
    await user.keyboard("{Enter}");

    expect(onSend).not.toHaveBeenCalled();
    expect((box as HTMLTextAreaElement).value).not.toBe("/");
    expect((box as HTMLTextAreaElement).value.length).toBeGreaterThan(1);
  });

  it("switches to plan mode when /plan is selected", async () => {
    const setMode = vi.fn();
    const user = userEvent.setup();
    render(
      <Composer
        mode="agent"
        setMode={setMode}
        allowedModes={["agent", "plan"]}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={() => {}}
        onStop={() => {}}
      />,
    );
    const box = screen.getByPlaceholderText(
      "エージェントへの指示を入力… (ターミナル実行・ファイル編集が可能)",
    );
    await user.type(box, "/plan");
    await screen.findByRole("listbox", { name: "クイックコマンド" });
    await user.keyboard("{Enter}");

    expect(setMode).toHaveBeenCalledWith("plan");
    expect((box as HTMLTextAreaElement).value).toContain("実装計画");
    expect((box as HTMLTextAreaElement).value).not.toContain("/plan");
  });

  it("hides /plan where the surface does not allow plan mode", async () => {
    const user = userEvent.setup();
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        allowedModes={["chat", "thinking"]}
        models={models}
        modelId="p:text"
        setModelId={() => {}}
        busy={false}
        onSend={() => {}}
        onStop={() => {}}
      />,
    );
    const box = screen.getByPlaceholderText("MIX-agent に話しかける…");
    await user.type(box, "/plan");

    expect(
      screen.queryByRole("option", { name: /\/plan/ }),
    ).not.toBeInTheDocument();
  });

  it("prevents a pasted image synchronously before reading it", async () => {
    const file = new File(["img"], "clip.png", { type: "image/png" });
    const clipboardData = {
      files: [file],
      items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
    };
    render(
      <Composer
        mode="chat"
        setMode={() => {}}
        models={models}
        modelId="p:vision"
        setModelId={() => {}}
        busy={false}
        onSend={() => {}}
        onStop={() => {}}
      />,
    );
    const box = screen.getByPlaceholderText(
      "MIX-agent に話しかける…",
    ) as HTMLTextAreaElement;
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: clipboardData });

    act(() => {
      box.dispatchEvent(event);
    });

    // The default action must be cancelled in the same tick as the event:
    // deferring preventDefault() until FileReader resolves lets the browser
    // insert the clipboard's text/plain representation into the textarea.
    expect(event.defaultPrevented).toBe(true);
    expect(box.value).toBe("");
    await waitFor(() =>
      expect(screen.getByText("clip.png")).toBeInTheDocument(),
    );
  });
});
