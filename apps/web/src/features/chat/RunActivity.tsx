import { t } from "@/app/i18n";
import { isSafeHttpUrl } from "@/lib/safeLinks";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clock3,
  ExternalLink,
  HelpCircle,
  Loader2,
  RotateCw,
  ShieldCheck,
} from "lucide-react";
import { useRef, useState } from "react";
import {
  isElevatedRisk,
  type Approval,
  type ApprovalDecision,
  type ApprovalDecisionHandler,
  type ToolCallHistory,
} from "./types";

export type { ToolCallHistory } from "./types";

/** スクショ風の短いツール名。「9 読み込み、Shell、Grep」の行を作る。 */
const SHORT_LABELS: Record<string, string> = {
  read_file: "読み込み",
  files_list: "読み込み",
  workspace_check: "読み込み",
  write_file: "書き込み",
  create_artifact: "作成",
  edit_file: "編集",
  delete_file: "削除",
  run_terminal: "Shell",
  process_list: "Shell",
  process_stop: "Shell",
  search_files: "Grep",
  web_search: "検索",
  web_fetch: "読み込み",
  memory_search: "Memory",
  memory_add: "Memory",
  skill_search: "Skill",
  update_plan: "計画",
};

function shortLabel(call: ToolCallHistory): string {
  return (
    SHORT_LABELS[call.tool_name] ||
    call.activity?.label ||
    call.tool_name ||
    "ツール"
  );
}

type Preview = { command?: string | null; path?: string | null };

function previewOf(call: ToolCallHistory): string | undefined {
  const preview = (call as { preview?: Preview | null }).preview;
  if (preview) {
    if (typeof preview.command === "string" && preview.command) {
      return preview.command;
    }
    if (typeof preview.path === "string" && preview.path) {
      return preview.path;
    }
  }
  const detail = call.activity?.detail;
  if (typeof detail === "string" && detail) return detail;
  return undefined;
}

type GroupStatus =
  | "completed"
  | "failed"
  | "running"
  | "waiting_approval"
  | "unknown";

const groupPresentation: Record<GroupStatus, { label: string; tone: string }> =
  {
    completed: { label: "使用済み", tone: "done" },
    failed: { label: "失敗", tone: "error" },
    running: { label: "実行中", tone: "live" },
    waiting_approval: { label: "承認待ち", tone: "wait" },
    unknown: { label: "結果不明", tone: "warn" },
  };

function groupStatus(calls: ToolCallHistory[]): GroupStatus {
  if (calls.some((call) => call.status === "running")) return "running";
  if (calls.some((call) => call.status === "waiting_approval")) {
    return "waiting_approval";
  }
  if (calls.some((call) => call.status === "failed")) return "failed";
  if (calls.some((call) => call.status === "unknown")) return "unknown";
  return "completed";
}

export type CallGroup = {
  calls: ToolCallHistory[];
  /** 1-based number of the first call, shown as "4 編集" の "4". */
  startIndex: number;
};

/** 実行順に並べ替え、短い間隔で連続した呼び出しを1行にまとめる。 */
export function groupToolCalls(calls: ToolCallHistory[]): CallGroup[] {
  const BURST_MS = 10_000;
  const sorted = [...calls].sort((a, b) => {
    const time =
      Date.parse(a.created_at || "") - Date.parse(b.created_at || "");
    if (time !== 0 || Number.isNaN(time)) return Number.isNaN(time) ? 0 : time;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const groups: CallGroup[] = [];
  for (const [index, call] of sorted.entries()) {
    const last = groups.at(-1);
    const prev = last?.calls.at(-1);
    const gap =
      last && prev
        ? Date.parse(call.created_at || "") - Date.parse(prev.created_at || "")
        : Number.POSITIVE_INFINITY;
    if (
      last &&
      prev &&
      prev.run_id === call.run_id &&
      Number.isFinite(gap) &&
      gap >= 0 &&
      gap <= BURST_MS
    ) {
      last.calls.push(call);
    } else {
      groups.push({ calls: [call], startIndex: index + 1 });
    }
  }
  return groups;
}

function textValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function ApprovalPayload({ data }: { data: Approval["data"] }) {
  const args = data.arguments || {};
  const command = textValue(args.command);
  const path = textValue(args.path);
  // The edit tool names its halves `old_string` / `new_string`; a preview that
  // only looked for `old` / `new` showed a bare path for every edit approval.
  const before = stringValue(args.old ?? args.old_string);
  const after = stringValue(args.new ?? args.new_string);
  const content = stringValue(args.content);
  const url = textValue(args.url);
  const dedicated = new Set([
    "command",
    "path",
    "old",
    "new",
    "old_string",
    "new_string",
    "content",
    "url",
  ]);
  const remaining = Object.entries(args).filter(
    ([key, value]) =>
      !dedicated.has(key) && value !== null && value !== undefined,
  );
  const scope = Object.entries(data.scope || {}).filter(
    ([, value]) => value !== null && value !== undefined && value !== "",
  );
  if (
    !data.tool &&
    before === undefined &&
    after === undefined &&
    content === undefined &&
    !command &&
    !path &&
    !url &&
    !remaining.length &&
    !scope.length
  ) {
    return null;
  }
  return (
    <div className="run-step-approval-payload">
      {data.tool && (
        <p className="run-step-approval-tool">
          <span>{t("ツール")}</span>
          <code>{data.tool}</code>
          {data.risk && <em className="run-step-approval-risk">{data.risk}</em>}
        </p>
      )}
      {path && (
        <p className="run-step-approval-field">
          <span>{t("パス")}</span>
          <code>{path}</code>
        </p>
      )}
      {command && <pre className="run-step-approval-code">{command}</pre>}
      {url && (
        <p className="run-step-approval-field">
          <span>URL</span>
          <code>{url}</code>
        </p>
      )}
      {(before !== undefined || after !== undefined) && (
        <div className="run-step-approval-diff">
          {before !== undefined && (
            <div>
              <b>{t("変更前")}</b>
              <pre>{before}</pre>
            </div>
          )}
          {after !== undefined && (
            <div>
              <b>{t("変更後")}</b>
              <pre>{after}</pre>
            </div>
          )}
        </div>
      )}
      {content !== undefined && (
        <div className="run-step-approval-diff">
          <div>
            <b>{t("内容")}</b>
            <pre>{content}</pre>
          </div>
        </div>
      )}
      {remaining.map(([key, value]) => (
        <p className="run-step-approval-field" key={key}>
          <span>{key}</span>
          <code>
            {typeof value === "string" ? value : JSON.stringify(value)}
          </code>
        </p>
      ))}
      {scope.length > 0 && (
        <div className="run-step-approval-scope">
          <b>{t("常に許可の範囲")}</b>
          <dl>
            {scope.map(([key, value]) => (
              <div key={key}>
                <dt>{key}</dt>
                <dd>
                  {typeof value === "string" ? value : JSON.stringify(value)}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}

/** 承認カードだけ切り出した行内コンポーネント。呼び出しごとに hooks を持つ。 */
function CallApproval({
  call,
  approvals,
  onApproval,
}: {
  call: ToolCallHistory;
  approvals?: Approval[];
  onApproval: ApprovalDecisionHandler;
}) {
  const [pendingDecision, setPendingDecision] =
    useState<ApprovalDecision | null>(null);
  const submitting = useRef(false);
  const approval = approvals?.find((item) => item.id === call.approval?.id);
  const elevated = isElevatedRisk(approval?.data?.risk);
  // A single run can request several approvals while this call stays mounted.
  // Pair the acknowledgement with the exact prompt (id + payload) and derive it
  // during render; a passive effect reset leaves a frame where the previous
  // acknowledgement could authorise the next destructive command.
  const approvalKey = `${call.approval?.id ?? ""}:${JSON.stringify(approval?.data ?? null)}`;
  const [ack, setAck] = useState<{ key: string; value: boolean }>({
    key: "",
    value: false,
  });
  const acknowledged = ack.key === approvalKey && ack.value;
  const setAcknowledged = (value: boolean) =>
    setAck({ key: approvalKey, value });
  async function decide(decision: ApprovalDecision) {
    if (elevated && decision !== "denied" && !acknowledged) return;
    if (!call.approval || submitting.current) return;
    submitting.current = true;
    setPendingDecision(decision);
    try {
      // Only a risky *grant* carries the acknowledgement the server requires.
      // Deny and non-risky decisions keep the plain `{ decision }` payload.
      const acknowledgeRisk =
        elevated && decision !== "denied" && acknowledged ? true : undefined;
      await onApproval(call.approval.id, decision, acknowledgeRisk);
    } finally {
      submitting.current = false;
      setPendingDecision(null);
    }
  }
  if (!call.approval || call.status !== "waiting_approval") return null;
  return (
    <div className="run-step-approval" aria-busy={pendingDecision !== null}>
      <span className="run-step-approval-label">
        <ShieldCheck size={14} /> {t("承認が必要です")}
      </span>
      {approval && <ApprovalPayload data={approval.data} />}
      {elevated && (
        <p className="run-step-approval-warning">
          {t(
            "変更を伴う操作は「常に許可」に保存できません。実行のたびに確認します。",
          )}
        </p>
      )}
      {elevated && (
        <label className="run-step-approval-ack">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(event) => setAcknowledged(event.target.checked)}
          />
          {t("内容を理解しました。この操作を実行します。")}
        </label>
      )}
      <span className="run-step-approval-actions">
        <button
          disabled={pendingDecision !== null || (elevated && !acknowledged)}
          onClick={() => void decide("once")}
        >
          {t("今回のみ")}
        </button>
        {!elevated && (
          <button
            disabled={pendingDecision !== null}
            onClick={() => void decide("always")}
          >
            {t("この操作を常に許可")}
          </button>
        )}
        <button
          disabled={pendingDecision !== null}
          onClick={() => void decide("denied")}
        >
          {t("拒否")}
        </button>
      </span>
    </div>
  );
}

function GroupRow({
  group,
  approvals,
  onApproval,
  defaultOpen,
}: {
  group: CallGroup;
  approvals?: Approval[];
  onApproval: ApprovalDecisionHandler;
  defaultOpen: boolean;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const status = groupStatus(group.calls);
  const display = groupPresentation[status];
  const labels: string[] = [];
  for (const call of group.calls) {
    const label = shortLabel(call);
    if (!labels.includes(label)) labels.push(label);
  }
  // 同じ種類のプレビューは「読み込み a, b」のように1行へ畳む。
  const previewLines: { label: string; text: string }[] = [];
  for (const label of labels) {
    const texts = group.calls
      .filter((call) => shortLabel(call) === label)
      .flatMap((call) => {
        const preview = previewOf(call);
        return preview ? [preview] : [];
      });
    if (texts.length > 0) {
      previewLines.push({ label, text: texts.join(", ") });
    }
  }
  const extras = group.calls.flatMap((call) => {
    const items: { key: string; node: React.ReactNode }[] = [];
    if (call.failure) {
      items.push({
        key: `${call.id}-failure`,
        node: (
          <p className="run-step-failure">
            <AlertTriangle size={13} /> {call.failure}
          </p>
        ),
      });
    }
    if (call.retry.available && call.retry.label) {
      items.push({
        key: `${call.id}-retry`,
        node: (
          <p className="run-step-retry">
            <RotateCw size={12} /> {call.retry.label}
          </p>
        ),
      });
    }
    if (call.result_activity?.label) {
      items.push({
        key: `${call.id}-result-label`,
        node: (
          <p className="run-step-result-label">{call.result_activity.label}</p>
        ),
      });
    }
    const sources = call.result_activity?.sources || [];
    if (sources.length > 0) {
      items.push({
        key: `${call.id}-sources`,
        node: (
          <div className="run-step-sources">
            {sources.map((source) =>
              isSafeHttpUrl(source.url) ? (
                <a
                  key={source.url}
                  href={source.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink size={12} />
                  {source.host}
                </a>
              ) : (
                <span key={source.url}>
                  <ExternalLink size={12} />
                  {source.host}
                </span>
              ),
            )}
            {!!call.result_activity?.remaining && (
              <span>
                {t("あと")} {call.result_activity.remaining} {t("件")}
              </span>
            )}
          </div>
        ),
      });
    }
    if (call.artifact) {
      items.push({
        key: `${call.id}-artifact`,
        node: (
          <a
            className="run-step-artifact"
            href={
              "/api/v1/artifacts/" +
              encodeURIComponent(call.artifact.artifact_id)
            }
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("成果物をダウンロード")}
          </a>
        ),
      });
    }
    return items;
  });
  const hasApproval = group.calls.some(
    (call) => call.approval && call.status === "waiting_approval",
  );
  const expandable =
    previewLines.length > 0 || extras.length > 0 || hasApproval;
  // 注目が必要な行（実行中・承認待ち・失敗・結果不明）は開いておく。
  // 閉じていても中身は DOM に残るため、検索・テストからは参照できる。
  const needsAttention = status !== "completed" || hasApproval;
  const open = userOpen ?? (defaultOpen || needsAttention);
  const StatusIcon =
    status === "completed"
      ? CheckCircle2
      : status === "failed"
        ? AlertTriangle
        : status === "running"
          ? Loader2
          : status === "waiting_approval"
            ? Clock3
            : HelpCircle;

  const summary = (
    <>
      <span className="run-group-index">{group.startIndex}</span>
      <span className="run-group-labels">
        {labels.map((label) => t(label)).join(t("、"))}
      </span>
      <span className={"run-group-status " + display.tone}>
        <StatusIcon size={14} aria-hidden="true" />
        {t(display.label)}
      </span>
      {expandable && (
        <ChevronDown
          className="run-group-chevron"
          size={15}
          aria-hidden="true"
        />
      )}
    </>
  );

  return (
    <li className={"run-group " + status}>
      {expandable ? (
        <details
          className="run-group-details"
          open={open}
          onToggle={(e) => setUserOpen(e.currentTarget.open)}
        >
          <summary className="run-group-summary">{summary}</summary>
          <div className="run-group-body">
            {previewLines.map((line) => (
              <p className="run-group-preview" key={line.label}>
                <span className="run-group-preview-label">{t(line.label)}</span>
                <span className="run-group-preview-text">{line.text}</span>
              </p>
            ))}
            {extras.map((item) => (
              <div key={item.key}>{item.node}</div>
            ))}
            {group.calls.map((call) => (
              <CallApproval
                key={call.id}
                call={call}
                approvals={approvals}
                onApproval={onApproval}
              />
            ))}
          </div>
        </details>
      ) : (
        <div className="run-group-summary is-static">{summary}</div>
      )}
    </li>
  );
}

export function RunActivity({
  calls,
  approvals,
  running = false,
  onApproval,
}: {
  calls: ToolCallHistory[];
  approvals?: Approval[];
  running?: boolean;
  onApproval: ApprovalDecisionHandler;
}) {
  if (!calls.length) return null;
  const groups = groupToolCalls(calls);
  const waiting = calls.some((call) => call.status === "waiting_approval");
  const failed = calls.some(
    (call) => call.status === "failed" || call.status === "unknown",
  );
  return (
    <section
      className={
        "run-activity" +
        (running ? " is-running" : "") +
        (failed ? " has-error" : "")
      }
      aria-label={t("ツール実行履歴")}
    >
      <ol className="run-groups">
        {groups.map((group) => (
          <GroupRow
            key={group.calls[0].id}
            group={group}
            approvals={approvals}
            onApproval={onApproval}
            defaultOpen={Boolean(running || waiting)}
          />
        ))}
      </ol>
    </section>
  );
}
