import { memo, useEffect, useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bot, Brain, FileCode, Sparkles } from "lucide-react";
import { preferredFiles } from "../files/recentEdits";
import { useUi } from "@/lib/ui";
import { api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import {
  agentMentionCandidates,
  fileMentionCandidates,
  memoryMentionCandidates,
  mergeMentionCandidates,
  parseMentionQuery,
  skillMentionCandidates,
  type MentionCandidate,
  type MentionKind,
} from "@/lib/mention";
import { useThrottledValue } from "@/lib/useThrottledValue";
import { FloatingCard } from "@/components/ui/floating-card";
import { Spinner } from "@/components/ui/spinner";
import { ErrorBox } from "@/components/shared";

interface MentionPopoverProps {
  rootPath: string | null;
  query: string;
  onSelect: (candidate: MentionCandidate) => void;
  selectedIndex: number;
  setSelectedIndex: (idx: number | ((prev: number) => number)) => void;
}

export const MentionPopover = memo(function MentionPopover({
  rootPath,
  query,
  onSelect,
  selectedIndex,
  setSelectedIndex,
}: MentionPopoverProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Keystrokes can outrun a workspace walk. Throttle the value that feeds the
  // queries; `useThrottledValue` still publishes the final query via its
  // trailing timeout, so the last result always matches what was typed.
  const parsed = useMemo(() => parseMentionQuery(query.trim()), [query]);
  const search = useThrottledValue(parsed.term, 120);

  const filesQuery = useQuery({
    queryKey: ["workspace_files_mention", rootPath, search],
    queryFn: () =>
      rootPath
        ? api.findWorkspaceFiles(rootPath, search, 20)
        : Promise.resolve([]),
    enabled: !!rootPath,
    staleTime: 5_000,
  });
  // Every catalogue comes from a command the other panes already use — no new
  // backend surface for completion. They are user-wide, so they stay cached
  // across projects and thread switches.
  const skillsQuery = useQuery({
    queryKey: ["mention_skills"],
    queryFn: api.listSkills,
    staleTime: 60_000,
  });
  const agentsQuery = useQuery({
    queryKey: ["mention_agents"],
    queryFn: api.listAgents,
    staleTime: 60_000,
  });
  const memoriesQuery = useQuery({
    queryKey: ["mention_memories"],
    queryFn: api.listMemories,
    staleTime: 60_000,
  });

  const current = useUi((s) => s.filePreviewPath);
  const candidates = useMemo(() => {
    const shows = (kind: MentionKind) =>
      !parsed.kinds || parsed.kinds.includes(kind);
    const preferred = preferredFiles(rootPath, current);
    const files = [...new Set([...preferred, ...(filesQuery.data ?? [])])];
    const ranked = fileMentionCandidates(files, search);
    const priority = fileMentionCandidates(preferred, search).sort(
      (a, b) => preferred.indexOf(a.value) - preferred.indexOf(b.value),
    );
    return mergeMentionCandidates([
      shows("file")
        ? [...priority, ...ranked.filter((m) => !preferred.includes(m.value))]
        : [],
      shows("skill")
        ? skillMentionCandidates(skillsQuery.data ?? [], search)
        : [],
      shows("agent")
        ? agentMentionCandidates(agentsQuery.data ?? [], search)
        : [],
      shows("memory")
        ? memoryMentionCandidates(memoriesQuery.data ?? [], search)
        : [],
    ]);
  }, [
    current,
    rootPath,
    filesQuery.data,
    skillsQuery.data,
    agentsQuery.data,
    memoriesQuery.data,
    search,
    parsed.kinds,
  ]);
  const fetching =
    filesQuery.isFetching ||
    skillsQuery.isFetching ||
    agentsQuery.isFetching ||
    memoriesQuery.isFetching;
  const hasError =
    filesQuery.isError ||
    skillsQuery.isError ||
    agentsQuery.isError ||
    memoriesQuery.isError;
  const queryError =
    filesQuery.error ??
    skillsQuery.error ??
    agentsQuery.error ??
    memoriesQuery.error;
  const retryQueries = () => {
    if (filesQuery.isError) void filesQuery.refetch();
    if (skillsQuery.isError) void skillsQuery.refetch();
    if (agentsQuery.isError) void agentsQuery.refetch();
    if (memoriesQuery.isError) void memoriesQuery.refetch();
  };

  useEffect(() => {
    // Reset selection index when query changes
    setSelectedIndex(0);
  }, [query, setSelectedIndex]);

  // Keep selected item visible in scroll
  useEffect(() => {
    if (!containerRef.current) return;
    const items = containerRef.current.querySelectorAll("[data-mention-item]");
    const active = items[selectedIndex] as HTMLElement | undefined;
    if (active) {
      active?.scrollIntoView?.({ block: "nearest" });
    }
  }, [selectedIndex]);

  // No `rootPath` early return: skills, agents and memories are referenceable
  // even before a project is selected. Only the file group is project-scoped.
  return (
    <FloatingCard className="absolute bottom-full left-4 mb-2 max-h-60 w-80 overflow-y-auto">
      <div
        ref={containerRef}
        role="listbox"
        aria-label={t("ファイルメンション")}
      >
        <div className="flex items-center justify-between border-b border-line px-2.5 py-1.5 text-2xs font-medium text-faint">
          <span>
            {[t("ファイル"), t("スキル"), t("エージェント"), t("メモリ")].join(
              " / ",
            )}
          </span>
          {fetching && <Spinner size={10} />}
        </div>

        {hasError ? (
          <ErrorBox
            error={queryError}
            action={t("再試行")}
            onAction={retryQueries}
            className="m-1 text-xs"
          />
        ) : candidates.length === 0 && !fetching ? (
          <div className="px-3 py-2 text-xs text-faint">
            {t("一致する項目がありません")}
          </div>
        ) : (
          <div className="flex flex-col gap-0.5 pt-1">
            {candidates.map((candidate, idx) => {
              const isSelected = idx === selectedIndex;
              const Icon =
                candidate.kind === "file"
                  ? FileCode
                  : candidate.kind === "skill"
                    ? Sparkles
                    : candidate.kind === "agent"
                      ? Bot
                      : Brain;

              return (
                <button
                  key={candidate.key}
                  type="button"
                  data-mention-item
                  role="option"
                  aria-selected={isSelected}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => onSelect(candidate)}
                  className={cn(
                    "flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-start transition-colors",
                    isSelected
                      ? "bg-hover text-fg font-medium"
                      : "text-muted hover:bg-hover hover:text-fg",
                  )}
                >
                  <Icon
                    size={13}
                    className="shrink-0 text-brand"
                    aria-hidden="true"
                  />
                  <span className="shrink-0 text-2xs text-faint">
                    {candidate.prefix.slice(1, -1)}
                  </span>
                  <span className="truncate flex-1 font-mono">
                    {candidate.label}
                  </span>
                  {candidate.detail && (
                    <span className="truncate max-w-28 text-2xs font-mono text-faint">
                      {candidate.detail}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </FloatingCard>
  );
});
