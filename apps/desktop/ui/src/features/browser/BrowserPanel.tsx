import { useEffect, useRef, useState } from "react";
import { Globe } from "lucide-react";
import { t } from "@/lib/i18n";
import { DEFAULT_BROWSER_PANEL_RATIO, useUi } from "@/lib/ui";
import { useRunEvents } from "@/lib/runStore";
import type { RightPanelTab } from "@/lib/panelTabs";
import { useConfirm } from "@/components/ui/dialog";
import { BrowserNewTabPage } from "./BrowserNewTabPage";
import { BrowserSurface } from "./BrowserSurface";
import { BrowserToolbar } from "./BrowserToolbar";
import { useModalOccludesBrowser } from "./useBrowserOcclusion";
import { useBrowser } from "./BrowserProvider";

/**
 * The thread side-panel browser. The page is a native Tauri child WebView;
 * React owns only the tab strip, the omnibox and the surface rectangle.
 */
export function BrowserPanel() {
  const workspaceId = useUi((s) => s.workspaceId);
  const openedBy = useUi((s) => s.browserOpenedBy);
  const pendingNewTab = useUi((s) => s.pendingNewTab);
  const consumeBrowserNewTab = useUi((s) => s.consumeBrowserNewTab);
  const autoOpen = useUi((s) => s.browserAutoOpen);
  const setBrowserAutoOpen = useUi((s) => s.setBrowserAutoOpen);
  const openSettings = useUi((s) => s.openSettings);
  const conversationId = useUi((s) => s.conversationId);
  const setRightPanelRatio = useUi((s) => s.setRightPanelRatio);
  const setRightPanel = useUi((s) => s.setRightPanel);
  const [width, setWidth] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const [actual, setActual] = useState(0);
  useEffect(() => {
    if (!viewport.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setActual(Math.round(entry.contentRect.width));
    });
    observer.observe(viewport.current);
    return () => observer.disconnect();
  }, [workspaceId]);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const { confirm, dialog } = useConfirm();

  const browserToolRunning = useRunEvents((s) => {
    if (!conversationId) return false;
    return (
      s.byConversation[conversationId]?.timeline.tools.some(
        (tool) => tool.name === "browser" && tool.status === "running",
      ) ?? false
    );
  });

  const browser = useBrowser();
  const setSurfaceBounds = browser.setSurfaceBounds;
  // A fresh tab renders a React start page instead of the blank native page.
  const isNewTab = !browser.page.url || browser.page.url === "about:blank";

  const newTabRef = useRef(browser.newTab);
  newTabRef.current = browser.newTab;
  // ⌘T only fires while the pane is visible, so a window event still reaches
  // its mounted listener. Requests made while the pane is closed/unmounted are
  // queued in the store instead and consumed on mount (or when the token goes
  // up while the closing pane is still painted).
  useEffect(() => {
    const onNewTab = () => {
      void newTabRef.current();
    };
    window.addEventListener("mix:browser-new-tab", onNewTab);
    return () => window.removeEventListener("mix:browser-new-tab", onNewTab);
  }, []);
  useEffect(() => {
    if (pendingNewTab === 0) return;
    consumeBrowserNewTab();
    void newTabRef.current();
  }, [pendingNewTab, consumeBrowserNewTab]);

  // The page is a native child WebView that always paints above HTML: no
  // CSS overlay can dim or cover it. Hide it while anything that must paint
  // above the page is open — the panel's own menu/confirm (`overlayOpen`),
  // any app-wide modal dialog (model picker, palette, settings confirm…,
  // observed via the dialog overlay marker), or the non-modal approval
  // drawer that slides over the right edge.
  const modalOccludes = useModalOccludesBrowser();
  const approvalsOpen = useUi((s) => s.approvalsOpen);
  const paletteOpen = useUi((s) => s.paletteOpen);
  const shortcutsOpen = useUi((s) => s.shortcutsOpen);
  const occluded =
    overlayOpen ||
    modalOccludes ||
    approvalsOpen ||
    paletteOpen ||
    shortcutsOpen;

  // The native WebView owns most of the screen; hide it while a React menu or
  // confirmation dialog needs to paint above the page. `BrowserSurface` also
  // reports `visible`, so this effect only notifies Rust when the occluded
  // state flips — including back to `visible: true` — and stays in sync with
  // `BrowserSurface visible={!occluded}`.
  const prevVisibleRef = useRef<boolean | null>(null);
  useEffect(() => {
    const visible = !occluded && !isNewTab;
    if (prevVisibleRef.current === visible) return;
    prevVisibleRef.current = visible;
    const node = document.querySelector("[data-browser-surface]");
    if (!node) return;
    const rect = node.getBoundingClientRect();
    setSurfaceBounds({
      x: rect.x,
      y: rect.y,
      width: Math.max(1, rect.width),
      height: Math.max(1, rect.height),
      visible,
    });
  }, [setSurfaceBounds, occluded, isNewTab]);

  const clearData = async () => {
    if (!workspaceId) return;
    setOverlayOpen(true);
    const ok = await confirm({
      title: t("このブラウザの閲覧データを削除しますか？"),
      description: t(
        "Cookie・localStorage・キャッシュが消えます。開いているタブも閉じます。",
      ),
      confirmLabel: t("削除"),
      tone: "danger",
    });
    setOverlayOpen(false);
    if (!ok) return;
    try {
      await browser.clearData();
    } catch {
      // The error is surfaced by the hook on the next info refresh.
    }
  };

  const selectPanel = (panel: RightPanelTab) => {
    if (panel === "browser") {
      window.dispatchEvent(new CustomEvent("mix:browser-focus-address"));
      return;
    }
    setRightPanel(panel);
  };

  if (!workspaceId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted">
        <Globe size={16} className="text-faint" />
        <p className="m-0">{t("スレッドを開始するとブラウザを使えます。")}</p>
      </div>
    );
  }

  return (
    <div data-browser-pane className="flex h-full min-h-0 flex-col bg-bg">
      <BrowserToolbar
        browser={browser}
        workspaceId={workspaceId}
        agentBusy={browserToolRunning}
        autoOpen={autoOpen}
        autoFocusAddress={openedBy === "user"}
        onToggleAutoOpen={() => setBrowserAutoOpen(!autoOpen)}
        onResetRatio={() => setRightPanelRatio(DEFAULT_BROWSER_PANEL_RATIO)}
        onClearData={() => void clearData()}
        onOpenSettings={() => openSettings("browser")}
        onMenuOpenChange={setOverlayOpen}
      />
      {!isNewTab && (
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-2 py-1 text-xs text-muted">
          <select
            aria-label={t("表示幅")}
            value={width}
            onChange={(e) => setWidth(Number(e.target.value))}
          >
            <option value={0}>{t("利用可能な幅")}</option>
            <option value={390}>{t("スマホ")} · 390</option>
            <option value={768}>{t("タブレット")} · 768</option>
            <option value={1280}>PC · 1280</option>
          </select>
          <span>{actual}px</span>
          {actual > 0 && width > actual && (
            <span>{t("パネルを広げてください")}</span>
          )}
        </div>
      )}
      <div
        ref={viewport}
        style={{ maxWidth: width && !isNewTab ? width : undefined }}
        className="relative mx-auto flex w-full min-h-0 flex-1"
      >
        <BrowserSurface
          setBounds={setSurfaceBounds}
          visible={!occluded && !isNewTab}
        />
        {isNewTab && (
          <div className="absolute inset-0 z-10">
            <BrowserNewTabPage
              onSelect={selectPanel}
              onNavigate={(url) => void browser.navigate(url)}
            />
          </div>
        )}
      </div>
      {browser.error && (
        <p className="m-0 border-t border-line bg-bg px-2 py-1 text-xs text-danger">
          {browser.error} {navigationHint(browser.error)}
        </p>
      )}
      {dialog}
    </div>
  );
}

export function navigationHint(message: string) {
  if (/connection refused|connection_refused|ECONNREFUSED|-1004/i.test(message))
    return t("サーバーの起動状態とポート番号を確認してください。");
  if (/name_not_resolved|ENOTFOUND|DNS|cannot find host|-1003/i.test(message))
    return t("ホスト名とDNSの設定を確認してください。");
  if (/timed?[_ ]?out|-1001/i.test(message))
    return t("ネットワーク接続を確認し、時間をおいて再読み込みしてください。");
  return "";
}
