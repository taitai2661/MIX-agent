import { describe, expect, it } from "vitest";
import { groupStatus, translateToolLabel } from "./ToolGroupRow";
import type { ToolActivity } from "@/lib/runEvents";

function tool(id: string, status: ToolActivity["status"]): ToolActivity {
  return { id, name: "terminal", arguments: {}, status };
}

describe("groupStatus", () => {
  it("prefers error over running", () => {
    expect(groupStatus([tool("a", "running"), tool("b", "error")])).toBe(
      "error",
    );
  });

  it("reports running when no error is present", () => {
    expect(groupStatus([tool("a", "running"), tool("b", "done")])).toBe(
      "running",
    );
  });

  it("reports done when everything succeeded", () => {
    expect(groupStatus([tool("a", "done")])).toBe("done");
  });
});

describe("translateToolLabel", () => {
  it("falls back to t(label) for unknown labels", () => {
    expect(translateToolLabel("未知ラベル")).toBe("未知ラベル");
  });
});
