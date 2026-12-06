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
import { t } from "@/lib/i18n";
import { useUi, WIDE_RIGHT_PANEL_WIDTH } from "@/lib/ui";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/**
 * Right-panel chrome: full/split, width preset, docked/overlay and close.
 *
 * Panel destinations live in the always-visible `PanelTabStrip` below the
 * titlebar, so this bar owns state controls only — it no longer duplicates the
 * tab strip. One tablist in the app keeps selection, focus and ARIA state in a
 * single place.
 */
export function RightPanelHeader() {
  const closeRightPanel = useUi((s) => s.closeRightPanel);
  const sidePanelMode = useUi((s) => s.sidePanelMode);
  const toggleSidePanelMode = useUi((s) => s.toggleSidePanelMode);
  const toggleDocked = useUi((s) => s.toggleRightPanelDocked);
  const isDocked = useUi((s) => s.rightPanelDocked);
  const rightPanelWidth = useUi((s) => s.rightPanelWidth);
  const toggleRightPanelWidth = useUi((s) => s.toggleRightPanelWidth);

  const isFull = sidePanelMode === "full";
  const isWide = rightPanelWidth >= WIDE_RIGHT_PANEL_WIDTH;

  return (
    <header
      data-right-panel-chrome
      className="flex h-titlebar shrink-0 items-center justify-end gap-0.5 border-b border-line bg-bg/85 px-2 backdrop-blur-md"
    >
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
                <PanelRight size={13} className="text-brand" />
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
