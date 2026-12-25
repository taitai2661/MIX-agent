import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  ClipboardList,
  Code2,
  FileText,
  Globe2,
  ListChecks,
  Pencil,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { formatDuration } from "@/lib/format";
import {
  describeToolCall,
  isFileWrite,
  optString,
  record,
  shortToolLabel,
  type ToolActivity,
} from "@/lib/runEvents";
import { useUi } from "@/lib/ui";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { ErrorBadge, payloadBlock } from "@/components/shared";
import { TerminalResultView } from "./TerminalResultView";
import { translateToolLabel } from "./ToolGroupRow";

function toolIcon(name: string) {
  if (name === "files") return FileText;
  if (name === "edit") return Pencil;
  if (name === "terminal") return Terminal;
  if (name === "web_search") return Search;
  if (name === "network") return Globe2;
  if (name === "todo") return ListChecks;
  if (name === "user_plan") return ClipboardList;
  if (name === "lsp") return Code2;
  return Wrench;
}

function statusOf(tool: ToolActivity): {
  label: string;
  Icon: typeof CheckCircle2;
  spin: boolean;
  tone: NonNullable<BadgeProps["tone"]>;
} {
  if (tool.status === "running") {
    return {
      label: t("実行中"),
      Icon: CheckCircle2,
      spin: true,
      tone: "warning",
    };
  }
  if (tool.status === "error") {
    return { label: t("失敗"), Icon: CircleAlert, spin: false, tone: "danger" };
  }
  return { label: t("成功"), Icon: CheckCircle2, spin: false, tone: "success" };
}

export function ToolRow({ tool }: { tool: ToolActivity }) {
  const openDiff = useUi((s) => s.openDiff);
  const Icon = toolIcon(tool.name);
  const status = statusOf(tool);
  const StatusIcon = status.Icon;
  // Shared `record`/`optString` guards (see `lib/runEvents.ts`): the ad-hoc
  // `as Record<…>` cast plus per-field `typeof` checks used to live here.
  const args = record(tool.arguments);
  const start = tool.startedAt
    ? new Date(tool.startedAt).getTime()
    : Number.NaN;
  const finish = tool.finishedAt
    ? new Date(tool.finishedAt).getTime()
    : Number.NaN;
  // Invalid or out-of-order stamps are as unknown as missing ones: both hide
  // the duration instead of rendering `formatDuration`'s "0ms" fallback.
  const elapsed =
    Number.isFinite(start) && Number.isFinite(finish) && finish >= start
      ? finish - start
      : null;

  // `files.write` carries the whole new content. `edit` does not: its
  // `result.preview` is a `@@ line N @@` region, and falling back to
  // `String(args.content)` produced the literal string "undefined" — either way
  // the diff was nonsense. Hand the anchor and its replacement over instead and
  // let the backend apply them to the file on disk. A non-string path hides
  // the button entirely instead of opening a diff for `"undefined"`.
  const rawPath = optString(args.path);
  const writeInfo: {
    path: string;
    content: string;
    oldString?: string;
    newString?: string;
  } | null =
    isFileWrite(tool) && rawPath
      ? tool.name === "edit"
        ? {
            path: rawPath,
            content: "",
            oldString: optString(args.old_string) ?? "",
            newString: optString(args.new_string) ?? "",
          }
        : (() => {
            const content = optString(args.content);
            return content !== undefined ? { path: rawPath, content } : null;
          })()
      : null;

  // One call for both the tooltip and the body: it formats every argument of
  // the call, and it was being run twice per row on every render.
  const description = describeToolCall(tool);

  // The row itself is the disclosure: identity, status and elapsed time stay
  // on one line, while the description and the per-call details fold beneath
  // it. Nested `<details>` are unaffected — a native `<summary>` keeps the
  // keyboard/a11y behaviour of the old always-open card.
  return (
    <details className="group/row">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 transition-colors hover:bg-hover-subtle">
        <ChevronRight
          size={12}
          aria-hidden="true"
          className="shrink-0 text-faint transition-transform group-open/row:rotate-90"
        />
        <Icon size={13} className="shrink-0 text-faint" />
        <span
          className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-fg"
          title={description}
        >
          {translateToolLabel(shortToolLabel(tool))}
        </span>
        {tool.name === "terminal" &&
          tool.result != null &&
          typeof tool.result === "object" && (
            <TerminalSummary result={tool.result as Record<string, unknown>} />
          )}
        <Badge tone={status.tone} size="sm" className="shrink-0">
          {status.spin ? (
            <Spinner size={10} className="text-inherit" />
          ) : (
            <StatusIcon size={10} />
          )}
          {status.label}
        </Badge>
        {elapsed != null && (
          <span
            className="shrink-0 font-mono text-2xs text-faint"
            title={t("所要時間")}
          >
            {formatDuration(elapsed)}
          </span>
        )}
      </summary>
      <div className="flex flex-col gap-1 px-3 pb-2 pl-9">
        <span className="break-all text-xs text-muted">{description}</span>
        {writeInfo && (
          <button
            type="button"
            onClick={() =>
              openDiff({
                path: writeInfo.path,
                content: writeInfo.content,
                oldString: writeInfo.oldString,
                newString: writeInfo.newString,
                label: writeInfo.path,
              })
            }
            className={cn(
              "inline-flex w-fit max-w-full items-center gap-1 rounded-md border border-line",
              "bg-inset px-1.5 py-0.5 text-xs text-muted",
              "transition-colors hover:border-line-strong hover:text-fg",
            )}
          >
            <FileText size={12} className="shrink-0" />
            <span className="truncate">{writeInfo.path}</span>
            <ChevronDown size={12} className="shrink-0" />
          </button>
        )}
        {tool.arguments != null && (
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center gap-1 text-xs text-faint transition-colors hover:text-muted">
              <ChevronRight
                size={12}
                aria-hidden="true"
                className="shrink-0 transition-transform group-open:rotate-90"
              />
              {t("引数")}
            </summary>
            <pre className={cn("mt-1 max-h-52", payloadBlock)}>
              {safeJson(tool.arguments)}
            </pre>
          </details>
        )}
        {tool.error && <ErrorBadge error={tool.error} />}
        {tool.result != null && (
          <details className="group" open={tool.name === "terminal"}>
            <summary className="flex cursor-pointer list-none items-center gap-1 text-xs text-faint transition-colors hover:text-muted">
              <ChevronRight
                size={12}
                aria-hidden="true"
                className="shrink-0 transition-transform group-open:rotate-90"
              />
              {t("結果")}
            </summary>
            <div className="mt-1">
              {tool.name === "terminal" && typeof tool.result === "object" ? (
                <TerminalResultView
                  result={tool.result as Record<string, unknown>}
                />
              ) : (
                <pre className={cn("max-h-52", payloadBlock)}>
                  {safeJson(tool.result)}
                </pre>
              )}
            </div>
          </details>
        )}
      </div>
    </details>
  );
}

function safeJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2) ?? "";
  return text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
}

function TerminalSummary({ result }: { result: Record<string, unknown> }) {
  return (
    <span className="flex min-w-0 items-center gap-1 text-2xs text-muted">
      {typeof result.cwd === "string" && (
        <span className="max-w-32 truncate" title={result.cwd}>
          {result.cwd}
        </span>
      )}
      {typeof result.exit_code === "number" && (
        <span className="shrink-0">exit {result.exit_code}</span>
      )}
    </span>
  );
}
