// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary, redactForLog } from "./ErrorBoundary";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

function Boom(): never {
  throw new Error("oops api_key=sk-should-not-ship");
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  window.history.replaceState({}, "", "/chat/conv-77");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("web ErrorBoundary", () => {
  it("logs a structured, redacted event and keeps the visible fallback", () => {
    act(() =>
      root.render(
        <ErrorBoundary>
          <Boom />
        </ErrorBoundary>,
      ),
    );

    expect(container.textContent).toContain("An error occurred");
    const call = vi
      .mocked(console.error)
      .mock.calls.find(([label]) => label === "MIX-agent UI error boundary");
    expect(call).toBeDefined();
    const payload = JSON.parse(String(call?.[1]));
    expect(payload).toMatchObject({
      event: "ui_error",
      component: "App",
      route: "/chat/conv-77",
      conversation_id: "conv-77",
    });
    expect(payload.message).toContain("[REDACTED]");
    expect(JSON.stringify(payload)).not.toContain("sk-should-not-ship");
  });

  it("redacts credential-shaped text", () => {
    const redacted = redactForLog(
      "https://user:hunter2@example.com Bearer abc.def.ghi ghp_supersecret",
    );
    expect(redacted).not.toContain("hunter2");
    expect(redacted).not.toContain("abc.def.ghi");
    expect(redacted).not.toContain("ghp_supersecret");
  });
});
