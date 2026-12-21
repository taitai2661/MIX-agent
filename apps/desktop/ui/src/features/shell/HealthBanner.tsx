/// Visible failure state for the backend health poll.
///
/// A red 8px dot is not a recovery affordance: when the local service died the
/// only visible change was a colour, and the user had to guess whether to wait,
/// restart, or open diagnostics. This banner appears only on failure, names the
/// problem, and offers a retry.

import { AlertTriangle, RefreshCw, ShieldAlert } from "lucide-react";
import { t } from "@/lib/i18n";
import { errorMessage } from "@/lib/errors";
import { useHealth } from "@/lib/health";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

export function HealthBanner() {
  const health = useHealth();
  if (!health.isError && health.data?.safe_mode) {
    return (
      <div className="flex shrink-0 items-center gap-2 border-b border-warning/30 bg-warning-soft px-4 py-1.5 text-xs text-warning">
        <div role="status" className="flex min-w-0 items-center gap-2">
          <ShieldAlert size={13} aria-hidden="true" className="shrink-0" />
          <span className="font-medium">
            {t("セーフモードで起動しています")}
          </span>
          <span className="min-w-0 truncate text-2xs opacity-80">
            {t(
              "MCP・ブラウザ・スケジュール・ローカルランタイムの自動起動は無効です。設定を確認したら通常どおり起動し直してください。",
            )}
          </span>
        </div>
      </div>
    );
  }
  if (!health.isError) return null;
  const detail = errorMessage(health.error);
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-danger/25 bg-danger-soft px-4 py-1.5 text-xs text-danger">
      <div role="alert" className="flex min-w-0 items-center gap-2">
        <AlertTriangle size={13} aria-hidden="true" className="shrink-0" />
        <span className="font-medium">{t("バックエンドに接続できません")}</span>
        {detail && (
          <span className="min-w-0 truncate text-2xs opacity-80" title={detail}>
            {detail}
          </span>
        )}
      </div>
      <span className="flex-1" />
      <Button
        size="xs"
        variant="ghost"
        className="shrink-0 gap-1 text-danger hover:bg-danger/10 hover:text-danger"
        disabled={health.isFetching}
        onClick={() => void health.refetch()}
      >
        {health.isFetching ? (
          <Spinner size={11} />
        ) : (
          <RefreshCw size={11} aria-hidden="true" />
        )}
        {t("再試行")}
      </Button>
    </div>
  );
}
