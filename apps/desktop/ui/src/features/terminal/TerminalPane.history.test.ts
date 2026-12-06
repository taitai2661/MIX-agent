import { describe, expect, it } from "vitest";
import { appendHistory } from "./TerminalPane";

type History = Parameters<typeof appendHistory>[0];

const entry = (index: number) => ({
  command: `cmd ${index}`,
  output: "",
  exitCode: 0,
  cwd: "/tmp/workspace",
  at: `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
});

describe("terminal history bound", () => {
  it("keeps the newest 200 commands and counts what was dropped", () => {
    let history: History = { entries: [], omitted: 0 };
    for (let i = 0; i < 205; i += 1) {
      history = appendHistory(history, entry(i));
    }

    expect(history.entries).toHaveLength(200);
    expect(history.entries[0]?.command).toBe("cmd 5");
    expect(history.entries.at(-1)?.command).toBe("cmd 204");
    expect(history.omitted).toBe(5);
  });

  it("leaves a short history untouched", () => {
    const first = entry(0);
    expect(appendHistory({ entries: [], omitted: 0 }, first)).toEqual({
      entries: [first],
      omitted: 0,
    });
  });
});
