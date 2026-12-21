import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { resetTime } from "@/lib/format";
import { t } from "@/lib/i18n";
import type { ProviderView, QuotaSnapshot, QuotaWindow } from "@/lib/types";
import { Card, Row } from "@/components/layout";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

export const QUOTA_PRESET_NAMES: Record<string, string> = {
  "opencode-go": "OpenCode Go",
  "opencode-zen": "OpenCode Zen",
  openrouter: "OpenRouter",
};

export function isQuotaPreset(preset: string | null | undefined): boolean {
  return Boolean(preset && preset in QUOTA_PRESET_NAMES);
}

function windowLabel(window: QuotaWindow): string {
  switch (window.id) {
    case "5h":
      return t("5時間枠");
    case "week":
    case "weekly":
      return t("週次枠");
    case "rolling":
      return t("ローリング枠");
    case "monthly":
      return t("月次枠");
    case "daily":
      return t("日次枠");
    case "key":
      return t("キー上限");
    default:
      return window.window_minutes
        ? `${Math.round(window.window_minutes / 60)}h`
        : t("使用枠");
  }
}

function amountLabel(value: number, currency?: string | null): string {
  const symbol = !currency || currency === "USD" ? "$" : `${currency} `;
  return `${symbol}${value.toFixed(2)}`;
}

const STALE_AFTER_SECONDS = 15 * 60;

function isStale(snapshot: QuotaSnapshot): boolean {
  if (!snapshot.captured_at) return false;
  return Date.now() / 1000 - snapshot.captured_at > STALE_AFTER_SECONDS;
}

function QuotaDetails({ quota }: { quota: QuotaSnapshot }) {
  return (
    <>
      {isStale(quota) ? (
        <p className="text-xs text-warning">{t("15 分以上前の情報です。")}</p>
      ) : null}
      {quota.windows.length === 0 ? (
        <p className="text-xs text-faint">
          {t("使用枠を取得できませんでした。")}
        </p>
      ) : null}
      {quota.windows.map((window, index) => {
        const hasCap = window.limit_amount != null;
        const hasAmount = window.used_amount != null;
        const usedPercent = Math.max(0, Math.min(100, window.used_percent));
        return (
          <div key={`${window.id}-${index}`} className="flex flex-col gap-1">
            <div className="flex items-baseline justify-between gap-3 text-xs">
              <span className="text-muted">{windowLabel(window)}</span>
              <strong className="font-mono tabular-nums text-fg">
                {hasCap
                  ? `${Math.max(0, 100 - Math.round(usedPercent))}% ${t("残り")}`
                  : hasAmount
                    ? amountLabel(window.used_amount ?? 0, window.currency)
                    : `${Math.max(0, 100 - Math.round(usedPercent))}% ${t("残り")}`}
              </strong>
            </div>
            {hasCap || !hasAmount ? (
              <div
                className="h-1.5 overflow-hidden rounded-full bg-line"
                role="progressbar"
                aria-label={windowLabel(window)}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(usedPercent)}
                aria-valuetext={`${Math.round(usedPercent)}% ${t("使用済み")}`}
              >
                <span
                  className="block h-full rounded-full bg-brand transition-[width]"
                  style={{ width: `${usedPercent}%` }}
                />
              </div>
            ) : null}
            {hasAmount ? (
              <small className="text-2xs text-faint">
                {hasCap
                  ? `${amountLabel(window.used_amount ?? 0, window.currency)} / ${amountLabel(window.limit_amount ?? 0, window.currency)}`
                  : t("この期間の使用額")}
              </small>
            ) : null}
            {window.resets_at ? (
              <small className="text-2xs text-faint">
                {t("リセット:")} {resetTime(window.resets_at)}
              </small>
            ) : null}
          </div>
        );
      })}
      {quota.credits ? (
        <p className="text-xs text-muted">
          {quota.credits.unlimited
            ? t("クレジット: 無制限")
            : quota.credits.has_credits
              ? `${t("クレジット残高:")} ${quota.credits.balance || "—"}`
              : t("クレジットなし")}
        </p>
      ) : null}
      {quota.limit_reached ? (
        <p className="text-xs text-danger">
          {t("使用枠に達しています。")}
          <br />
          {t("リセットを待つか、APIキー方式のProviderに切り替えてください。")}
        </p>
      ) : null}
      <small className="text-2xs text-faint">
        {t("取得:")} {new Date(quota.captured_at * 1000).toLocaleTimeString()}
      </small>
    </>
  );
}

/**
 * Quota card for API-key presets (OpenCode Go/Zen, OpenRouter). Mirrors the
 * web edition's ProviderQuotaCard with desktop styling.
 */
export function KeyQuotaCard({ provider }: { provider: ProviderView }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const presetId = provider.preset ?? "";
  const providerName = QUOTA_PRESET_NAMES[presetId] || provider.label;
  const quota = useQuery<QuotaSnapshot | null>({
    queryKey: ["provider_quota", provider.id],
    queryFn: () => api.providerQuota(provider.id),
    enabled: provider.has_api_key && provider.enabled,
    refetchInterval: 300_000,
    retry: false,
  });

  async function refresh() {
    setBusy(true);
    setActionError(null);
    try {
      await api.providerQuota(provider.id, true);
      await queryClient.invalidateQueries({
        queryKey: ["provider_quota", provider.id],
      });
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title={`${providerName} ${t("使用枠")}`}
      icon={<RefreshCw size={13} />}
      action={
        <Row className="gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={busy || !provider.has_api_key || !provider.enabled}
            onClick={() => void refresh()}
          >
            {busy ? <Spinner size={11} /> : <RefreshCw size={12} />}
            {t("残量を更新")}
          </Button>
        </Row>
      }
    >
      <div className="flex flex-col gap-3">
        {!provider.has_api_key ? (
          <>
            <p className="text-xs text-faint">{t("APIキーが未設定です")}</p>
            <p className="text-xs text-faint">
              {t("APIキーを設定すると使用量を表示します。")}
            </p>
          </>
        ) : quota.isPending ? (
          <p className="text-xs text-faint">{t("残量を取得しています…")}</p>
        ) : quota.error ? (
          <p role="alert" className="text-xs text-danger">
            {errorMessage(quota.error)}
          </p>
        ) : quota.data ? (
          <QuotaDetails quota={quota.data} />
        ) : null}
        {actionError ? (
          <p role="alert" className="text-xs text-danger">
            {actionError}
          </p>
        ) : null}
        <p className="text-2xs text-faint">
          {t(
            "残量は Provider の使用量APIからAPIキーで取得しています。表示は保証されません。",
          )}
          <br />
          {t(
            "リセット時刻は端末のタイムゾーンで表示し、UTC も併記しています。",
          )}
        </p>
      </div>
    </Card>
  );
}
