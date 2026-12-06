import { ShieldAlert } from "lucide-react";
import { useUi } from "@/lib/ui";
import { t, tf } from "@/lib/i18n";
import { usePendingApprovals } from "@/lib/queries";
import { Button } from "@/components/ui/button";

/** Header chip that makes a blocked run visible from any view. */
export function ApprovalIndicator() {
  const approvalsOpen = useUi((s) => s.approvalsOpen);
  const setApprovalsOpen = useUi((s) => s.setApprovalsOpen);
  const approvals = usePendingApprovals();
  const count = approvals.data?.length ?? 0;
  if (!count) return null;
  const label = tf("承認待ちが{count}件あります", { count });
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => setApprovalsOpen(!approvalsOpen)}
      title={label}
      aria-label={label}
      aria-pressed={approvalsOpen}
      className="gap-1 border border-warning/40 bg-warning-soft text-warning hover:bg-warning/20"
    >
      <ShieldAlert size={14} aria-hidden="true" />
      <span className="tabular-nums">{count}</span>
      <span className="hidden sm:inline">{t("承認待ち")}</span>
    </Button>
  );
}
