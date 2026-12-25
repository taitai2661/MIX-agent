import { beforeEach, expect, it } from "vitest";
import { setLanguage } from "@/app/i18n";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Usage } from "./Usage";

beforeEach(() => setLanguage("ja"));

function usageView(overrides: {
  unpriced?: number;
  subscription?: number;
  estimated?: number;
}) {
  return {
    retention_days: 30,
    total: {
      requests: 3,
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 150,
      cost_usd: 0,
      priced_requests: 0,
      unpriced_requests: overrides.unpriced ?? 0,
      estimated_requests: overrides.estimated ?? 0,
      subscription_requests: overrides.subscription ?? 0,
    },
    days: [],
    groups: [],
    providers: [],
  };
}

function renderUsage(data: unknown) {
  const client = new QueryClient();
  client.setQueryData(["/settings/usage", 30], data);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <Usage />
    </QueryClientProvider>,
  );
}

it("shows the subscription note even when no requests are unpriced or estimated", () => {
  const html = renderUsage(usageView({ subscription: 3 }));
  expect(html).toContain("サブスクリプション（従量課金なし）:");
  expect(html).toContain("3");
  expect(html).toContain("件");
});

it("renders the full usage breakdown, notes, sorting and provider labels", () => {
  const html = renderUsage({
    retention_days: 30,
    total: {
      requests: 12,
      input_tokens: 1_250_000,
      output_tokens: 42_000,
      cached_tokens: 300,
      total_tokens: 1_292_300,
      cost_usd: 0.005,
      priced_requests: 9,
      unpriced_requests: 1,
      estimated_requests: 2,
      subscription_requests: 2,
    },
    days: [
      {
        date: "2026-12-17",
        requests: 10,
        input_tokens: 1_000_000,
        output_tokens: 20_000,
        total_tokens: 1_020_000,
        cost_usd: 12.5,
      },
      {
        date: "2026-12-18",
        requests: 2,
        input_tokens: 250_000,
        output_tokens: 22_000,
        total_tokens: 272_300,
        cost_usd: null,
      },
    ],
    providers: [
      {
        provider_id: "p1",
        provider_name: "OpenCode Go",
        requests: 2,
        input_tokens: 12_000,
        output_tokens: 3_000,
        cached_tokens: 500,
        total_tokens: 15_000,
        cost_usd: null,
        unpriced: false,
        subscription: true,
      },
      {
        provider_id: "p2",
        provider_name: null,
        requests: 10,
        input_tokens: 1_238_000,
        output_tokens: 39_000,
        cached_tokens: 0,
        total_tokens: 1_277_300,
        cost_usd: 12.5,
        unpriced: true,
        subscription: false,
      },
    ],
    groups: [
      {
        key: "m1:p1:chat",
        model_id: "m1",
        provider_id: "p1",
        model_name: "Small model",
        mode: "chat",
        requests: 2,
        input_tokens: 1_000,
        output_tokens: 500,
        cached_tokens: 100,
        total_tokens: 1_500,
        cost_usd: 0.004,
        pricing_source: "manual",
        unpriced: false,
        subscription: true,
        provider_name: "OpenCode Go",
      },
      {
        key: "m2:p2:agent",
        model_id: "m2",
        provider_id: "p2",
        model_name: "Large model",
        mode: "agent",
        requests: 10,
        input_tokens: 12_000_000,
        output_tokens: 500,
        cached_tokens: 0,
        total_tokens: 12_000_500,
        cost_usd: 1.5,
        pricing_source: "models_dev",
        unpriced: true,
        subscription: false,
        provider_name: null,
      },
      {
        key: "m3:p2:thinking",
        model_id: "m3",
        provider_id: "p2",
        model_name: "Thinking model",
        mode: "thinking",
        requests: 4,
        input_tokens: 2_000,
        output_tokens: 2_000,
        cached_tokens: 0,
        total_tokens: 4_000,
        cost_usd: 1.5,
        pricing_source: "unknown",
        unpriced: false,
        subscription: false,
        provider_name: "Provider two",
      },
    ],
  });

  expect(html).toContain("価格未設定でコスト集計外のリクエスト:");
  expect(html).toContain("サブスクリプション（従量課金なし）:");
  expect(html).toContain("Providerがusageを返さず推定した件数:");
  expect(html).toContain("&lt;$0.01");
  expect(html).toContain("1.3M");
  expect(html).toContain("12M");
  expect(html).toContain("2026-12-17 · 1020000 tokens");
  expect(html).toContain("サブスク（従量課金なし）");
  expect(html).toContain("価格未設定");
  expect(html).toContain("Large model");
  expect(html).toContain("Agent");
  expect(html).toContain("models.dev");
  expect(html).toContain("$1.50");
  // Default sort is by total tokens descending: the 12M model precedes the 4K one.
  expect(html.indexOf("Large model")).toBeLessThan(
    html.indexOf("Thinking model"),
  );
});

it("shows the prompt-cache hit rate from the provider-reported split", () => {
  const html = renderUsage({
    retention_days: 30,
    total: {
      requests: 2,
      input_tokens: 1000,
      output_tokens: 100,
      cached_tokens: 800,
      cache_write_tokens: 0,
      uncached_input_tokens: 200,
      cache_hit_ratio: 0.8,
      total_tokens: 1100,
      cost_usd: 0.002,
      priced_requests: 2,
      unpriced_requests: 0,
      estimated_requests: 0,
      subscription_requests: 0,
    },
    days: [
      {
        date: "2026-12-23",
        requests: 2,
        input_tokens: 1000,
        output_tokens: 100,
        cached_tokens: 800,
        cache_write_tokens: 0,
        uncached_input_tokens: 200,
        cache_hit_ratio: 0.8,
        total_tokens: 1100,
        cost_usd: 0.002,
      },
    ],
    groups: [],
    providers: [
      {
        provider_id: "p1",
        provider_name: "Anthropic",
        requests: 2,
        input_tokens: 1000,
        output_tokens: 100,
        cached_tokens: 800,
        cache_write_tokens: 0,
        uncached_input_tokens: 200,
        cache_hit_ratio: 0.8,
        total_tokens: 1100,
        cost_usd: 0.002,
        unpriced: false,
        subscription: false,
      },
    ],
  });
  expect(html).toContain("キャッシュヒット率");
  expect(html).toContain("80.0%");
});
