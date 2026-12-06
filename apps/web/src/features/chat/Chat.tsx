import { api, type Row } from "@/app/api";
import { t } from "@/app/i18n";
import { PromptModal } from "@/components/modal";
import { useRows } from "@/components/shared";
import { useToast } from "@/components/toast";
import { safeStorage } from "@/lib/storage";
import { useSettings } from "@/lib/queries";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Pencil, Pin, PinOff } from "lucide-react";

import { ChatActionsProvider, type ChatActions } from "./ChatActionsContext";
import { ChatComposer } from "./ChatComposer";
import { ChatTranscript } from "./ChatTranscript";
import { ChatWelcome } from "./ChatWelcome";
import { nextVisit, type Welcome, type WorkspaceSnapshot } from "./greeting";
import {
  liveToolCalls,
  ACTIVE_RUN_STATUSES,
  type ApprovalDecision,
  type Artifact,
  type ChatAgent,
  type ChatMode,
  type ChatModel,
  type ConversationHistory,
  type PermissionRule,
  type Run,
  type RunStatus,
  type Tool,
  type ToolCallHistory,
} from "./types";
import { useChatActions } from "./useChatActions";
import { useChatRunStream } from "./useChatRunStream";

export function Chat({ workspace }: { workspace: WorkspaceSnapshot | null }) {
  const { id, projectId } = useParams();
  const draftKey = `mix:web-draft:${id ?? "new"}`;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const models = useRows<ChatModel>("/models"),
    providers = useRows<Row>("/providers"),
    projects = useRows<Row>("/projects"),
    agents = useRows<ChatAgent>("/agents"),
    tools = useQuery<Tool[]>({
      queryKey: ["/tools"],
      queryFn: ({ signal }) =>
        api("/tools", "GET", undefined, undefined, { signal }),
    }),
    permissionRules = useRows<PermissionRule>("/permission-rules");
  const settings = useSettings<{ data: { default_model_id?: string } }>();
  const { addToast } = useToast();
  // Point-read the current thread: the sidebar is paginated, so searching its
  // cached page for this id fails for older threads.
  const conversation = useQuery<Row>({
    queryKey: ["conversation", id],
    queryFn: ({ signal }) =>
      api(`/conversations/${id}`, "GET", undefined, undefined, { signal }),
    enabled: !!id,
  });
  const currentConversation = conversation.data;
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [model, setModel] = useState("auto"),
    [temporaryMode, setTemporaryMode] = useState(false),
    [allowTools, setAllowTools] = useState(false),
    [mode, setMode] = useState<ChatMode>("chat"),
    [reasoningEffort, setReasoningEffort] = useState(() => {
      const stored = safeStorage.get("mix-agent-thinking-effort") || "";
      return ["", "low", "medium", "high", "xhigh", "max"].includes(stored)
        ? stored
        : "";
    }),
    [researchMode, setResearchMode] = useState(false),
    [selectedProject, setSelectedProject] = useState(projectId || ""),
    [agent, setAgent] = useState(""),
    [text, setText] = useState(() => {
      try {
        return sessionStorage.getItem(draftKey) || "";
      } catch {
        return "";
      }
    }),
    [error, setError] = useState<unknown>(null),
    [sendFailed, setSendFailed] = useState(false),
    [busy, setBusy] = useState(false),
    [attachments, setAttachments] = useState<Artifact[]>([]),
    [uploading, setUploading] = useState(false),
    [runId, setRunId] = useState("");
  // Inline edit of a sent user turn, and the regeneration it triggers.
  const [editingId, setEditingId] = useState<string | null>(null),
    [editText, setEditText] = useState(""),
    [savingEdit, setSavingEdit] = useState(false);
  const [welcome, setWelcome] = useState<Welcome | null>(null);
  // `nextVisit` advances the stored visit count, so guard against React
  // StrictMode's double-invoked effect: without this the count (and the recent
  // fragment list) would be bumped twice per mount.
  const welcomePicked = useRef(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const restoredConversation = useRef<string | undefined>(undefined);
  const modelInitializedFor = useRef<string | null>(null);
  const reconciledRun = useRef<string | null>(null);
  const runResetTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (runResetTimer.current !== null) {
        clearTimeout(runResetTimer.current);
        runResetTimer.current = null;
      }
    },
    [],
  );
  const history = useQuery<ConversationHistory>({
    queryKey: ["messages", id],
    queryFn: ({ signal }) =>
      api(
        "/conversations/" + encodeURIComponent(id ?? "") + "/messages",
        "GET",
        undefined,
        undefined,
        {
          signal,
        },
      ),
    enabled: !!id,
  });
  const { streamText, reasoning, events, streamConnected } = useChatRunStream({
    conversationId: id,
    runId,
    storedRuns: history.data?.runs,
    onFinish: () => setBusy(false),
    onStreamLost: setError,
  });
  const run = useQuery<Run>({
    queryKey: ["run", runId],
    queryFn: ({ signal }) =>
      api("/runs/" + encodeURIComponent(runId), "GET", undefined, undefined, {
        signal,
      }),
    enabled: !!runId,
    refetchInterval: (q) =>
      !streamConnected &&
      ACTIVE_RUN_STATUSES.includes(q.state.data?.status as RunStatus)
        ? 1500
        : false,
  });
  const runActive = ACTIVE_RUN_STATUSES.includes(run.data?.status as RunStatus);
  const toolHistory = useQuery<ToolCallHistory[]>({
    queryKey: ["tool-calls", id],
    queryFn: ({ signal }) =>
      api(
        "/conversations/" + encodeURIComponent(id ?? "") + "/tool-calls",
        "GET",
        undefined,
        undefined,
        {
          signal,
        },
      ),
    enabled: !!id,
    refetchInterval: !streamConnected && runActive ? 5000 : false,
  });
  useEffect(() => {
    if (projectId) setSelectedProject(projectId);
  }, [projectId]);
  useEffect(() => {
    try {
      sessionStorage.setItem(draftKey, text);
    } catch {
      // Storage can be disabled; the draft simply stays in memory.
    }
  }, [draftKey, text]);
  useEffect(() => {
    if (welcomePicked.current || !workspace) return;
    welcomePicked.current = true;
    setWelcome(
      nextVisit({
        ...workspace,
        projectCount: projects.data?.length ?? 0,
        agentCount: agents.data?.length ?? 0,
      }).welcome,
    );
  }, [agents.data, projects.data, workspace]);
  useEffect(() => {
    if (!runId || !run.data || streamConnected) return;
    if (
      !["completed", "failed", "cancelled", "interrupted"].includes(
        run.data.status,
      )
    )
      return;
    const revision = `${runId}:${run.data.status}`;
    if (reconciledRun.current === revision) return;
    reconciledRun.current = revision;
    void qc.invalidateQueries({ queryKey: ["messages", id] });
    void qc.invalidateQueries({ queryKey: ["tool-calls", id] });
  }, [id, qc, run.data, runId, streamConnected]);
  useEffect(() => {
    restoredConversation.current = undefined;
    modelInitializedFor.current = null;
    setRunId("");
  }, [id]);
  useEffect(() => {
    const latestRun = history.data?.runs?.at(-1);
    // Only seed the selected Run. Unconditionally assigning the latest Run on
    // every history refetch let a slow response overwrite the Run the user had
    // just started (and the stream reconnected to the wrong one).
    if (latestRun) setRunId((current) => current || latestRun.id);
    if (id && history.data && restoredConversation.current !== id) {
      restoredConversation.current = id;
      setSelectedProject(
        (history.data as ConversationHistory & { project_id?: string })
          .project_id || "",
      );
      const selection = history.data.selection;
      if (selection) {
        setAgent(selection.agent_id || "");
        setMode(selection.mode || "chat");
        setResearchMode(
          Boolean((selection as { research_mode?: boolean }).research_mode),
        );
      }
    }
  }, [history.data, id]);
  useEffect(() => {
    // The composer used to start every chat on "auto", so the model chosen in
    // Settings ▸ 既定モデル was silently ignored. Seed it from the conversation
    // selection, then the app default. Only once per conversation so an explicit
    // pick is never overwritten by a refetch.
    if (!settings.data) return;
    if (id && !history.data) return;
    if (modelInitializedFor.current === (id ?? "")) return;
    modelInitializedFor.current = id ?? "";
    setModel(
      history.data?.selection?.model_id ||
        settings.data.data.default_model_id ||
        "auto",
    );
  }, [history.data, id, settings.data]);
  const active = Boolean(
    run.data && ACTIVE_RUN_STATUSES.includes(run.data.status as RunStatus),
  );
  // Streamed frames re-render Chat often; recomputing the live tool list on
  // every frame defeated memo(ChatMessage) downstream via a fresh array.
  const live = useMemo(() => liveToolCalls(events, runId), [events, runId]);
  // Precompute run → message once; the old render did a nested filter/find for
  // every message on every streamed frame (O(n²) on long chats).
  const callsByMessage = useMemo(() => {
    const runToMessage = new Map(
      (history.data?.runs || []).map((run) => [run.id, run.message_id]),
    );
    const byMessage = new Map<string, ToolCallHistory[]>();
    for (const call of toolHistory.data || []) {
      const messageId = runToMessage.get(call.run_id);
      if (!messageId) continue;
      const list = byMessage.get(messageId);
      if (list) list.push(call);
      else byMessage.set(messageId, [call]);
    }
    return byMessage;
  }, [history.data?.runs, toolHistory.data]);
  const currentRunMessageId = history.data?.runs?.find(
    (r) => r.id === runId,
  )?.message_id;
  const latestUserMessageId = useMemo(
    () =>
      [...(history.data?.messages || [])]
        .reverse()
        .find((msg) => msg.data.role === "user")?.id,
    [history.data?.messages],
  );
  const hasNoProviders =
    !providers.isLoading &&
    !providers.isError &&
    (providers.data?.length ?? 0) === 0;
  const hasNoModels =
    !models.isLoading && !models.isError && (models.data?.length ?? 0) === 0;
  const needsProviderSetup = hasNoProviders || hasNoModels;
  const lastUserMessage = useMemo(
    () =>
      [...(history.data?.messages || [])]
        .reverse()
        .find((m) => m.data.role === "user"),
    [history.data?.messages],
  );
  const { send, attach, rate, startEdit, cancelEdit, saveEdit, retryLastRun } =
    useChatActions({
      conversationId: id,
      navigate,
      queryClient: qc,
      text,
      attachments,
      busy,
      active,
      uploading,
      needsProviderSetup,
      hasNoProviders,
      model,
      mode,
      reasoningEffort,
      researchMode,
      agent,
      temporaryMode,
      allowTools,
      selectedProject,
      editText,
      savingEdit,
      lastUserMessage,
      setText,
      setAttachments,
      setBusy,
      setError,
      setSendFailed,
      setRunId,
      setUploading,
      setEditingId,
      setEditText,
      setSavingEdit,
    });
  function retryRequest() {
    setError(null);
    if (runId) {
      setRunId("");
      if (runResetTimer.current !== null) clearTimeout(runResetTimer.current);
      runResetTimer.current = window.setTimeout(() => setRunId(runId), 10);
    }
    void history.refetch();
    void models.refetch();
    void providers.refetch();
    void tools.refetch();
    void permissionRules.refetch();
    void settings.refetch();
  }
  function handleApproval(
    approvalId: string,
    decision: ApprovalDecision,
    acknowledgeRisk?: boolean,
  ): Promise<void> {
    // The server rejects a grant for a risky approval unless it carries the
    // explicit acknowledgement the card's checkbox represents. Sending the
    // flag unconditionally would change the payload for ordinary decisions,
    // so only risky grants add it.
    const body: { decision: ApprovalDecision; acknowledgeRisk?: true } = {
      decision,
    };
    if (acknowledgeRisk) body.acknowledgeRisk = true;
    return api(
      "/approvals/" + encodeURIComponent(approvalId) + "/decision",
      "POST",
      body,
    )
      .then(() => {
        void qc.invalidateQueries({ queryKey: ["tool-calls", id] });
        void qc.invalidateQueries({ queryKey: ["run", runId] });
      })
      .catch((e: unknown) => setError(e));
  }
  function handleBrowserChange(browserRunId: string) {
    void qc.invalidateQueries({ queryKey: ["run", runId] });
    void qc.invalidateQueries({ queryKey: ["browser-frames", browserRunId] });
  }
  function handleAgentChange(nextAgent: string) {
    setAgent(nextAgent);
    const next = agents.data?.find((x) => x.id === nextAgent);
    if (next) {
      setMode(next.data.mode);
      if (next.data.mode !== "agent") setResearchMode(false);
      if (next.data.model_id) setModel(next.data.model_id);
    }
  }
  function handleModeChange(next: ChatMode) {
    setMode(next);
    if (next !== "agent") setResearchMode(false);
  }
  function handleResearchModeChange(checked: boolean) {
    setResearchMode(checked);
    if (checked) setMode("agent");
  }
  function handleTemporaryModeChange(value: boolean) {
    setTemporaryMode(value);
    if (value) setResearchMode(false);
  }
  function stopRun() {
    void api("/runs/" + encodeURIComponent(runId) + "/cancel", "POST").catch(
      (e: unknown) => setError(e),
    );
  }
  function handleResumed() {
    void qc.invalidateQueries({ queryKey: ["run", runId] });
    void qc.invalidateQueries({ queryKey: ["tool-calls", id] });
    setRunId("");
    if (runResetTimer.current !== null) clearTimeout(runResetTimer.current);
    runResetTimer.current = window.setTimeout(() => setRunId(runId), 10);
  }
  function handleBudgetResolved() {
    void qc.invalidateQueries({ queryKey: ["run", runId] });
  }
  // One bundle for every callback the transcript/composer chain needs. The
  // implementation is refreshed on every render via the ref, while the object
  // handed to context/memoized children keeps a stable identity — a fresh
  // callback per streamed frame defeated memo(ChatMessage) for the whole
  // history. Delegating through the ref also avoids long dependency arrays for
  // handlers such as `send` that close over most of this component's state.
  const actionsRef = useRef<ChatActions>(null!);
  actionsRef.current = {
    onEditChange: setEditText,
    onEditCancel: cancelEdit,
    onEditSave: (message) => void saveEdit(message),
    onEditStart: startEdit,
    onRate: rate,
    onApproval: handleApproval,
    onBrowserChange: handleBrowserChange,
    onRetryRun: () => void retryLastRun(),
    onError: setError,
    onResumed: handleResumed,
    onBudgetResolved: handleBudgetResolved,
  };
  const actions = useMemo<ChatActions>(
    () => ({
      onEditChange: (value) => actionsRef.current.onEditChange(value),
      onEditCancel: () => actionsRef.current.onEditCancel(),
      onEditSave: (message) => actionsRef.current.onEditSave(message),
      onEditStart: (message) => actionsRef.current.onEditStart(message),
      onRate: (id, current, value) =>
        actionsRef.current.onRate(id, current, value),
      onApproval: (id, decision, acknowledgeRisk) =>
        actionsRef.current.onApproval(id, decision, acknowledgeRisk),
      onBrowserChange: (id) => actionsRef.current.onBrowserChange(id),
      onRetryRun: () => actionsRef.current.onRetryRun(),
      onError: (error) => actionsRef.current.onError(error),
      onResumed: () => actionsRef.current.onResumed(),
      onBudgetResolved: () => actionsRef.current.onBudgetResolved(),
    }),
    [],
  );
  const conversationTitle = (() => {
    const stored = String(currentConversation?.data.title || "").trim();
    if (stored) return stored;
    const content = String(lastUserMessage?.data.content || "").trim();
    if (!content) return t("チャット");
    return content.length > 60 ? content.slice(0, 60) + "…" : content;
  })();
  useEffect(() => {
    if (!id) return;
    document.title = `${conversationTitle} · MIX agent`;
  }, [conversationTitle, id]);
  function pickSuggestion(prompt: string) {
    setText(prompt);
    composer.current?.focus();
  }
  async function togglePinned() {
    if (!id || !currentConversation) return;
    try {
      await api(`/conversations/${id}/state`, "PATCH", {
        pinned: !currentConversation.data.pinned,
      });
      await qc.invalidateQueries({ queryKey: ["/conversations"] });
      await qc.invalidateQueries({ queryKey: ["conversation", id] });
    } catch (cause) {
      addToast({
        type: "error",
        title: t("操作に失敗しました"),
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }
  async function renameConversation(value: string) {
    const title = value.trim();
    setRenameOpen(false);
    if (!id || !title || title === currentConversation?.data.title) return;
    try {
      await api(`/conversations/${id}`, "PATCH", { title });
      await qc.invalidateQueries({ queryKey: ["/conversations"] });
      await qc.invalidateQueries({ queryKey: ["conversation", id] });
      addToast({ type: "success", title: t("名前を変更しました") });
    } catch (cause) {
      addToast({
        type: "error",
        title: t("操作に失敗しました"),
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }
  useEffect(() => {
    // A brand-new chat should be typable immediately on desktop. On touch
    // devices an autofocus would pop the keyboard and cover the welcome hero.
    if (id || !window.matchMedia("(min-width: 761px)").matches) return;
    composer.current?.focus();
  }, [id]);
  const showSkeleton = !!id && history.isLoading;
  const showWelcome =
    !id && !history.data?.messages?.length && Boolean(welcome);
  return (
    <div className="chat-page">
      {id && (
        <header className="chat-heading">
          <h1 title={conversationTitle}>{conversationTitle}</h1>
          <div className="chat-heading-actions">
            <button
              type="button"
              className="icon"
              onClick={() => void togglePinned()}
              aria-pressed={Boolean(currentConversation?.data.pinned)}
              aria-label={t(
                currentConversation?.data.pinned
                  ? "ピン留めを外す"
                  : "ピン留めする",
              )}
              title={t(
                currentConversation?.data.pinned
                  ? "ピン留めを外す"
                  : "ピン留めする",
              )}
            >
              {currentConversation?.data.pinned ? (
                <PinOff size={15} />
              ) : (
                <Pin size={15} />
              )}
            </button>
            <button
              type="button"
              className="icon"
              onClick={() => {
                setRenameValue(conversationTitle);
                setRenameOpen(true);
              }}
              aria-label={t("チャット名を変更")}
              title={t("チャット名を変更")}
            >
              <Pencil size={15} />
            </button>
          </div>
        </header>
      )}
      <div className="chat-body">
        <div className="conversation">
          <ChatActionsProvider actions={actions}>
            {showSkeleton || showWelcome ? (
              <ChatWelcome
                loading={showSkeleton}
                welcome={showWelcome ? welcome : null}
                onPickSuggestion={pickSuggestion}
              />
            ) : (
              <ChatTranscript
                conversationId={id}
                messages={history.data?.messages}
                runs={history.data?.runs}
                todos={history.data?.todos}
                allToolCalls={toolHistory.data}
                callsByMessage={callsByMessage}
                liveCalls={live}
                currentRunMessageId={currentRunMessageId}
                latestUserMessageId={latestUserMessageId}
                active={active}
                runId={runId}
                run={run.data}
                streamText={streamText}
                reasoning={reasoning}
                fetchedAt={run.dataUpdatedAt}
                editingId={editingId}
                editText={editText}
                savingEdit={savingEdit}
                editDisabled={active || busy}
                canRetry={!!lastUserMessage}
              />
            )}
            <ChatComposer
              text={text}
              onTextChange={setText}
              onSubmit={send}
              textareaRef={composer}
              attachments={attachments}
              onRemoveAttachment={(attachment) =>
                setAttachments((xs) => xs.filter((x) => x !== attachment))
              }
              onAttach={attach}
              uploading={uploading}
              models={models.data}
              agents={agents.data}
              projects={projects.data}
              tools={tools.data}
              permissionRules={permissionRules.data}
              model={model}
              onModelChange={setModel}
              mode={mode}
              onModeChange={handleModeChange}
              reasoningEffort={reasoningEffort}
              onReasoningEffortChange={(value) => {
                setReasoningEffort(value);
                safeStorage.set("mix-agent-thinking-effort", value);
              }}
              researchMode={researchMode}
              onResearchModeChange={handleResearchModeChange}
              agent={agent}
              onAgentChange={handleAgentChange}
              selectedProject={selectedProject}
              onSelectedProjectChange={setSelectedProject}
              conversationId={id}
              temporaryMode={temporaryMode}
              onTemporaryModeChange={handleTemporaryModeChange}
              allowTools={allowTools}
              onAllowToolsChange={setAllowTools}
              active={active}
              busy={busy}
              needsProviderSetup={needsProviderSetup}
              hasNoProviders={hasNoProviders}
              pageError={
                error ||
                history.error ||
                models.error ||
                providers.error ||
                tools.error ||
                permissionRules.error ||
                settings.error
              }
              onRetry={sendFailed ? () => void send() : retryRequest}
              retryLabel={sendFailed ? t("再送信") : undefined}
              onConnectProvider={() => navigate("/settings/providers")}
              onStop={stopRun}
              run={run.data}
            />
          </ChatActionsProvider>
        </div>
      </div>
      {renameOpen && (
        <PromptModal
          title={t("チャット名を変更")}
          defaultValue={renameValue}
          onConfirm={(value) => void renameConversation(value)}
          onCancel={() => setRenameOpen(false)}
        />
      )}
    </div>
  );
}
