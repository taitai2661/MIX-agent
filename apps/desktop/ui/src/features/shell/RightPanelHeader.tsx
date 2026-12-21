import {
  Columns2,
  Expand,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  PanelRight,
  Shrink,
  X,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { isPanelAvailable, RIGHT_PANEL_TABS } from "@/lib/panelTabs";
import { useUi, WIDE_RIGHT_PANEL_WIDTH } from "@/lib/ui";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** The observation surfaces that belong to the sidebar, not to the top tab
 *  strip (DSH keeps these as one docking surface per session). */
const PANEL_SURFACES = ["activity", "usage", "changes", "problems"] as const;

/**
 * Right-panel chrome: docked observation surfaces plus full/split, width
 * preset, docked/overlay and close.
 *
 * Browser/terminal/review tabs live in the `UnifiedTabStrip` docked directly
 * above this header; these four are buttons with `aria-pressed`, not a second
 * tablist, so focus and ARIA state remain unambiguous when the panel is an
 * overlay dialog.
 */
export function RightPanelHeader() {
  const closeRightPanel = useUi((s) => s.closeRightPanel);
  const setRightPanel = useUi((s) => s.setRightPanel);
  const rightPanel = useUi((s) => s.rightPanel);
  const sidePanelMode = useUi((s) => s.sidePanelMode);
  const surface = useUi((s) => s.surface);
  const toggleSidePanelMode = useUi((s) => s.toggleSidePanelMode);
  const toggleDocked = useUi((s) => s.toggleRightPanelDocked);
  const isDocked = useUi((s) => s.rightPanelDocked);
  const rightPanelWidth = useUi((s) => s.rightPanelWidth);
  const toggleRightPanelWidth = useUi((s) => s.toggleRightPanelWidth);

  const isFull = sidePanelMode === "full";
  const isWide = rightPanelWidth >= WIDE_RIGHT_PANEL_WIDTH;
  const isAgentSurface = surface === "desktop-agent";
  const surfaces = PANEL_SURFACES.filter((value) =>
    isPanelAvailable(value, isAgentSurface),
  );
  const labelOf = (value: string) =>
    RIGHT_PANEL_TABS.find((tab) => tab.value === value)?.label ?? value;

  return (
    <header
      data-right-panel-chrome
      className="flex h-titlebar shrink-0 items-center gap-1 border-b border-line bg-bg-veil px-2 backdrop-blur-md"
    >
      <div
        role="group"
        aria-label={t("パネルを切り替え")}
        className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {surfaces.map((value) => (
          <Button
            key={value}
            size="sm"
            variant="ghost"
            aria-pressed={rightPanel === value}
            onClick={() => setRightPanel(value)}
            className={cn(
              "shrink-0 text-2xs",
              rightPanel === value && "bg-active text-fg",
            )}
          >
            {t(labelOf(value))}
          </Button>
        ))}
      </div>
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={toggleSidePanelMode}
        title={isFull ? t("スプリット表示に戻す") : t("フル表示")}
        aria-label={isFull ? t("スプリット表示に戻す") : t("フル表示")}
        aria-pressed={isFull}
      >
        {isFull ? <Shrink size={13} /> : <Expand size={13} />}
      </Button>
      {!isFull && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              title={t("パネルの表示設定")}
              aria-label={t("パネルの表示設定")}
            >
              <MoreHorizontal size={15} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-52">
            <DropdownMenuLabel>{t("パネルの表示設定")}</DropdownMenuLabel>
            <DropdownMenuItem onSelect={toggleRightPanelWidth}>
              {isWide ? (
                <Minimize2 size={13} className="text-muted" />
              ) : (
                <Maximize2 size={13} className="text-muted" />
              )}
              <span className="flex-1">
                {isWide ? t("標準幅に戻す") : t("パネル幅を拡大")}
              </span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={toggleDocked}>
              {isDocked ? (
                <PanelRight size={13} className="text-muted" />
              ) : (
                <Columns2 size={13} className="text-muted" />
              )}
              <span className="flex-1">
                {isDocked
                  ? t("オーバーレイ表示に切り替え")
                  : t("右側に固定表示")}
              </span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={closeRightPanel}
        title={t("閉じる")}
        aria-label={t("閉じる")}
      >
        <X size={14} />
      </Button>
    </header>
  );
}
