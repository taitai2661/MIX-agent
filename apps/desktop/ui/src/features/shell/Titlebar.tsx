import {
  Activity,
  Folder,
  FolderTree,
  PanelLeft,
  PanelRight,
  Search,
} from "lucide-react";
import { useUi, type View } from "@/lib/ui";
import { t, tf } from "@/lib/i18n";
import { chord } from "@/lib/platform";
import type { ProjectView } from "@/lib/types";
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
  threadTitle: string | undefined;
  agentSurface: boolean;
  activeProject: ProjectView | null;
  changedFiles: number;
}

/** App title bar: sidebar toggle, surface switcher, thread title, search,
 * status/approval chips, file tree and window controls. Panel tabs live in
 * the right panel's own `UnifiedTabStrip`; the panel menu here opens docked
 * surfaces while the panel is closed. Extracted from `App.tsx` so the shell
 * root stays focused on view routing. */
export function Titlebar({
  autoCheck,
  threadTitle,
  agentSurface,
  activeProject,
  changedFiles,
}: TitlebarProps) {
  const view = useUi((s) => s.view);
  const setView = useUi((s) => s.setView);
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
      className="app-titlebar relative z-20 flex h-titlebar shrink-0 items-center gap-1.5 border-b border-line bg-bg-veil px-3 backdrop-blur-md"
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
      <SurfaceSwitcher />
      <span className="mx-0.5 h-4 w-px shrink-0 bg-line" aria-hidden="true" />
      {/* Not an `<h1>`: each page owns the document's single heading. This is
          just the current thread/page name in the chrome. */}
      <div className="min-w-0 flex-1 truncate text-sm font-medium text-fg">
        {view === "chat"
          ? (threadTitle ?? (agentSurface ? t("エージェント") : t("チャット")))
          : t(VIEW_TITLES[view])}
        {view === "chat" &&
          agentSurface &&
          (activeProject ? (
            <button
              type="button"
              onClick={() => setView("projects")}
              className="ms-2 hidden max-w-48 truncate align-middle text-xs font-normal text-faint hover:text-fg hover:bg-hover px-1.5 py-0.5 rounded-md transition-colors sm:inline-flex items-center gap-1"
              title={`${t("プロジェクトを変更")}: ${activeProject.rootPath ?? activeProject.name}`}
            >
              <span className="text-line">·</span>
              <Folder size={11} className="text-muted shrink-0" />
              <span className="truncate">{activeProject.name}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setView("projects")}
              className="ms-2 hidden truncate align-middle text-2xs font-normal text-warning hover:text-warning/80 hover:bg-warning-soft px-1.5 py-0.5 rounded-md border border-warning/30 transition-colors sm:inline-flex items-center gap-1"
              title={t("プロジェクトを選択")}
            >
              <span className="text-line">·</span>
              <span>{t("プロジェクト未選択")}</span>
            </button>
          ))}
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
          <Search size={13} aria-hidden="true" />
        </button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              title={t("パネルを開く")}
              aria-label={t("パネルを開く")}
            >
              <Activity size={16} />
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

        {view === "chat" && (
          <div className="flex items-center gap-1 border-s border-line ps-1.5">
            {agentSurface && (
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
            )}
          </div>
        )}
        {/* The browser is an agent-only panel target (`panelTabs.ts`): on the
            chat surface RightPanel replaces it with usage. Keep the shortcut
            on the surface where it can actually open, as the old menu did. */}
        {view === "chat" && agentSurface && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="relative"
            onClick={openStartPage}
            title={tf("ブラウザを新しいタブで開く", {})}
            aria-label={tf("ブラウザを新しいタブで開く", {})}
          >
            <PanelRight size={16} />
            {changedFiles > 0 && (
              <span
                aria-hidden="true"
                className="absolute -top-0.5 -right-0.5 grid min-w-3.5 place-items-center rounded-full bg-fg px-0.5 font-mono text-3xs leading-none text-bg"
              >
                {changedFiles > 99 ? "99+" : changedFiles}
              </span>
            )}
          </Button>
        )}
        <WindowControls />
      </div>
    </header>
  );
}
