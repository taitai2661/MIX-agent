/// Startup warning for the offline terminal sandbox escape hatch.
///
/// `MIXD_UNSANDBOXED_TERMINAL=1` is easy to leave in a shell profile. Without a
/// visible signal the user only learns about it from a tool approval or a
/// sandbox-related failure, so surface it once per launch until it is removed.
/// The banner links straight to the sandbox setting and can be dismissed for
/// the rest of the session once it has been read.

import { useState } from "react";
import { ShieldAlert, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { t } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { Button } from "@/components/ui/button";

/** Dismissal lasts for this window's lifetime, not forever: a fresh launch
 *  still surfaces the escape hatch until it is actually removed. */
let dismissedThisSession = false;

export function SandboxBanner() {
  const openSettings = useUi((s) => s.openSettings);
  const [dismissed, setDismissed] = useState(dismissedThisSession);
  const sandbox = useQuery({
    queryKey: ["sandbox_status"],
    queryFn: api.getSandboxStatus,
    // The escape hatch is process environment; it cannot change while the app
    // is running. Share the same no-refetch policy as the settings pane.
    staleTime: Infinity,
  });
  if (dismissed || !sandbox.data?.escape_hatch) return null;
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-warning/30 bg-warning-soft px-4 py-1.5 text-xs text-warning">
      {/* Live region covers the warning text only; both buttons stay outside
          it so focus changes do not re-announce the message. */}
      <div role="status" className="flex min-w-0 items-center gap-2">
        <ShieldAlert size={13} aria-hidden="true" className="shrink-0" />
        <span className="font-medium">
          {t("ターミナルのサンドボックスが無効です")}
        </span>
        <span className="min-w-0 truncate text-2xs opacity-80">
          {t(
            "MIXD_UNSANDBOXED_TERMINAL が設定されています。新しく起動するシェルは OS の書き込み隔離なしで実行されます。",
          )}
        </span>
      </div>
      <span className="flex-1" />
      <Button
        size="xs"
        variant="ghost"
        className="shrink-0 text-warning hover:bg-warning/10 hover:text-warning"
        onClick={() => openSettings("general")}
      >
        {t("設定を開く")}
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        className="shrink-0 text-warning hover:bg-warning/10 hover:text-warning"
        title={t("閉じる")}
        aria-label={t("閉じる")}
        onClick={() => {
          dismissedThisSession = true;
          setDismissed(true);
        }}
      >
        <X size={12} />
      </Button>
    </div>
  );
}
