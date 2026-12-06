// @vitest-environment jsdom
/// Streaming must not re-announce partial sentences. The live region is off
/// while a run is active and speaks once when it settles.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Row } from "@/app/api";
import { getLanguage, setLanguage, type Language } from "@/app/i18n";
import type { ConversationRun } from "./types";
import { ChatTranscript, type ChatTranscriptProps } from "./ChatTranscript";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;
let previousLanguage: Language;

const noop = () => {};

function props(
  overrides: Partial<ChatTranscriptProps> = {},
): ChatTranscriptProps {
  return {
    messages: [
      {
        id: "u1",
        created_at: "2026-01-01T00:00:00Z",
        data: { role: "user", content: "こんにちは" },
      } as Row,
    ],
    callsByMessage: new Map(),
    liveCalls: [],
    active: false,
    runId: "run-1",
    streamText: "",
    reasoning: "",
    fetchedAt: 0,
    editingId: null,
    editText: "",
    savingEdit: false,
    editDisabled: false,
    canRetry: false,
    actions: {
      onEditChange: noop,
      onEditCancel: noop,
      onEditSave: noop,
      onEditStart: noop,
      onRate: noop,
      onApproval: noop,
      onBrowserChange: noop,
      onRetryRun: noop,
      onError: noop,
      onResumed: noop,
      onBudgetResolved: noop,
    },
    ...overrides,
  };
}

function run(status: string): ConversationRun {
  return { id: "run-1", status } as unknown as ConversationRun;
}

function render(status: string, overrides: Partial<ChatTranscriptProps> = {}) {
  act(() =>
    root.render(
      <ChatTranscript {...props({ runs: [run(status)], ...overrides })} />,
    ),
  );
}

function liveRegion(): HTMLElement {
  const region = container.querySelector<HTMLElement>(
    'span.sr-only[role="status"]',
  );
  if (!region) throw new Error("missing completion live region");
  return region;
}

beforeEach(() => {
  previousLanguage = getLanguage();
  setLanguage("ja");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setLanguage(previousLanguage);
});

describe("ChatTranscript screen-reader announcements", () => {
  it("stays silent while streaming and announces completion once", () => {
    render("running", { active: true, streamText: "途中の" });
    expect(liveRegion().getAttribute("aria-live")).toBe("off");
    expect(liveRegion().textContent).toBe("");

    // Several stream frames, including a complete-looking sentence, must not
    // create an announcement.
    for (const text of ["途中の文章", "途中の文章です。", "続きもあります"]) {
      render("running", { active: true, streamText: text });
    }
    expect(liveRegion().textContent).toBe("");

    render("completed", { active: false, streamText: "完成した文章" });
    expect(liveRegion().getAttribute("aria-live")).toBe("polite");
    expect(liveRegion().textContent).toBe("応答が完了しました");

    // Unrelated re-renders must not repeat the announcement.
    render("completed", { active: false, streamText: "完成した文章" });
    expect(liveRegion().textContent).toBe("応答が完了しました");
  });

  it("announces a stopped run instead of claiming completion", () => {
    render("running", { active: true, streamText: "途中" });
    render("cancelled", { active: false, streamText: "途中" });
    expect(liveRegion().textContent).toBe("停止しました");

    render("running", { active: true, streamText: "" });
    expect(liveRegion().textContent).toBe("");
    render("interrupted", { active: false });
    expect(liveRegion().textContent).toBe("停止しました");
  });
});
