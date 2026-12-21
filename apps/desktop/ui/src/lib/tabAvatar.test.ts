import { describe, expect, it } from "vitest";
import { tabAvatar } from "./tabAvatar";

describe("tabAvatar", () => {
  it("is empty for a blank tab", () => {
    expect(tabAvatar(null)).toEqual({ label: "", tone: "" });
    expect(tabAvatar("about:blank")).toEqual({ label: "", tone: "" });
  });

  it("uses the host initial and a stable tone", () => {
    const first = tabAvatar("https://www.example.com/a");
    const second = tabAvatar("http://example.com/b");
    expect(first.label).toBe("E");
    expect(second).toEqual(first);
  });

  it("keeps malformed URLs distinct and deterministic", () => {
    expect(tabAvatar("not a url").label).toBe("N");
    expect(tabAvatar("not a url")).toEqual(tabAvatar("not a url"));
  });
});
