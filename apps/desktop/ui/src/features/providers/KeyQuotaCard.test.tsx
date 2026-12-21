import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setLanguage } from "@/lib/i18n";
import { api } from "@/lib/api";
import type { ProviderView, QuotaSnapshot } from "@/lib/types";
import { isQuotaPreset, KeyQuotaCard } from "./KeyQuotaCard";

vi.mock("@/lib/api", () => ({
  api: {
    providerQuota: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api);

beforeAll(() => setLanguage("ja"));
afterEach(() => vi.clearAllMocks());

const provider: ProviderView = {
  id: "opencode-1",
  kind: "compatible",
  label: "OpenCode Go",
  base_url: "https://opencode.ai/zen/go/v1",
  enabled: true,
  has_api_key: true,
  preset: "opencode-go",
};

const snapshot: QuotaSnapshot = {
  plan_type: "OpenCode Go",
  captured_at: Math.floor(Date.now() / 1000),
  windows: [
    {
      id: "rolling",
      used_percent: 12,
      window_minutes: 300,
      window_seconds: 18000,
      resets_at: Math.floor(Date.now() / 1000) + 3600,
    },
    {
      id: "weekly",
      used_percent: 40,
      window_minutes: 10080,
      window_seconds: 604800,
      resets_at: 0,
    },
  ],
  credits: null,
  limit_reached: false,
};

function renderCard(p: ProviderView) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <KeyQuotaCard provider={p} />
    </QueryClientProvider>,
  );
}

describe("KeyQuotaCard", () => {
  it("supports the key-based quota presets only", () => {
    expect(isQuotaPreset("opencode-go")).toBe(true);
    expect(isQuotaPreset("opencode-zen")).toBe(true);
    expect(isQuotaPreset("openrouter")).toBe(true);
    expect(isQuotaPreset("openai")).toBe(false);
    expect(isQuotaPreset(null)).toBe(false);
  });

  it("renders OpenCode usage windows", async () => {
    mockedApi.providerQuota.mockResolvedValue(snapshot);
    renderCard(provider);
    expect(await screen.findByText("ローリング枠")).toBeTruthy();
    expect(screen.getByText("週次枠")).toBeTruthy();
    expect(screen.getAllByText("88% 残り").length).toBeGreaterThan(0);
    expect(mockedApi.providerQuota).toHaveBeenCalledWith("opencode-1");
  });

  it("renders OpenRouter spend amounts and credits", async () => {
    mockedApi.providerQuota.mockResolvedValue({
      plan_type: "OpenRouter",
      captured_at: Math.floor(Date.now() / 1000),
      windows: [
        {
          id: "daily",
          used_percent: 0,
          window_minutes: 1440,
          window_seconds: 86400,
          resets_at: 0,
          used_amount: 1.25,
          limit_amount: null,
          currency: "USD",
        },
        {
          id: "monthly",
          used_percent: 20,
          window_minutes: 43200,
          window_seconds: 2592000,
          resets_at: 0,
          used_amount: 5,
          limit_amount: 25,
          currency: "USD",
        },
      ],
      credits: { has_credits: true, unlimited: false, balance: "20.00" },
      limit_reached: false,
    });
    renderCard({
      ...provider,
      id: "openrouter-1",
      label: "OpenRouter",
      preset: "openrouter",
      base_url: "https://openrouter.ai/api/v1",
    });
    expect(await screen.findByText("日次枠")).toBeTruthy();
    expect(screen.getByText("$1.25")).toBeTruthy();
    expect(screen.getByText("$5.00 / $25.00")).toBeTruthy();
    expect(screen.getByText(/20\.00/)).toBeTruthy();
  });

  it("asks for an API key without polling", () => {
    renderCard({ ...provider, has_api_key: false });
    expect(screen.getByText("APIキーが未設定です")).toBeTruthy();
    expect(
      screen.getByText("APIキーを設定すると使用量を表示します。"),
    ).toBeTruthy();
    expect(mockedApi.providerQuota).not.toHaveBeenCalled();
  });

  it("announces quota errors as alerts", async () => {
    mockedApi.providerQuota.mockRejectedValue(new Error("quota failed"));
    renderCard(provider);
    expect(await screen.findByRole("alert")).toHaveTextContent("quota failed");
  });
});
