/// Accessibility regression checks for the approval path.
///
/// The project already runs `eslint-plugin-jsx-a11y`, but static lint cannot
/// see an `aria-describedby` that points at no element, a disabled control
/// whose reason is not announced, or an alertdialog with no accessible name.
/// `axe-core` runs in jsdom for everything except colour contrast, which needs
/// a real layout engine.
import { fireEvent, render, screen } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { RunEventPayload } from "@/lib/api";
import type { ConversationSummary, MessageView } from "@/lib/types";
import { applyRunEvent, createTimeline } from "@/lib/runEvents";
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { ApprovalCard } from "@/features/chat/ApprovalCard";
import { MessageItem } from "@/features/chat/MessageItem";
import { CommandPalette } from "@/features/shell/CommandPalette";
import { ThreadList } from "@/features/shell/ThreadList";
import { ChangesPanel } from "@/features/files/ChangesPanel";

vi.mock("@/lib/api", () => ({
  api: {
    decideApproval: vi.fn(async () => undefined),
    listModels: vi.fn(async () => []),
    searchMessages: vi.fn(async () => []),
    searchConversations: vi.fn(async () => []),
    listConversationsPage: vi.fn(async () => ({
      items: [],
      has_more: false,
    })),
    newWindow: vi.fn(async () => undefined),
    listProjects: vi.fn(async () => []),
    gitStatus: vi.fn(async () => ({
      available: true,
      branch: "main",
      entries: [],
    })),
    gitDiff: vi.fn(async () => ({
      available: true,
      scope: "staged",
      unified_diff: "",
      truncated: false,
    })),
  },
}));

function event(kind: string, data: unknown): RunEventPayload {
  return {
    run_id: "run-1",
    sequence: 1,
    kind,
    data,
    created_at: "2026-01-01T00:00:00Z",
  };
}

function dangerousTimeline() {
  return applyRunEvent(
    createTimeline("run-1"),
    event("tool_approval_requested", {
      tool_call_id: "tc-1",
      approval_id: "ap-1",
      name: "terminal",
      arguments: { command: "rm -rf /" },
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      risk: {
        level: "dangerous",
        reasons: [{ code: "recursive_delete", detail: "rm -rf /" }],
      },
    }),
  );
}

async function expectNoAxeViolations(container: HTMLElement) {
  const results = await axe.run(container, {
    rules: {
      // jsdom has no layout, so axe cannot compute contrast or visibility.
      "color-contrast": { enabled: false },
      region: { enabled: false },
    },
  });
  expect(results.violations).toEqual([]);
}

describe("approval accessibility", () => {
  it("names the dialog, announces the risk, and gates approval on the checkbox", async () => {
    const { container } = render(<ApprovalCard live={dangerousTimeline()} />);

    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveAccessibleName(/承認が必要です|Approval required/);
    // The description must resolve to the diff container, not a dangling id.
    expect(dialog.getAttribute("aria-describedby")).toBeTruthy();
    expect(
      document.getElementById(dialog.getAttribute("aria-describedby")!),
    ).not.toBeNull();

    const approve = screen.getByRole("button", {
      name: /今回のみ許可|Allow once/,
    });
    expect(approve).toBeDisabled();
    const checkbox = screen.getByRole("checkbox", {
      name: /内容を理解しました|I understand/,
    });
    fireEvent.click(checkbox);
    expect(approve).toBeEnabled();

    // A dangerous command cannot be remembered, so neither button exists.
    expect(
      screen.queryByRole("button", { name: /常に許可|Always allow/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: /このセッションで許可|Allow for this session/,
      }),
    ).not.toBeInTheDocument();

    await expectNoAxeViolations(container);
  });
});

describe("auto answer accessibility", () => {
  const assistant: MessageView = {
    id: "m-auto",
    role: "assistant",
    content: "Auto が選んだ回答です。",
    reasoning: null,
    model_id: "prov:model-x",
    run_id: null,
    kind: "assistant",
    created_at: "2026-01-01T00:00:00Z",
    attachments: [],
    seq: 1,
    auto_selection: true,
    auto_reason: "Auto: balanced の実績から選択",
    feedback: "up",
  };

  it("labels the Auto badge and the rating buttons", async () => {
    const { container } = render(
      <MessageItem message={assistant} runs={new Map()} now={Date.now()} />,
    );

    // The badge's accessible name includes the routing reason, so a screen
    // reader hears why the model was chosen instead of a bare "Auto".
    expect(
      screen
        .getByText("Auto")
        .closest("[aria-label]")
        ?.getAttribute("aria-label"),
    ).toContain("balanced");
    const up = screen.getByRole("button", {
      name: /高く評価|rate this answer highly/i,
    });
    expect(up).toHaveAttribute("aria-pressed", "true");

    await expectNoAxeViolations(container);
  });
});

describe("command palette keyboard", () => {
  function renderPalette() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    setLanguage("en");
    useUi.setState({ paletteOpen: true });
    return {
      ...render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      ),
      client,
    };
  }

  it("autofocuses the query box on open and closes on Escape", async () => {
    const { unmount } = renderPalette();

    // APG dialog pattern: the palette opens for typing, so focus must start
    // in the query box rather than on the dialog body behind it.
    const box = screen.getByRole("combobox");
    expect(box).toHaveFocus();

    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(useUi.getState().paletteOpen).toBe(false);

    unmount();
    useUi.setState({ paletteOpen: false });
  });

  it("moves the active option with ArrowDown/ArrowUp", async () => {
    const { unmount } = renderPalette();
    const box = screen.getByRole("combobox");

    fireEvent.keyDown(box, { key: "ArrowDown" });
    const options = await screen.findAllByRole("option");
    expect(options.length).toBeGreaterThan(0);
    expect(box.getAttribute("aria-activedescendant")).toBe(
      options[1]?.id ?? options[0]?.id,
    );

    fireEvent.keyDown(box, { key: "ArrowUp" });
    expect(box.getAttribute("aria-activedescendant")).toBe(options[0]?.id);

    unmount();
    useUi.setState({ paletteOpen: false });
  });
});

describe("thread list and changes panel focus", () => {
  function thread(id: string, title: string): ConversationSummary {
    return {
      id,
      title,
      mode: "chat",
      model_id: "prov:model-x",
      updated_at: new Date().toISOString(),
      cursor: "cursor",
      preview: null,
      message_count: 1,
      project_id: null,
      workspace_id: null,
    };
  }

  it("moves focus into the rename field when renaming starts", () => {
    setLanguage("en");
    render(
      <ThreadList
        groups={new Map([["today", [thread("t1", "hello")]]])}
        selectedId={null}
        pinned={new Set()}
        running={new Set()}
        approvals={new Set()}
        renamingId="t1"
        renameDraft="hello"
        onRenameDraftChange={() => undefined}
        onCancelRename={() => undefined}
        onStartRename={() => undefined}
        onCommitRename={() => undefined}
        onOpen={() => undefined}
        onTogglePin={() => undefined}
        onExport={() => undefined}
        onRemove={() => undefined}
        removePending={false}
        now={Date.now()}
        isAgent={false}
        searching={false}
        serverSearchPending={false}
        filteredCount={1}
        showThreadList
        hasMore={false}
        loadingMore={false}
        onLoadMore={() => undefined}
        onClearSearch={() => undefined}
        conversationsError={null}
        conversationsPending={false}
        otherSurfaceLabel="coding"
        onSwitchSurface={() => undefined}
      />,
    );

    // Mounted only while renaming: keyboard users would otherwise be stranded
    // with no indication of where their input goes.
    expect(screen.getByDisplayValue("hello")).toHaveFocus();
  });

  it("moves focus into the commit message field when the dialog opens", async () => {
    const { api } = await import("@/lib/api");
    vi.mocked(api.gitStatus).mockResolvedValueOnce({
      available: true,
      branch: "main",
      entries: [
        {
          path: "a.ts",
          status: "M ",
          index_status: "M",
          worktree_status: " ",
        },
      ],
    });
    setLanguage("en");
    useUi.setState({ activeProjectId: "p1" });
    vi.mocked(api.listProjects).mockResolvedValueOnce([
      {
        id: "p1",
        name: "proj",
        rootPath: "/root",
        additionalPaths: [],
        sources: [],
      },
    ] as never);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <ChangesPanel />
      </QueryClientProvider>,
    );

    // The staged entry above arms the commit button; opening the dialog is a
    // typed answer, so focus must land in the message field.
    const open = await screen.findByRole("button", { name: /Commit/ });
    fireEvent.click(open);
    const field = await screen.findByPlaceholderText(/one line/);
    expect(field).toHaveFocus();

    unmount();
    useUi.setState({ activeProjectId: null });
  });
});
