import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setLanguage } from "@/lib/i18n";
import { api } from "@/lib/api";
import type { PermissionRuleView, ToolView } from "@/lib/types";
import { ToolsPane } from "./ToolsPane";

vi.mock("@/lib/api", () => ({
  api: {
    listTools: vi.fn(),
    listPermissionRules: vi.fn(),
    setPermissionRule: vi.fn(async () => ({ ok: true })),
  },
}));

const mocked = vi.mocked(api, true);

const filesTool: ToolView = {
  id: "files",
  name: "Files",
  description: "Read and write workspace files",
  builtin: true,
  default_permission: "ask",
  mixed: true,
  parameters: {},
};

const scopedRule: PermissionRuleView = {
  id: "rule-1",
  tool_id: "files",
  scope: "pattern",
  decision: "allow",
  pattern: "src/**",
  workspace_id: null,
};

function renderPane() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <ToolsPane />
    </QueryClientProvider>,
  );
}

beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  vi.clearAllMocks();
  mocked.listTools.mockResolvedValue([filesTool]);
  mocked.listPermissionRules.mockResolvedValue([scopedRule]);
});

describe("ToolsPane", () => {
  it("lists tools and toggles a global decision through the API", async () => {
    const user = userEvent.setup();
    renderPane();

    // "files" also appears in the scoped-rule list below the table.
    expect((await screen.findAllByText("files")).length).toBeGreaterThan(0);
    expect(screen.getByText("ask / ask")).toBeInTheDocument();
    // The scoped rule section is rendered from the second query.
    expect(screen.getByText(/pattern: src\/\*\*/)).toBeInTheDocument();

    const select = screen.getByRole("combobox");
    expect(select).toHaveValue("ask");
    await user.selectOptions(select, "deny");

    await waitFor(() =>
      expect(mocked.setPermissionRule).toHaveBeenCalledWith({
        tool_id: "files",
        scope: "global",
        decision: "deny",
        pattern: null,
        workspace_id: null,
      }),
    );
  });
});
