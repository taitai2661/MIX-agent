import { Download, Keyboard, ShieldAlert } from "lucide-react";
import { useUi } from "@/lib/ui";
import { t, tf } from "@/lib/i18n";
import { useHealth } from "@/lib/health";
import { useUpdateCheck, useUpdateStore } from "@/lib/updates";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { StatusDot } from "@/components/ui/status";

export function StatusMenu({ autoCheck }: { autoCheck: boolean }) {
  const openSettings = useUi((s) => s.openSettings);
  const setShortcutsOpen = useUi((s) => s.setShortcutsOpen);
  const health = useHealth();
  const check = useUpdateCheck(autoCheck);
  const pending = useUpdateStore((s) => s.pending);
  const phase = useUpdateStore((s) => s.phase);
  const update = check.data;
  const state = health.isError
    ? "error"
    : health.data?.status === "ok"
      ? "ok"
      : "unknown";
  const label =
    state === "ok"
      ? t("正常")
      : state === "error"
        ? t("接続エラー")
        : t("確認中");
  const updateLabel = pending
    ? tf("v{version} を適用待ち", { version: pending.version })
    : phase === "downloading"
      ? t("更新をダウンロード中…")
      : update
        ? tf("v{version} が利用可能です", { version: update.version })
        : "";
  const hasUpdate = updateLabel.length > 0;
  const summary = hasUpdate
    ? `${t("ヘルス")}: ${label} · ${updateLabel}`
    : `${t("ヘルス")}: ${label}`;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="relative"
          title={summary}
          aria-label={summary}
        >
          <StatusDot
            tone={
              state === "ok"
                ? "success"
                : state === "error"
                  ? "danger"
                  : "warning"
            }
            label={`${t("ヘルス")}: ${label}`}
            className="px-1"
          />
          {hasUpdate && (
            <span
              aria-hidden="true"
              className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-brand"
            />
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56">
        <DropdownMenuLabel>{t("ステータス")}</DropdownMenuLabel>
        <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-fg">
          <StatusDot
            tone={
              state === "ok"
                ? "success"
                : state === "error"
                  ? "danger"
                  : "warning"
            }
            label=""
          />
          <span className="flex-1">
            {t("ヘルス")}: {label}
          </span>
        </div>
        <DropdownMenuItem onSelect={() => openSettings("diagnostics")}>
          <ShieldAlert size={13} className="text-muted" aria-hidden="true" />
          <span className="flex-1">{t("診断を開く")}</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setShortcutsOpen(true)}>
          <Keyboard size={13} className="text-muted" aria-hidden="true" />
          <span className="flex-1">{t("ショートカット一覧")}</span>
        </DropdownMenuItem>
        {hasUpdate && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => openSettings("updates")}>
              <Download size={13} className="text-brand" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{updateLabel}</span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
