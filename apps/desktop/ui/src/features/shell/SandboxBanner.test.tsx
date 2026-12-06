import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { SandboxBanner } from "./SandboxBanner";

vi.mock("@/lib/api", () => ({
  api: {
    getSandboxStatus: vi.fn(async () => ({
      available: true,
      reason: null,
      platform: "macos",
      network_supported: true,
      warning: null,
      escape_hatch: true,
    })),
  },
}));

const mockedApi = vi.mocked(api);
const STATUS = {
  available: true,
  reason: null,
  platform: "macos" as const,
  network_supported: true,
  warning: null,
  escape_hatch: true,
};

function renderBanner() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <SandboxBanner />
    </QueryClientProvider>,
  );
}

beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  mockedApi.getSandboxStatus.mockResolvedValue(STATUS);
});

describe("SandboxBanner", () => {
  it("stays quiet while the terminal sandbox is intact", async () => {
    mockedApi.getSandboxStatus.mockResolvedValue({
      ...STATUS,
      escape_hatch: false,
    });
    renderBanner();
    await waitFor(() =>
      expect(mockedApi.getSandboxStatus).toHaveBeenCalledOnce(),
    );
    expect(screen.queryByRole("status")).toBeNull();
  });

  // Dismissal is a module-level, per-window flag, so this case runs last and
  // covers display, the settings link and the session-scoped dismissal in one
  // test. A fresh module (new window) would show the banner again.
  it("warns about the escape hatch, links to settings and stays dismissed this window", async () => {
    const user = userEvent.setup();
    const openSettings = vi
      .spyOn(useUi.getState(), "openSettings")
      .mockImplementation(() => undefined);
    try {
      const { unmount } = renderBanner();
      const banner = await screen.findByRole("status");
      expect(banner).toHaveTextContent("ターミナルのサンドボックスが無効です");
      expect(banner).toHaveTextContent("MIXD_UNSANDBOXED_TERMINAL");

      await user.click(screen.getByRole("button", { name: "設定を開く" }));
      expect(openSettings).toHaveBeenCalledWith("general");

      await user.click(screen.getByRole("button", { name: "閉じる" }));
      expect(screen.queryByRole("status")).toBeNull();

      // Remounting with the same query data must not resurrect a banner the
      // user has already read.
      unmount();
      renderBanner();
      await waitFor(() =>
        expect(mockedApi.getSandboxStatus).toHaveBeenCalledTimes(2),
      );
      expect(screen.queryByRole("status")).toBeNull();
    } finally {
      openSettings.mockRestore();
    }
  });
});
