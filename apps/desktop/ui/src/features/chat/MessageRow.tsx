import { MessageRunLog } from "./MessageRunLog";
/// One transcript row: persisted user / assistant messages with inline edit,
/// retry and run-error surfaces.
///
/// Presentational row renderer used by `Transcript.tsx`. It is memoized with
/// stable props so each row only re-renders when its own message/run changes.
///
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  FileText,
  GitFork,
  Pencil,
  RefreshCw,
  Square,
  Undo2,
} from "lucide-react";
import { Markdown } from "@/components/Markdown";
import { CopyButton } from "@/components/CopyButton";
import { t, tf } from "@/lib/i18n";
import { isMacPlatform } from "@/lib/platform";
import { cn } from "@/lib/cn";
import {
  absoluteTime,
  displayModelName,
  formatDuration,
  relativeTime,
  stripLeakedMarkup,
} from "@/lib/format";
import type { MessageView, ModelView, RunView } from "@/lib/types";
import { Reasoning } from "./LiveBlock";
import { MessageFeedback } from "./MessageFeedback";
import { TurnRail } from "./TurnRail";
import { useUi } from "@/lib/ui";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Kbd } from "@/components/layout";

export interface MessageRowProps {
  message: MessageView;
  runs: Map<string, RunView>;
  models?: ModelView[];
  /** Edit this user turn and regenerate; absent on read-only transcripts. */
  onEdit?: (messageId: string, content: string) => Promise<void>;
  onRetry?: () => Promise<void> | void;
  /** Copy the conversation prefix up to this message into a new thread. */
  onFork?: (messageId: string) => Promise<void> | void;
  /** Roll the workspace and transcript back to just before this message. */
  onRollback?: (messageId: string) => Promise<void> | void;
  editDisabled?: boolean;
  retryDisabled?: boolean;
  /** Render this Run's failure under this (its last assistant) message. */
  showRunError?: boolean;
  /** Messages after this one. Editing this turn deletes all of them, so a
   *  non-zero tail has to be confirmed before the save is sent. */
  tailCount?: number;
  /** Shared minute clock from `Transcript`; keeps relative labels fresh without
   *  one interval per row. */
  now: number;
}

/** Hover-reveal on precise pointers; always visible on touch and keyboard. */
const REVEAL_ACTIONS =
  "flex items-center gap-0.5 transition-opacity duration-(--duration-feedback) ease-(--ease) [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/msg:opacity-100 [@media(hover:hover)]:group-focus-within/msg:opacity-100";

/** Shared icon-button treatment for row actions so they stay a quiet set. */
const ACTION_BUTTON = "shrink-0 text-faint hover:text-fg";

function runMetrics(run: RunView | undefined): {
  tokens: number | null;
  elapsed: number | null;
} {
  if (!run) return { tokens: null, elapsed: null };
  const usage = run.usage;
  const tokens =
    usage != null
      ? usage.input_tokens +
        usage.output_tokens +
        usage.cache_read_tokens +
        usage.cache_write_tokens
      : null;
  const elapsedMs =
    run.status === "running"
      ? Number.NaN
      : new Date(run.updated_at).getTime() - new Date(run.started_at).getTime();
  return {
    tokens: tokens != null && tokens > 0 ? tokens : null,
    elapsed: Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : null,
  };
}

export const MessageRow = memo(function MessageRow({
  message,
  runs,
  models = [],
  onEdit,
  onRetry,
  onFork,
  onRollback,
  editDisabled = false,
  retryDisabled = false,
  showRunError = false,
  tailCount = 0,
  now,
}: MessageRowProps) {
  const setActivityRunId = useUi((s) => s.setActivityRunId);
  const setRightPanel = useUi((s) => s.setRightPanel);
  const run = message.run_id ? runs.get(message.run_id) : undefined;

  if (message.role === "user") {
    return (
      <UserMessage
        message={message}
        run={run}
        onEdit={onEdit}
        onRetry={onRetry}
        onFork={onFork}
        onRollback={onRollback}
        editDisabled={editDisabled}
        retryDisabled={retryDisabled}
        showRunError={showRunError}
        tailCount={tailCount}
        now={now}
      />
    );
  }

  const { tokens, elapsed } = runMetrics(run);
  const footerElapsed = run?.tool_call_count ? null : elapsed;
  const canRegenerate =
    showRunError &&
    !!onRetry &&
    !!run &&
    run.status !== "cancelled" &&
    run.status !== "failed";

  return (
    <div className="message-row group/msg relative flex gap-2.5 sm:gap-3">
      <TurnRail />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-faint">
          <span
            className="max-w-56 truncate font-medium text-muted"
            title={message.model_id ?? undefined}
          >
            {displayModelName(message.model_id, models)}
          </span>
          {message.auto_selection && (
            <Badge
              tone="neutral"
              size="sm"
              title={message.auto_reason ?? undefined}
              aria-label={message.auto_reason ?? "Auto"}
            >
              Auto
            </Badge>
          )}
          <span aria-hidden="true" className="text-line-strong">
            ·
          </span>
          <time
            className="shrink-0 tabular-nums"
            dateTime={message.created_at}
            title={absoluteTime(message.created_at)}
          >
            {relativeTime(message.created_at, new Date(now))}
          </time>
        </div>
        {message.reasoning && <Reasoning text={message.reasoning} />}
        <div className="min-w-0 text-fg">
          <Markdown>{stripLeakedMarkup(message.content)}</Markdown>
        </div>
        {run?.replay_truncated && (
          <div
            role="status"
            className="flex items-start gap-1.5 rounded-lg border border-warning/40 bg-warning-soft px-2.5 py-1.5 text-2xs text-muted"
          >
            <AlertTriangle
              size={12}
              className="mt-0.5 shrink-0 text-warning"
              aria-hidden="true"
            />
            <span>
              {t(
                "イベント数が上限を超えたため、この実行のログの一部は省略されています（最新の結果は表示されています）。",
              )}
            </span>
          </div>
        )}
        {run?.status === "cancelled" && (
          <div
            role="status"
            className="flex flex-wrap items-center gap-1.5 text-xs text-muted"
          >
            <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-0.5 text-2xs">
              <Square size={10} aria-hidden="true" />
              {t("停止しました")}
            </span>
            {showRunError && onRetry && (
              <Button
                size="sm"
                variant="ghost"
                disabled={retryDisabled}
                onClick={() => void onRetry()}
              >
                {t("再実行")}
              </Button>
            )}
          </div>
        )}
        {run && run.tool_call_count > 0 && (
          <MessageRunLog
            run={run}
            elapsed={elapsed}
            failedCount={run.failed_tool_count ?? 0}
            onOpenActivity={() => {
              setActivityRunId(run.id);
              setRightPanel("activity");
            }}
          />
        )}
        {showRunError && run?.error && (
          <RunErrorAlert
            error={run.error}
            onRetry={onRetry}
            retryDisabled={retryDisabled}
          />
        )}
        <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-0.5">
          <div className={REVEAL_ACTIONS}>
            {message.auto_selection && (
              <MessageFeedback
                key={message.id}
                messageId={message.id}
                initial={message.feedback ?? null}
              />
            )}
            {canRegenerate && (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={retryDisabled}
                onClick={() => void onRetry?.()}
                title={t("この回答を破棄して再生成")}
                aria-label={t("回答を再生成")}
                className={ACTION_BUTTON}
              >
                <RefreshCw size={13} aria-hidden="true" />
              </Button>
            )}
            {onFork && (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={editDisabled}
                onClick={() => void onFork(message.id)}
                title={t("このメッセージから分岐")}
                aria-label={t("このメッセージから分岐")}
                className={ACTION_BUTTON}
              >
                <GitFork size={13} aria-hidden="true" />
              </Button>
            )}
            {onRollback && (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={editDisabled}
                onClick={() => void onRollback(message.id)}
                title={
                  editDisabled
                    ? t("実行中は巻き戻せません")
                    : t("このメッセージまで巻き戻す")
                }
                aria-label={t("このメッセージまで巻き戻す")}
                className={ACTION_BUTTON}
              >
                <Undo2 size={13} aria-hidden="true" />
              </Button>
            )}
            <CopyButton value={message.content} className={ACTION_BUTTON} />
          </div>
          {(tokens != null || footerElapsed != null) && (
            <div className="ms-auto flex shrink-0 items-center gap-2 font-mono text-2xs text-faint tabular-nums">
              {tokens != null && (
                <span title={t("トークン使用量")}>
                  {tokens.toLocaleString()} tok
                </span>
              )}
              {tokens != null && footerElapsed != null && (
                <span aria-hidden="true" className="text-line-strong">
                  ·
                </span>
              )}
              {footerElapsed != null && (
                <span title={t("実行時間")}>
                  {formatDuration(footerElapsed)}
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

/** A user turn with its inline editor. Kept separate from `MessageRow` so the
 *  editing state does not re-render the (memoised) assistant rows, and so the
 *  textarea's hooks only run for messages that actually carry them. */
function UserMessage({
  message,
  run,
  onEdit,
  onRetry,
  onFork,
  onRollback,
  editDisabled,
  retryDisabled = false,
  showRunError,
  tailCount = 0,
  now,
}: {
  message: MessageView;
  run: RunView | undefined;
  onEdit?: (messageId: string, content: string) => Promise<void>;
  onRetry?: () => Promise<void> | void;
  onFork?: (messageId: string) => Promise<void> | void;
  onRollback?: (messageId: string) => Promise<void> | void;
  editDisabled: boolean;
  retryDisabled?: boolean;
  showRunError: boolean;
  tailCount?: number;
  now: number;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const editTriggerRef = useRef<HTMLElement | null>(null);

  // Closing the editor unmounts the textarea. Hand focus back to the pencil
  // that opened it, otherwise keyboard users land on <body> mid-conversation.
  const closeEditor = () => {
    setEditing(false);
    setConfirming(false);
    const trigger = editTriggerRef.current;
    if (trigger?.isConnected) {
      window.requestAnimationFrame(() => trigger.focus());
    }
  };

  // Re-seed from the persisted text whenever the editor opens, and focus it so
  // the user can type without reaching for the mouse.
  useEffect(() => {
    if (!editing) return;
    setDraft(message.content);
    const frame = window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [editing, message.content]);

  const canSave =
    draft.trim().length > 0 &&
    draft.trim() !== message.content.trim() &&
    !saving;
  const saveHint = isMacPlatform() ? "⌘+Enter" : "Ctrl+Enter";
  const saveHintText = isMacPlatform()
    ? t("⌘+Enter で保存")
    : t("Ctrl+Enter で保存");

  const save = async () => {
    if (!canSave || !onEdit) return;
    // The backend truncates the conversation from this turn onward. That is
    // the intent of an edit, but it is destructive and irreversible, and the
    // editor previously looked like an ordinary save: one click on an old
    // prompt silently erased every later message, tool call and file change.
    // Confirm while a tail exists, and name what will be removed.
    if (tailCount > 0 && !confirming) {
      setConfirming(true);
      return;
    }
    setSaving(true);
    try {
      await onEdit(message.id, draft.trim());
      closeEditor();
    } catch {
      // The parent renders the failure; keeping the editor open preserves the
      // typed text instead of dropping it on a transient error.
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="message-row group/msg relative flex gap-2.5 sm:gap-3">
      <div
        className={cn(
          "ms-auto flex min-w-0 flex-col gap-1.5",
          editing ? "w-full" : "max-w-[88%] items-end",
        )}
      >
        <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-faint">
          <span className="font-medium text-muted">{t("あなた")}</span>
          <span aria-hidden="true" className="text-line-strong">
            ·
          </span>
          <time
            className="tabular-nums"
            dateTime={message.created_at}
            title={absoluteTime(message.created_at)}
          >
            {relativeTime(message.created_at, new Date(now))}
          </time>
          {!editing && (
            <div className={cn(REVEAL_ACTIONS, "ms-auto")}>
              {onFork && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => void onFork(message.id)}
                  disabled={editDisabled}
                  aria-label={t("このメッセージから分岐")}
                  title={t("このメッセージから分岐")}
                  className={ACTION_BUTTON}
                >
                  <GitFork size={13} aria-hidden="true" />
                </Button>
              )}
              {onRollback && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => void onRollback(message.id)}
                  disabled={editDisabled}
                  aria-label={t("このメッセージまで巻き戻す")}
                  title={
                    editDisabled
                      ? t("実行中は巻き戻せません")
                      : t("このメッセージまで巻き戻す")
                  }
                  className={ACTION_BUTTON}
                >
                  <Undo2 size={13} aria-hidden="true" />
                </Button>
              )}
              {onEdit && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={(event) => {
                    editTriggerRef.current = event.currentTarget;
                    setEditing(true);
                  }}
                  disabled={editDisabled}
                  aria-label={t("メッセージを編集")}
                  title={
                    editDisabled
                      ? t("実行中は編集できません")
                      : t("メッセージを編集")
                  }
                  className={ACTION_BUTTON}
                >
                  <Pencil size={13} aria-hidden="true" />
                </Button>
              )}
            </div>
          )}
        </div>
        {(message.attachments ?? []).length > 0 && (
          <div className="flex max-w-full min-w-0 flex-wrap gap-1.5">
            {(message.attachments ?? []).map((a, i) => {
              const attachmentName = a.filename ?? a.mime_type;
              return (
                <span
                  key={i}
                  className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-1 text-xs text-muted"
                >
                  <FileText size={12} className="shrink-0" aria-hidden="true" />
                  <span className="truncate" title={attachmentName}>
                    {attachmentName}
                  </span>
                </span>
              );
            })}
          </div>
        )}
        {editing ? (
          <div className="flex w-full flex-col gap-2">
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  closeEditor();
                  return;
                }
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void save();
                }
              }}
              rows={Math.min(10, Math.max(2, draft.split("\n").length))}
              aria-label={t("メッセージを編集")}
              className="max-h-64 w-full resize-none rounded-xl border border-brand bg-surface px-4 py-3 text-base leading-6 text-fg shadow-xs outline-none"
            />
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-2xs text-faint">
                {hintWithKeys(saveHintText, [saveHint])}
              </span>
              <span className="flex-1" />
              <Button size="sm" disabled={saving} onClick={closeEditor}>
                {t("キャンセル")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!canSave}
                onClick={() => void save()}
              >
                {saving ? <Spinner size={12} /> : t("保存")}
              </Button>
            </div>
            {confirming && (
              <div
                role="alert"
                className="flex w-full flex-col gap-2 rounded-xl border border-warning/40 bg-warning-soft px-3.5 py-3 text-xs text-fg"
              >
                <p className="m-0">
                  {tf(
                    "この後の{count}件のメッセージとツール実行履歴を削除して、この発言から再生成します。元に戻せません。",
                    { count: tailCount },
                  )}
                </p>
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setConfirming(false)}
                  >
                    {t("キャンセル")}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={saving}
                    onClick={() => void save()}
                  >
                    {saving ? <Spinner size={12} /> : t("削除して保存")}
                  </Button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="max-w-full rounded-2xl rounded-br-md bg-hover px-4 py-2.5 text-base leading-7 whitespace-pre-wrap [overflow-wrap:anywhere] text-fg">
            {message.content}
          </div>
        )}
        {showRunError && run?.error && (
          <RunErrorAlert
            error={run.error}
            onRetry={onRetry}
            retryDisabled={retryDisabled}
            className="w-full"
          />
        )}
      </div>
    </div>
  );
}

function RunErrorAlert({
  error,
  onRetry,
  retryDisabled = false,
  className,
}: {
  error: string;
  onRetry?: () => Promise<void> | void;
  retryDisabled?: boolean;
  className?: string;
}) {
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    if (!onRetry || retryDisabled || retrying) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };
  return (
    <Alert
      tone="danger"
      className={className}
      action={<CopyButton value={error} label={t("エラー内容をコピー")} />}
    >
      <div className="flex flex-col gap-1">
        <strong className="block font-medium">{t("実行に失敗しました")}</strong>
        <span className="whitespace-pre-wrap break-words text-xs leading-5">
          {error}
        </span>
        {onRetry && (
          <span className="mt-2 flex items-center gap-2">
            <Button
              variant="default"
              size="sm"
              disabled={retryDisabled || retrying}
              onClick={() => void retry()}
            >
              {retrying ? <Spinner size={12} /> : null}
              {t("再試行")}
            </Button>
            {retryDisabled && (
              <span className="text-xs text-faint">
                {t("実行中は再試行できません")}
              </span>
            )}
          </span>
        )}
      </div>
    </Alert>
  );
}

/** Render shortcut hints inside a translated string as `<Kbd>` chips.
 *
 *  Extracted alongside `MessageItem`: both the empty-state greeting and the
 *  edit-save hint bold their keys this way, so the hint stays one i18n string
 *  instead of being split into per-language fragments. */
export function hintWithKeys(text: string, keys: readonly string[]): ReactNode {
  const pattern = new RegExp(
    `(${keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
    "g",
  );
  return text
    .split(pattern)
    .map((part, i) => (keys.includes(part) ? <Kbd key={i}>{part}</Kbd> : part));
}
