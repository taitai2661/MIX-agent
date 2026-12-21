import { Suspense, lazy, useEffect, useLayoutEffect, useState } from "react";
import { useUi } from "./lib/ui";
import { canFullView } from "./lib/panelTabs";
import { cn } from "./lib/cn";
import { t, useLanguage } from "./lib/i18n";
import { detectPlatformFromUa } from "./lib/platform";
import { normalizeTheme, storedTheme } from "./lib/theme";
import { useConversation, useGitStatus, useProjects } from "./lib/queries";
import { useSettingsAutosave, useSettingsForm } from "./lib/settings";
import { useUpdateBootstrap } from "./lib/updates";
import { markOnce } from "./lib/perf";

// The chat pane itself is split as well: the shell (sidebar, title bar,
// command palette) paints before the transcript/composer bundle is parsed, and
// the main chunk stays under the bundle budget in `vite.config.ts`.
const ChatPane = lazy(() =>
  import("./features/chat/ChatPane").then((m) => ({ default: m.ChatPane })),
);
// Secondary panes are code-split: the chat path (the startup view) must not
// wait on the agents/projects/schedules/settings/file-tree code. Each lands
// in its own chunk (see `manualChunks` in vite.config.ts).
const AgentsPane = lazy(() =>
  import("./features/agents/AgentsPane").then((m) => ({
    default: m.AgentsPane,
  })),
);
const ProjectsPane = lazy(() =>
  import("./features/projects/ProjectsPane").then((m) => ({
    default: m.ProjectsPane,
  })),
);
const SchedulesPane = lazy(() =>
  import("./features/schedules/SchedulesPane").then((m) => ({
    default: m.SchedulesPane,
  })),
);
const SettingsPane = lazy(() =>
  import("./features/settings/SettingsPane").then((m) => ({
    default: m.SettingsPane,
  })),
);
const FileTreePane = lazy(() =>
  import("./features/files/FileTreePane").then((m) => ({
    default: m.FileTreePane,
  })),
);
const ApprovalDrawer = lazy(() =>
  import("./features/tools/ApprovalDrawer").then((m) => ({
    default: m.ApprovalDrawer,
  })),
);
import { Sidebar } from "./features/shell/Sidebar";
import { RightPanel } from "./features/shell/RightPanel";
import { BrowserProvider } from "./features/browser/BrowserProvider";
import { Titlebar, VIEW_TITLES } from "./features/shell/Titlebar";
const CommandPalette = lazy(() =>
  import("./features/shell/CommandPalette").then((m) => ({
    default: m.CommandPalette,
  })),
);
import { HealthBanner } from "./features/shell/HealthBanner";
import { SandboxBanner } from "./features/shell/SandboxBanner";
import { QuitGuard } from "./features/shell/QuitGuard";
import { RecoveryBanner } from "./features/shell/RecoveryBanner";
const ShortcutHelp = lazy(() =>
  import("./features/shell/ShortcutHelp").then((m) => ({
    default: m.ShortcutHelp,
  })),
);
import { usePanelCap } from "./features/shell/usePanelCap";
const Onboarding = lazy(() =>
  import("./features/onboarding/Onboarding").then((m) => ({
    default: m.Onboarding,
  })),
);
import { useOnboardingGate } from "./features/onboarding/useOnboardingGate";
import {
  useAppShortcuts,
  useNewThread,
  useShellEvents,
} from "./features/shell/useShellEvents";
import { PaneErrorBoundary } from "./components/PaneErrorBoundary";
import { Spinner } from "./components/ui/spinner";
import { Toaster } from "./components/ui/toast";

/** Fallback while a code-split pane loads (see the `lazy` imports above). */
function PaneFallback() {
  return (
    <div
      className="flex min-h-0 flex-1 items-center justify-center"
      role="status"
      aria-busy="true"
    >
      <Spinner label={t("読み込み中…")} />
    </div>
  );
}

export function App() {
  // `t()` is a module-level lookup; subscribing here re-renders the whole tree
  // when the user changes the display language in Settings (previously only
  // components that happened to select `s.locale` from the UI store updated).
  useLanguage();
  const view = useUi((s) => s.view);
  const setView = useUi((s) => s.setView);
  const rightPanel = useUi((s) => s.rightPanel);
  const sidePanelMode = useUi((s) => s.sidePanelMode);
  const setSidePanelMode = useUi((s) => s.setSidePanelMode);
  const fileTreeOpen = useUi((s) => s.fileTreeOpen);
  const openSettings = useUi((s) => s.openSettings);
  const setTheme = useUi((s) => s.setTheme);
  const setLocale = useUi((s) => s.setLocale);
  const conversationId = useUi((s) => s.conversationId);
  const surface = useUi((s) => s.surface);

  useLayoutEffect(() => {
    // Tauri の WebView では UA が変わることがあり、UA  sniffing だけだと
    // macOS でも "other" になって traffic light とボタンが重なる。
    // plugin-os が使える時はそちらを正とする。
    let cancelled = false;
    document.documentElement.dataset.platform = detectPlatformFromUa(
      navigator.userAgent,
    );
    (async () => {
      try {
        const { platform } = await import("@tauri-apps/plugin-os");
        const os = await platform();
        if (!cancelled) {
          document.documentElement.dataset.platform =
            os === "macos" || os === "windows" || os === "linux" ? os : "other";
        }
      } catch {
        // ブラウザプレビュー等では plugin が無いので UA 判定のまま。
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Sync persisted settings (language/theme) once at boot. Later changes go
  // through the autosave/`useApplySettings`, which write both sides at once, so
  // this can no longer fight a language the user just picked in the sidebar.
  const settings = useSettingsForm();
  // One writer for every Settings control: changes save automatically after a
  // short debounce and offer an Undo toast. There is no header Save button,
  // unsaved dot, ⌘S, or leave-confirmation anymore — nothing can be left
  // unsaved by navigating away.
  useSettingsAutosave();
  useEffect(() => {
    const data = settings.data;
    if (!data) return;
    if (data.language === "ja" || data.language === "en") {
      const current = useUi.getState().locale;
      if (data.language !== current) setLocale(data.language);
    }
    const theme = normalizeTheme(data.theme);
    if (theme !== storedTheme()) setTheme(theme);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.data]);

  // Check, download and stage updates once at the app root. The install itself
  // happens in Rust when the user quits normally; nothing here restarts the
  // app.
  useUpdateBootstrap({
    autoCheck: settings.data?.auto_check_updates === true,
    autoDownload: settings.data?.auto_download_updates === true,
  });

  const startNewThread = useNewThread();
  // The sidebar, file tree and docked right panel are `shrink-0` panes with
  // drag handles; each remembers its own width. `panelCap` only clamps them on
  // narrow windows.
  const [shellRow, setShellRow] = useState<HTMLDivElement | null>(null);
  const panelBounds = usePanelCap(shellRow);
  // The wizard replaces the shell's render, but these hooks stay mounted. Keep
  // their side effects quiet while it is up: otherwise ⌘K during onboarding
  // silently opened the palette and it appeared the moment setup finished,
  // and native menu events changed surface/panel state behind the wizard.
  const onboarding = useOnboardingGate();
  const shellEnabled = onboarding.ready && !onboarding.show;
  useEffect(() => {
    if (shellEnabled) markOnce("shell-ready");
  }, [shellEnabled]);
  useShellEvents({
    newThread: () => {
      if (shellEnabled) startNewThread();
    },
    openView: (target) => {
      if (shellEnabled) setView(target);
    },
    openSettingsTab: (tab) => {
      if (shellEnabled) openSettings(tab);
    },
  });
  useAppShortcuts(shellEnabled);

  // Mount the overlays only after they are first opened, so their code
  // (and the search/index bundle behind the palette) stays out of the initial
  // chunk.
  const paletteOpen = useUi((s) => s.paletteOpen);
  const approvalsOpen = useUi((s) => s.approvalsOpen);
  const shortcutsOpen = useUi((s) => s.shortcutsOpen);
  const activeProjectId = useUi((s) => s.activeProjectId);
  const activeConversation = useConversation(conversationId);
  const projects = useProjects();
  const activeProject =
    projects.data?.find((p) => p.id === activeProjectId) ?? null;
  const git = useGitStatus(
    surface === "desktop-agent" ? (activeProject?.rootPath ?? null) : null,
  );
  const changedFiles =
    git.data?.available === true ? git.data.entries.length : 0;
  const threadTitle = activeConversation.data?.title;
  const agentSurface = surface === "desktop-agent";
  // Full view only exists while the current surface can show the active
  // panel. Keeping the derived check here (instead of a persisted flag alone)
  // makes a stale "full" left over from another surface fall back to split
  // instead of hiding the chat behind the usage panel.
  const fullViewAvailable =
    view === "chat" && canFullView(rightPanel, agentSurface);
  const panelFull = fullViewAvailable && sidePanelMode === "full";

  useEffect(() => {
    if (sidePanelMode !== "full" || fullViewAvailable) return;
    setSidePanelMode("split");
  }, [fullViewAvailable, setSidePanelMode, sidePanelMode]);

  // Every hook above runs unconditionally; only the *render* is replaced. A
  // conditional hook call would put the shell's queries out of step with the
  // wizard's for as long as it is on screen.
  //
  // While the gate is undecided nothing is rendered at all. Showing the shell
  // and then replacing it a frame later is the one thing that looks like a bug,
  // and the wait is a single IPC round trip.
  if (!onboarding.ready) {
    return (
      <div className="flex h-full items-center justify-center bg-bg">
        <Spinner label={t("読み込み中…")} />
      </div>
    );
  }

  if (onboarding.show) {
    return (
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center bg-bg">
            <Spinner label={t("読み込み中…")} />
          </div>
        }
      >
        <Onboarding
          onComplete={onboarding.complete}
          onDefer={onboarding.complete}
        />
      </Suspense>
    );
  }

  // Full view morphs any right-panel tab into the centre column. The sidebar
  // stays; the tab strip moves with the panel, so switching tabs does not close
  // the workspace panel. The browser is the only tab that needs a native
  // WebView, but activity/usage/changes benefit from the same room to breathe.
  // `panelFull` is derived above, before the onboarding gate's early returns.

  return (
    <BrowserProvider>
      <div className="relative flex h-full min-w-0 flex-col bg-bg">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:absolute focus:top-1 focus:left-1 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-1.5 focus:text-sm focus:shadow-pop"
          onClick={(e) => {
            e.preventDefault();
            document.getElementById("main-content")?.focus();
          }}
        >
          {t("メインコンテンツへ移動")}
        </a>
        <Titlebar
          autoCheck={settings.data?.auto_check_updates === true}
          threadTitle={threadTitle}
          agentSurface={agentSurface}
          activeProject={activeProject}
          changedFiles={changedFiles}
        />

        <HealthBanner />
        <SandboxBanner />
        <RecoveryBanner />
        <QuitGuard />

        <div ref={setShellRow} className="relative flex min-h-0 min-w-0 flex-1">
          <Sidebar cap={panelBounds.cap} />
          <main
            id="main-content"
            tabIndex={-1}
            aria-label={
              view === "chat"
                ? (threadTitle ??
                  (agentSurface ? t("エージェント") : t("チャット")))
                : t(VIEW_TITLES[view])
            }
            className={cn(
              "flex min-w-0 flex-1 flex-col bg-bg outline-none",
              // In full view the right panel takes this column over. Hiding the
              // main landmark instead of unmounting it keeps the chat (composer draft,
              // scroll position) alive across the transition.
              panelFull && "hidden",
            )}
          >
            {/* The menu / shortcut path goes through `newThread` and creates the
              conversation on first send, so there is no request to fail here. */}
            <div className="flex min-h-0 flex-1 flex-row">
              {view === "chat" && agentSurface && fileTreeOpen && (
                <Suspense fallback={<PaneFallback />}>
                  <FileTreePane cap={panelBounds.cap} />
                </Suspense>
              )}
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                {view === "chat" && (
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                    <Suspense fallback={<PaneFallback />}>
                      <ChatPane />
                    </Suspense>
                  </div>
                )}
                {view !== "chat" && (
                  <Suspense fallback={<PaneFallback />}>
                    {view === "agents" && <AgentsPane />}
                    {view === "projects" && <ProjectsPane />}
                    {view === "schedules" && <SchedulesPane />}
                    {view === "settings" && (
                      <PaneErrorBoundary name="SettingsPane" resetKeys={[view]}>
                        <SettingsPane />
                      </PaneErrorBoundary>
                    )}
                  </Suspense>
                )}
              </div>
            </div>
          </main>
          {view === "chat" && (
            <PaneErrorBoundary
              name="RightPanel"
              resetKeys={[view, agentSurface]}
            >
              <RightPanel
                rightMax={panelBounds.rightMax}
                rowWidth={panelBounds.rowWidth}
                changedFiles={changedFiles}
              />
            </PaneErrorBoundary>
          )}
        </div>
        {approvalsOpen && (
          <Suspense fallback={null}>
            <ApprovalDrawer />
          </Suspense>
        )}
        {paletteOpen && (
          <Suspense fallback={null}>
            <CommandPalette />
          </Suspense>
        )}
        {shortcutsOpen && (
          <Suspense fallback={null}>
            <ShortcutHelp />
          </Suspense>
        )}
        <Toaster />
      </div>
    </BrowserProvider>
  );
}
