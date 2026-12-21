import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { setLanguage } from "@/lib/i18n";
import { api } from "@/lib/api";
import { useUi } from "@/lib/ui";
import { BrowserPanel } from "./BrowserPanel";
import { BrowserProvider } from "./BrowserProvider";
import { displayAddress, normalizeAddress } from "./BrowserToolbar";

vi.mock("@/lib/api", () => ({
  api: {
    browserInvoke: vi.fn(async () => ({
      ok: true,
      payload: {
        active: { id: "t1", url: "https://example.com/", title: "Example" },
        pages: [
          {
            id: "t1",
            url: "https://example.com/",
            title: "Example",
            active: true,
          },
        ],
        can_go_back: false,
        can_go_forward: false,
      },
      artifact_id: null,
      error: null,
    })),
    browserSurfaceBounds: vi.fn(async () => undefined),
    browserStateEvent: vi.fn(async () => () => undefined),
    browserStop: vi.fn(async () => undefined),
    browserClearData: vi.fn(async () => undefined),
    openExternal: vi.fn(async () => undefined),
  },
}));

const mockedApi = vi.mocked(api);
const WORKSPACE = "11111111-1111-4111-8111-111111111111";

beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 10,
    y: 10,
    width: 600,
    height: 400,
    top: 10,
    left: 10,
    right: 610,
    bottom: 410,
    toJSON: () => ({}),
  } as DOMRect);
  useUi.setState({
    workspaceId: WORKSPACE,
    conversationId: null,
    rightPanel: "browser",
    sidePanelMode: "split",
    browserOpenedBy: "agent",
    browserAutoOpen: true,
  });
});

describe("BrowserPanel", () => {
  it("shows the native surface and the active tab", async () => {
    render(
      <BrowserProvider>
        <BrowserPanel />
      </BrowserProvider>,
    );
    expect(await screen.findByDisplayValue("example.com")).toBeInTheDocument();
    // The title and the omnibox are fed by the same info refresh, but the
    // toolbar updates its address in a passive effect. Wait for that effect
    // instead of asserting immediately after the title appears: under a loaded
    // CI runner the DOM mutation can be observed before passive effects flush.
    const addressBar = screen.getByLabelText("アドレスバー");
    await waitFor(() => expect(addressBar).toHaveValue("example.com"));
    expect(
      screen.getByText("ネイティブブラウザを読み込んでいます…"),
    ).toBeInTheDocument();
    expect(mockedApi.browserInvoke).toHaveBeenCalledWith(
      expect.objectContaining({ action: "info" }),
    );
  });

  it("opens a new tab when the title bar start-page event is dispatched", async () => {
    render(
      <BrowserProvider>
        <BrowserPanel />
      </BrowserProvider>,
    );
    await screen.findByDisplayValue("example.com");
    vi.clearAllMocks();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("mix:browser-new-tab"));
    });
    await waitFor(() =>
      expect(mockedApi.browserInvoke).toHaveBeenCalledWith(
        expect.objectContaining({ action: "new_tab" }),
      ),
    );
  });

  it("shows the thread prompt without a workspace", async () => {
    useUi.setState({ workspaceId: null });
    render(
      <BrowserProvider>
        <BrowserPanel />
      </BrowserProvider>,
    );
    expect(
      await screen.findByText("スレッドを開始するとブラウザを使えます。"),
    ).toBeInTheDocument();
  });

  it("reports the surface rectangle to Rust", async () => {
    render(
      <BrowserProvider>
        <BrowserPanel />
      </BrowserProvider>,
    );
    await screen.findByDisplayValue("example.com");
    await waitFor(() =>
      expect(mockedApi.browserSurfaceBounds).toHaveBeenCalledWith(
        WORKSPACE,
        expect.objectContaining({ visible: true }),
      ),
    );
  });

  it("hides the native view while a modal dialog overlay is open", async () => {
    const { unmount } = render(
      <BrowserProvider>
        <BrowserPanel />
      </BrowserProvider>,
    );
    await screen.findByDisplayValue("example.com");
    await waitFor(() =>
      expect(mockedApi.browserSurfaceBounds).toHaveBeenCalledWith(
        WORKSPACE,
        expect.objectContaining({ visible: true }),
      ),
    );
    vi.clearAllMocks();
    // Model picker, palette and every other Dialog render their overlay
    // through components/ui/dialog with this marker.
    const overlay = document.createElement("div");
    overlay.setAttribute("data-occludes-native-browser", "true");
    document.body.appendChild(overlay);
    await waitFor(() =>
      expect(mockedApi.browserSurfaceBounds).toHaveBeenCalledWith(
        WORKSPACE,
        expect.objectContaining({ visible: false }),
      ),
    );
    overlay.remove();
    unmount();
  });

  it("hides the native view while an app dropdown menu is open", async () => {
    // The header's "表示パネル" menu is portaled outside the panel. Without
    // the shared occlusion marker its lower rows were painted behind the
    // native WebView and appeared cut off.
    function AppMenu() {
      return (
        <DropdownMenu>
          <DropdownMenuTrigger>メニュー</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>項目</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      );
    }
    const user = userEvent.setup();
    const { unmount } = render(
      <BrowserProvider>
        <>
          <BrowserPanel />
          <AppMenu />
        </>
      </BrowserProvider>,
    );
    try {
      await screen.findByDisplayValue("example.com");
      await waitFor(() =>
        expect(mockedApi.browserSurfaceBounds).toHaveBeenCalledWith(
          WORKSPACE,
          expect.objectContaining({ visible: true }),
        ),
      );
      vi.clearAllMocks();
      await user.click(screen.getByText("メニュー"));
      expect(
        await screen.findByRole("menuitem", { name: "項目" }),
      ).toBeInTheDocument();
      await waitFor(() =>
        expect(mockedApi.browserSurfaceBounds).toHaveBeenCalledWith(
          WORKSPACE,
          expect.objectContaining({ visible: false }),
        ),
      );
      vi.clearAllMocks();
      await user.keyboard("{Escape}");
      await waitFor(() =>
        expect(mockedApi.browserSurfaceBounds).toHaveBeenCalledWith(
          WORKSPACE,
          expect.objectContaining({ visible: true }),
        ),
      );
    } finally {
      unmount();
    }
  });

  it("hides the native view while the approval drawer is open", async () => {
    useUi.setState({ approvalsOpen: true });
    try {
      render(
        <BrowserProvider>
          <BrowserPanel />
        </BrowserProvider>,
      );
      await screen.findByDisplayValue("example.com");
      await waitFor(() =>
        expect(mockedApi.browserSurfaceBounds).toHaveBeenCalledWith(
          WORKSPACE,
          expect.objectContaining({ visible: false }),
        ),
      );
    } finally {
      useUi.setState({ approvalsOpen: false });
    }
  });

  it("detects the occlusion attribute toggle and restores visibility", async () => {
    const { unmount } = render(
      <BrowserProvider>
        <BrowserPanel />
      </BrowserProvider>,
    );
    try {
      await screen.findByDisplayValue("example.com");
      await waitFor(() =>
        expect(mockedApi.browserSurfaceBounds).toHaveBeenCalledWith(
          WORKSPACE,
          expect.objectContaining({ visible: true }),
        ),
      );
      vi.clearAllMocks();
      // An overlay element that gains the marker later (attribute toggle
      // without a childList change) must also hide the native view.
      const overlay = document.createElement("div");
      document.body.appendChild(overlay);
      overlay.setAttribute("data-occludes-native-browser", "true");
      await waitFor(() =>
        expect(mockedApi.browserSurfaceBounds).toHaveBeenCalledWith(
          WORKSPACE,
          expect.objectContaining({ visible: false }),
        ),
      );
      vi.clearAllMocks();
      overlay.remove();
      await waitFor(() =>
        expect(mockedApi.browserSurfaceBounds).toHaveBeenCalledWith(
          WORKSPACE,
          expect.objectContaining({ visible: true }),
        ),
      );
    } finally {
      unmount();
    }
  });
});

describe("address normalization", () => {
  it("keeps explicit schemes", () => {
    expect(normalizeAddress("https://example.com/a")).toBe(
      "https://example.com/a",
    );
    expect(normalizeAddress("about:blank")).toBe("about:blank");
  });

  it("uses http for loopback and https otherwise", () => {
    expect(normalizeAddress("localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeAddress("127.0.0.1:8080/x")).toBe(
      "http://127.0.0.1:8080/x",
    );
    expect(normalizeAddress("example.com/docs")).toBe(
      "https://example.com/docs",
    );
  });

  it("renders a compact display address", () => {
    expect(displayAddress("https://example.com/a?b=1")).toBe(
      "example.com/a?b=1",
    );
    expect(displayAddress("about:blank")).toBe("about:blank");
  });
});
