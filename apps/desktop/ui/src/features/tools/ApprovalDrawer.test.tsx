import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setLanguage } from "@/lib/i18n";
import { api } from "@/lib/api";
import { useUi } from "@/lib/ui";
import type { PendingApprovalView } from "@/lib/types";
import { ApprovalDrawer } from "./ApprovalDrawer";

vi.mock("@/lib/api", () => ({
  api: {
    listPendingApprovals: vi.fn(),
    decideApproval: vi.fn(async () => ({ ok: true })),
    extendApproval: vi.fn(async () => ({ ok: true })),
  },
}));

const mocked = vi.mocked(api, true);

const approval: PendingApprovalView = {
  approval_id: "approval-1",
  run_id: "run-1234567890",
  tool_call_id: "tool-1",
  tool_name: "terminal",
  arguments: { command: "npm test" },
  created_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 60_000).toISOString(),
  risk: null,
  conversation_id: "conv-1",
  conversation_title: "テストを実行",
  conversation_mode: "agent",
};

function renderDrawer() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <ApprovalDrawer />
    </QueryClientProvider>,
  );
}

beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocked.listPendingApprovals.mockResolvedValue([approval]);
  useUi.setState({ approvalsOpen: true });
});

describe("ApprovalDrawer", () => {
  it("shows the pending approval and resolves it", async () => {
    const user = userEvent.setup();
    renderDrawer();

    expect(
      screen.getByRole("dialog", { name: "承認待ち" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("terminal")).toBeInTheDocument();
    // The drawer header carries the count badge from the shared query.
    expect(screen.getByText("1")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "今回のみ許可" }));

    await waitFor(() =>
      expect(mocked.decideApproval).toHaveBeenCalledWith({
        id: "approval-1",
        grant: true,
        remember: false,
      }),
    );
  });

  it("closes on the header close button and stays hidden when closed", async () => {
    const user = userEvent.setup();
    renderDrawer();

    await user.click(screen.getByRole("button", { name: "閉じる" }));

    expect(useUi.getState().approvalsOpen).toBe(false);
    expect(screen.queryByRole("dialog", { name: "承認待ち" })).toBeNull();
  });

  it("closes on a pointerdown outside the drawer", async () => {
    renderDrawer();
    await screen.findByText("terminal");

    fireEvent.pointerDown(document.body);

    expect(useUi.getState().approvalsOpen).toBe(false);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "承認待ち" })).toBeNull(),
    );
  });

  it("keeps the drawer open for clicks inside an overlay portal", async () => {
    renderDrawer();
    await screen.findByText("terminal");

    // Radix menus/dialogs move their content to <body>. Such a click is still
    // an action on the drawer and must not unmount it before onSelect runs.
    const portal = document.createElement("div");
    portal.setAttribute("data-occludes-native-browser", "");
    document.body.appendChild(portal);
    try {
      fireEvent.pointerDown(portal);
      expect(useUi.getState().approvalsOpen).toBe(true);
      expect(
        screen.getByRole("dialog", { name: "承認待ち" }),
      ).toBeInTheDocument();
    } finally {
      portal.remove();
    }
  });

  it("does not render a count badge without pending approvals", async () => {
    mocked.listPendingApprovals.mockResolvedValue([]);
    renderDrawer();

    expect(
      screen.getByRole("dialog", { name: "承認待ち" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("0")).toBeNull();
  });

  it("renders nothing when the drawer is closed", () => {
    useUi.setState({ approvalsOpen: false });
    renderDrawer();

    expect(screen.queryByRole("dialog", { name: "承認待ち" })).toBeNull();
  });
});
