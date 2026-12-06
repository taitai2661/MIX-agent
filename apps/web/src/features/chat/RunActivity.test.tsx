import { beforeEach, describe, expect, it } from "vitest";
import { setLanguage } from "@/app/i18n";
import { renderToStaticMarkup } from "react-dom/server";

import { RunActivity } from "./RunActivity";

beforeEach(() => setLanguage("ja"));

describe("RunActivity", () => {
  it("shows a failed call, safe sources, and retry state inline", () => {
    const html = renderToStaticMarkup(
      <RunActivity
        onApproval={() => {}}
        calls={[
          {
            id: "call-1",
            run_id: "run-1",
            status: "failed",
            tool_name: "web_search",
            created_at: "2026-08-31T10:00:00+00:00",
            failure: "Tool failed",
            result: { error: "Tool failed" },
            retry: { available: false, label: "個別再実行は未対応です。" },
            result_activity: {
              sources: [{ host: "example.com", url: "https://example.com/a" }],
            },
          },
        ]}
      />,
    );
    expect(html).toContain("失敗");
    expect(html).toContain("Tool failed");
    expect(html).toContain('href="https://example.com/a"');
    expect(html).toContain("example.com");
  });

  it("surfaces the retry guidance only when a resume is possible", () => {
    const html = renderToStaticMarkup(
      <RunActivity
        onApproval={() => {}}
        calls={[
          {
            id: "call-3",
            run_id: "run-1",
            status: "unknown",
            tool_name: "run_terminal",
            created_at: "2026-08-31T10:00:00+00:00",
            retry: {
              available: true,
              label: "外部状態を確認後、この実行を再開できます",
            },
          },
        ]}
      />,
    );
    expect(html).toContain("外部状態を確認後、この実行を再開できます");
  });

  it("renders pending approval controls in the inline card", () => {
    const html = renderToStaticMarkup(
      <RunActivity
        onApproval={() => {}}
        calls={[
          {
            id: "call-2",
            run_id: "run-1",
            status: "waiting_approval",
            tool_name: "write_file",
            created_at: "2026-08-31T10:00:00+00:00",
            retry: {
              available: false,
              label: "新規メッセージで再依頼してください。",
            },
            approval: { id: "approval-1", status: "pending" },
          },
        ]}
      />,
    );
    expect(html).toContain("承認待ち");
    expect(html).toContain("今回のみ");
    expect(html).toContain("この操作を常に許可");
    expect(html).toContain('class="run-group-details" open');
  });

  it("renders the pending approval payload and remembered scope", () => {
    const html = renderToStaticMarkup(
      <RunActivity
        onApproval={() => {}}
        approvals={[
          {
            id: "approval-1",
            status: "pending",
            created_at: "2026-08-31T10:00:00+00:00",
            data: {
              tool: "run_terminal",
              arguments: { command: "rm -rf build", background: false },
              scope: { workspace: "/workspace", command: "rm -rf build" },
            },
          },
        ]}
        calls={[
          {
            id: "call-2",
            run_id: "run-1",
            status: "waiting_approval",
            tool_name: "run_terminal",
            created_at: "2026-08-31T10:00:00+00:00",
            retry: { available: false, label: "" },
            approval: { id: "approval-1", status: "pending" },
          },
        ]}
      />,
    );
    expect(html).toContain("rm -rf build");
    expect(html).toContain("run_terminal");
    expect(html).toContain("常に許可の範囲");
    expect(html).toContain("/workspace");
    expect(html).toContain("background");
  });

  it("renders a before/after block for file edits", () => {
    const html = renderToStaticMarkup(
      <RunActivity
        onApproval={() => {}}
        approvals={[
          {
            id: "approval-2",
            status: "pending",
            created_at: "2026-08-31T10:00:00+00:00",
            data: {
              tool: "edit_file",
              arguments: {
                path: "src/app.ts",
                old: "const a = 1;",
                new: "const a = 2;",
              },
              scope: { workspace: "/workspace", path: "src/app.ts" },
            },
          },
        ]}
        calls={[
          {
            id: "call-3",
            run_id: "run-1",
            status: "waiting_approval",
            tool_name: "edit_file",
            created_at: "2026-08-31T10:00:00+00:00",
            retry: { available: false, label: "" },
            approval: { id: "approval-2", status: "pending" },
          },
        ]}
      />,
    );
    expect(html).toContain("src/app.ts");
    expect(html).toContain("変更前");
    expect(html).toContain("const a = 1;");
    expect(html).toContain("変更後");
    expect(html).toContain("const a = 2;");
  });

  it("renders one numbered row per burst with a short label and status", () => {
    const html = renderToStaticMarkup(
      <RunActivity
        onApproval={() => {}}
        calls={[
          {
            id: "call-1",
            run_id: "run-1",
            status: "completed",
            tool_name: "search",
            created_at: "2026-08-31T10:00:00+00:00",
            activity: { label: "検索中", detail: "MIX agent" },
            retry: { available: false, label: "再依頼してください。" },
          },
          {
            id: "call-2",
            run_id: "run-1",
            status: "running",
            tool_name: "fetch",
            created_at: "2026-08-31T10:01:00+00:00",
            activity: { label: "取得中", detail: "https://example.com" },
            retry: { available: false, label: "実行中です。" },
          },
        ]}
      />,
    );
    expect((html.match(/class="run-group /g) || []).length).toBe(2);
    expect((html.match(/class="run-group-summary"/g) || []).length).toBe(2);
    expect(html).toContain("使用済み");
    expect(html).toContain("実行中");
    expect(html).toContain("ツール実行履歴");
  });

  it("groups parallel calls into one row joined by 、", () => {
    const html = renderToStaticMarkup(
      <RunActivity
        onApproval={() => {}}
        calls={[
          {
            id: "call-1",
            run_id: "run-1",
            status: "completed",
            tool_name: "read_file",
            created_at: "2026-08-31T10:00:00+00:00",
            retry: { available: false, label: "" },
            preview: { path: "Dockerfile" },
          },
          {
            id: "call-2",
            run_id: "run-1",
            status: "completed",
            tool_name: "run_terminal",
            created_at: "2026-08-31T10:00:01+00:00",
            retry: { available: false, label: "" },
            preview: { command: "pnpm update" },
          },
          {
            id: "call-3",
            run_id: "run-1",
            status: "completed",
            tool_name: "search_files",
            created_at: "2026-08-31T10:00:02+00:00",
            retry: { available: false, label: "" },
          },
        ]}
      />,
    );
    expect((html.match(/class="run-group /g) || []).length).toBe(1);
    expect(html).toContain("読み込み、Shell、Grep");
    expect(html).toContain("使用済み");
    expect(html).toContain("pnpm update");
    expect(html).toContain("Dockerfile");
  });

  it("numbers rows from the oldest call", () => {
    const html = renderToStaticMarkup(
      <RunActivity
        onApproval={() => {}}
        calls={[
          {
            id: "call-new",
            run_id: "run-1",
            status: "completed",
            tool_name: "edit_file",
            created_at: "2026-08-31T10:05:00+00:00",
            retry: { available: false, label: "" },
          },
          {
            id: "call-old",
            run_id: "run-1",
            status: "completed",
            tool_name: "read_file",
            created_at: "2026-08-31T10:00:00+00:00",
            retry: { available: false, label: "" },
          },
        ]}
      />,
    );
    const first = html.indexOf("run-group-index");
    expect(html.slice(first, first + 120)).toContain(">1<");
    expect(html).toContain("読み込み");
  });

  it("collapses completed rows once the run has finished", () => {
    const html = renderToStaticMarkup(
      <RunActivity
        onApproval={() => {}}
        calls={[
          {
            id: "call-1",
            run_id: "run-1",
            status: "completed",
            tool_name: "search",
            created_at: "2026-08-31T10:00:00+00:00",
            failure: "Tool failed",
            retry: { available: false, label: "" },
          },
        ]}
      />,
    );
    expect(html).not.toContain('class="run-group-details" open');
  });

  it("keeps failed rows open so the error stays visible", () => {
    const html = renderToStaticMarkup(
      <RunActivity
        onApproval={() => {}}
        calls={[
          {
            id: "call-1",
            run_id: "run-1",
            status: "failed",
            tool_name: "search",
            created_at: "2026-08-31T10:00:00+00:00",
            failure: "Tool failed",
            retry: { available: false, label: "" },
          },
        ]}
      />,
    );
    expect(html).toContain('class="run-group-details" open');
    expect(html).toContain("Tool failed");
  });

  it("stays expanded while the run is active", () => {
    const html = renderToStaticMarkup(
      <RunActivity
        running
        onApproval={() => {}}
        calls={[
          {
            id: "call-1",
            run_id: "run-1",
            status: "running",
            tool_name: "search",
            created_at: "2026-08-31T10:00:00+00:00",
            activity: { label: "検索中", detail: "MIX agent" },
            retry: { available: false, label: "" },
          },
        ]}
      />,
    );
    expect(html).toContain('class="run-group-details" open');
  });

  it("stays hidden until a tool call exists, even while the run is active", () => {
    const html = renderToStaticMarkup(
      <RunActivity running onApproval={() => {}} calls={[]} />,
    );
    expect(html).toBe("");
  });

  it("shows the short label and detail while a run is active", () => {
    const html = renderToStaticMarkup(
      <RunActivity
        running
        onApproval={() => {}}
        calls={[
          {
            id: "call-live",
            run_id: "",
            status: "running",
            tool_name: "web_search",
            created_at: "2026-08-31T10:00:00+00:00",
            activity: {
              icon: "search",
              label: "Webを検索中",
              detail: "AIニュース",
            },
            retry: { available: false, label: "" },
          },
        ]}
      />,
    );
    expect(html).toContain("run-activity is-running");
    expect(html).toContain("検索");
    expect(html).toContain("AIニュース");
  });
});
