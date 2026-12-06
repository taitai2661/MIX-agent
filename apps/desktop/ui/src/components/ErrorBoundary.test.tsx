import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ErrorBoundary, redactForLog } from "./ErrorBoundary";
import { PaneErrorBoundary } from "./PaneErrorBoundary";

vi.mock("@/lib/api", () => ({
  api: { reportUiError: vi.fn(async () => {}) },
}));
vi.mock("@/lib/ui", () => ({
  useUi: {
    getState: () => ({ view: "chat", conversationId: "conv-42" }),
  },
}));

const report = vi.mocked(api.reportUiError);

function Boom({ message }: { message: string }): never {
  throw new Error(message);
}

beforeEach(() => {
  vi.clearAllMocks();
  // React also logs caught exceptions; keep the test output readable.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("UI error boundary bridge", () => {
  it("reports a root crash with route/conversation context and keeps the fallback", () => {
    render(
      <ErrorBoundary>
        <Boom message="broken api_key=sk-should-not-ship" />
      </ErrorBoundary>,
    );

    expect(screen.getByText(/interface failed to start/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /reload/i })).toBeInTheDocument();
    expect(report).toHaveBeenCalledTimes(1);
    const payload = report.mock.calls[0][0];
    expect(payload.component).toBe("App");
    expect(payload.route).toBe("chat");
    expect(payload.conversation_id).toBe("conv-42");
    expect(payload.stack).toContain("Boom");
    expect(JSON.stringify(payload)).not.toContain("sk-should-not-ship");
  });

  it("reports pane crashes with the pane name and keeps the retry UI", () => {
    render(
      <PaneErrorBoundary name="Transcript">
        <Boom message="bad token=secret-value" />
      </PaneErrorBoundary>,
    );

    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
    expect(report).toHaveBeenCalledTimes(1);
    const payload = report.mock.calls[0][0];
    expect(payload.component).toBe("Transcript");
    expect(payload.message).not.toContain("secret-value");
    expect(payload.message).toContain("[REDACTED]");
  });

  it("redacts credential-shaped text before it leaves the WebView", () => {
    const redacted = redactForLog(
      "GET https://user:hunter2@example.com Bearer abc.def.ghi ghp_supersecret",
    );
    expect(redacted).not.toContain("hunter2");
    expect(redacted).not.toContain("abc.def.ghi");
    expect(redacted).not.toContain("ghp_supersecret");
    expect(redacted).toContain("[REDACTED]");
  });
});
