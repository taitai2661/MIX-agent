import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { TerminalPane } from "./TerminalPane";

const hoisted = vi.hoisted(() => ({
  writes: [] as unknown[],
  dataCb: null as ((data: string) => void) | null,
  resizeCb: null as ((size: { cols: number; rows: number }) => void) | null,
  cleared: 0,
  disposed: 0,
  root: "/tmp/workspace" as string | null,
  fitSize: null as { cols: number; rows: number } | null,
  terminal: null as { cols: number; rows: number } | null,
}));

vi.mock("@/lib/queries", () => ({
  useActiveRoot: () => hoisted.root,
}));

vi.mock("@xterm/xterm", () => {
  class FakeTerminal {
    cols = 80;
    rows = 24;
    constructor() {
      hoisted.terminal = this;
    }
    loadAddon() {}
    open() {}
    focus() {}
    clear() {
      hoisted.cleared += 1;
    }
    onData(cb: (data: string) => void) {
      hoisted.dataCb = cb;
      return { dispose() {} };
    }
    onResize(cb: (size: { cols: number; rows: number }) => void) {
      hoisted.resizeCb = cb;
      return { dispose() {} };
    }
    write(data: unknown) {
      hoisted.writes.push(data);
    }
    dispose() {
      hoisted.disposed += 1;
    }
  }
  return { Terminal: FakeTerminal };
});

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {
      const size = hoisted.fitSize;
      if (!size) return;
      if (hoisted.terminal) {
        hoisted.terminal.cols = size.cols;
        hoisted.terminal.rows = size.rows;
      }
      hoisted.resizeCb?.(size);
    }
  },
}));

vi.mock("@/lib/api", () => ({
  api: {
    ptyOpen: vi.fn(),
    ptyRead: vi.fn(),
    ptyWrite: vi.fn(),
    ptyResize: vi.fn(),
    ptyClose: vi.fn(),
  },
}));

const mocked = vi.mocked(api, true);

function b64(text: string): string {
  return btoa(text);
}

describe("TerminalPane", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.writes = [];
    hoisted.dataCb = null;
    hoisted.resizeCb = null;
    hoisted.cleared = 0;
    hoisted.disposed = 0;
    hoisted.root = "/tmp/workspace";
    hoisted.fitSize = null;
    hoisted.terminal = null;
    mocked.ptyOpen.mockResolvedValue(undefined);
    mocked.ptyWrite.mockResolvedValue(undefined);
    mocked.ptyResize.mockResolvedValue(undefined);
    mocked.ptyClose.mockResolvedValue(undefined);
  });

  it("opens a PTY for the tab session and writes streamed bytes to xterm", async () => {
    mocked.ptyRead
      .mockResolvedValueOnce({
        data: b64("hello\r\n"),
        next_offset: 7,
        alive: true,
      })
      .mockResolvedValue({ data: "", next_offset: 7, alive: true });

    render(<TerminalPane sessionId="tab-terminal-1" />);

    await waitFor(() =>
      expect(mocked.ptyOpen).toHaveBeenCalledWith({
        root: "/tmp/workspace",
        sessionId: "tab-terminal-1",
        cols: 80,
        rows: 24,
      }),
    );
    await waitFor(() => expect(hoisted.writes.length).toBeGreaterThan(0));
    const first = hoisted.writes[0] as Uint8Array;
    expect(new TextDecoder().decode(first)).toBe("hello\r\n");
    // The first read omits the offset so a wrapped ring starts at its oldest
    // retained byte instead of reporting dropped bytes against zero.
    expect(mocked.ptyRead.mock.calls[0]).toEqual(["tab-terminal-1"]);
    await waitFor(() =>
      expect(mocked.ptyRead).toHaveBeenCalledWith("tab-terminal-1", 7),
    );
    await waitFor(() =>
      expect(mocked.ptyResize).toHaveBeenCalledWith("tab-terminal-1", 80, 24),
    );
    expect(mocked.ptyOpen.mock.invocationCallOrder[0]).toBeLessThan(
      mocked.ptyResize.mock.invocationCallOrder[0],
    );

    act(() => hoisted.dataCb?.("ls\r"));
    await waitFor(() =>
      expect(mocked.ptyWrite).toHaveBeenCalledWith("tab-terminal-1", "ls\r"),
    );
  });

  it("applies the fitted dimensions after reattaching to an existing session", async () => {
    hoisted.fitSize = { cols: 120, rows: 40 };
    mocked.ptyRead.mockResolvedValue({ data: "", next_offset: 0, alive: true });
    render(<TerminalPane sessionId="tab-terminal-reattach" />);

    await waitFor(() =>
      expect(mocked.ptyOpen).toHaveBeenCalledWith({
        root: "/tmp/workspace",
        sessionId: "tab-terminal-reattach",
        cols: 120,
        rows: 40,
      }),
    );
    await waitFor(() =>
      expect(mocked.ptyResize).toHaveBeenCalledWith(
        "tab-terminal-reattach",
        120,
        40,
      ),
    );
    expect(mocked.ptyOpen.mock.invocationCallOrder[0]).toBeLessThan(
      mocked.ptyResize.mock.invocationCallOrder[0],
    );
  });

  it("retries transient read failures with a warning while keeping the session", async () => {
    mocked.ptyRead
      .mockRejectedValueOnce(new Error("temporary ipc error"))
      .mockResolvedValue({ data: "", next_offset: 3, alive: true });
    render(<TerminalPane sessionId="tab-terminal-retry" />);

    expect(await screen.findByText("temporary ipc error")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("temporary ipc error");
    await waitFor(
      () => expect(mocked.ptyRead.mock.calls.length).toBeGreaterThanOrEqual(2),
      { timeout: 2500 },
    );
    expect(mocked.ptyOpen).toHaveBeenCalledTimes(1);
    expect(mocked.ptyClose).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.queryByRole("status")).not.toBeInTheDocument(),
    );
  });

  it("warns on a transient write failure without entering the permanent error state", async () => {
    mocked.ptyRead.mockImplementation(() => new Promise(() => {}));
    mocked.ptyWrite.mockRejectedValueOnce(new Error("write failed"));
    render(<TerminalPane sessionId="tab-terminal-write" />);

    await waitFor(() => expect(hoisted.dataCb).not.toBeNull());
    act(() => hoisted.dataCb?.("x"));
    expect(await screen.findByText("write failed")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("write failed");
    expect(mocked.ptyClose).not.toHaveBeenCalled();
  });

  it("sends Ctrl-C and reconnect closes the old session", async () => {
    mocked.ptyRead.mockResolvedValue({ data: "", next_offset: 0, alive: true });
    render(<TerminalPane sessionId="tab-terminal-2" />);
    await waitFor(() => expect(mocked.ptyOpen).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: /Ctrl-C/ }));
    await waitFor(() =>
      expect(mocked.ptyWrite).toHaveBeenCalledWith("tab-terminal-2", "\x03"),
    );

    fireEvent.click(screen.getByRole("button", { name: /再接続|Reconnect/ }));
    await waitFor(() =>
      expect(mocked.ptyClose).toHaveBeenCalledWith("tab-terminal-2"),
    );
  });

  it("keeps the session alive on unmount so returning can reattach", async () => {
    mocked.ptyRead.mockResolvedValue({ data: "", next_offset: 0, alive: true });
    const { unmount } = render(
      <TerminalPane sessionId="tab-terminal-detach" />,
    );
    await waitFor(() => expect(mocked.ptyRead).toHaveBeenCalled());
    unmount();
    expect(hoisted.disposed).toBe(1);
    // Switching to another panel unmounts this component; the shell belongs
    // to the tab and must keep running until the tab itself is closed.
    expect(mocked.ptyClose).not.toHaveBeenCalled();
  });

  it("shows the project hint without a workspace", () => {
    hoisted.root = null;
    render(<TerminalPane />);
    expect(
      screen.getByText(
        /ターミナルを使うにはプロジェクトを開いてください|Open a project/i,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("pty-terminal")).toBeNull();
    expect(mocked.ptyOpen).not.toHaveBeenCalled();
  });
});
