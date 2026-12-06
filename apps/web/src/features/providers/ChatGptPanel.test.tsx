import { beforeAll, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setLanguage } from "@/app/i18n";
import type { Quota } from "./ChatGptPanel";
import {
  ChatGptLoginCard,
  ChatGptQuotaCard,
  ChatGptWarning,
} from "./ChatGptPanel";

beforeAll(() => setLanguage("ja"));

const quota: Quota = {
  plan_type: "plus",
  captured_at: new Date().toISOString(),
  windows: [
    {
      id: "5h",
      used_percent: 25,
      window_minutes: 300,
      window_seconds: 300,
      resets_at: Math.floor(Date.now() / 1000) + 3600,
    },
    {
      id: "week",
      used_percent: 60,
      window_minutes: 10080,
      window_seconds: 604800,
      resets_at: 0,
    },
  ],
  credits: { has_credits: true, unlimited: false, balance: "12" },
  limit_reached: false,
};

describe("ChatGptPanel", () => {
  it("renders the unofficial-integration warning", () => {
    const html = renderToStaticMarkup(<ChatGptWarning />);
    expect(html).toContain("非公式・自己責任の機能です");
    expect(html).toContain("Codex CLI");
  });

  it("renders the device-code login message", () => {
    const html = renderToStaticMarkup(
      <ChatGptLoginCard
        login={{
          providerId: "chatgpt-1",
          login_id: "login-1",
          verification_url: "https://example.com/verify",
          user_code: "ABCD-1234",
          interval: 2,
          status: "pending",
        }}
        onComplete={() => {}}
        onFailed={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(html).toContain("ChatGPT にログイン");
    expect(html).toContain("ABCD-1234");
    expect(html).toContain("認証の完了を待っています…");
    expect(html).toContain("https://example.com/verify");
  });

  it("offers login when the account is not connected", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ChatGptQuotaCard
          row={{ id: "chatgpt-2", data: { status: "disconnected" } }}
          loginEnabled
          onLogin={() => {}}
          onLogout={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain("ChatGPT 使用枠");
    expect(html).toContain("未ログイン");
    expect(html).toContain("ChatGPT でログイン");
    expect(html).toContain("ログインすると");
  });

  it("shows an expired login and a stale, exhausted quota", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(["/providers", "chatgpt-3", "quota"], {
      ...quota,
      captured_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      limit_reached: true,
      credits: null,
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ChatGptQuotaCard
          row={{
            id: "chatgpt-3",
            data: { status: "ready", auth: { plan_type: "plus" } },
          }}
          loginEnabled={false}
          onLogin={() => {}}
          onLogout={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain("15 分以上前の情報です。");
    expect(html).toContain("使用枠に達しています。");
    expect(html).toContain("ログアウト");
  });

  it("explains why login is unavailable when the integration is disabled", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ChatGptQuotaCard
          row={{ id: "chatgpt-4", data: { status: "disconnected" } }}
          loginEnabled={false}
          onLogin={() => {}}
          onLogout={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain("非公式連携が無効です");
  });

  it("renders the quota windows for a connected account", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(["/providers", "chatgpt-1", "quota"], quota);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ChatGptQuotaCard
          row={{
            id: "chatgpt-1",
            data: {
              status: "ready",
              auth: { email: "user@example.com", plan_type: "plus" },
            },
          }}
          loginEnabled
          onLogin={() => {}}
          onLogout={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain("ChatGPT 使用枠");
    expect(html).toContain("user@example.com");
    expect(html).toContain("5時間枠");
    expect(html).toContain("75% 残り");
    expect(html).toContain("クレジット残高:");
  });
});
