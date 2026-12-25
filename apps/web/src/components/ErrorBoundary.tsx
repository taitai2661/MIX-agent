import { Component, type ErrorInfo, type ReactNode } from "react";
import { t } from "@/app/i18n";
import { Button } from "@/components/button";

interface Props {
  children: ReactNode;
}
interface State {
  hasError: boolean;
  error: Error | null;
}

/** Best-effort scrub so a quoted provider response cannot put a credential in
 *  a console capture that a user attaches to a support request. */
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

/** There is no client-error reporting endpoint in this API today, so the
 *  structured event goes to the console only. Do not invent a REST route:
 *  users would have to trust a new unauthenticated surface for arbitrary
 *  payloads. Keeping one JSON object per crash makes an existing console log
 *  collector able to pick it up without a schema change later. */
export function logUIError(
  component: string,
  error: Error,
  info?: ErrorInfo | null,
): void {
  const path =
    typeof window === "undefined" ? "" : window.location.pathname || "";
  const match = path.match(/^\/chat\/([^/]+)/);
  const payload = {
    event: "ui_error",
    component: redactForLog(component) || "App",
    message: redactForLog(error?.message ?? String(error)),
    stack: error?.stack ? redactForLog(error.stack) : null,
    component_stack: info?.componentStack
      ? redactForLog(info.componentStack)
      : null,
    route: path ? redactForLog(path) : null,
    conversation_id: match ? redactForLog(decodeURIComponent(match[1])) : null,
  };
  console.error("MIX-agent UI error boundary", JSON.stringify(payload));
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    logUIError("App", error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="auth">
          <section className="auth-card error-fallback" role="alert">
            <h2>{t("エラーが発生しました")}</h2>
            <p>
              {t(
                "予期しないエラーが発生しました。以下のボタンで再読み込みしてください。",
              )}
            </p>
            <div className="form-actions">
              <Button
                onClick={() => this.setState({ hasError: false, error: null })}
              >
                {t("再試行")}
              </Button>
              <Button
                variant="outline"
                onClick={() => window.location.reload()}
              >
                {t("再読み込み")}
              </Button>
            </div>
            {this.state.error?.message && (
              <details>
                <summary>{t("エラーの詳細")}</summary>
                <pre>{this.state.error.message}</pre>
              </details>
            )}
          </section>
        </div>
      );
    }
    return this.props.children;
  }
}
