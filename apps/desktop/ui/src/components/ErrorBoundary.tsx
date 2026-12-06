/// Root error boundary with a bridge into Rust's `tracing` log tail.
///
/// A React exception used to exist only in the WebView console, which the
/// support bundle never collects. `reportUIError` forwards a redacted,
/// structured payload to `report_ui_error`; the Rust command logs it at error
/// level, so `exportDiagnostics` picks it up with the recent log tail while the
/// visible fallback UI below stays exactly the same.

import { Component, type ErrorInfo, type ReactNode } from "react";
import { api, type UiErrorPayload } from "@/lib/api";
import { t } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { Button } from "./ui/button";

/** Best-effort scrub before the payload crosses the WebView boundary. Rust
 *  applies the same redaction to the log event as a second line of defence. */
export function redactForLog(text: string): string {
  return text
    .replace(/:\/\/[^/@\s]+@/g, "://[REDACTED]@")
    .replace(/\b(bearer\s+)\S+/gi, "$1[REDACTED]")
    .replace(/\b(sk-|rk-|ghp_|gho_|xox[bp]-|ko-)[\w-]+/gi, "[REDACTED]")
    .replace(
      /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|client[_-]?secret|authorization|credential|cookie|session)\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
      "$1[REDACTED]",
    );
}

/** Report a caught render error. Never throws: logging must not break the
 *  fallback UI that is about to be shown. */
export function reportUIError(
  component: string,
  error: Error,
  errorInfo?: ErrorInfo | null,
): void {
  let route: string | null = null;
  let conversationId: string | null = null;
  try {
    const state = useUi.getState();
    route = state.view ?? null;
    conversationId = state.conversationId ?? null;
  } catch {
    // The store is unavailable only during very early boot; the crash is
    // still worth reporting without its optional context.
  }
  const stackText = [error?.stack, errorInfo?.componentStack]
    .filter(Boolean)
    .join("\n");
  const payload: UiErrorPayload = {
    component: redactForLog(component) || "Unknown",
    message: redactForLog(error?.message ?? String(error)),
    stack: stackText ? redactForLog(stackText) : null,
    route: route ? redactForLog(route) : null,
    conversation_id: conversationId ? redactForLog(conversationId) : null,
  };
  console.error("MIX-agent UI error boundary", JSON.stringify(payload));
  try {
    if (typeof api.reportUiError === "function") {
      void api.reportUiError(payload).catch(() => {
        // Diagnostics is best-effort; keep the fallback UI interactive.
      });
    }
  } catch {
    // A mock or an unavailable IPC bridge must not throw from componentDidCatch.
  }
}

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/** Drop-in replacement for the inline root boundary in `main.tsx`. The
 *  fallback markup is intentionally unchanged so users keep the same retry
 *  and error details while support gains the log event. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    reportUIError("App", error, info);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <h1 className="text-lg font-semibold text-fg">
          {t("インターフェースの起動に失敗しました")}
        </h1>
        <p className="max-w-lg text-sm text-danger">{error.message}</p>
        {error.stack && (
          <pre className="max-h-64 max-w-3xl overflow-auto rounded-lg bg-inset p-3 text-start font-mono text-xs text-muted">
            {error.stack}
          </pre>
        )}
        <Button variant="primary" onClick={() => window.location.reload()}>
          {t("再読み込み")}
        </Button>
      </div>
    );
  }
}
