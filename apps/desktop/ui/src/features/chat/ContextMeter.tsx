import { Gauge } from "lucide-react";
import { cn } from "@/lib/cn";
import { t, tf, useT } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { contextMeter, contextTone } from "@/lib/agentMetrics";
import type { RunUsage } from "@/lib/types";

const BAR_TONE = {
  brand: "bg-brand",
  warning: "bg-warning",
  danger: "bg-danger",
} as const;

/**
 * Compact context-window occupancy shown under the composer.
 *
 * The agent already compacts its history when the window fills; before this
 * meter the user only found out after a compaction notice appeared in the
 * transcript. The figure comes from the newest Run usage (live or persisted),
 * and uses a dash until usage is known.
 */
export function ContextMeter({
  usage,
  modelWindow = 0,
  className,
}: {
  usage: RunUsage | null | undefined;
  /** Selected model's context window, used only when usage lacks one. */
  modelWindow?: number;
  className?: string;
}) {
  // `useT` re-renders the meter (memoised parents skip it) on a locale switch.
  useT();
  const setRightPanel = useUi((s) => s.setRightPanel);
  const meter = contextMeter(usage, modelWindow);
  if (!meter || !usage)
    return (
      <button
        type="button"
        className={cn(
          "inline-flex items-center gap-1.5 rounded-md px-1 text-2xs text-faint hover:bg-hover",
          className,
        )}
        title={t("コンテキスト使用率は未取得です")}
        aria-label={t("使用状況を開く")}
        onClick={() => setRightPanel("usage")}
      >
        <Gauge size={11} aria-hidden="true" />
        —%
      </button>
    );
  const tone = contextTone(meter.percent);
  const title = tf("コンテキスト {percent}%（{used} / {window} トークン）", {
    percent: meter.percent,
    used: meter.used.toLocaleString(),
    window: meter.window.toLocaleString(),
  });

  return (
    <button
      type="button"
      onClick={() => setRightPanel("usage")}
      title={title}
      aria-label={title}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-md px-1 py-0.5 text-2xs text-faint transition-colors duration-(--duration-feedback) hover:bg-hover hover:text-fg",
        className,
      )}
    >
      <Gauge size={11} aria-hidden="true" className="shrink-0" />
      <span
        aria-hidden="true"
        className="h-1.5 w-11 shrink-0 overflow-hidden rounded-full bg-inset"
      >
        <span
          className={cn("block h-full rounded-full", BAR_TONE[tone])}
          style={{ width: `${meter.percent}%` }}
        />
      </span>
      <span className="font-mono tabular-nums" aria-hidden="true">
        {meter.percent}%
      </span>
      <span className="sr-only">{t("使用状況を開く")}</span>
    </button>
  );
}
