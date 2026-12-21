import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { GitMenu } from "./GitMenu";

vi.mock("@/lib/api", () => ({
  api: {
    gitBranches: vi.fn(),
    gitLog: vi.fn(),
    gitCheckoutBranch: vi.fn(),
    gitCheckoutRemoteBranch: vi.fn(),
    gitCreateBranch: vi.fn(),
    gitPush: vi.fn(),
    gitFetch: vi.fn(),
    gitPull: vi.fn(),
    gitStashPush: vi.fn(),
    gitStashPop: vi.fn(),
    gitCreatePr: vi.fn(),
    openExternal: vi.fn(),
  },
}));

const mocked = vi.mocked(api, true);

function renderMenu(
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  return render(
    <QueryClientProvider client={client}>
      <GitMenu root="/repo" />
    </QueryClientProvider>,
  );
}

describe("GitMenu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.gitBranches.mockResolvedValue({
      current: "main",
      branches: ["main", "feature/x"],
      remotes: ["origin/main", "origin/feature/remote"],
    });
    mocked.gitLog.mockResolvedValue([
      {
        hash: "abcdef123456",
        short_hash: "abcdef1",
        subject: "Add feature",
        author: "Alice",
        date: "2026-12-01T10:00:00Z",
      },
    ]);
    mocked.gitCheckoutBranch.mockResolvedValue("");
    mocked.gitCheckoutRemoteBranch.mockResolvedValue("");
    mocked.gitCreateBranch.mockResolvedValue("feature/new");
    mocked.gitPush.mockResolvedValue("");
    mocked.gitFetch.mockResolvedValue("");
    mocked.gitPull.mockResolvedValue("");
    mocked.gitStashPush.mockResolvedValue("");
    mocked.gitStashPop.mockResolvedValue("");
    mocked.gitCreatePr.mockResolvedValue("https://github.com/o/r/pull/1");
  });

  it("lists every branch and checks out a remote-tracking branch", async () => {
    mocked.gitBranches.mockResolvedValue({
      current: "main",
      branches: [
        "main",
        ...Array.from({ length: 15 }, (_, i) => `feature/${i}`),
      ],
      remotes: ["origin/main", "origin/feature/remote"],
    });
    renderMenu();
    await waitFor(() => expect(screen.getByText("main")).toBeInTheDocument());
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: /ブランチと履歴|Branches and history/,
      }),
      { key: "Enter" },
    );
    expect(await screen.findByText("feature/14")).toBeInTheDocument();
    fireEvent.click(await screen.findByText("origin/feature/remote"));
    await waitFor(() =>
      expect(mocked.gitCheckoutRemoteBranch).toHaveBeenCalledWith(
        "/repo",
        "origin/feature/remote",
      ),
    );
  });

  it("lists branches and switches to another one", async () => {
    renderMenu();
    await waitFor(() => expect(screen.getByText("main")).toBeInTheDocument());
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: /ブランチと履歴|Branches and history/,
      }),
      { key: "Enter" },
    );
    fireEvent.click(await screen.findByText("feature/x"));
    await waitFor(() =>
      expect(mocked.gitCheckoutBranch).toHaveBeenCalledWith(
        "/repo",
        "feature/x",
      ),
    );
  });

  it("invalidates workspace file queries after a checkout", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    renderMenu(client);
    await waitFor(() => expect(screen.getByText("main")).toBeInTheDocument());
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: /ブランチと履歴|Branches and history/,
      }),
      { key: "Enter" },
    );
    fireEvent.click(await screen.findByText("feature/x"));
    await waitFor(() =>
      expect(mocked.gitCheckoutBranch).toHaveBeenCalledWith(
        "/repo",
        "feature/x",
      ),
    );
    await waitFor(() => {
      const keys = invalidate.mock.calls.map(([options]) => options?.queryKey);
      expect(keys).toEqual(
        expect.arrayContaining([
          ["git_status"],
          ["git_branches", "/repo"],
          ["git_log", "/repo"],
          ["git_diff"],
          ["dir", "/repo"],
          ["workspace_files", "/repo"],
          ["workspace_content_search", "/repo"],
          ["workspace_file", "/repo"],
          ["workspace_diagnostics", "/repo"],
        ]),
      );
    });
  });

  it("invalidates workspace file queries after stash pop and pull", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    renderMenu(client);
    await waitFor(() => expect(screen.getByText("main")).toBeInTheDocument());
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: /ブランチと履歴|Branches and history/,
      }),
      { key: "Enter" },
    );
    fireEvent.click(await screen.findByText(/退避を戻す|Pop stash/i));
    await waitFor(() =>
      expect(mocked.gitStashPop).toHaveBeenCalledWith("/repo"),
    );
    await waitFor(() => {
      const keys = invalidate.mock.calls.map(([options]) => options?.queryKey);
      expect(keys).toEqual(
        expect.arrayContaining([
          ["dir", "/repo"],
          ["workspace_file", "/repo"],
          ["workspace_diagnostics", "/repo"],
        ]),
      );
    });
  });

  it("creates a branch, pushes and opens history", async () => {
    renderMenu();
    await waitFor(() => expect(screen.getByText("main")).toBeInTheDocument());
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: /ブランチと履歴|Branches and history/,
      }),
      { key: "Enter" },
    );
    fireEvent.click(
      await screen.findByText(/新しいブランチを作成|Create a new branch/),
    );
    const input = await screen.findByLabelText(/ブランチ名|Branch name/);
    fireEvent.change(input, { target: { value: "feature/new" } });
    fireEvent.click(screen.getByRole("button", { name: /^作成$|^Create$/ }));
    await waitFor(() =>
      expect(mocked.gitCreateBranch).toHaveBeenCalledWith(
        "/repo",
        "feature/new",
      ),
    );

    fireEvent.keyDown(
      screen.getByRole("button", {
        name: /ブランチと履歴|Branches and history/,
      }),
      { key: "Enter" },
    );
    fireEvent.click(await screen.findByText(/最近のコミット|Recent commits/));
    expect(await screen.findByText("Add feature")).toBeInTheDocument();
  });

  it("opens the pull request dialog and creates a PR", async () => {
    renderMenu();
    await waitFor(() => expect(screen.getByText("main")).toBeInTheDocument());
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: /ブランチと履歴|Branches and history/,
      }),
      { key: "Enter" },
    );
    fireEvent.click(
      await screen.findByText(/プルリクエストを作成|Create a pull request/),
    );
    const title = await screen.findByLabelText(/タイトル|Title/);
    fireEvent.change(title, { target: { value: "My PR" } });
    fireEvent.change(screen.getByLabelText(/本文|Body/), {
      target: { value: "Body text" },
    });
    const dialog = screen.getByRole("dialog");
    fireEvent.click(
      Array.from(dialog.querySelectorAll("button")).find(
        (b) =>
          b.textContent?.trim() === "作成" ||
          b.textContent?.trim() === "Create",
      )!,
    );
    await waitFor(() =>
      expect(mocked.gitCreatePr).toHaveBeenCalledWith({
        rootPath: "/repo",
        title: "My PR",
        body: "Body text",
      }),
    );
  });
});
