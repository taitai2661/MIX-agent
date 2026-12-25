import { useEffect, useRef, useState, type Ref } from "react";
import { DEFAULT_RIGHT_PANEL_WIDTH } from "@/lib/ui/panel";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { prefersReducedMotion } from "@/lib/motion";
import { isInOverlayPortal } from "@/lib/portal";
import { recordUxEvent } from "@/lib/uxEvents";
import type { RightPanel as RightPanelKind } from "@/lib/ui";
import {
  DEFAULT_BROWSER_PANEL_RATIO,
  MAX_RIGHT_PANEL_WIDTH,
  MIN_RIGHT_PANEL_WIDTH,
  useUi,
} from "@/lib/ui";
import { canFullView, isRightPanelTab } from "@/lib/panelTabs";
import { RightPanelBody } from "./RightPanelBody";
import { RightPanelHeader } from "./RightPanelHeader";
import { UnifiedTabStrip } from "./UnifiedTabStrip";
import { panelStyle } from "./usePanelCap";
import { ResizableHandle } from "./ResizableHandle";

/** Keep the pane mounted this long after "none" so it can animate out.
 *  Matches `--duration-panel` (220ms) on the opacity/width/transform
 *  transition below (whose first open frame comes from `@starting-style` in
 *  tokens.css): unmounting any earlier would cut the fade short. */
const CLOSE_ANIMATION_MS = 220;

export function RightPanel({
  rightMax = null,
  rowWidth = 0,
  changedFiles = 0,
}: {
  rightMax?: number | null;
  rowWidth?: number;
  changedFiles?: number;
}) {
  const rightPanel = useUi((s) => s.rightPanel);
  const setRightPanel = useUi((s) => s.setRightPanel);
  const surface = useUi((s) => s.surface);
  const isAgentSurface = surface === "desktop-agent";
  const rightPanelWidth = useUi((s) => s.rightPanelWidth);
  const rightPanelRatio = useUi((s) => s.rightPanelRatio);
  const setRightPanelRatio = useUi((s) => s.setRightPanelRatio);
  const isDocked = useUi((s) => s.rightPanelDocked);
  const sidePanelMode = useUi((s) => s.sidePanelMode);
  const diffTarget = useUi((s) => s.diffTarget);
  const filePreviewPath = useUi((s) => s.filePreviewPath);
  const setRightPanelWidth = useUi((s) => s.setRightPanelWidth);
  const asideRef = useRef<HTMLElement | null>(null);
  // Whoever had focus before the panel opened (typically the composer/editor),
  // when there was one. A closing pane becomes inert, which would otherwise
  // blur a focused tab or close button to <body>.
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(rightPanel !== "none");
  // Keep drag updates local: the store writes to localStorage on every setter
  // call, and pointermove can fire far more often than the persisted value
  // needs to change. Commit once when the drag ends.
  const [resizingWidth, setResizingWidth] = useState<number | null>(null);
  // The store says what is selected; `shownPanel` is what is still painted so
  // the pane can slide/fade out before it unmounts. Keeping the same `<aside>`
  // through the transition also means the native browser WebView is never
  // torn down just because the panel was closed and reopened quickly.
  const [shownPanel, setShownPanel] = useState<RightPanelKind>(rightPanel);
  const isOpen = rightPanel !== "none";

  useEffect(() => {
    if (isOpen) {
      setShownPanel(rightPanel);
      return;
    }
    const timer = window.setTimeout(
      () => setShownPanel("none"),
      prefersReducedMotion() ? 0 : CLOSE_ANIMATION_MS,
    );
    return () => window.clearTimeout(timer);
  }, [isOpen, rightPanel]);

  // Capture the opener on open, restore it as soon as close begins. This runs
  // after the closing attributes are committed but well before the delayed
  // unmount, so the focus move never interrupts the fade/slide itself. A panel
  // restored open from localStorage has no opener, and the opener can also be
  // gone (or focus can have moved elsewhere) by the time the user closes it;
  // in that case hand focus to the main area rather than leaving it on <body>.
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      const active = document.activeElement;
      openerRef.current =
        active instanceof HTMLElement && !asideRef.current?.contains(active)
          ? active
          : null;
    } else if (!isOpen && wasOpenRef.current) {
      const opener = openerRef.current;
      const target =
        opener?.isConnected && typeof opener.focus === "function"
          ? opener
          : document.getElementById("main-content");
      target?.focus();
      openerRef.current = null;
    }
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  // Opening is animated by `@starting-style` in tokens.css: the pane is
  // painted once at its collapsed state and transitions to its real geometry
  // without a second render or a second React tree. Closing reverses the same
  // transition via `data-state="closed"` until the delayed unmount.
  const closing = !isOpen && shownPanel !== "none";
  const panel = shownPanel;
  // Full view keeps this same `<aside>` mounted and lets it take the centre
  // column. Rendering the body in a second React tree (as the first version
  // did) unmounted the browser on every split/full toggle.
  const isFull = sidePanelMode === "full" && canFullView(panel, isAgentSurface);
  // The browser pane stores a share of the shell width, so a window resize
  // keeps the split instead of freezing at yesterday's pixel count. Other
  // panels keep their pixel width (their content is not proportional).
  const ratioWidth =
    panel === "browser" && rightPanelRatio !== null && rowWidth > 0
      ? Math.round(rowWidth * rightPanelRatio)
      : null;
  const storedWidth = ratioWidth ?? rightPanelWidth;
  const panelMax = isDocked ? (rightMax ?? MAX_RIGHT_PANEL_WIDTH) : null;
  const panelWidthValue =
    resizingWidth ??
    (panelMax === null ? storedWidth : Math.min(storedWidth, panelMax));

  // `rightPanel` is persisted but its targets are session-only. After a
  // restart with "diff"/"file" stored, the panel restored as a 380px blank
  // column with no header and no close button — indistinguishable from a
  // rendering bug. Drop the panel when its target no longer exists.
  useEffect(() => {
    if (rightPanel === "diff" && !diffTarget) setRightPanel("none");
    if (rightPanel === "file" && !filePreviewPath) setRightPanel("none");
  }, [diffTarget, filePreviewPath, rightPanel, setRightPanel]);

  // The chat surface has no file tree or workspace targets. A panel left over
  // from the agent surface (or restored from localStorage) would render an
  // empty workspace column, so land on the usage panel — the one panel that
  // matters in a plain conversation — instead.
  useEffect(() => {
    if (isAgentSurface) return;
    if (
      rightPanel === "changes" ||
      rightPanel === "problems" ||
      rightPanel === "browser" ||
      rightPanel === "review" ||
      rightPanel === "diff" ||
      rightPanel === "file"
    ) {
      setRightPanel("usage");
    }
  }, [isAgentSurface, rightPanel, setRightPanel]);

  // Overlay drawer: a click outside closes it. It is deliberately non-modal:
  // opening it must not steal focus from the composer, and Tab is free to leave
  // the panel. Escape is handled once in `useAppShortcuts`, which knows about
  // the palette, shortcut sheet and native popups above the panel; a second
  // bubble-phase handler here closed the drawer while one of those was closing.
  useEffect(() => {
    if (rightPanel === "none" || isDocked || isFull) return;
    const onPointerDown = (e: PointerEvent) => {
      const aside = asideRef.current;
      if (
        aside &&
        !aside.contains(e.target as Node) &&
        !isInOverlayPortal(e.target)
      ) {
        useUi.getState().closeRightPanel();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [isDocked, isFull, rightPanel]);

  useEffect(() => {
    if (rightPanel === "none") return;
    recordUxEvent("panel_opened", { panel: rightPanel, surface });
  }, [rightPanel, surface]);

  if (shownPanel === "none") return null;

  const tabbed = isRightPanelTab(panel);

  const commitWidth = (next: number) => {
    setResizingWidth(null);
    setRightPanelWidth(next);
    // A user drag takes over from an agent-specified split. Remember the
    // share, not just the pixel width, so the page stays the same relative
    // size when the window changes.
    // Use the painted panel: during a close the store already says "none",
    // but the browser pane is still the one being dragged.
    if (panel === "browser" && rowWidth > 0) {
      setRightPanelRatio(next / rowWidth);
    }
  };
  const resetBrowserRatio = () => {
    setResizingWidth(null);
    setRightPanelRatio(DEFAULT_BROWSER_PANEL_RATIO);
  };
  const resizeHandle = isFull ? null : (
    <ResizableHandle
      value={panelWidthValue}
      min={MIN_RIGHT_PANEL_WIDTH}
      max={panelMax ?? MAX_RIGHT_PANEL_WIDTH}
      direction={-1}
      label={t("サイドパネルの幅を変更")}
      onChange={setResizingWidth}
      onCommit={commitWidth}
      onReset={
        rightPanel === "browser"
          ? resetBrowserRatio
          : () => commitWidth(DEFAULT_RIGHT_PANEL_WIDTH)
      }
      edge="left"
    />
  );

  // Can be rendered either as a docked flex sibling (split-view), as an
  // overlay drawer, or expanded into the centre column (full view). The
  // expanded state is still the same element in the same tree, so switching
  // between split and full never remounts the native browser WebView.
  const effectiveDocked = isFull || isDocked;
  return (
    <aside
      ref={asideRef as Ref<HTMLElement>}
      tabIndex={-1}
      // Once close starts the pane is only a fading picture: nothing inside it
      // should be focusable or announced as a live region anymore.
      inert={closing || undefined}
      aria-hidden={closing || undefined}
      data-side-panel="right"
      data-side-panel-mode={isFull ? "full" : "split"}
      data-panel-placement={isFull ? "full" : isDocked ? "docked" : "overlay"}
      data-state={closing ? "closed" : "open"}
      style={
        isFull
          ? undefined
          : {
              ...panelStyle(
                // Collapse a docked pane into the centre column on close; an
                // overlay keeps its width and only slides out.
                isDocked && closing ? 0 : panelWidthValue,
                isDocked ? panelMax : null,
              ),
              // Tailwind v4's `translate-x-*` compiles to the `translate`
              // property, but the transition and `@starting-style` use
              // `transform`. Set `transform` only while closing: leaving the
              // open state free of an inline transform lets `@starting-style`
              // supply the collapsed first frame on open, while the change to
              // 24px here (and back to `none` on reopen) is transitioned.
              ...(!isDocked && closing
                ? { transform: "translateX(24px)" }
                : {}),
            }
      }
      role={effectiveDocked ? "region" : "dialog"}
      aria-modal={effectiveDocked ? undefined : false}
      aria-label={t("サイドパネル")}
      className={cn(
        isFull
          ? "relative z-10 flex min-w-0 flex-1 flex-col overflow-hidden border-l border-line bg-bg"
          : isDocked
            ? "relative z-10 flex shrink-0 flex-col overflow-hidden border-l border-line bg-bg"
            : "absolute inset-y-0 right-0 z-30 flex max-w-[85vw] flex-col overflow-hidden border-l border-line bg-bg shadow-pop",
        // `@starting-style` supplies the collapsed first frame on open; the
        // inline `transform` above drives the reverse transition on close.
        // Docked/full panes rely on `@starting-style` for their open frame, so
        // only the overlay gets an explicit `opacity-100` while open.
        closing && "opacity-0",
        !closing && !effectiveDocked && "opacity-100",
        closing && "pointer-events-none",
        // Preset changes (wide/normal) morph instead of jumping. Dragging must
        // stay 1:1 with the pointer, so the transition is disabled mid-drag.
        isFull
          ? "transition-opacity duration-(--duration-panel) ease-(--ease) motion-reduce:transition-none"
          : resizingWidth === null &&
              "transition-[width,max-width,opacity,transform] duration-(--duration-panel) ease-(--ease) motion-reduce:transition-none",
      )}
    >
      {resizeHandle}
      {/* The unified tab strip is docked at the top of the panel, so it ends at
          the panel's left edge instead of stretching across the chat column. */}
      <UnifiedTabStrip changedFiles={changedFiles} />
      {/* This header carries the docked observation surfaces plus the panel
          window controls; it is not a second tablist. */}
      {tabbed && <RightPanelHeader />}
      <div key={panel} className="flex min-h-0 flex-1 flex-col animate-fade">
        <RightPanelBody panel={panel} isAgentSurface={isAgentSurface} />
      </div>
    </aside>
  );
}
