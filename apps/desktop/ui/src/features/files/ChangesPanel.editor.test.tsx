import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "@/lib/i18n";
import { api } from "@/lib/api";
import { loadFileDraft } from "@/lib/fileDrafts";
import { FilePreviewPanel } from "./ChangesPanel";

beforeAll(() => setLanguage("ja"));

const uiState = {
  filePreviewPath: "src/a.ts",
  filePreviewLine: null as number | null,
  closeRightPanel: vi.fn(),
  setView: vi.fn(),
};

vi.mock("@/lib/queries", () => ({
  useActiveRoot: () => "/repo",
}));

vi.mock("@/lib/ui", () => ({
  useUi: (selector: (s: typeof uiState) => unknown) => selector(uiState),
}));

vi.mock("@/lib/api", () => ({
  api: {
    readWorkspaceFile: vi.fn(),
    writeWorkspaceFile: vi.fn(),
  },
}));

vi.mock("./CodeEditor", () => ({
  CodeEditor: ({
    value,
    onChange,
    onSave,
    onBlur,
  }: {
    value: string;
    onChange: (value: string) => void;
    onSave: () => void;
    onBlur?: () => void;
  }) => (
    <textarea
      data-testid="editor"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onBlur={onBlur}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "s") {
          event.preventDefault();
          onSave();
        }
      }}
    />
  ),
}));

const mocked = vi.mocked(api, true);

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const result = render(
    <QueryClientProvider client={client}>
      <FilePreviewPanel />
    </QueryClientProvider>,
  );
  return { ...result, client };
}

describe("FilePreviewPanel editor safety", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    uiState.filePreviewPath = "src/a.ts";
    uiState.filePreviewLine = null;
  });

  it("sends the loaded mtime with the save and clears the dirty state", async () => {
    mocked.readWorkspaceFile.mockResolvedValue({
      path: "src/a.ts",
      content: "hello",
      truncated: false,
      is_binary: false,
      mtime_ms: 100,
    });
    mocked.writeWorkspaceFile.mockResolvedValue(200);
    renderPanel();
    const editor = (await screen.findByTestId("editor")) as HTMLTextAreaElement;
    expect(editor.value).toBe("hello");
    fireEvent.change(editor, { target: { value: "changed" } });
    fireEvent.click(screen.getByRole("button", { name: /^保存$/ }));
    await waitFor(() =>
      expect(mocked.writeWorkspaceFile).toHaveBeenCalledWith(
        "/repo",
        "src/a.ts",
        "changed",
        100,
      ),
    );
    await waitFor(() =>
      expect(screen.getByText("src/a.ts")).toBeInTheDocument(),
    );
  });

  it("shows the conflict error when the file changed outside the editor", async () => {
    mocked.readWorkspaceFile.mockResolvedValue({
      path: "src/conflict.ts",
      content: "before",
      truncated: false,
      is_binary: false,
      mtime_ms: 100,
    });
    uiState.filePreviewPath = "src/conflict.ts";
    mocked.writeWorkspaceFile.mockRejectedValue(
      new Error(
        "ファイルがエディタの外で変更されました。再読み込みしてから保存してください。",
      ),
    );
    renderPanel();
    const editor = (await screen.findByTestId("editor")) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "after" } });
    fireEvent.keyDown(editor, { key: "s", metaKey: true });
    expect(
      await screen.findByText(/エディタの外で変更されました/),
    ).toBeInTheDocument();
  });

  it("keeps newer edits when the save response lands", async () => {
    mocked.readWorkspaceFile.mockResolvedValue({
      path: "src/race.ts",
      content: "base",
      truncated: false,
      is_binary: false,
      mtime_ms: 100,
    });
    let resolveWrite!: (mtime: number) => void;
    mocked.writeWorkspaceFile.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    uiState.filePreviewPath = "src/race.ts";
    const { client } = renderPanel();
    const editor = (await screen.findByTestId("editor")) as HTMLTextAreaElement;
    expect(editor.value).toBe("base");

    fireEvent.change(editor, { target: { value: "first" } });
    fireEvent.click(screen.getByRole("button", { name: /^保存$/ }));
    await waitFor(() =>
      expect(mocked.writeWorkspaceFile).toHaveBeenCalledWith(
        "/repo",
        "src/race.ts",
        "first",
        100,
      ),
    );

    // Keep typing while the save is in flight.
    fireEvent.change(editor, { target: { value: "second" } });
    await act(async () => {
      resolveWrite(200);
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(
        client.getQueryData(["workspace_file", "/repo", "src/race.ts"]),
      ).toMatchObject({ content: "first", mtime_ms: 200 }),
    );
    // The save onSuccess cache update must not overwrite the newer draft.
    expect((screen.getByTestId("editor") as HTMLTextAreaElement).value).toBe(
      "second",
    );
    expect(screen.getByText(/（未保存）/)).toBeInTheDocument();

    fireEvent.blur(editor);
    expect(loadFileDraft("/repo", "src/race.ts")).toBe("second");
  });

  it("debounces draft persistence and flushes it on blur", async () => {
    mocked.readWorkspaceFile.mockResolvedValue({
      path: "src/debounce.ts",
      content: "base",
      truncated: false,
      is_binary: false,
      mtime_ms: 100,
    });
    uiState.filePreviewPath = "src/debounce.ts";
    renderPanel();
    const editor = (await screen.findByTestId("editor")) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "pending edit" } });
    expect(loadFileDraft("/repo", "src/debounce.ts")).toBeNull();
    fireEvent.blur(editor);
    expect(loadFileDraft("/repo", "src/debounce.ts")).toBe("pending edit");
  });

  it("surfaces a draft persistence failure in the UI", async () => {
    mocked.readWorkspaceFile.mockResolvedValue({
      path: "src/storage.ts",
      content: "base",
      truncated: false,
      is_binary: false,
      mtime_ms: 100,
    });
    uiState.filePreviewPath = "src/storage.ts";
    // Replace the global store itself rather than spying on one instance:
    // jsdom may hand out a fresh Storage wrapper per access (observed on
    // Node 22 CI), which makes `spyOn(localStorage, "setItem")` miss the
    // object `storage.ts` resolves at call time.
    const realStorage = localStorage;
    const throwingStorage: Storage = {
      get length() {
        return realStorage.length;
      },
      clear: () => realStorage.clear(),
      getItem: (key) => realStorage.getItem(key),
      key: (index) => realStorage.key(index),
      removeItem: (key) => realStorage.removeItem(key),
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    Object.defineProperty(globalThis, "localStorage", {
      value: throwingStorage,
      writable: true,
      configurable: true,
    });
    try {
      renderPanel();
      const editor = (await screen.findByTestId(
        "editor",
      )) as HTMLTextAreaElement;
      fireEvent.change(editor, { target: { value: "cannot persist" } });
      fireEvent.blur(editor);
      expect(
        await screen.findByText(/下書きを保存できませんでした/),
      ).toBeInTheDocument();
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: realStorage,
        writable: true,
        configurable: true,
      });
    }
  });

  it("asks before closing with unsaved changes and keeps the draft on cancel", async () => {
    mocked.readWorkspaceFile.mockResolvedValue({
      path: "src/draft.ts",
      content: "base",
      truncated: false,
      is_binary: false,
      mtime_ms: 100,
    });
    uiState.filePreviewPath = "src/draft.ts";
    const { unmount } = renderPanel();
    const editor = (await screen.findByTestId("editor")) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "unsaved" } });

    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
    expect(
      await screen.findByText("未保存の変更があります"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(uiState.closeRightPanel).not.toHaveBeenCalled();

    // Remounting the same file restores the in-memory draft.
    unmount();
    renderPanel();
    const reopened = (await screen.findByTestId(
      "editor",
    )) as HTMLTextAreaElement;
    expect(reopened.value).toBe("unsaved");

    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "破棄して閉じる" }),
    );
    await waitFor(() => expect(uiState.closeRightPanel).toHaveBeenCalled());
  });
});
