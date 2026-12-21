import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useUi } from "./mod";

function reset() {
  localStorage.clear();
  useUi.setState({
    surface: "desktop-agent",
    rightPanel: "none",
    activeTabId: null,
    unifiedTabs: [
      { id: "tab-review", kind: "review" },
      { id: "tab-terminal", kind: "terminal", label: "ターミナル1" },
    ],
  });
}

describe("unified tabs slice", () => {
  beforeEach(reset);
  afterEach(reset);

  it("setRightPanel activates the matching tab", () => {
    useUi.getState().setRightPanel("terminal");
    expect(useUi.getState().activeTabId).toBe("tab-terminal");
    expect(useUi.getState().rightPanel).toBe("terminal");
  });

  it("browser and non-tab targets have no stored selection", () => {
    useUi.getState().setRightPanel("browser");
    expect(useUi.getState().activeTabId).toBeNull();
    useUi.getState().setRightPanel("diff");
    expect(useUi.getState().activeTabId).toBeNull();
  });

  it("adding a kind twice reuses the same tab", () => {
    const first = useUi.getState().addUnifiedTab("review");
    const second = useUi.getState().addUnifiedTab("review");
    expect(second).toBe(first);
    expect(useUi.getState().unifiedTabs).toHaveLength(2);
    expect(useUi.getState().activeTabId).toBe(first);
  });

  it("adding a terminal always creates a new numbered tab", () => {
    const second = useUi.getState().addUnifiedTab("terminal");
    expect(second).not.toBe("tab-terminal");
    const terminals = useUi
      .getState()
      .unifiedTabs.filter((tab) => tab.kind === "terminal");
    expect(terminals).toHaveLength(2);
    expect(terminals[1]?.label).toMatch(/^(ターミナル|Terminal) ?2$/);
    expect(useUi.getState().activeTabId).toBe(second);
  });

  it("reuses the highest terminal number after closing an earlier tab", () => {
    useUi.getState().addUnifiedTab("terminal"); // ターミナル2
    useUi.getState().closeUnifiedTab("tab-terminal"); // closes 1
    const third = useUi.getState().addUnifiedTab("terminal");
    const terminals = useUi
      .getState()
      .unifiedTabs.filter((tab) => tab.kind === "terminal");
    expect(terminals.map((tab) => tab.label)).toEqual([
      expect.stringMatching(/^(ターミナル|Terminal) ?2$/),
      expect.stringMatching(/^(ターミナル|Terminal) ?3$/),
    ]);
    expect(useUi.getState().activeTabId).toBe(third);
  });

  it("closing the active tab selects a neighbour", () => {
    useUi.getState().activateUnifiedTab("tab-review");
    useUi.getState().closeUnifiedTab("tab-review");
    expect(useUi.getState().unifiedTabs.map((tab) => tab.id)).toEqual([
      "tab-terminal",
    ]);
    expect(useUi.getState().activeTabId).toBe("tab-terminal");
    expect(useUi.getState().rightPanel).toBe("terminal");
  });

  it("closing the last tab closes the panel", () => {
    useUi.setState({ unifiedTabs: [{ id: "tab-a", kind: "review" }] });
    useUi.getState().activateUnifiedTab("tab-a");
    useUi.getState().closeUnifiedTab("tab-a");
    expect(useUi.getState().rightPanel).toBe("none");
    expect(useUi.getState().activeTabId).toBeNull();
    expect(useUi.getState().unifiedTabs).toEqual([]);
  });
});
