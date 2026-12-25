import { HistoryButton } from "./HistoryButton";
import {
  MoreHorizontal,
  FolderTree,
  PanelLeft,
  PanelRight,
  Search,
} from "lucide-react";
import { useUi, type View } from "@/lib/ui";
import { t, tf } from "@/lib/i18n";
import { chord } from "@/lib/platform";
import { isPanelAvailable, RIGHT_PANEL_TABS } from "@/lib/panelTabs";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ActiveRunsIndicator } from "./ActiveRunsIndicator";
import { ApprovalIndicator } from "./ApprovalIndicator";
import { StatusMenu } from "./StatusMenu";
import { SurfaceSwitcher } from "./SurfaceSwitcher";
import { WindowControls } from "./WindowControls";

export const VIEW_TITLES: Record<View, string> = {
  chat: "チャット",
  agents: "エージェント設定",
  projects: "プロジェクト",
  schedules: "スケジュール",
  settings: "設定",
};

export interface TitlebarProps {
  autoCheck: boolean;
  projectName?: string;
  threadTitle: string | undefined;
  agentSurface: boolean;
}

/** App title bar: sidebar toggle, surface switcher, thread title, search,
 * status/approval chips, file tree and window controls. Panel tabs live in
 * the right panel's own `UnifiedTabStrip`; the panel menu here opens docked
 * surfaces while the panel is closed. Extracted from `App.tsx` so the shell
 * root stays focused on view routing. */
export function Titlebar({
  autoCheck,
  projectName,
  threadTitle,
  agentSurface,
}: TitlebarProps) {
  const view = useUi((s) => s.view);
  const sidebarOpen = useUi((s) => s.sidebarOpen);
  const toggleSidebar = useUi((s) => s.toggleSidebar);
  const openBrowserPanel = useUi((s) => s.openBrowserPanel);
  const requestBrowserNewTab = useUi((s) => s.requestBrowserNewTab);
  const fileTreeOpen = useUi((s) => s.fileTreeOpen);
  const toggleFileTree = useUi((s) => s.toggleFileTree);
  const setPaletteOpen = useUi((s) => s.setPaletteOpen);
  const setRightPanel = useUi((s) => s.setRightPanel);
  const panelSurfaces = RIGHT_PANEL_TABS.filter((tab) =>
    isPanelAvailable(tab.value, agentSurface),
  );

  const openStartPage = () => {
    openBrowserPanel("user");
    // The browser panel is lazy and unmounts after its close animation. Queue
    // the new tab in the store so it survives until that panel mounts again;
    // a window event fired here would have no listener yet.
    requestBrowserNewTab();
  };

  return (
    <header
      className="app-titlebar relative z-20 flex h-titlebar shrink-0 items-center gap-1.5 bg-bg-veil px-3 backdrop-blur-md"
      data-tauri-drag-region="deep"
    >
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={toggleSidebar}
        title={`${t("サイドバーの表示切り替え")} · ${chord("Mod", "B")}`}
        aria-label={t("サイドバーの表示切り替え")}
        aria-pressed={sidebarOpen}
      >
        <PanelLeft size={16} className={sidebarOpen ? "" : "rotate-180"} />
      </Button>
      <div
        role="group"
        aria-label={t("移動")}
        className="flex shrink-0 items-center gap-0.5"
      >
        <HistoryButton back titles={VIEW_TITLES} />
        <HistoryButton titles={VIEW_TITLES} />
      </div>
      <SurfaceSwitcher />
      <span className="mx-0.5 h-4 w-px shrink-0 bg-line" aria-hidden="true" />
      {/* Not an `<h1>`: each page owns the document's single heading. This is
          just the current thread/page name in the chrome. */}
      <div className="min-w-0 flex-1 truncate text-center text-sm font-medium text-fg">
        {view === "chat" && agentSurface && projectName && (
          <span className="text-muted">
            {projectName} <span className="mx-1 text-faint">/</span>{" "}
          </span>
        )}
        {view === "chat"
          ? (threadTitle ?? (agentSurface ? t("エージェント") : t("チャット")))
          : t(VIEW_TITLES[view])}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => setPaletteOpen(true)}
          aria-label={t("スレッド・メッセージ・コマンドを検索…")}
          aria-keyshortcuts="meta+k ctrl+k"
          title={`${t("コマンドパレット")} · ${chord("Mod", "K")}`}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors duration-(--duration-feedback) hover:bg-hover hover:text-fg"
        >
          <Search size={16} aria-hidden="true" />
        </button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              title={t("パネルを開く")}
              aria-label={t("パネルを開く")}
            >
              <MoreHorizontal size={16} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            <DropdownMenuLabel>{t("パネルを開く")}</DropdownMenuLabel>
            {panelSurfaces.map((panel) => (
              <DropdownMenuItem
                key={panel.value}
                onSelect={() => setRightPanel(panel.value)}
              >
                <span className="flex-1">{t(panel.label)}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <ActiveRunsIndicator />
        <StatusMenu autoCheck={autoCheck} />
        <ApprovalIndicator />

        {view === "chat" && agentSurface && (
          <div className="flex items-center gap-1 border-s border-line ps-1.5">
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={toggleFileTree}
              title={`${t("ファイルツリー")} · ${chord("Mod", "Shift", "E")}`}
              aria-label={t("ファイルツリー")}
              aria-pressed={fileTreeOpen}
            >
              <FolderTree size={16} />
            </Button>
          </div>
        )}
        {/* The browser is an agent-only panel target (`panelTabs.ts`): on the
            chat surface RightPanel replaces it with usage. Keep the shortcut
            on the surface where it can actually open, as the old menu did. */}
        {view === "chat" && agentSurface && (
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={openStartPage}
            title={tf("ブラウザを新しいタブで開く", {})}
            aria-label={tf("ブラウザを新しいタブで開く", {})}
          >
            <PanelRight size={16} />
          </Button>
        )}
        <WindowControls />
      </div>
    </header>
  );
}
