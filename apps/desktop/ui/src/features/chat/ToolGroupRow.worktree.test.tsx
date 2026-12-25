import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ToolGroups } from "./ToolGroupRow";
import type { ToolActivity } from "@/lib/runEvents";

vi.mock("@/lib/queries", () => ({
  useActiveRoot: () => "/repo",
}));

vi.mock("@/lib/api", () => ({
  api: { gitApplyPatch: vi.fn() },
}));

const mocked = vi.mocked(api, true);

function agentTool(result: unknown): ToolActivity {
  return {
    id: "t1",
    name: "agent",
    arguments: { agent: "coder", tasks: ["fix it"] },
    status: "done",
    result,
  };
}

function renderTools(tool: ToolActivity) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <ToolGroups tools={[tool]} />
    </QueryClientProvider>,
  );
}

describe("worktree merge section", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mocked.gitApplyPatch.mockResolvedValue(undefined);
  });

  async function confirmApply() {
    fireEvent.click(
      await screen.findByRole("button", { name: /^(取り込む|Import)$/ }),
    );
  }

  it("warns when the applied state cannot be persisted", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("storage unavailable");
      },
    });
    try {
      renderTools(
        agentTool({
          results: [
            {
              agent: "coder",
              diff: "diff --git a/a.txt b/a.txt\n",
              changed_files: ["a.txt"],
            },
          ],
        }),
      );
      const details = document.querySelector("details")!;
      details.open = true;
      fireEvent(details, new Event("toggle"));
      fireEvent.click(
        await screen.findByRole("button", {
          name: /変更を取り込む|Apply changes/,
        }),
      );
      await confirmApply();
      expect(
        await screen.findByText(
          /適用状態を保存できませんでした|Could not save the applied state/,
        ),
      ).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("applies a sub-agent worktree diff on request", async () => {
    renderTools(
      agentTool({
        results: [
          {
            agent: "coder",
            diff: "diff --git a/a.txt b/a.txt\n",
            changed_files: ["a.txt"],
            mergeable: false,
          },
        ],
      }),
    );
    const details = document.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect((await screen.findAllByText(/a\.txt/)).length).toBeGreaterThan(0);
    expect(screen.getByText(/差分を表示|Show diff/)).toBeInTheDocument();
    expect(
      screen.getByText(/diff --git a\/a\.txt b\/a\.txt/),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: /変更を取り込む|Apply changes/ }),
    );
    await confirmApply();
    await waitFor(() =>
      expect(mocked.gitApplyPatch).toHaveBeenCalledWith(
        "/repo",
        "diff --git a/a.txt b/a.txt\n",
        { reverse: false },
      ),
    );
    expect(
      await screen.findByText(/取り込み済み|Imported|Applied/),
    ).toBeInTheDocument();

    fireEvent.click(
      await screen.findByRole("button", {
        name: /取り込みを取り消す|Undo import|Undo apply|Remove changes/i,
      }),
    );
    await waitFor(() =>
      expect(mocked.gitApplyPatch).toHaveBeenCalledWith(
        "/repo",
        "diff --git a/a.txt b/a.txt\n",
        { reverse: true },
      ),
    );
  });

  it("shows the error when the patch does not apply", async () => {
    mocked.gitApplyPatch.mockRejectedValue(new Error("patch failed"));
    renderTools(
      agentTool({
        results: [{ agent: "coder", diff: "diff", changed_files: [] }],
      }),
    );
    const details = document.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    fireEvent.click(
      await screen.findByRole("button", {
        name: /変更を取り込む|Apply changes/,
      }),
    );
    await confirmApply();
    expect(await screen.findByText("patch failed")).toBeInTheDocument();
  });

  it("disables every apply/undo button while one patch is being applied", async () => {
    let resolvePatch!: () => void;
    mocked.gitApplyPatch.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePatch = resolve;
        }),
    );
    renderTools(
      agentTool({
        results: [
          {
            agent: "coder",
            diff: "diff --git a/a.txt b/a.txt\n",
            changed_files: ["a.txt"],
          },
          {
            agent: "tester",
            diff: "diff --git a/b.txt b/b.txt\n",
            changed_files: ["b.txt"],
          },
        ],
      }),
    );
    const details = document.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    const buttons = await screen.findAllByRole("button", {
      name: /変更を取り込む|Apply changes/,
    });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]!);
    await confirmApply();
    await waitFor(() => expect(mocked.gitApplyPatch).toHaveBeenCalledTimes(1));
    for (const button of screen.getAllByRole("button")) {
      if (
        /変更を取り込む|Apply changes|適用中|Applying/.test(
          button.textContent ?? "",
        )
      ) {
        expect(button).toBeDisabled();
      }
    }
    fireEvent.click(buttons[1]!);
    expect(mocked.gitApplyPatch).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePatch();
      await Promise.resolve();
    });
    expect(
      await screen.findByText(/取り込み済み|Imported|Applied/),
    ).toBeInTheDocument();
    const stored = JSON.parse(
      localStorage.getItem("mix-agent-worktree-applied:/repo") ?? "[]",
    ) as string[];
    expect(stored).toEqual(["t1:0"]);
  });

  it("ignores non-agent tools and results without diffs", async () => {
    renderTools({
      id: "t2",
      name: "grep",
      arguments: {},
      status: "done",
      result: { results: [{ diff: "x" }] },
    });
    expect(screen.queryByText(/worktree/)).not.toBeInTheDocument();
  });
});
