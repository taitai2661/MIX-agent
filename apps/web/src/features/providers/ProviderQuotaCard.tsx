import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";

import { api } from "@/app/api";
import { t } from "@/app/i18n";
import { Button } from "@/components/button";
import { QuotaDetails, QUOTA_PRESET_NAMES, type Quota } from "./ChatGptPanel";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Remaining-usage card for API-key providers with a quota endpoint
 * (OpenCode Go/Zen and OpenRouter). Mirrors the ChatGPT quota card without
 * the OAuth login controls.
 */
export function ProviderQuotaCard({
  row,
}: {
  row: { id: string; data: Record<string, unknown> };
}) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const presetId = String(row.data.preset_id || "");
  const providerName =
    QUOTA_PRESET_NAMES[presetId] || String(row.data.name || "Provider");
  const hasKey = Boolean(row.data.has_secret_id);
  const quota = useQuery<Quota>({
    queryKey: ["/providers", row.id, "quota"],
    queryFn: () => api(`/providers/${row.id}/quota`),
    enabled: hasKey,
    refetchInterval: 300_000,
    retry: false,
  });

  async function refresh() {
    setBusy(true);
    setActionError(null);
    try {
      await api(`/providers/${row.id}/quota/refresh`, "POST");
      await qc.invalidateQueries({ queryKey: ["/providers", row.id, "quota"] });
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card provider-quota-card">
      <div className="provider-quota-head">
        <div>
          <h3>
            {providerName} {t("使用枠")}
          </h3>
          <p>
            {hasKey
              ? String(row.data.name || providerName)
              : t("APIキーが未設定です")}
          </p>
        </div>
        <div className="row-actions">
          <Button
            type="button"
            variant="outline"
            disabled={busy || !hasKey}
            onClick={() => void refresh()}
          >
            <RefreshCw size={14} />
            {t("残量を更新")}
          </Button>
        </div>
      </div>
      {!hasKey ? (
        <p className="provider-quota-hint">
          {t("APIキーを設定すると使用量を表示します。")}
        </p>
      ) : quota.isLoading ? (
        <p>{t("残量を取得しています…")}</p>
      ) : quota.error ? (
        <div className="provider-quota-error" role="alert">
          <p>{errorText(quota.error)}</p>
        </div>
      ) : quota.data ? (
        <QuotaDetails quota={quota.data} />
      ) : null}
      {actionError ? (
        <p className="provider-quota-error" role="alert">
          {actionError}
        </p>
      ) : null}
      <p className="provider-quota-hint">
        {t(
          "残量は Provider の使用量APIからAPIキーで取得しています。表示は保証されません。",
        )}
        <br />
        {t("リセット時刻は端末のタイムゾーンで表示し、UTC も併記しています。")}
      </p>
    </div>
  );
}
