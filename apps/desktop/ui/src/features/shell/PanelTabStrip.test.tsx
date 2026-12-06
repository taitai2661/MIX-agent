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
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { PanelTabStrip } from "./PanelTabStrip";

beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  act(() => {
    useUi.setState({ surface: "desktop-agent", rightPanel: "none" });
  });
});

afterEach(() => {
  cleanup();
  act(() => {
    useUi.setState({
      surface: "desktop-agent",
      rightPanel: "none",
      sidePanelMode: "split",
      reduceMotion: false,
      rightPanelDocked: true,
      rightPanelWidth: 380,
      rightPanelRatio: null,
    });
  });
});

describe("PanelTabStrip", () => {
  it("shows every panel destination and selects one without a menu", () => {
    render(<PanelTabStrip />);
    const labels = screen
      .getAllByRole("tab")
      .map((tab) => tab.textContent?.trim());
    expect(labels).toEqual([
      "アクティビティ",
      "使用状況",
      "変更",
      "問題",
      "ブラウザ",
      "ターミナル",
    ]);

    fireEvent.click(screen.getByRole("tab", { name: "問題" }));
    expect(useUi.getState().rightPanel).toBe("problems");
  });

  it("shows the changed-file count as quiet mono text", () => {
    render(<PanelTabStrip changedFiles={19} />);
    expect(screen.getByRole("tab", { name: "変更 19" })).toBeInTheDocument();
  });

  it("keeps agent-only tabs out on the chat surface", () => {
    useUi.setState({ surface: "chat" });
    render(<PanelTabStrip />);

    expect(screen.getByRole("tab", { name: "使用状況" })).toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: "アクティビティ" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "変更" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "ブラウザ" })).toBeNull();
  });

  it("opens the browser through its tab", () => {
    useUi.setState({ surface: "desktop-agent", rightPanel: "none" });
    render(<PanelTabStrip />);

    fireEvent.click(screen.getByRole("tab", { name: "ブラウザ" }));
    expect(useUi.getState().rightPanel).toBe("browser");
  });

  it("marks the active destination as selected", () => {
    useUi.setState({ surface: "desktop-agent", rightPanel: "browser" });
    render(<PanelTabStrip />);

    expect(screen.getByRole("tab", { name: "ブラウザ" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("moves between tabs with the arrow keys", () => {
    useUi.setState({ surface: "chat", rightPanel: "usage" });
    render(<PanelTabStrip />);

    const usage = screen.getByRole("tab", { name: "使用状況" });
    usage.focus();
    // Usage is the last visible tab on the chat surface, so ArrowRight wraps
    // to Activity.
    fireEvent.keyDown(usage, { key: "ArrowRight" });

    expect(useUi.getState().rightPanel).toBe("activity");
    expect(document.activeElement).toBe(
      screen.getByRole("tab", { name: "アクティビティ" }),
    );

    fireEvent.keyDown(document.activeElement as Element, { key: "End" });
    expect(useUi.getState().rightPanel).toBe("usage");
  });

  it("keeps full view when switching tabs", () => {
    useUi.setState({
      surface: "desktop-agent",
      rightPanel: "usage",
      sidePanelMode: "full",
    });
    render(<PanelTabStrip />);

    fireEvent.click(screen.getByRole("tab", { name: "アクティビティ" }));

    expect(useUi.getState().rightPanel).toBe("activity");
    expect(useUi.getState().sidePanelMode).toBe("full");
  });

  it("collapses unselected labels when the strip is narrow", () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "clientWidth",
    );
    Object.defineProperty(Element.prototype, "clientWidth", {
      configurable: true,
      get: () => 320,
    });
    try {
      useUi.setState({ surface: "desktop-agent", rightPanel: "usage" });
      render(<PanelTabStrip />);

      expect(screen.getByRole("tab", { name: "使用状況" })).toHaveTextContent(
        "使用状況",
      );
      expect(screen.queryByText("アクティビティ")).toBeNull();
      expect(screen.queryByText("ブラウザ")).toBeNull();
    } finally {
      if (descriptor) {
        Object.defineProperty(Element.prototype, "clientWidth", descriptor);
      } else {
        delete (Element.prototype as { clientWidth?: number }).clientWidth;
      }
    }
  });

  it("fades agent-only tabs out when switching to the chat surface", () => {
    vi.useFakeTimers();
    try {
      useUi.setState({ surface: "desktop-agent", rightPanel: "usage" });
      render(<PanelTabStrip />);
      expect(screen.getAllByRole("tab")).toHaveLength(6);

      act(() => {
        useUi.setState({ surface: "chat" });
      });

      // Exiting tabs are aria-hidden while they fade, so the a11y tree only
      // exposes the two live ones. Query with `hidden` to inspect the DOM.
      expect(screen.getAllByRole("tab")).toHaveLength(2);
      const exiting = screen
        .getAllByRole("tab", { hidden: true })
        .filter((tab) => tab.dataset.exiting === "true")
        .map((tab) => tab.getAttribute("aria-label"));
      expect(exiting).toEqual(["変更", "問題", "ブラウザ", "ターミナル"]);

      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.getAllByRole("tab")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps one live tab in the tab order while the selected one exits", () => {
    useUi.setState({ surface: "desktop-agent", rightPanel: "browser" });
    render(<PanelTabStrip />);
    expect(screen.getByRole("tab", { name: "ブラウザ" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    act(() => useUi.setState({ surface: "chat" }));

    const live = screen
      .getAllByRole("tab", { hidden: true })
      .filter((tab) => tab.dataset.exiting !== "true");
    expect(live.filter((tab) => tab.tabIndex === 0)).toEqual([
      screen.getByRole("tab", { name: "アクティビティ" }),
    ]);
  });

  it("moves focus off a disabled tab when it exits", () => {
    useUi.setState({ surface: "desktop-agent", rightPanel: "browser" });
    render(<PanelTabStrip />);
    const browser = screen.getByRole("tab", { name: "ブラウザ" });
    browser.focus();
    expect(document.activeElement).toBe(browser);

    act(() => useUi.setState({ surface: "chat" }));

    expect(document.activeElement).toBe(
      screen.getByRole("tab", { name: "アクティビティ" }),
    );
  });

  it("keeps focus in the strip when a tab unmounts under reduced motion", () => {
    act(() => useUi.setState({ reduceMotion: true }));
    try {
      useUi.setState({ surface: "desktop-agent", rightPanel: "browser" });
      render(<PanelTabStrip />);
      screen.getByRole("tab", { name: "ブラウザ" }).focus();

      act(() => useUi.setState({ surface: "chat" }));

      expect(document.activeElement).toBe(
        screen.getByRole("tab", { name: "アクティビティ" }),
      );
    } finally {
      act(() => useUi.setState({ reduceMotion: false }));
    }
  });
});
