import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { BrowserPanel } from "@/features/browser/BrowserPanel";
import { BrowserProvider } from "@/features/browser/BrowserProvider";
import { Titlebar } from "./Titlebar";

// The titlebar's neighbours are not under test; stubbing them keeps the
// regression focused on the browser shortcut and avoids provider queries.
vi.mock("./ActiveRunsIndicator", () => ({ ActiveRunsIndicator: () => null }));
vi.mock("./ApprovalIndicator", () => ({ ApprovalIndicator: () => null }));
vi.mock("./StatusMenu", () => ({ StatusMenu: () => null }));
vi.mock("./SurfaceSwitcher", () => ({ SurfaceSwitcher: () => null }));
vi.mock("./WindowControls", () => ({ WindowControls: () => null }));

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
const BROWSER_BUTTON = "ブラウザを新しいタブで開く";

function titlebar(agentSurface: boolean) {
  return (
    <Titlebar
      autoCheck={false}
      threadTitle={undefined}
      agentSurface={agentSurface}
      activeProject={null}
      changedFiles={0}
    />
  );
}

beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useUi.setState({
    view: "chat",
    surface: "desktop-agent",
    rightPanel: "browser",
    sidePanelMode: "split",
    workspaceId: WORKSPACE,
    conversationId: null,
    browserOpenedBy: "user",
    browserAutoOpen: true,
    pendingNewTab: 0,
  });
});

afterEach(() => {
  cleanup();
  act(() => {
    useUi.setState({ rightPanel: "none", pendingNewTab: 0 });
  });
});

describe("Titlebar browser shortcut", () => {
  it("is not offered on the chat surface, where the browser would become usage", () => {
    useUi.setState({ surface: "chat", rightPanel: "usage" });
    render(titlebar(false));
    expect(screen.queryByRole("button", { name: BROWSER_BUTTON })).toBeNull();
  });

  it("opens the browser and queues a new tab on the agent surface", async () => {
    const user = userEvent.setup();
    render(titlebar(true));
    await user.click(screen.getByRole("button", { name: BROWSER_BUTTON }));
    expect(useUi.getState().rightPanel).toBe("browser");
    expect(useUi.getState().browserOpenedBy).toBe("user");
    expect(useUi.getState().pendingNewTab).toBe(1);
  });

  it("opens the new page when the panel had already unmounted after close", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <>
        {titlebar(true)}
        <BrowserProvider>
          <BrowserPanel />
        </BrowserProvider>
      </>,
    );
    // The address bar is focused (and therefore in edit mode) in this test, so
    // wait for the open-external affordance, which only appears with a page URL.
    await screen.findByLabelText("システムのブラウザで開く");

    // The close animation keeps the pane painted briefly, then lazy loading
    // unmounts it. A request made in that gap must survive until remount.
    act(() => useUi.getState().dismissBrowserPanel());
    rerender(<>{titlebar(true)}</>);
    vi.clearAllMocks();

    await user.click(screen.getByRole("button", { name: BROWSER_BUTTON }));
    expect(useUi.getState().rightPanel).toBe("browser");
    expect(useUi.getState().pendingNewTab).toBe(1);
    expect(mockedApi.browserInvoke).not.toHaveBeenCalled();

    rerender(
      <>
        {titlebar(true)}
        <BrowserProvider>
          <BrowserPanel />
        </BrowserProvider>
      </>,
    );
    await waitFor(() =>
      expect(mockedApi.browserInvoke).toHaveBeenCalledWith(
        expect.objectContaining({ action: "new_tab" }),
      ),
    );
    expect(useUi.getState().pendingNewTab).toBe(0);
  });
});
