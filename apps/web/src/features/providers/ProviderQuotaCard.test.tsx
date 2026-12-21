import { beforeAll, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setLanguage } from "@/app/i18n";
import { quotaSupported, QuotaDetails, type Quota } from "./ChatGptPanel";
import { ProviderQuotaCard } from "./ProviderQuotaCard";

beforeAll(() => setLanguage("ja"));

function renderWithQuota(
  row: { id: string; data: Record<string, unknown> },
  quota?: Quota,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (quota) client.setQueryData(["/providers", row.id, "quota"], quota);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ProviderQuotaCard row={row} />
    </QueryClientProvider>,
  );
}

const opencodeQuota: Quota = {
  plan_type: "OpenCode Go",
  captured_at: new Date().toISOString(),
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
    {
      id: "monthly",
      used_percent: 75,
      window_minutes: 43200,
      window_seconds: 2592000,
      resets_at: 0,
    },
  ],
  credits: null,
  limit_reached: false,
};

const openrouterQuota: Quota = {
  plan_type: "OpenRouter",
  captured_at: new Date().toISOString(),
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
};

describe("ProviderQuotaCard", () => {
  it("supports the key-based quota presets only", () => {
    expect(quotaSupported("opencode-go")).toBe(true);
    expect(quotaSupported("opencode-zen")).toBe(true);
    expect(quotaSupported("openrouter")).toBe(true);
    expect(quotaSupported("openai")).toBe(false);
    expect(quotaSupported("chatgpt")).toBe(false);
    expect(quotaSupported(null)).toBe(false);
  });

  it("renders OpenCode Go windows with rolling/weekly/monthly labels", () => {
    const row = {
      id: "opencode-1",
      data: {
        name: "OpenCode Go",
        preset_id: "opencode-go",
        has_secret_id: true,
      },
    };
    const html = renderWithQuota(row, opencodeQuota);
    expect(html).toContain("OpenCode Go");
    expect(html).toContain("使用枠");
    expect(html).toContain("ローリング枠");
    expect(html).toContain("週次枠");
    expect(html).toContain("月次枠");
    expect(html).toContain("88% 残り");
    expect(html).toContain("25% 残り");
    expect(html).toContain("残量を更新");
  });

  it("renders OpenCode Zen and OpenRouter spend amounts with a cap bar", () => {
    const row = {
      id: "openrouter-1",
      data: {
        name: "OpenRouter main",
        preset_id: "openrouter",
        has_secret_id: true,
      },
    };
    const html = renderWithQuota(row, openrouterQuota);
    expect(html).toContain("OpenRouter");
    expect(html).toContain("日次枠");
    expect(html).toContain("$1.25");
    expect(html).toContain("この期間の使用額");
    expect(html).toContain("$5.00 / $25.00");
    expect(html).toContain("80% 残り");
    expect(html).toContain("クレジット残高:");
    expect(html).toContain("20.00");
  });

  it("asks for an API key instead of polling without one", () => {
    const html = renderWithQuota({
      id: "opencode-2",
      data: { name: "OpenCode Zen", preset_id: "opencode-zen" },
    });
    expect(html).toContain("APIキーが未設定です");
    expect(html).toContain("APIキーを設定すると使用量を表示します。");
    expect(html).not.toContain("残量を取得しています…");
  });
});

describe("QuotaDetails", () => {
  it("marks an exhausted quota", () => {
    const html = renderToStaticMarkup(
      <QuotaDetails quota={{ ...opencodeQuota, limit_reached: true }} />,
    );
    expect(html).toContain("使用枠に達しています。");
  });
});
