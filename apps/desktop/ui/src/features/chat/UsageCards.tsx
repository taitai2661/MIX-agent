import { useQuery } from "@tanstack/react-query";
import { History, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatCost, formatTokens, shortModelId } from "@/lib/format";
import { t, tf } from "@/lib/i18n";
import type { RunUsage, UsageSummary } from "@/lib/types";
import { Card } from "@/components/layout";
import { Button } from "@/components/ui/button";
import { ErrorBox } from "@/components/shared";

/** Proportional bar with a compact legend, so the four token buckets are
 *  readable at a glance instead of only as four separate rows. */
export function TokenBreakdown({ usage }: { usage: RunUsage }) {
  const total = totalTokens(usage);
  if (total <= 0) return null;
  const parts = [
    { label: t("入力トークン"), value: usage.input_tokens, color: "bg-brand" },
    {
      label: t("出力トークン"),
      value: usage.output_tokens,
      color: "bg-success",
    },
    {
      label: t("キャッシュ読取"),
      value: usage.cache_read_tokens,
      color: "bg-info",
    },
    {
      label: t("キャッシュ書込"),
      value: usage.cache_write_tokens,
      color: "bg-warning",
    },
  ].filter((part) => part.value > 0);

  return (
    <div className="flex flex-col gap-1.5">
      <div
        className="flex h-1.5 overflow-hidden rounded-full bg-inset"
        aria-hidden="true"
      >
        {parts.map((part) => (
          <span
            key={part.label}
            className={cn("h-full", part.color)}
            style={{ width: `${(part.value / total) * 100}%` }}
          />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-2xs text-faint">
        {parts.map((part) => (
          <span key={part.label} className="inline-flex items-center gap-1">
            <span className={cn("size-1.5 rounded-full", part.color)} />
            {part.label} {Math.round((part.value / total) * 100)}%
          </span>
        ))}
      </div>
    </div>
  );
}

/** A small SVG ring plus the percentage in the middle. */
export function ContextRing({ percent }: { percent: number | null }) {
  const radius = 32;
  const circumference = 2 * Math.PI * radius;
  const filled = percent == null ? 0 : (percent / 100) * circumference;
  const tone =
    percent == null
      ? "text-faint"
      : percent >= 90
        ? "text-danger"
        : percent >= 75
          ? "text-warning"
          : "text-brand";

  return (
    <div className="relative grid size-20 shrink-0 place-items-center">
      <svg
        className="absolute inset-0 -rotate-90"
        viewBox="0 0 80 80"
        aria-hidden="true"
      >
        <circle
          cx="40"
          cy="40"
          r={radius}
          fill="none"
          strokeWidth="6"
          className="stroke-inset"
        />
        <circle
          cx="40"
          cy="40"
          r={radius}
          fill="none"
          strokeWidth="6"
          strokeLinecap="round"
          stroke="currentColor"
          strokeDasharray={circumference}
          strokeDashoffset={circumference - filled}
          className={cn("transition-[stroke-dashoffset] duration-300", tone)}
        />
      </svg>
      <span className="text-base font-semibold tabular-nums text-fg">
        {percent == null ? "—" : `${percent}%`}
      </span>
    </div>
  );
}

/** Right-panel usage view: context window, token totals and estimated spend.
 *
 *  Reads the live timeline when the selected Run is streaming and falls back
 *  to the persisted `usage` summary on `runs` rows, so the panel keeps showing
 *  the same numbers after a reload or once the Run has finished.
 */
/** Totals over locally saved Runs (last 30 days) from the Rust usage summary. */
export function LocalUsageCard() {
  const summary = useQuery<UsageSummary>({
    queryKey: ["usage_summary", 30],
    queryFn: () => api.usageSummary(30),
    staleTime: 60_000,
  });
  if (summary.isError) return <ErrorBox error={summary.error} />;
  if (!summary.data) return null;
  const data = summary.data;
  return (
    <Card
      title={t("ローカル利用統計（30日）")}
      icon={<History size={13} />}
      action={
        <div className="flex items-center gap-1">
          <span className="text-2xs text-faint">
            {tf("{n} リクエスト", { n: data.requests })}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={() => void summary.refetch()}
            disabled={summary.isFetching}
            title={t("更新")}
            aria-label={t("更新")}
          >
            <RefreshCw
              size={11}
              className={summary.isFetching ? "animate-spin" : undefined}
            />
          </Button>
        </div>
      }
    >
      {data.requests === 0 ? (
        <p className="text-xs text-faint">
          {t("まだ保存された使用履歴がありません。")}
        </p>
      ) : (
        <>
          <StatRow
            label={t("入力トークン")}
            value={formatTokens(data.inputTokens)}
          />
          <StatRow
            label={t("出力トークン")}
            value={formatTokens(data.outputTokens)}
          />
          <StatRow
            label={t("合計トークン")}
            value={formatTokens(data.totalTokens)}
          />
          <StatRow
            label={t("推定コスト")}
            value={
              data.pricedRequests > 0
                ? formatCost(data.costUsd)
                : t("価格未設定")
            }
          />
          {data.unpricedRequests > 0 && (
            <StatRow
              label={t("価格未設定")}
              value={tf("{n} 件", { n: data.unpricedRequests })}
            />
          )}
          {data.models.slice(0, 5).map((row) => (
            <div
              key={row.modelId}
              className="flex items-baseline justify-between gap-3 text-xs"
            >
              <span className="min-w-0 truncate text-muted" title={row.modelId}>
                {shortModelId(row.modelId)}
              </span>
              <span className="shrink-0 font-mono tabular-nums text-fg">
                {formatTokens(row.totalTokens)} ·{" "}
                {row.unpriced ? t("価格未設定") : formatCost(row.costUsd)}
              </span>
            </div>
          ))}
        </>
      )}
    </Card>
  );
}

/** Billed tokens across every bucket (input + output + cache). */
export function totalTokens(usage: RunUsage): number {
  return (
    usage.input_tokens +
    usage.output_tokens +
    usage.cache_read_tokens +
    usage.cache_write_tokens
  );
}

export function StatRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      <span className="min-w-0 truncate text-muted">{label}</span>
      <span
        className="max-w-[65%] truncate font-mono tabular-nums text-fg"
        title={value}
      >
        {value}
      </span>
    </div>
  );
}
