import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setLanguage } from "@/lib/i18n";
import { api } from "@/lib/api";
import { UPDATE_QUERY_KEY } from "@/lib/updates";
import { useSettingsForm } from "@/lib/settings";
import type { UpdateInfo } from "@/lib/types";
import { UpdateSettings } from "./UpdateSettings";

vi.mock("@/lib/api", () => ({
  api: {
    appVersion: vi.fn(async () => "0.5.8"),
    downloadUpdate: vi.fn(async () => ({ version: "9.9.9" })),
    installUpdateNow: vi.fn(async () => undefined),
    checkForUpdate: vi.fn(async () => null),
  },
}));

vi.mock("@/lib/settings", () => ({
  useSettingsForm: vi.fn(),
}));

const mockedApi = vi.mocked(api, true);
const mockedSettings = vi.mocked(useSettingsForm);

const available: UpdateInfo = {
  version: "9.9.9",
  current_version: "0.5.8",
  date: "2026-11-30",
  notes: "新しい機能",
  installable: true,
};

function renderPane() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(UPDATE_QUERY_KEY, available);
  return render(
    <QueryClientProvider client={client}>
      <UpdateSettings />
    </QueryClientProvider>,
  );
}

beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  vi.clearAllMocks();
  mockedSettings.mockReturnValue({
    data: {
      auto_check_updates: true,
      auto_download_updates: true,
    },
    loaded: true,
    patch: vi.fn(),
  } as unknown as ReturnType<typeof useSettingsForm>);
});

describe("UpdateSettings", () => {
  it("opens the installed version in the release history", async () => {
    renderPane();
    await userEvent.setup().click(screen.getByText("変更履歴", { selector: "summary" }));
    await waitFor(() =>
      expect(screen.getByText("v0.5.8").closest("details")).toHaveAttribute(
        "open",
      ),
    );
  });

  it("renders the available update and starts the download", async () => {
    const user = userEvent.setup();
    renderPane();

    expect(
      await screen.findByText(/v9\.9\.9 が利用可能です/),
    ).toBeInTheDocument();
    expect(screen.getByText("現在のバージョン: 0.5.8")).toBeInTheDocument();
    expect(screen.getByText("新しい機能")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "ダウンロード" }));

    await waitFor(() => expect(mockedApi.downloadUpdate).toHaveBeenCalled());
  });

  it("checks manually and patches the auto-download setting", async () => {
    const user = userEvent.setup();
    renderPane();

    await user.click(screen.getByRole("button", { name: "更新を確認" }));
    await waitFor(() => expect(mockedApi.checkForUpdate).toHaveBeenCalled());

    await user.click(
      screen.getByRole("switch", { name: /更新を自動でダウンロード/ }),
    );
    expect(
      mockedSettings.mock.results.at(-1)?.value.patch,
    ).toHaveBeenCalledWith({
      auto_download_updates: false,
    });
  });
});
