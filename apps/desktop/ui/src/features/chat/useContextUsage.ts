import { useMemo } from "react";
import { useRunEvents } from "@/lib/runStore";
import type { RunView, ModelView } from "@/lib/types";

export function useContextUsage(
  activeConversationId: string | null,
  activeModelId: string,
  runs: RunView[] | undefined,
  models: ModelView[] | undefined,
) {
  // Context occupancy for the composer meter: the live timeline is freshest,
  // otherwise the newest persisted Run in this thread. A brand-new draft has
  // neither, so the meter shows an unknown value until the first turn reports usage.
  const liveContextUsage = useRunEvents((s) =>
    activeConversationId
      ? (s.byConversation[activeConversationId]?.timeline.usage ?? null)
      : null,
  );
  const persistedContextUsage = useMemo(() => {
    let latest: RunView | null = null;
    for (const run of runs ?? []) {
      if (
        !latest ||
        Date.parse(run.updated_at) >= Date.parse(latest.updated_at)
      ) {
        latest = run;
      }
    }
    return latest?.usage ?? null;
  }, [runs]);
  const contextUsage = liveContextUsage ?? persistedContextUsage;
  const modelContextWindow = useMemo(
    () =>
      activeModelId === "auto"
        ? 0
        : (models?.find((model) => model.id === activeModelId)
            ?.context_window ?? 0),
    [activeModelId, models],
  );

  return { contextUsage, modelContextWindow };
}
