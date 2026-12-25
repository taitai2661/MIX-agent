/// Interactive terminal pane backed by a real PTY and xterm.js.
///
/// Each tab owns one PTY session (`sessionId`); switching tabs reattaches to
/// that session's retained output. xterm.js and its fit addon are loaded
/// dynamically so the terminal code stays out of the initial bundle.

import { useEffect, useRef, useState } from "react";
import { Eraser, RefreshCw, SquareTerminal, X } from "lucide-react";
import type { Terminal as XTerm } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { t, tf } from "@/lib/i18n";
import { useActiveRoot } from "@/lib/queries";
import { EmptyState } from "@/components/shared";
import { LogLinks } from "./LogLinks";
import { Button } from "@/components/ui/button";

const POLL_MS = 30;
const RETRY_BASE_MS = 250;
const RETRY_MAX_MS = 3000;
const DEFAULT_SESSION = "terminal:default";

function isSessionGone(err: unknown): boolean {
  const message = errorMessage(err).toLowerCase();
  return (
    message.includes("session not found") ||
    message.includes("no such session") ||
    message.includes("セッションが見つかりません")
  );
}

function decodeBase64(data: string): Uint8Array {
  if (!data) return new Uint8Array();
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function cssVar(name: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
  return value || fallback;
}

function terminalTheme() {
  const bg = cssVar("--color-bg", "#f7f6f4");
  const fg = cssVar("--color-fg", "#232529");
  return {
    background: bg,
    foreground: fg,
    cursor: fg,
    selectionBackground: cssVar("--color-focus", "rgba(58,108,235,0.35)"),
  };
}

export function TerminalPane({ sessionId }: { sessionId?: string | null }) {
  const root = useActiveRoot();
  const effectiveSession = sessionId || DEFAULT_SESSION;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const readingRef = useRef(false);
  const [status, setStatus] = useState<
    "idle" | "starting" | "ready" | "exited" | "error"
  >("idle");
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [recent, setRecent] = useState("");
  const [generation, setGeneration] = useState(0);

  // The PTY session belongs to the tab, not to this React mount: switching
  // right-panel tabs or leaving the terminal pane keeps the shell (and its
  // scrollback) alive so returning reattaches. Closing the tab itself releases
  // it through the tab store.
  useEffect(() => {
    if (!root) return;
    const container = containerRef.current;
    if (!container) return;
    setRecent("");
    const decoder = new TextDecoder();
    let tail = "";
    let publish: number | undefined;
    let disposed = false;
    let timer: number | null = null;
    let observer: ResizeObserver | null = null;
    let term: XTerm | null = null;
    let fit: FitAddon | null = null;
    let dataDisposable: { dispose: () => void } | null = null;
    let resizeDisposable: { dispose: () => void } | null = null;
    let opened = false;
    let readFailures = 0;
    let offset: number | null = null;

    const fail = (err: unknown) => {
      if (disposed) return;
      setStatus("error");
      setError(errorMessage(err));
    };

    (async () => {
      setStatus("starting");
      setError(null);
      setWarning(null);
      readingRef.current = false;
      try {
        const [{ Terminal }, { FitAddon: FitAddonCtor }] = await Promise.all([
          import("@xterm/xterm"),
          import("@xterm/addon-fit"),
        ]);
        if (disposed) return;
        term = new Terminal({
          cursorBlink: true,
          fontFamily:
            'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
          fontSize: 12.5,
          lineHeight: 1.25,
          scrollback: 5000,
          theme: terminalTheme(),
          allowProposedApi: false,
        });
        fit = new FitAddonCtor();
        term.loadAddon(fit);
        term.open(container);
        termRef.current = term;
        fitRef.current = fit;
        // Register before the first fit so a size change during fitting is
        // not lost once the session is open.
        resizeDisposable = term.onResize(({ cols: c, rows: r }) => {
          if (!opened) return;
          void api.ptyResize(effectiveSession, c, r).catch(() => undefined);
        });
        try {
          fit.fit();
        } catch {
          /* jsdom / zero-size container */
        }
        const cols = term.cols || 80;
        const rows = term.rows || 24;
        await api.ptyOpen({
          root,
          sessionId: effectiveSession,
          cols,
          rows,
        });
        if (disposed) return;
        opened = true;
        // Reattach may hit an existing session whose PTY still has the old
        // size; apply the fitted dimensions explicitly after pty_open.
        void api
          .ptyResize(effectiveSession, term.cols || cols, term.rows || rows)
          .catch(() => undefined);
        dataDisposable = term.onData((data) => {
          // A transient write failure must not tear down the session or stop
          // polling; keep the warning visible until a read succeeds.
          void api.ptyWrite(effectiveSession, data).catch((err) => {
            if (!disposed) setWarning(errorMessage(err));
          });
        });
        setStatus("ready");
        term.focus();

        const poll = async (): Promise<void> => {
          if (disposed || readingRef.current) return;
          readingRef.current = true;
          let hasMore = false;
          let delay = POLL_MS;
          try {
            // Drain the buffered backlog instead of taking one 64 KiB chunk per
            // tick; a burst of build output used to overflow the ring before
            // the next 30 ms poll could consume it.
            for (let round = 0; round < 16; round += 1) {
              // Omit the offset on the first read so a wrapped ring starts at
              // its oldest retained byte instead of reporting those bytes as
              // dropped against offset 0.
              const view =
                offset === null
                  ? await api.ptyRead(effectiveSession)
                  : await api.ptyRead(effectiveSession, offset);
              if (disposed) return;
              if (view.dropped && view.dropped > 0) {
                term?.write(
                  `\r\n\x1b[33m${tf(
                    "出力が多すぎるため {bytes} バイトを省略しました",
                    {
                      bytes: view.dropped,
                    },
                  )}\x1b[0m\r\n`,
                );
              }
              offset = view.next_offset;
              if (view.data) {
                const bytes = decodeBase64(view.data);
                term?.write(bytes);
                tail = (tail + decoder.decode(bytes, { stream: true })).slice(
                  -8192,
                );
                if (publish === undefined)
                  publish = window.setTimeout(() => {
                    publish = undefined;
                    if (!disposed) setRecent(tail);
                  }, 300);
              }
              if (!view.alive) {
                setStatus("exited");
                return;
              }
              hasMore = Boolean(view.has_more);
              readFailures = 0;
              setWarning(null);
              if (!hasMore) break;
            }
          } catch (err) {
            if (disposed) return;
            if (isSessionGone(err)) {
              fail(err);
              return;
            }
            // Transient read failure: keep the session alive, surface a
            // warning and retry with a bounded exponential backoff.
            readFailures += 1;
            delay = Math.min(
              RETRY_MAX_MS,
              RETRY_BASE_MS * 2 ** Math.min(readFailures - 1, 6),
            );
            setWarning(errorMessage(err));
          } finally {
            readingRef.current = false;
          }
          if (!disposed) {
            timer = window.setTimeout(() => void poll(), hasMore ? 0 : delay);
          }
        };
        void poll();

        const refit = () => {
          if (disposed) return;
          try {
            fit?.fit();
          } catch {
            /* container hidden or zero-size */
          }
        };
        if (typeof ResizeObserver !== "undefined") {
          observer = new ResizeObserver(() => requestAnimationFrame(refit));
          observer.observe(container);
        }
      } catch (err) {
        fail(err);
      }
    })();

    return () => {
      disposed = true;
      window.clearTimeout(publish);
      if (timer !== null) window.clearTimeout(timer);
      observer?.disconnect();
      dataDisposable?.dispose();
      resizeDisposable?.dispose();
      try {
        term?.dispose();
      } catch {
        /* already disposed */
      }
      termRef.current = null;
      fitRef.current = null;
    };
  }, [root, effectiveSession, generation]);

  const reconnect = () => {
    void api
      .ptyClose(effectiveSession)
      .catch(() => undefined)
      .finally(() => setGeneration((n) => n + 1));
  };

  const clear = () => {
    termRef.current?.clear();
  };

  const interrupt = () => {
    void api.ptyWrite(effectiveSession, "\x03").catch(() => undefined);
  };

  if (!root) {
    return (
      <EmptyState
        title={t("ターミナルを使うにはプロジェクトを開いてください")}
        sub={t("エージェントと同じワークスペースで対話シェルを開きます。")}
        action={
          <Button size="sm" onClick={() => openProjectsView()}>
            {t("プロジェクト")}
          </Button>
        }
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b border-line px-2 py-1">
        <SquareTerminal
          size={12}
          className="shrink-0 text-muted"
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1 truncate text-2xs text-muted">
          {status === "error"
            ? (error ?? t("エラー"))
            : status === "exited"
              ? t("シェルが終了しました")
              : status === "starting"
                ? t("シェルを起動しています…")
                : t("対話シェル")}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={interrupt}
          title={t("Ctrl-C を送信")}
          aria-label={t("Ctrl-C を送信")}
        >
          <X size={12} />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={clear}
          title={t("表示をクリア")}
          aria-label={t("表示をクリア")}
        >
          <Eraser size={12} />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={reconnect}
          title={t("再接続")}
          aria-label={t("再接続")}
        >
          <RefreshCw size={12} />
        </Button>
      </div>
      {recent && <LogLinks text={recent} />}
      {status === "error" && (
        <div className="border-b border-line px-2 py-1 text-2xs text-danger">
          {error}
        </div>
      )}
      {status !== "error" && warning && (
        <div
          role="status"
          className="border-b border-line bg-warning-soft px-2 py-1 text-2xs text-warning"
        >
          {warning}
        </div>
      )}
      <div
        ref={containerRef}
        className="min-h-0 flex-1 overflow-hidden bg-bg px-1 py-1 [&_.xterm]:h-full"
        data-testid="pty-terminal"
      />
    </div>
  );
}

/** Lazy import avoids a circular dependency on the UI store at module load. */
function openProjectsView(): void {
  void import("@/lib/ui").then(({ useUi }) => {
    useUi.getState().setView("projects");
  });
}
