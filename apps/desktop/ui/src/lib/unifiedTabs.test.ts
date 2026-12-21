import { beforeEach, describe, expect, it } from "vitest";
import {
  ACTIVE_TAB_KEY,
  UNIFIED_TABS_KEY,
  defaultStoredTabs,
  isStoredUnifiedTab,
  readActiveTabId,
  readStoredTabs,
  writeActiveTabId,
  writeStoredTabs,
} from "./unifiedTabs";

describe("unified tab storage", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("starts with review and terminal tabs but no selection", () => {
    expect(readStoredTabs()).toEqual(defaultStoredTabs());
    expect(readActiveTabId()).toBeNull();
  });

  it("round-trips a tab list and the active id", () => {
    const tabs = [{ id: "tab-a", kind: "review" as const }];
    writeStoredTabs(tabs);
    writeActiveTabId("tab-a");
    expect(readStoredTabs()).toEqual(tabs);
    expect(readActiveTabId()).toBe("tab-a");
  });

  it("keeps a deliberate empty list", () => {
    writeStoredTabs([]);
    expect(readStoredTabs()).toEqual([]);
  });

  it("falls back on malformed values", () => {
    localStorage.setItem(UNIFIED_TABS_KEY, "{not json");
    localStorage.setItem(ACTIVE_TAB_KEY, "42");
    expect(readStoredTabs()).toEqual(defaultStoredTabs());
    expect(readActiveTabId()).toBeNull();
  });

  it("rejects unknown tab kinds and missing ids", () => {
    expect(isStoredUnifiedTab({ id: "x", kind: "browser" })).toBe(false);
    expect(isStoredUnifiedTab({ id: "", kind: "review" })).toBe(false);
    expect(isStoredUnifiedTab({ id: "x", kind: "terminal" })).toBe(true);
  });
});
