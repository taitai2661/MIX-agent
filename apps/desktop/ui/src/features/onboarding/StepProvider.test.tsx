import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { setLanguage } from "@/lib/i18n";
import { StepProvider } from "./StepProvider";

const applySettings = vi.hoisted(() => vi.fn(async () => undefined));

// The wizard persists settings through this hook; the ChatGPT flow only needs
// the call and its ordering relative to the device-login API calls.
vi.mock("@/lib/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings")>()),
  useApplySettings: () => applySettings,
}));

vi.mock("@/lib/api", () => ({
  api: {
    listProviders: vi.fn(async () => []),
    listModels: vi.fn(async () => []),
    providerPresets: vi.fn(async () => []),
    scanLocalRuntimes: vi.fn(async () => ({
      runtimes: [],
      occupied_ports: [],
      hosts: ["127.0.0.1"],
      elapsed_ms: 1,
      any_online: false,
    })),
    chatgptEnsure: vi.fn(async () => ({
      id: "pv-chat",
      kind: "openai",
      label: "ChatGPT",
      base_url: null,
      enabled: true,
      has_api_key: true,
      preset: "chatgpt",
    })),
    chatgptDeviceStart: vi.fn(async () => ({
      login_id: "login-1",
      verification_url: "https://chatgpt.com/device",
      user_code: "ABCD-EFGH",
      expires_in: 600,
      interval: 0,
    })),
    chatgptDevicePoll: vi.fn(async () => ({
      status: "pending",
      error: null,
      account: null,
    })),
    chatgptDeviceCancel: vi.fn(async () => undefined),
    connectProvider: vi.fn(async () => 1),
  },
}));

const mockedApi = vi.mocked(api);

function renderStep(onDone = vi.fn()) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <StepProvider onDone={onDone} />
    </QueryClientProvider>,
  );
  return onDone;
}

async function startLogin() {
  fireEvent.click(screen.getByTestId("onboarding-provider-tab-cloud"));
  fireEvent.click(
    await screen.findByRole("button", { name: "ChatGPT でログイン" }),
  );
  await screen.findByText("ABCD-EFGH");
}

beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("StepProvider ChatGPT device login", () => {
  it("enables the integration and starts a device login with its provider", async () => {
    renderStep();
    await startLogin();

    expect(applySettings).toHaveBeenCalledWith({ chatgpt_enabled: true });
    expect(mockedApi.chatgptEnsure).toHaveBeenCalledOnce();
    expect(mockedApi.chatgptDeviceStart).toHaveBeenCalledWith("pv-chat");
    expect(
      screen.getByRole("link", { name: "認証ページを開く" }),
    ).toHaveAttribute("href", "https://chatgpt.com/device");
  });

  it("connects the provider and advances when polling reports completion", async () => {
    vi.useFakeTimers();
    const onDone = renderStep();
    mockedApi.chatgptDevicePoll.mockResolvedValue({
      status: "complete",
      error: null,
      account: { email: "user@example.com" },
    });

    fireEvent.click(screen.getByTestId("onboarding-provider-tab-cloud"));
    fireEvent.click(screen.getByRole("button", { name: "ChatGPT でログイン" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("ABCD-EFGH")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(mockedApi.chatgptDevicePoll).toHaveBeenCalledWith("login-1");
    expect(mockedApi.connectProvider).toHaveBeenCalledWith("pv-chat");
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("cancels the pending login and returns to the start button", async () => {
    renderStep();
    await startLogin();
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));

    expect(mockedApi.chatgptDeviceCancel).toHaveBeenCalledWith("login-1");
    expect(
      await screen.findByRole("button", { name: "ChatGPT でログイン" }),
    ).toBeInTheDocument();
  });
});
