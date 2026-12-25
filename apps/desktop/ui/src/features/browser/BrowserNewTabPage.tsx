import { type FormEvent, useState } from "react";
import {
  Activity,
  ChevronUp,
  CircleAlert,
  ClipboardCheck,
  Gauge,
  GitBranch,
  Globe,
  MoreHorizontal,
  Search,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";
import { t } from "@/lib/i18n";
import {
  RIGHT_PANEL_TABS,
  isPanelAvailable,
  type RightPanelTab,
} from "@/lib/panelTabs";
import { useUi } from "@/lib/ui";
import { normalizeAddress } from "./BrowserToolbar";

const TAB_ICONS: Record<RightPanelTab, LucideIcon> = {
  activity: Activity,
  usage: Gauge,
  changes: GitBranch,
  problems: CircleAlert,
  browser: Globe,
  terminal: SquareTerminal,
  review: ClipboardCheck,
};

/**
 * The browser's start page. The search field navigates the active page just
 * like the omnibox, while the "開く" tiles open right-panel destinations —
 * including Activity — so every panel is reachable from the browser's landing
 * page.
 */
export function BrowserNewTabPage({
  onSelect,
  onNavigate,
}: {
  onSelect: (panel: RightPanelTab) => void;
  onNavigate: (url: string) => void;
}) {
  const surface = useUi((s) => s.surface);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const tabs = RIGHT_PANEL_TABS.filter((tab) =>
    isPanelAvailable(tab.value, surface === "desktop-agent"),
  );

  const primary: RightPanelTab[] = ["activity", "changes", "terminal", "usage"];
  const ordered = [
    ...primary.flatMap((kind) => tabs.filter((tab) => tab.value === kind)),
    ...tabs.filter((tab) => !primary.includes(tab.value)),
  ];

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const url = normalizeAddress(query);
    if (!url) return;
    setQuery("");
    onNavigate(url);
  };

  return (
    <div className="@container flex h-full min-h-0 flex-col overflow-y-auto bg-surface px-4 py-6">
      <div className="mx-auto my-auto w-full max-w-xl">
        <form onSubmit={submit} className="w-full max-w-xl">
          <div className="flex h-12 items-center gap-3 rounded-full border border-line bg-inset px-5 shadow-xs transition-colors focus-within:border-brand focus-within:ring-2 focus-within:ring-focus-solid/70">
            <Search
              size={16}
              className="shrink-0 text-muted"
              aria-hidden="true"
            />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label={t("ファイルを検索するか、URL を入力")}
              placeholder={t("ファイルを検索するか、URL を入力")}
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-muted"
            />
          </div>
        </form>

        <section className="mt-8">
          <div className="mb-3 flex items-center justify-between px-1">
            <h2 className="m-0 text-xs font-medium text-muted">{t("開く")}</h2>
            {ordered.length > 4 && (
              <button
                type="button"
                className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover"
                aria-expanded={expanded}
                aria-label={
                  expanded ? t("折りたたむ") : t("すべてのパネルを表示")
                }
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? (
                  <ChevronUp size={16} />
                ) : (
                  <MoreHorizontal size={16} />
                )}
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 @min-[28rem]:grid-cols-4">
            {(expanded ? ordered : ordered.slice(0, 4)).map((tab) => {
              const Icon = TAB_ICONS[tab.value];
              return (
                <button
                  key={tab.value}
                  type="button"
                  onClick={() => onSelect(tab.value)}
                  className="flex h-22 min-w-0 flex-col justify-between rounded-xl bg-inset p-3 text-start transition-colors hover:bg-hover"
                >
                  <span
                    aria-hidden="true"
                    className="grid size-5 shrink-0 place-items-center text-fg"
                  >
                    <Icon size={14} />
                  </span>
                  <span className="truncate text-xs font-medium text-fg">
                    {t(tab.label)}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
