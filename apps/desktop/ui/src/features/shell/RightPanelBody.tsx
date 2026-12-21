import { Suspense, lazy } from "react";
import { t } from "@/lib/i18n";
import { useUi, type RightPanel } from "@/lib/ui";
import { isPanelAvailable, isRightPanelTab } from "@/lib/panelTabs";
import { ActivityPanel } from "@/features/chat/ActivityPanel";
import { UsagePanel } from "@/features/chat/UsagePanel";
import { DiffPanel } from "@/features/chat/DiffView";
const changesModule = () => import("@/features/files/ChangesPanel");
const ChangesPanel = lazy(() =>
  changesModule().then((m) => ({ default: m.ChangesPanel })),
);
const FilePreviewPanel = lazy(() =>
  changesModule().then((m) => ({ default: m.FilePreviewPanel })),
);
const ProblemsPanel = lazy(() =>
  import("@/features/files/ProblemsPanel").then((m) => ({
    default: m.ProblemsPanel,
  })),
);
const ReviewPane = lazy(() =>
  import("@/features/review/ReviewPane").then((m) => ({
    default: m.ReviewPane,
  })),
);
import { Spinner } from "@/components/ui/spinner";

const BrowserPanel = lazy(() =>
  import("@/features/browser/BrowserPanel").then((m) => ({
    default: m.BrowserPanel,
  })),
);

const TerminalPane = lazy(() =>
  import("@/features/terminal/TerminalPane").then((m) => ({
    default: m.TerminalPane,
  })),
);

/** Suspense fallback shared by the code-split right-panel tabs. */
function PanelFallback() {
  return (
    <div className="flex flex-1 items-center justify-center">
      <Spinner size={14} label={t("読み込み中…")} />
    </div>
  );
}

/**
 * Shared body renderer so the panel looks and behaves the same whether it is
 * docked on the right, floating as an overlay, or morphed into the centre
 * column by the full-view toggle.
 */
export function RightPanelBody({
  panel,
  isAgentSurface,
}: {
  panel: RightPanel;
  isAgentSurface: boolean;
}) {
  // A panel restored from storage may belong to the other surface (the
  // browser on the chat surface, for example). `RightPanel` redirects it in an
  // effect, but rendering nothing for a frame leaves a blank panel; fall back
  // to the usage panel, which is the surface-agnostic destination.
  const resolved =
    isRightPanelTab(panel) && !isPanelAvailable(panel, isAgentSurface)
      ? "usage"
      : panel;
  const tabbed = isRightPanelTab(resolved);
  const activeTabId = useUi((s) => s.activeTabId);
  // Browser pages share one id in the strip; stored tabs keep their own id.
  const labelledBy = tabbed
    ? resolved === "browser"
      ? "panel-tab-browser"
      : `panel-tab-${activeTabId ?? resolved}`
    : undefined;

  return (
    <div
      id="right-panel-body"
      role={tabbed ? "tabpanel" : undefined}
      aria-labelledby={labelledBy}
      className="flex min-h-0 flex-1 flex-col"
    >
      {resolved === "diff" && isAgentSurface && <DiffPanel />}
      {resolved === "changes" && isAgentSurface && (
        <Suspense fallback={<PanelFallback />}>
          <ChangesPanel embedded />
        </Suspense>
      )}
      {resolved === "problems" && isAgentSurface && (
        <Suspense fallback={<PanelFallback />}>
          <ProblemsPanel />
        </Suspense>
      )}
      {resolved === "review" && isAgentSurface && (
        <Suspense fallback={<PanelFallback />}>
          <ReviewPane />
        </Suspense>
      )}
      {resolved === "file" && isAgentSurface && (
        <Suspense fallback={<PanelFallback />}>
          <FilePreviewPanel />
        </Suspense>
      )}
      {resolved === "activity" && <ActivityPanel embedded />}
      {resolved === "usage" && <UsagePanel embedded />}
      {resolved === "terminal" && isAgentSurface && (
        <Suspense fallback={<PanelFallback />}>
          <TerminalPane sessionId={activeTabId} />
        </Suspense>
      )}
      {resolved === "browser" && isAgentSurface && (
        <div className="flex min-h-0 flex-1 flex-col">
          <Suspense fallback={<PanelFallback />}>
            <BrowserPanel />
          </Suspense>
        </div>
      )}
    </div>
  );
}
