import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { appendDraft } from "./draftInsert";
import {
  ArrowUp,
  ArrowDown,
  Pause,
  Check,
  ListChecks,
  Pencil,
  Trash2,
} from "lucide-react";
import { api } from "@/lib/api";
import { isImeConfirm } from "@/lib/ime";
import { t, tf } from "@/lib/i18n";
import { isBusy } from "@/lib/runEvents";
import { useRunEvents } from "@/lib/runStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ErrorBadge } from "@/components/shared";

interface Submission {
  runId: string;
  content: string;
}

const listeners = new Set<(submission: Submission) => void>();

/** Called the moment a mid-Run message is handed to the engine. The strip
 *  subscribes below and shows it immediately instead of waiting for the 2s
 *  poll; the poll result later replaces the optimistic row. */
export function reportSteeringSubmission(runId: string, content: string) {
  const submission = { runId, content };
  for (const listener of listeners) listener(submission);
}

function subscribe(listener: (submission: Submission) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Messages typed while a Run is streaming wait in the engine's in-memory queue
 * and are folded in at the next turn boundary. They used to be invisible until
 * that boundary — a user who sent a correction could not tell whether it was
 * queued, ignored, or already applied. This strip shows the queue and allows
 * editing/removing a message before the model sees it.
 *
 * The queue is drained between turns, so polling stops as soon as the Run is
 * no longer busy and an empty result means "nothing pending", not an error.
 */
export function SteeringQueue({
  conversationId,
}: {
  conversationId: string | null;
}) {
  const runId = useRunEvents((s) =>
    conversationId ? (s.byConversation[conversationId]?.runId ?? null) : null,
  );
  const status = useRunEvents((s) =>
    conversationId
      ? (s.byConversation[conversationId]?.timeline.status ?? null)
      : null,
  );
  const busy = !!status && isBusy(status);
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [pending, setPending] = useState<
    (Submission & { id: number; at: number })[]
  >([]);
  const nextPendingId = useRef(0);
  const pendingTimers = useRef<Set<number>>(new Set());

  useEffect(
    () =>
      subscribe((submission) => {
        const id = (nextPendingId.current += 1);
        setPending((previous) => [
          ...previous,
          { ...submission, id, at: Date.now() },
        ]);
        // A rejected/very slow steer must not leave a ghost row forever.
        const timer = window.setTimeout(() => {
          pendingTimers.current.delete(timer);
          setPending((previous) => previous.filter((item) => item.id !== id));
        }, 10_000);
        pendingTimers.current.add(timer);
        void queryClient.invalidateQueries({
          queryKey: ["steering", submission.runId],
        });
      }),
    [queryClient],
  );

  useEffect(() => {
    const timers = pendingTimers.current;
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const queue = useQuery({
    queryKey: ["steering", runId],
    queryFn: () => api.listSteering(runId!),
    enabled: !!runId && busy,
    refetchInterval: 2_000,
    staleTime: 1_000,
  });

  // Once the engine reports the message, the authoritative row supersedes the
  // optimistic one. Matching by content avoids duplicate rows even when a poll
  // lands while the optimistic row is still on screen.
  useEffect(() => {
    const confirmed = queue.data;
    if (!confirmed?.length) return;
    setPending((previous) =>
      previous.filter(
        (item) =>
          item.runId !== runId ||
          !confirmed.some((message) => message.content === item.content),
      ),
    );
  }, [queue.data, runId]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["steering", runId] });
  };

  const dragging = useRef<number | null>(null);
  const move = useMutation({
    mutationFn: ({ seq, target }: { seq: number; target: number }) =>
      api.moveSteering(runId!, seq, target),
    onSettled: invalidate,
  });
  const hold = useMutation({
    mutationFn: async ({
      seq,
      content,
      slot,
    }: {
      seq: number;
      content: string;
      slot: string;
    }) => {
      if (!(await api.removeSteering(runId!, seq)))
        throw new Error(t("指示はすでに処理されました"));
      if (!appendDraft(content, slot))
        throw new Error(t("下書きに戻せませんでした"));
    },
    onSettled: invalidate,
  });
  const update = useMutation({
    mutationFn: (input: { seq: number; content: string }) =>
      api.updateSteering(runId!, input.seq, input.content),
    onSuccess: () => {
      setEditing(null);
      invalidate();
    },
  });

  const remove = useMutation({
    mutationFn: (seq: number) => api.removeSteering(runId!, seq),
    onSuccess: () => invalidate(),
  });

  useEffect(() => {
    if (editing === null) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);

  // A Run that finishes/refreshes can consume the message being edited.
  useEffect(() => {
    if (!busy) setEditing(null);
  }, [busy]);

  const confirmed = queue.data ?? [];
  const rows = [
    ...confirmed.map((item) => ({
      key: `seq-${item.seq}`,
      seq: item.seq,
      content: item.content,
      queued: false,
    })),
    ...pending
      .filter(
        (item) =>
          item.runId === runId &&
          !confirmed.some((message) => message.content === item.content),
      )
      .map((item) => ({
        key: `pending-${item.id}`,
        seq: -item.id,
        content: item.content,
        queued: true,
      })),
  ];
  if (!runId || !busy || rows.length === 0) return null;

  const error = update.error ?? remove.error ?? move.error ?? hold.error;

  return (
    <div className="mx-auto w-full max-w-content shrink-0 px-4 pt-2 sm:px-6">
      <div className="flex w-full flex-col gap-1.5 rounded-xl border border-line bg-surface/95 px-3 py-2 shadow-xs">
        <div className="flex items-center gap-1.5 text-2xs text-faint">
          <ListChecks size={11} aria-hidden="true" />
          <span aria-live="polite" aria-atomic="true">
            {tf("{count}件の指示を次のターンで送信します", {
              count: rows.length,
            })}
          </span>
        </div>
        {error !== null && <ErrorBadge error={error} />}
        <ul className="flex flex-col gap-1">
          {rows.map((item, index) => (
            <li
              key={item.key}
              draggable={
                !item.queued && editing === null && confirmed.length > 1
              }
              onDragStart={(e) => {
                dragging.current = item.seq;
                e.dataTransfer.setData(
                  "application/x-mix-steer",
                  String(item.seq),
                );
              }}
              onDragEnd={() => {
                dragging.current = null;
              }}
              onDragOver={(e) => {
                if (!item.queued && dragging.current !== null)
                  e.preventDefault();
              }}
              onDrop={(e) => {
                e.preventDefault();
                const seq = dragging.current;
                dragging.current = null;
                if (
                  !item.queued &&
                  seq !== null &&
                  seq !== item.seq &&
                  !move.isPending
                )
                  move.mutate({ seq, target: item.seq });
              }}
              className="flex min-w-0 items-start gap-1.5 rounded-lg border border-line bg-inset/60 px-2.5 py-1.5"
            >
              <span className="text-xs tabular-nums text-muted">
                {index + 1}
              </span>
              {editing === item.seq ? (
                <>
                  <Input
                    ref={inputRef}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      // Confirming a conversion must not save an unfinished
                      // draft as the queued instruction.
                      if (isImeConfirm(e)) return;
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setEditing(null);
                      } else if (e.key === "Enter") {
                        e.preventDefault();
                        if (draft.trim() && !update.isPending) {
                          update.mutate({ seq: item.seq, content: draft });
                        }
                      }
                    }}
                    aria-label={t("指示を編集")}
                    className="h-7 min-w-0 flex-1 text-xs"
                  />
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    disabled={!draft.trim() || update.isPending}
                    onClick={() =>
                      update.mutate({ seq: item.seq, content: draft })
                    }
                    title={t("保存")}
                    aria-label={t("保存")}
                  >
                    <Check size={12} />
                  </Button>
                </>
              ) : (
                <>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs leading-5 text-fg">
                    {item.content}
                  </span>
                  {item.queued ? (
                    <span className="shrink-0 text-2xs text-faint">
                      {t("送信中…")}
                    </span>
                  ) : (
                    <>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        disabled={hold.isPending || !conversationId}
                        aria-label={t("保留して下書きに戻す")}
                        title={t("保留して下書きに戻す")}
                        onClick={() =>
                          hold.mutate({
                            seq: item.seq,
                            content: item.content,
                            slot: conversationId!,
                          })
                        }
                      >
                        <Pause size={11} />
                      </Button>
                      {confirmed.length > 1 &&
                        ([-1, 1] as const).map((delta) => (
                          <Button
                            key={delta}
                            size="icon-sm"
                            variant="ghost"
                            aria-label={
                              delta < 0 ? t("指示を上へ") : t("指示を下へ")
                            }
                            disabled={
                              move.isPending || !confirmed[index + delta]
                            }
                            onClick={() =>
                              move.mutate({
                                seq: item.seq,
                                target: confirmed[index + delta].seq,
                              })
                            }
                          >
                            {delta < 0 ? (
                              <ArrowUp size={11} />
                            ) : (
                              <ArrowDown size={11} />
                            )}
                          </Button>
                        ))}
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        onClick={() => {
                          setDraft(item.content);
                          setEditing(item.seq);
                        }}
                        title={t("指示を編集")}
                        aria-label={t("指示を編集")}
                        className="shrink-0 text-faint hover:text-fg"
                      >
                        <Pencil size={11} />
                      </Button>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="shrink-0 text-faint hover:text-danger"
                        disabled={remove.isPending}
                        onClick={() => remove.mutate(item.seq)}
                        title={t("指示を削除")}
                        aria-label={t("指示を削除")}
                      >
                        <Trash2 size={11} />
                      </Button>
                    </>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
