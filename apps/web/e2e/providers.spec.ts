import { expect, test } from "@playwright/test";

/** Set by `E2E_REAL_API=1`: the stack at E2E_BASE_URL supplies the API. */
const useRealApi = process.env.E2E_REAL_API === "1";

/**
 * Provider onboarding flow against a mocked API: open Settings → Providers,
 * add a custom provider, save it, and see the refreshed list. This is the
 * path a fresh Docker install takes before any chat can work, and it pins
 * the POST /providers payload shape the backend validates.
 */
test("add a custom provider from settings and see it saved", async ({
  page,
}) => {
  test.skip(
    useRealApi,
    "this flow asserts the captured POST body from mocked routes",
  );

  await page.addInitScript(() => {
    localStorage.setItem("mix-agent-tour-done", "1");
  });

  const savedProviders: unknown[] = [];
  let postedBody: Record<string, unknown> | null = null;

  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api\/v1/, "");

    if (path === "/setup")
      return route.fulfill({ json: { needs_admin: false } });
    if (path === "/auth/me")
      return route.fulfill({ json: { username: "tester", csrf: "csrf" } });
    if (path === "/settings")
      return route.fulfill({
        json: {
          data: {
            ui_language: "ja",
            setup_complete: true,
            default_model_id: null,
          },
        },
      });
    if (path === "/provider-presets")
      return route.fulfill({
        json: [
          {
            id: "custom",
            name: "カスタム",
            category: "カスタム",
            kind: "compatible",
            default_url: "",
            api_key_required: false,
            allow_private_default: false,
            extra_config_schema: [],
          },
        ],
      });
    if (path === "/providers" && request.method() === "POST") {
      postedBody = request.postDataJSON() as Record<string, unknown>;
      savedProviders.push({
        id: "p-e2e",
        data: postedBody,
        created_at: "2026-01-01T00:00:00Z",
      });
      return route.fulfill({ json: savedProviders[0] });
    }
    if (path === "/providers" && request.method() === "GET")
      return route.fulfill({ json: savedProviders });
    if (
      request.method() === "GET" &&
      (path === "/conversation-folders" ||
        path === "/conversations" ||
        path === "/models" ||
        path.startsWith("/tools") ||
        path.startsWith("/agents") ||
        path.startsWith("/projects") ||
        path.startsWith("/permission-rules") ||
        path.startsWith("/schedules"))
    ) {
      return route.fulfill({ json: [] });
    }
    // Unmocked calls are contract changes; fail loudly instead of returning [].
    throw new Error(
      `Unmocked API request: ${request.method()} ${request.url()}`,
    );
  });

  await page.goto("/settings/providers");

  await page.getByRole("button", { name: "Providerを追加" }).click();
  await page.getByRole("button", { name: "カスタム", exact: true }).click();
  await page.getByLabel("表示名").fill("E2E Provider");
  await page.getByLabel("Base URL").fill("https://api.example.com/v1");
  await page.getByRole("button", { name: "保存", exact: true }).click();

  await expect(page.getByText("E2E Provider").first()).toBeVisible();
  expect(postedBody).toMatchObject({
    name: "E2E Provider",
    kind: "compatible",
    base_url: "https://api.example.com/v1",
  });
});
