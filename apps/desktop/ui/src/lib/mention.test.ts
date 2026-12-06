import { describe, expect, it } from "vitest";
import type { AgentView, MemoryView, SkillView } from "./types";
import {
  agentMentionCandidates,
  fileMentionCandidates,
  matchMention,
  memoryMentionCandidates,
  mentionInsertText,
  mergeMentionCandidates,
  parseMentionQuery,
  skillMentionCandidates,
} from "./mention";

describe("@ mention candidates", () => {
  it("recognises the query before the caret, including kind prefixes", () => {
    expect(matchMention("レビューして @src/lib/a.ts")).toBe("src/lib/a.ts");
    expect(matchMention("@skill:pdf を読み込んで")).toBeNull();
    expect(matchMention("@")).toBe("");
    expect(matchMention("メール@example.com")).toBeNull();
    expect(matchMention("@skill:pdf")).toBe("skill:pdf");
  });

  it("uses an explicit kind prefix to narrow the picker", () => {
    expect(parseMentionQuery("skILL:pdf")).toEqual({
      term: "pdf",
      kinds: ["skill"],
    });
    expect(parseMentionQuery("all")).toEqual({ term: "all" });
  });

  it("builds one reference per source with an unambiguous prefix", () => {
    const files = fileMentionCandidates(
      ["src/lib/a.ts", "docs/readme.md"],
      "a",
    );
    const skills = skillMentionCandidates(
      [{ name: "pdf", description: "PDF を読む" } as SkillView],
      "pdf",
    );
    const agents = agentMentionCandidates(
      [
        {
          id: "a-1",
          name: "reviewer",
          instructions: "review code",
        } as AgentView,
      ],
      "review",
    );
    const memories = memoryMentionCandidates(
      [{ id: "m-1", title: "好み", body: "日本語で答える" } as MemoryView],
      "日本語",
    );

    expect(mentionInsertText(files[0])).toBe("@file:src/lib/a.ts ");
    expect(mentionInsertText(skills[0])).toBe("@skill:pdf ");
    expect(mentionInsertText(agents[0])).toBe("@agent:a-1 ");
    expect(mentionInsertText(memories[0])).toBe("@memory:m-1 ");
  });

  it("ranks prefix matches first and caps the merged list", () => {
    const candidates = fileMentionCandidates(
      ["src/zebra.ts", "src/alpha.ts", "alpha.md"],
      "alpha",
    );
    expect(candidates[0].value).toBe("alpha.md");

    const many = fileMentionCandidates(
      Array.from({ length: 100 }, (_, index) => `src/file-${index}.ts`),
      "file",
    );
    expect(many.length).toBeLessThanOrEqual(20);
    expect(mergeMentionCandidates([many, many]).length).toBeLessThanOrEqual(40);
  });

  it("drops candidates that do not match the query", () => {
    expect(fileMentionCandidates(["src/a.ts"], "zzz")).toHaveLength(0);
    expect(
      skillMentionCandidates([{ name: "pdf" } as SkillView], "git"),
    ).toHaveLength(0);
  });
});
