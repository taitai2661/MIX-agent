/// Reference candidates offered by the composer's `@` completion.
///
/// The values are responses from existing Tauri commands — `find_workspace_files`,
/// `list_skills`, `list_agents` and `list_memories`. This module only shapes
/// them into one list, filters and ranks them, and defines what text a picker
/// inserts. It deliberately does not introduce a Tauri command of its own:
/// the backend already knows how to enumerate every referenceable kind, and a
/// second source would be a second thing to keep in sync.

import type { AgentView, MemoryView, SkillView } from "./types";

export type MentionKind = "file" | "skill" | "agent" | "memory";

export interface MentionCandidate {
  kind: MentionKind;
  /** Prefix used in the prompt so backend-side resolution stays unambiguous. */
  prefix: string;
  /** Value inserted after the prefix (workspace-relative path / name / id). */
  value: string;
  /** Primary label in the picker. */
  label: string;
  /** Secondary label (parent path / description / title). */
  detail: string;
  /** Stable React key, unique across all kinds. */
  key: string;
}

/** Hard ceiling on candidates rendered in the popover, per kind and overall. */
export const MENTION_LIMIT = 20;
export const MENTION_TOTAL_LIMIT = 40;

const PREFIXES: Record<MentionKind, string> = {
  file: "@file:",
  skill: "@skill:",
  agent: "@agent:",
  memory: "@memory:",
};

/**
 * An explicitly typed `@kind:` qualifier narrows the picker to that kind and
 * is removed from the match term. Without it every source is searched, which
 * is what users expect when they just type `@` followed by a few characters.
 */
export function parseMentionQuery(query: string): {
  term: string;
  kinds?: MentionKind[];
} {
  const lower = query.toLowerCase();
  for (const [prefix, kind] of [
    ["file:", "file"],
    ["skill:", "skill"],
    ["agent:", "agent"],
    ["memory:", "memory"],
  ] as Array<[string, MentionKind]>) {
    if (lower.startsWith(prefix)) {
      return { term: query.slice(prefix.length).toLowerCase(), kinds: [kind] };
    }
  }
  return { term: lower };
}

/**
 * Rank candidates by a substring match on label/detail, favouring prefix
 * matches and the start of path segments. The query is already lowercased by
 * the callers; keep this total so a malformed query cannot break the picker.
 */
function score(candidate: MentionCandidate, query: string): number {
  if (!query) return 0;
  const label = candidate.label.toLowerCase();
  // Backend list responses can omit optional descriptions; never let a
  // malformed candidate break the picker while the user is typing.
  const detail = (candidate.detail ?? "").toLowerCase();
  const value = candidate.value.toLowerCase();
  if (
    !label.includes(query) &&
    !detail.includes(query) &&
    !value.includes(query)
  ) {
    return -1;
  }
  let best = 99;
  for (const haystack of [label, value, detail]) {
    const pos = haystack.indexOf(query);
    if (pos < 0) continue;
    // A match at a path segment start is the strongest signal after position.
    const boundary =
      pos === 0 || /[/_\-.\s]/.test(haystack[pos - 1] ?? "") ? 0 : 1;
    best = Math.min(best, pos * 2 + boundary);
  }
  return best;
}

function sorted(
  candidates: MentionCandidate[],
  query: string,
  limit: number,
): MentionCandidate[] {
  return candidates
    .map((candidate) => ({ candidate, rank: score(candidate, query) }))
    .filter((entry) => entry.rank >= 0)
    .sort(
      (a, b) =>
        a.rank - b.rank || a.candidate.label.localeCompare(b.candidate.label),
    )
    .slice(0, limit)
    .map((entry) => entry.candidate);
}

export function fileMentionCandidates(
  paths: string[],
  query: string,
): MentionCandidate[] {
  return sorted(
    paths.map((path) => {
      const label = path.split("/").pop() || path;
      const detail = path.includes("/")
        ? path.slice(0, path.lastIndexOf("/"))
        : "";
      return {
        kind: "file" as const,
        prefix: PREFIXES.file,
        value: path,
        label,
        detail,
        key: `file:${path}`,
      };
    }),
    query,
    MENTION_LIMIT,
  );
}

export function skillMentionCandidates(
  skills: SkillView[],
  query: string,
): MentionCandidate[] {
  return sorted(
    skills.map((skill) => ({
      kind: "skill" as const,
      prefix: PREFIXES.skill,
      value: skill.name,
      label: skill.name,
      detail: skill.description,
      key: `skill:${skill.name}`,
    })),
    query,
    MENTION_LIMIT,
  );
}

export function agentMentionCandidates(
  agents: AgentView[],
  query: string,
): MentionCandidate[] {
  return sorted(
    agents.map((agent) => ({
      kind: "agent" as const,
      prefix: PREFIXES.agent,
      value: agent.id,
      label: agent.name,
      detail: agent.instructions.replace(/\s+/g, " ").slice(0, 80),
      key: `agent:${agent.id}`,
    })),
    query,
    MENTION_LIMIT,
  );
}

export function memoryMentionCandidates(
  memories: MemoryView[],
  query: string,
): MentionCandidate[] {
  return sorted(
    memories.map((memory) => ({
      kind: "memory" as const,
      prefix: PREFIXES.memory,
      value: memory.id,
      label: memory.title,
      detail: memory.body.replace(/\s+/g, " ").slice(0, 80),
      key: `memory:${memory.id}`,
    })),
    query,
    MENTION_LIMIT,
  );
}

/** Concatenate the per-kind lists in a fixed order, then apply the global cap. */
export function mergeMentionCandidates(
  groups: MentionCandidate[][],
): MentionCandidate[] {
  const seen = new Set<string>();
  const merged: MentionCandidate[] = [];
  for (const group of groups) {
    for (const candidate of group) {
      if (seen.has(candidate.key)) continue;
      seen.add(candidate.key);
      merged.push(candidate);
      if (merged.length >= MENTION_TOTAL_LIMIT) return merged;
    }
  }
  return merged;
}

/** Text put into the draft when a candidate is picked. */
export function mentionInsertText(candidate: MentionCandidate): string {
  return `${candidate.prefix}${candidate.value} `;
}

/**
 * Whether the text just before the caret starts a `@` reference. Returns the
 * query (possibly empty) or `null`. The query character class is shared with
 * the insertion logic so the exact token being replaced can be found again.
 */
export function matchMention(textBefore: string): string | null {
  const match = textBefore.match(/(?:^|\s)@([a-zA-Z0-9_\-./:]*)$/);
  return match ? match[1] : null;
}
