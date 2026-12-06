import {
  Activity,
  CircleAlert,
  Gauge,
  GitBranch,
  Globe,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";
import { t } from "@/lib/i18n";
import {
  RIGHT_PANEL_TABS,
  isPanelAvailable,
  type RightPanelTab,
} from "@/lib/panelTabs";
import { chord } from "@/lib/platform";
import { useUi } from "@/lib/ui";
import { Kbd } from "@/components/layout";

const TAB_ICONS: Record<RightPanelTab, LucideIcon> = {
  activity: Activity,
  usage: Gauge,
  changes: GitBranch,
  problems: CircleAlert,
  browser: Globe,
  terminal: SquareTerminal,
};

/**
 * The browser's start page, shown instead of the native WebView while the tab
 * is blank. Each row opens one of the right-panel destinations, so the panel
 * switcher is reachable from the page the browser opens on.
 */
export function BrowserNewTabPage({
  onSelect,
}: {
  onSelect: (panel: RightPanelTab) => void;
}) {
  const surface = useUi((s) => s.surface);
  const tabs = RIGHT_PANEL_TABS.filter((tab) =>
    isPanelAvailable(tab.value, surface === "desktop-agent"),
  );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto bg-inset">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-3 px-6 py-10">
        <h1 className="m-0 text-sm font-medium text-fg">{t("表示パネル")}</h1>
        {tabs.map((tab) => {
          const Icon = TAB_ICONS[tab.value];
          return (
            <button
              key={tab.value}
              type="button"
              onClick={() => onSelect(tab.value)}
              className="flex h-12 shrink-0 items-center gap-3 rounded-lg border border-line bg-surface px-4 text-start text-sm text-fg transition-colors hover:border-line-strong hover:bg-elevated"
            >
              <span
                aria-hidden="true"
                className="grid size-6 shrink-0 place-items-center rounded-md bg-inset text-muted"
              >
                <Icon size={13} aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1 truncate">{t(tab.label)}</span>
              {tab.value === "browser" && (
                <Kbd>{chord("Mod", "Shift", "B")}</Kbd>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
