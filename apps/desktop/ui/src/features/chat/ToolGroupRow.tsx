import { memo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import {
  groupTools,
  shortToolLabel,
  toolPreview,
  type ToolActivity,
  type ToolGroup,
} from "@/lib/runEvents";
import { Spinner } from "@/components/ui/spinner";
import { ErrorBadge } from "@/components/shared";

export function groupStatus(
  tools: ToolActivity[],
): "running" | "error" | "done" {
  if (tools.some((tool) => tool.status === "error")) return "error";
  if (tools.some((tool) => tool.status === "running")) return "running";
  return "done";
}

/** `shortToolLabel()` の日本語ラベルから正規 i18n キーへの対応表。
 *  `en.ts`/`ja.ts` に対応キーが無い場合は `t(label)` フォールバックで
 *  日本語表示になる (キーの追加は不要)。 */
export const TOOL_LABEL_I18N: Record<string, string> = {
  Shell: "toolLabel.terminal",
  "編集": "toolLabel.edit",
  "書き込み": "toolLabel.write",
  "読み込み": "toolLabel.read",
  Grep: "toolLabel.grep",
  "検索": "toolLabel.search",
  "ブラウザ": "toolLabel.browser",
  "計画": "toolLabel.todo",
};

export function translateToolLabel(label: string): string {
  const key = TOOL_LABEL_I18N[label];
  return key ? t(key) : t(label);
}

const statusText = {
  running: "実行中",
  error: "失敗",
  done: "使用済み",
} as const;

function ToolGroupRow({
  group,
  userOpen,
  onOpenChange,
}: {
  group: ToolGroup;
  userOpen?: boolean | null;
  onOpenChange?: (open: boolean) => void;
}) {
  const [localOpen, setLocalOpen] = useState<boolean | null>(null);
  const effectiveUserOpen = userOpen !== undefined ? userOpen : localOpen;
  const setUserOpen = (open: boolean) => {
    if (onOpenChange) onOpenChange(open);
    else setLocalOpen(open);
  };
  const status = groupStatus(group.tools);
  const labels: string[] = [];
  for (const tool of group.tools) {
    const label = shortToolLabel(tool);
    if (!labels.includes(label)) labels.push(label);
  }
  // 同じ種類のプレビューは「読み込み a, b」のように1行へ畳む。
  const previewLines: { label: string; text: string }[] = [];
  for (const label of labels) {
    const texts = group.tools
      .filter((tool) => shortToolLabel(tool) === label)
      .flatMap((tool) => {
        const preview = toolPreview(tool);
        return preview ? [preview] : [];
      });
    if (texts.length > 0) previewLines.push({ label, text: texts.join(", ") });
  }
  const errors = group.tools.flatMap((tool) =>
    tool.error ? [{ id: tool.id, error: tool.error }] : [],
  );
  const expandable = previewLines.length > 0 || errors.length > 0;
  const open = effectiveUserOpen ?? (status !== "done" || errors.length > 0);

  const summary = (
    <>
      <span className="shrink-0 font-medium text-fg">{group.startIndex}</span>
      <span className="shrink-0 font-medium text-fg">
        {labels.map((label) => translateToolLabel(label)).join(t("、"))}
      </span>
      <span
        className={cn(
          "inline-flex min-w-0 items-center gap-1 text-muted",
          status === "error" && "text-danger",
        )}
      >
        {status === "running" && <Spinner size={10} />}
        <span>{t(statusText[status])}</span>
      </span>
      {expandable && (
        <ChevronDown
          size={13}
          aria-hidden="true"
          className="shrink-0 text-faint transition-transform group-open:rotate-180"
        />
      )}
    </>
  );

  return (
    <li>
      {expandable ? (
        <details
          open={open}
          onToggle={(e) => setUserOpen((e.target as HTMLDetailsElement).open)}
          className="group"
        >
          <summary className="flex cursor-pointer list-none items-center gap-2 py-0.5 text-xs transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
            {summary}
          </summary>
          <div className="mt-1 mb-2 ml-1 flex flex-col gap-1 border-l border-line pl-3">
            {previewLines.map((line) => (
              <p
                key={line.label}
                className="m-0 flex items-baseline gap-2 text-xs leading-5 break-all"
              >
                <span className="shrink-0 text-muted">
                  {translateToolLabel(line.label)}
                </span>
                <span className="min-w-0 flex-1 font-mono text-2xs text-fg">
                  {line.text}
                </span>
              </p>
            ))}
            {errors.map((item) => (
              <ErrorBadge key={item.id} error={item.error} />
            ))}
          </div>
        </details>
      ) : (
        <div className="flex items-center gap-2 py-0.5 text-xs">{summary}</div>
      )}
    </li>
  );
}

/** スクショ風のフラットなツール行。「4 編集 使用済み」「9 読み込み、Shell、Grep」。 */
export const ToolGroups = memo(function ToolGroups({
  tools,
}: {
  tools: ToolActivity[];
}) {
  const groups = groupTools(tools);
  // グループ再分割で開閉が飛ばないよう、key=先頭id で親にリフトする。
  const [openMap, setOpenMap] = useState<Map<string, boolean>>(new Map());
  if (groups.length === 0) return null;
  return (
    <ol className="m-0 flex list-none flex-col gap-0.5 p-0">
      {groups.map((group) => {
        const key = group.tools[0].id;
        return (
          <ToolGroupRow
            key={key}
            group={group}
            userOpen={openMap.has(key) ? openMap.get(key)! : null}
            onOpenChange={(open) =>
              setOpenMap((prev) => {
                const next = new Map(prev);
                next.set(key, open);
                return next;
              })
            }
          />
        );
      })}
    </ol>
  );
});
