import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ActiveRunView,
  AgentStatusSnapshot,
  AgentView,
  AttachmentPayload,
  BrowserInvokeOutput,
  CheckpointView,
  ChatGptDeviceStart,
  ChatGptDeviceStatus,
  ChatGptStatus,
  ConversationPage,
  ConversationStats,
  ConversationSummary,
  SandboxStatus,
  WorkspaceChanges,
  DiagnosticsExport,
  DiagnosticsReport,
  DirEntryView,
  DiscoveredModelView,
  FileContentView,
  FileDiffView,
  GitBranchesView,
  GitCommitView,
  GitDiffView,
  GitStatusView,
  ContentMatchView,
  PtyReadView,
  WorkspaceDiagnosticsView,
  RollbackToMessageOutput,
  HealthReport,
  InterruptedRunView,
  KnowledgeDocView,
  KnowledgeSearchHit,
  LiveActivityStatus,
  LocalJobView,
  LocalRuntimeSnapshotView,
  LocalRuntimeView,
  LocalScanView,
  McpConnectionView,
  ConflictResolutionView,
  MemoryLinkView,
  MemoryRevisionView,
  MemorySearchHit,
  MemoryView,
  MessageSearchHit,
  MessageView,
  MessageFeedbackValue,
  ModelView,
  OpenTarget,
  PendingApprovalView,
  PermissionRuleView,
  ProjectView,
  ProviderPresetView,
  ProviderView,
  QuotaSnapshot,
  RunEventView,
  UsageSummary,
  RunEventSearchHit,
  RunView,
  ScheduleJobView,
  SendMessageOutput,
  SettingsView,
  SpotlightStatus,
  SpotlightTarget,
  SkillResourceView,
  SkillRevisionView,
  SkillView,
  ToolCallHistoryPage,
  TerminalCommandView,
  ToolResultView,
  ToolView,
  UserShellPoll,
  UserShellStart,
  UpdateInfo,
} from "./types";

/** Extension filter for the native file pickers. */
export interface PickerFilter {
  name: string;
  extensions: string[];
}

/** Per-call options for {@link invokeWithTimeout}. */
export interface InvokeTimeoutOptions {
  /** Per-attempt timeout in milliseconds. Defaults to 30_000. */
  timeoutMs?: number;
  /** Extra attempts after the first failure or timeout. Defaults to 0. */
  retries?: number;
  /**
   * HTTP-like method of the command for the idempotency guard. Tauri commands
   * have no real method, so callers annotate read-only commands with `"GET"`;
   * anything else is treated as potentially mutating. Defaults to `"POST"`
   * (fail-closed: unknown commands are assumed non-idempotent).
   */
  method?: string;
  /**
   * When `true` (default), a `retries > 0` request for a non-`GET` method is
   * forced to 0 with a `console.warn`: re-issuing a timed-out write can
   * execute it twice on the backend. Pass `onlyIdempotent: false` only when
   * the command is known safe to replay.
   */
  onlyIdempotent?: boolean;
}

/**
 * `invoke` with a per-attempt timeout and bounded retries.
 *
 * Tauri's `invoke` takes no cancellation signal, so the timeout is enforced
 * with an `AbortController` racing the in-flight call: when the timer fires
 * the race rejects with a timeout error while the late backend reply is
 * swallowed (a no-op rejection handler is attached up front so it never
 * surfaces as an unhandled rejection). Retries re-issue the command from
 * scratch, so only idempotent reads or explicitly retried writes should opt
 * in via `retries`.
 *
 * The existing `api` table keeps calling `invoke` directly; reach for this
 * helper for slow or flaky commands (local-runtime probes, update checks)
 * that must not hang the UI forever.
 */
export async function invokeWithTimeout<T>(
  cmd: string,
  args?: Record<string, unknown>,
  options?: InvokeTimeoutOptions,
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? 30_000;
  let retries = options?.retries ?? 0;
  // Footgun guard: retrying a write re-issues the command from scratch, so a
  // timed-out-but-actually-executed write would run twice. Unless the caller
  // explicitly opts out (`onlyIdempotent: false`) or marks the call `"GET"`,
  // retries on a potentially mutating command are forced to 0 instead of
  // silently double-executing. Read-only callers keep working by passing
  // `method: "GET"`.
  const method = options?.method ?? "POST";
  const onlyIdempotent = options?.onlyIdempotent ?? true;
  if (onlyIdempotent && retries > 0 && method !== "GET") {
    console.warn(
      `invokeWithTimeout <${cmd}>: retries=${retries} requested for a non-GET ` +
        `command; forcing retries to 0 (pass onlyIdempotent: false if the ` +
        `command is safe to replay).`,
    );
    retries = 0;
  }
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const pending = invoke<T>(cmd, args);
    // The race loser may still reject after the timeout won; mark it handled
    // so the late reply does not trip the unhandled-rejection detector.
    pending.catch(() => undefined);
    try {
      const result = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener(
            "abort",
            () =>
              reject(
                new Error(
                  `invoke "${cmd}" timed out after ${timeoutMs}ms ` +
                    `(attempt ${attempt + 1}/${retries + 1})`,
                ),
              ),
            { once: true },
          );
        }),
      ]);
      clearTimeout(timer);
      return result;
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
    }
  }
  throw lastError;
}

/** Back-compat alias: the `api` facade and older call sites use `invoke`. */
export { invoke as tauriInvoke };

/** B10 Memory共有パック — `mixd-memory-pack/1` export/import. */
export interface MemoryPackExportView {
  json: string;
  items: number;
  links: number;
  truncated: boolean;
}

export interface MemoryPackImportView {
  dry_run: boolean;
  trusted: boolean;
  items: number;
  links: number;
  report: {
    created: number;
    reinforced: number;
    skipped_sensitive: number;
    links_restored: number;
  };
  warnings: string[];
}

export const api = {
  health: () => invoke<HealthReport>("health"),

  /** Open another application window (shared backend, independent UI state). */
  newWindow: () => invoke<void>("new_window"),

  listProviders: () => invoke<ProviderView[]>("list_providers"),
  providerPresets: () => invoke<ProviderPresetView[]>("provider_presets"),
  createProvider: (input: {
    preset_slug: string | null;
    kind: string;
    label: string;
    base_url: string | null;
    api_key: string | null;
    enabled: boolean | null;
    acknowledge_unofficial?: boolean;
  }) => invoke<ProviderView>("create_provider", { input }),
  updateProvider: (input: {
    id: string;
    label: string | null;
    base_url: string | null;
    api_key: string | null;
    enabled: boolean | null;
  }) => invoke<ProviderView>("update_provider", { input }),
  deleteProvider: (id: string) => invoke<void>("delete_provider", { id }),
  connectProvider: (id: string) =>
    invoke<number>("connect_provider", { input: { id, discover: true } }),

  chatgptStatus: () => invoke<ChatGptStatus>("chatgpt_status"),
  chatgptEnsure: () => invoke<ProviderView>("chatgpt_ensure"),
  chatgptDeviceStart: (providerId: string) =>
    invoke<ChatGptDeviceStart>("chatgpt_device_start", { providerId }),
  chatgptDevicePoll: (loginId: string) =>
    invoke<ChatGptDeviceStatus>("chatgpt_device_poll", { loginId }),
  chatgptDeviceCancel: (loginId: string) =>
    invoke<void>("chatgpt_device_cancel", { loginId }),
  chatgptQuota: (providerId: string, force = false) =>
    invoke<QuotaSnapshot | null>("chatgpt_quota", { providerId, force }),
  /** Usage snapshot for any provider that supports quota (ChatGPT, OpenCode, OpenRouter). */
  providerQuota: (providerId: string, force = false) =>
    invoke<QuotaSnapshot | null>("provider_quota", { providerId, force }),
  chatgptLogout: (providerId: string) =>
    invoke<{ ok: boolean }>("chatgpt_logout", { providerId }),

  usageSummary: (days = 30) =>
    invoke<UsageSummary>("get_usage_summary", { days }),

  scanLocalRuntimes: () => invoke<LocalScanView>("scan_local_runtimes"),
  probeLocalEndpoint: (baseUrl: string) =>
    invoke<LocalRuntimeView>("probe_local_endpoint", { baseUrl }),
  importLocalRuntime: (input: {
    slug: string;
    kind: string;
    label: string;
    base_url: string;
    models: DiscoveredModelView[];
  }) =>
    invoke<{ provider: ProviderView; models: ModelView[] }>(
      "import_local_runtime",
      { input },
    ),

  localRuntimeSnapshot: () =>
    invoke<LocalRuntimeSnapshotView[]>("local_runtime_snapshot"),
  localRuntimeRefresh: () =>
    invoke<LocalRuntimeSnapshotView[]>("local_runtime_refresh"),
  localRuntimeStart: (slug: string) =>
    invoke<LocalRuntimeSnapshotView>("local_runtime_start", { slug }),
  localRuntimeStop: (slug: string) =>
    invoke<LocalRuntimeSnapshotView>("local_runtime_stop", { slug }),
  localRuntimeRestart: (slug: string) =>
    invoke<LocalRuntimeSnapshotView>("local_runtime_restart", { slug }),
  localRuntimeLogs: (slug: string) =>
    invoke<string[]>("local_runtime_logs", { slug }),
  localRuntimeOpenApp: (slug: string) =>
    invoke<void>("local_runtime_open_app", { slug }),
  localModelPull: (slug: string, model: string) =>
    invoke<string>("local_model_pull", { slug, model }),
  localModelDelete: (slug: string, model: string) =>
    invoke<void>("local_model_delete", { slug, model }),
  localModelLoad: (slug: string, model: string) =>
    invoke<void>("local_model_load", { slug, model }),
  localModelUnload: (slug: string, model: string) =>
    invoke<void>("local_model_unload", { slug, model }),
  localJobList: () => invoke<LocalJobView[]>("local_job_list"),
  localJobCancel: (id: string) => invoke<boolean>("local_job_cancel", { id }),

  listModels: () => invoke<ModelView[]>("list_models", { providerId: null }),
  verifyTools: (modelId: string) =>
    invoke<ModelView>("verify_tools", { modelId }),
  setModelAuto: (modelId: string, auto: boolean) =>
    invoke<ModelView>("set_model_auto", { modelId, auto }),
  setMessageFeedback: (messageId: string, value: MessageFeedbackValue | null) =>
    invoke<string | null>("set_message_feedback", { messageId, value }),

  getSandboxStatus: () => invoke<SandboxStatus>("sandbox_status"),
  getAutostart: () => invoke<boolean>("get_autostart"),
  setAutostart: (enabled: boolean) =>
    invoke<boolean>("set_autostart", { enabled }),

  listConversationsPage: (
    limit: number,
    before?: { cursor: string; id: string } | null,
  ) =>
    invoke<ConversationPage>("list_conversations_page", {
      limit,
      beforeUpdatedAt: before?.cursor ?? null,
      beforeId: before?.id ?? null,
    }),
  getConversation: (id: string) =>
    invoke<ConversationSummary | null>("get_conversation", { id }),
  latestConversation: (modes: string[]) =>
    invoke<ConversationSummary | null>("latest_conversation", { modes }),
  listConversationsForProject: (projectId: string, limit = 500) =>
    invoke<ConversationPage>("list_conversations_for_project", {
      projectId,
      limit,
    }),
  searchConversations: (query: string, limit = 50) =>
    invoke<ConversationSummary[]>("search_conversations", { query, limit }),
  conversationStats: () => invoke<ConversationStats>("conversation_stats"),
  createConversation: (input: {
    mode: string;
    model_id: string;
    title: string | null;
    workspace_id: string | null;
    project_id?: string | null;
  }) => invoke<ConversationSummary>("create_conversation", { input }),
  setConversationProject: (conversationId: string, projectId: string | null) =>
    invoke<void>("set_conversation_project", { conversationId, projectId }),
  sendMessage: (input: {
    conversation_id: string;
    content: string;
    model_id: string | null;
    mode: string | null;
    workspace_id: string | null;
    attachments: Array<{
      kind: string;
      mime_type: string;
      data_base64: string;
      filename: string | null;
    }>;
    reasoning: string | null;
    temperature: number | null;
    max_tokens: number | null;
    /** Temporary mode: no Memory retrieval, transcript purged after the run. */
    temporary_mode?: boolean;
    /** Only with `temporary_mode`: expose tools for this turn. */
    allow_tools?: boolean;
  }) => invoke<SendMessageOutput>("send_message", { input }),
  editMessage: (input: {
    conversation_id: string;
    message_id: string;
    content: string;
    model_id: string | null;
    mode: string | null;
    reasoning: string | null;
  }) => invoke<SendMessageOutput>("edit_message", { input }),
  listConversationToolCalls: (conversationId: string) =>
    invoke<ToolCallHistoryPage>("list_conversation_tool_calls", {
      conversationId,
    }),
  listMessages: (conversationId: string, limit?: number, before?: number) =>
    invoke<MessageView[]>("list_messages", {
      conversationId,
      limit: limit ?? null,
      before: before ?? null,
    }),
  searchMessages: (
    query: string,
    limit?: number,
    options?: { conversationId?: string | null; role?: string | null },
  ) =>
    invoke<MessageSearchHit[]>("search_messages", {
      query,
      limit: limit ?? null,
      conversationId: options?.conversationId ?? null,
      role: options?.role ?? null,
    }),
  /** Full-text search over the run-event log (tool args, text, errors). */
  searchRunEvents: (query: string, limit?: number) =>
    invoke<RunEventSearchHit[]>("search_run_events", {
      query,
      limit: limit ?? null,
    }),
  renameConversation: (id: string, title: string) =>
    invoke<void>("rename_conversation", { id, title }),
  forkConversation: (conversationId: string, messageId: string) =>
    invoke<string>("fork_conversation", { conversationId, messageId }),
  deleteConversation: (id: string) =>
    invoke<void>("delete_conversation", { id }),
  exportMarkdown: (id: string, includeToolCalls: boolean) =>
    invoke<string>("export_markdown", { id, includeToolCalls }),

  cancelRun: (id: string) => invoke<void>("cancel_run", { id }),
  // Returns false when the Run already finished, so the caller can send the
  // text as a normal new turn instead.
  steerRun: (runId: string, content: string) =>
    invoke<boolean>("steer_run", { runId, content }),
  /** Messages waiting for the next turn of an active Run (in-memory queue). */
  listSteering: (runId: string) =>
    invoke<SteeringMessageView[]>("list_steering", { runId }),
  updateSteering: (runId: string, seq: number, content: string) =>
    invoke<boolean>("update_steering", { runId, seq, content }),
  moveSteering: (runId: string, seq: number, target: number) =>
    invoke<boolean>("move_steering", { runId, seq, target }),
  removeSteering: (runId: string, seq: number) =>
    invoke<boolean>("remove_steering", { runId, seq }),
  /** Restores files the Run changed via edit/files; returns the count. */
  revertRun: (runId: string) => invoke<number>("revert_run", { runId }),
  revertRunWorkspace: (runId: string) =>
    invoke<number>("revert_run_workspace", { runId }),
  runWorkspaceChanges: (runId: string) =>
    invoke<WorkspaceChanges>("run_workspace_changes", { runId }),

  /** Revert only the selected files, leaving the rest of the Run's changes. */
  revertRunWorkspacePaths: (runId: string, paths: string[]) =>
    invoke<number>("revert_run_workspace_paths", { runId, paths }),
  getRun: (id: string) => invoke<RunView>("get_run", { id }),
  listRuns: (conversationId: string) =>
    invoke<RunView[]>("list_runs", { conversationId }),
  listInterruptedRuns: () =>
    invoke<InterruptedRunView[]>("list_interrupted_runs"),
  listActiveRuns: () => invoke<ActiveRunView[]>("list_active_runs"),
  /** Aggregate snapshot behind the tray, popover panel and notifications. */
  agentStatusSnapshot: () =>
    invoke<AgentStatusSnapshot>("agent_status_snapshot"),
  /** Focus the main window on a Run (or just open the app when omitted). */
  agentStatusOpenRun: (runId?: string | null) =>
    invoke<void>("agent_status_open_run", { runId: runId ?? null }),
  agentStatusTakePendingOpen: () =>
    invoke<OpenTarget | null>("agent_status_take_pending_open"),
  agentStatusHidePanel: () => invoke<void>("agent_status_hide_panel"),
  listRunEvents: (runId: string) =>
    invoke<RunEventView[]>("list_run_events", { runId }),
  /** Export one run's event log as JSONL (one object per line). */
  exportRunEventsJsonl: (runId: string) =>
    invoke<string>("export_run_events_jsonl", { runId }),
  /** Render one run's event log as a Markdown transcript. */
  exportRunMarkdown: (runId: string) =>
    invoke<string>("export_run_markdown", { runId }),
  /** Import a JSONL dump file back into the run's event log. */
  importRunEventsFile: (runId: string, path: string) =>
    invoke<number>("import_run_events_file", { runId, path }),
  listCheckpoints: (id: string) =>
    invoke<CheckpointView[]>("list_checkpoints", { id }),
  replayRunEvents: (id: string) => invoke<void>("replay_run_events", { id }),
  resumeRun: (input: {
    id: string;
    from_checkpoint: string | null;
    unknown_actions: Array<{ tool_call_id: string; action: string }>;
  }) => invoke<string>("resume_run", { input }),
  budgetExtension: (input: {
    id: string;
    grant: boolean;
    step_limit: number | null;
    tool_call_limit: number | null;
    wall_clock_minutes: number | null;
  }) => invoke<void>("budget_extension", { input }),

  listTools: () => invoke<ToolView[]>("list_tools"),
  setPermissionRule: (input: {
    tool_id: string;
    scope: string;
    decision: string;
    pattern: string | null;
    workspace_id?: string | null;
  }) => invoke<void>("set_permission_rule", { input }),
  listPermissionRules: () =>
    invoke<PermissionRuleView[]>("list_permission_rules"),
  listPendingApprovals: () =>
    invoke<PendingApprovalView[]>("list_pending_approvals"),
  decideApproval: (input: {
    id: string;
    grant: boolean;
    remember: boolean;
    rememberSession?: boolean;
    /** Required by the backend for a `dangerous` command. */
    acknowledgeRisk?: boolean;
  }) => invoke<void>("decide_approval", { input }),
  /** Push a pending prompt's deadline out. The backend bounds `seconds`
   *  (60 s .. 24 h) and only accepts an id that is still pending. */
  extendApproval: (input: { id: string; seconds: number }) =>
    invoke<{ expires_at: string }>("extend_approval", { input }),
  /** Answer a structured question card. Resolves `false` (like `steerRun`)
   *  when the Run already finished, so the caller can resend the text as a
   *  normal turn instead of dropping it. */
  answerQuestion: (input: {
    runId: string;
    questionId?: string | null;
    selected: string[];
    freeText?: string | null;
  }) => invoke<boolean>("answer_question", { input }),

  runShellCommand: (input: {
    root: string;
    command: string;
    /** Snake_case matches the Rust `ShellRunInput` field. */
    max_wall_clock_ms?: number;
  }) => invoke<TerminalCommandView>("run_shell_command", { input }),

  /** Start a command without waiting; poll `pollShellCommand` for output. */
  startShellCommand: (input: {
    root: string;
    command: string;
    max_wall_clock_ms?: number;
  }) => invoke<UserShellStart>("start_shell_command", { input }),

  pollShellCommand: (root: string) =>
    invoke<UserShellPoll>("poll_shell_command", { root }),

  interruptShellCommand: (root: string) =>
    invoke<void>("interrupt_shell_command", { root }),

  sendShellInput: (input: { root: string; input: string; wait_ms?: number }) =>
    invoke<ToolResultView>("send_shell_input", { input }),

  shellHistory: () => invoke<TerminalCommandView[]>("shell_history"),

  listMcpConnections: () => invoke<McpConnectionView[]>("list_connections"),
  createMcpConnection: (input: {
    name: string;
    transport: string;
    command: string | null;
    args: string[] | null;
    url: string | null;
    headers: Record<string, string> | null;
  }) => invoke<McpConnectionView>("create_connection", { input }),
  deleteMcpConnection: (id: string) =>
    invoke<void>("delete_connection", { id }),
  connectMcp: () => invoke<number>("connect"),
  startMcpOauth: (connectionId: string) =>
    invoke<{ authorization_url: string; state: string }>("start_oauth", {
      connectionId,
    }),
  handleMcpOauthCallback: (url: string) =>
    invoke<void>("handle_oauth_callback", { url }),

  browserInvoke: (input: {
    workspace_id: string | null;
    action: string;
    url?: string | null;
    selector?: string | null;
    ref?: string | null;
    text?: string | null;
    key?: string | null;
    value?: string | null;
    checked?: boolean | null;
    clear?: boolean | null;
    x?: number | null;
    y?: number | null;
    script?: string | null;
    full_page?: boolean | null;
    condition?: string | null;
    timeout_ms?: number | null;
    max_nodes?: number | null;
    limit?: number | null;
    tab_id?: string | null;
  }) => invoke<BrowserInvokeOutput>("browser_invoke", { input }),
  browserArtifact: (id: string) => invoke<string>("browser_artifact", { id }),
  browserStop: (workspaceId: string) =>
    invoke<void>("browser_stop", { workspaceId }),
  browserSurfaceBounds: (
    workspaceId: string,
    bounds: {
      x: number;
      y: number;
      width: number;
      height: number;
      visible: boolean;
    },
  ) =>
    invoke<void>("browser_surface_bounds", {
      input: { workspace_id: workspaceId, ...bounds },
    }),
  browserClearData: (workspaceId: string) =>
    invoke<void>("browser_clear_data", { workspaceId }),
  /** Native WebView state changed (page load, title, tab switch). */
  browserStateEvent: (handler: (event: { workspace_id: string }) => void) =>
    listen<{ workspace_id: string }>("browser://state", (event) =>
      handler(event.payload),
    ),

  listMemories: () => invoke<MemoryView[]>("list_memories"),
  createMemory: (input: {
    title: string;
    body: string;
    role: string | null;
    scope: string | null;
  }) => invoke<MemoryView>("create_memory", { input }),
  updateMemory: (input: { id: string; title: string; body: string }) =>
    invoke<MemoryView>("update_memory", { input }),
  deleteMemory: (id: string) => invoke<void>("delete_memory", { id }),
  listMemoryRevisions: (memoryId: string) =>
    invoke<MemoryRevisionView[]>("list_memory_revisions", { memoryId }),
  restoreMemoryRevision: (memoryId: string, revisionId: string) =>
    invoke<MemoryView>("restore_memory_revision", { memoryId, revisionId }),
  // §7.2 `recall`'s shape — `content`, `score`, §4's `selection_reason` — and
  // not `MemoryView`, which is §1's row under a different set of names.
  searchMemories: (query: string, limit: number | null) =>
    invoke<MemorySearchHit[]>("search_memories", { query, limit }),
  // `verdict` is required by the Rust command; omitting it made Tauri fail to
  // deserialize the arguments, so the verify action always rejected.
  verifyMemory: (id: string, verdict: string) =>
    invoke<MemoryView>("verify_memory", { id, verdict }),
  /** §4's reference API: every edge touching one Memory, both directions. */
  memoryAssociations: (memoryId: string, limit?: number) =>
    invoke<MemoryLinkView[]>("memory_associations", {
      memoryId,
      limit: limit ?? null,
    }),
  /** B10: export the current Memory set as `mixd-memory-pack/1` JSON. */
  exportMemoryPack: () => invoke<MemoryPackExportView>("export_memory_pack"),
  /**
   * B10: import a pack. `dry_run` defaults to true and `trust` to false;
   * the UI always previews before asking for an explicit write.
   */
  importMemoryPack: (input: {
    content?: string | null;
    path?: string | null;
    trust?: boolean;
    dry_run?: boolean;
  }) => invoke<MemoryPackImportView>("import_memory_pack", { input }),
  /**
   * §3 `resolve_conflict`. `prefer` is `null` to keep §3's own default — **the
   * already-stored side wins** — and one of the two ids to adopt that side
   * explicitly. `resolution` decides the loser's fate: `dismiss` / `rejected` /
   * `discard` make it `expired`, anything else `superseded`.
   */
  resolveConflict: (input: {
    conflict_id: string;
    resolution: string;
    prefer: string | null;
  }) => invoke<ConflictResolutionView>("resolve_conflict", { ...input }),

  listKnowledge: () => invoke<KnowledgeDocView[]>("list_knowledge"),
  ingestKnowledge: (input: { filename: string; text: string }) =>
    invoke<KnowledgeDocView>("ingest_knowledge", { input }),
  importKnowledgeFile: (input: { path: string }) =>
    invoke<KnowledgeDocView>("import_knowledge_file", { input }),
  searchKnowledge: (query: string, limit: number | null) =>
    invoke<KnowledgeSearchHit[]>("search_knowledge", { query, limit }),
  deleteKnowledge: (docId: string) =>
    invoke<number>("delete_knowledge", { docId }),

  listSkills: () => invoke<SkillView[]>("list_skills"),
  importSkill: (input: {
    source: string;
    payload: string | null;
    path: string | null;
    name: string | null;
  }) => invoke<SkillView>("import_skill", { input }),
  exportSkill: (name: string, asZip: boolean) =>
    invoke<string>("export_skill", { name, asZip }),
  deleteSkill: (name: string) => invoke<void>("delete_skill", { name }),
  skillRevisions: (name: string) =>
    invoke<SkillRevisionView[]>("list_skill_revisions", { name }),
  restoreSkillRevision: (name: string, revisionId: string) =>
    invoke<SkillView>("restore_skill_revision", { name, revisionId }),
  skillResources: (name: string) =>
    invoke<SkillResourceView[]>("list_skill_resources", { name }),
  readSkillResource: (name: string, path: string) =>
    invoke<SkillResourceView>("read_skill_resource", { name, path }),

  listProjects: () => invoke<ProjectView[]>("list_projects"),
  // Folder-first: `rootPath` must be an existing directory, `name` may be
  // omitted and then defaults to the folder's basename.
  createProject: (input: {
    name?: string;
    instructions?: string;
    rootPath: string;
    additionalPaths?: string[];
    sources?: string[];
    verifyCommand?: string | null;
    formatCommand?: string | null;
  }) => invoke<ProjectView>("create_project", { input }),
  updateProject: (
    id: string,
    input: {
      name?: string;
      instructions?: string;
      rootPath?: string;
      additionalPaths?: string[];
      sources?: string[];
      verifyCommand?: string | null;
      formatCommand?: string | null;
    },
  ) => invoke<ProjectView>("update_project", { id, input }),
  deleteProject: (id: string) => invoke<void>("delete_project", { id }),
  openProjectFolder: (id: string) =>
    invoke<void>("open_project_folder", { id }),
  openProjectTerminal: (id: string) =>
    invoke<void>("open_project_terminal", { id }),

  listDir: (rootPath: string, path: string) =>
    invoke<DirEntryView[]>("list_dir", { rootPath, path }),
  findWorkspaceFiles: (
    rootPath: string,
    query?: string | null,
    limit?: number | null,
  ) =>
    invoke<string[]>("find_workspace_files", {
      rootPath,
      query: query ?? null,
      limit: limit ?? null,
    }),
  readWorkspaceFile: (rootPath: string, path: string) =>
    invoke<FileContentView>("read_workspace_file", { rootPath, path }),
  writeWorkspaceFile: (
    rootPath: string,
    path: string,
    content: string,
    expectedMtimeMs?: number | null,
  ) =>
    invoke<number>("write_workspace_file", {
      rootPath,
      path,
      content,
      expectedMtimeMs: expectedMtimeMs ?? null,
    }),
  searchWorkspaceContent: (rootPath: string, query: string, limit?: number) =>
    invoke<ContentMatchView[]>("search_workspace_content", {
      rootPath,
      query,
      limit: limit ?? null,
    }),
  workspaceDiagnostics: (
    rootPath: string,
    paths?: string[] | null,
    waitMs?: number,
  ) =>
    invoke<WorkspaceDiagnosticsView>("workspace_diagnostics", {
      rootPath,
      paths: paths ?? null,
      waitMs: waitMs ?? null,
    }),
  gitBranches: (rootPath: string) =>
    invoke<GitBranchesView>("git_branches", { rootPath }),
  gitCheckoutBranch: (rootPath: string, branch: string) =>
    invoke<string>("git_checkout_branch", { rootPath, branch }),
  gitCheckoutRemoteBranch: (rootPath: string, remoteBranch: string) =>
    invoke<string>("git_checkout_remote_branch", {
      rootPath,
      remoteBranch,
    }),
  gitCreateBranch: (rootPath: string, branch: string) =>
    invoke<string>("git_create_branch", { rootPath, branch }),
  gitLog: (rootPath: string, limit?: number) =>
    invoke<GitCommitView[]>("git_log", { rootPath, limit: limit ?? null }),
  gitPush: (rootPath: string) => invoke<string>("git_push", { rootPath }),
  gitFetch: (rootPath: string) => invoke<string>("git_fetch", { rootPath }),
  gitPull: (rootPath: string) => invoke<string>("git_pull", { rootPath }),
  gitStashPush: (rootPath: string) =>
    invoke<string>("git_stash_push", { rootPath }),
  gitStashPop: (rootPath: string) =>
    invoke<string>("git_stash_pop", { rootPath }),
  gitCreatePr: (input: {
    rootPath: string;
    title: string;
    body: string;
    base?: string | null;
  }) =>
    invoke<string>("git_create_pr", {
      rootPath: input.rootPath,
      title: input.title,
      body: input.body,
      base: input.base ?? null,
    }),
  rollbackToMessage: (conversationId: string, messageId: string) =>
    invoke<RollbackToMessageOutput>("rollback_to_message", {
      input: { conversation_id: conversationId, message_id: messageId },
    }),
  ptyOpen: (input: {
    root: string;
    sessionId: string;
    cols: number;
    rows: number;
  }) =>
    invoke<void>("pty_open", {
      root: input.root,
      sessionId: input.sessionId,
      cols: input.cols,
      rows: input.rows,
    }),
  ptyRead: (sessionId: string, offset?: number | null) =>
    invoke<PtyReadView>("pty_read", {
      sessionId,
      offset: offset ?? null,
    }),
  ptyWrite: (sessionId: string, data: string) =>
    invoke<void>("pty_write", { sessionId, data }),
  ptyResize: (sessionId: string, cols: number, rows: number) =>
    invoke<void>("pty_resize", { sessionId, cols, rows }),
  ptyClose: (sessionId: string) => invoke<void>("pty_close", { sessionId }),
  gitStatus: (rootPath: string, allUntracked = false) =>
    invoke<GitStatusView>("git_status", { rootPath, allUntracked }),
  gitDiff: (rootPath: string, scope: string, path: string | null) =>
    invoke<GitDiffView>("git_diff", { rootPath, scope, path }),
  gitRestore: (rootPath: string, path: string, staged: boolean = false) =>
    invoke<void>("git_restore", { rootPath, path, staged }),
  gitStage: (rootPath: string, path: string, unstage: boolean = false) =>
    invoke<void>("git_stage", { rootPath, path, unstage }),
  /** Commit what is currently staged. Returns git's stdout summary. */
  gitCommit: (rootPath: string, message: string) =>
    invoke<string>("git_commit", { rootPath, message }),
  /** Apply one hunk (or reverse it) through `git apply`. */
  gitApplyPatch: (
    rootPath: string,
    patch: string,
    options: { reverse?: boolean; cached?: boolean } = {},
  ) =>
    invoke<void>("git_apply_patch", {
      rootPath,
      patch,
      reverse: options.reverse ?? false,
      cached: options.cached ?? false,
    }),

  listScheduleJobs: () => invoke<ScheduleJobView[]>("list_jobs"),
  createScheduleJob: (input: {
    name: string;
    cron: string;
    prompt: string;
    conversation_id: string | null;
    model_id: string | null;
    mode: string | null;
  }) => invoke<ScheduleJobView>("create_job", { input }),
  setScheduleJobEnabled: (id: string, enabled: boolean) =>
    invoke<void>("set_job_enabled", { id, enabled }),
  updateScheduleJob: (input: {
    id: string;
    name: string;
    cron: string;
    prompt: string;
    conversation_id: string | null;
    model_id: string | null;
    mode: string | null;
  }) => invoke<void>("update_job", { input }),
  runScheduleJobNow: (id: string) => invoke<string>("run_job_now", { id }),
  previewCron: (cron: string) => invoke<string[]>("preview_cron", { cron }),
  deleteScheduleJob: (id: string) => invoke<void>("delete_job", { id }),

  createBackup: (input: { destination: string; password: string }) =>
    invoke<{ path: string; bytes: number; created_at: string; tables: number }>(
      "create_backup",
      { input },
    ),
  restoreBackup: (input: { source: string; password: string }) =>
    invoke<{
      staged_path: string;
      created_at: string;
      tables: number;
      needs_restart: boolean;
    }>("restore_backup", { input }),
  relaunchApp: () => invoke<void>("relaunch_app"),

  getSettings: () => invoke<SettingsView>("get_settings"),
  getMonthlySpend: () => invoke<number>("get_monthly_spend"),
  updateSettings: (input: SettingsView) =>
    invoke<SettingsView>("update_settings", { input }),

  spotlightStatus: () => invoke<SpotlightStatus>("spotlight_status"),
  spotlightRebuild: () => invoke<void>("spotlight_rebuild"),
  spotlightClear: () => invoke<void>("spotlight_clear"),
  spotlightTakePending: () =>
    invoke<SpotlightTarget | null>("spotlight_take_pending"),
  liveActivityStatus: () => invoke<LiveActivityStatus>("live_activity_status"),

  listAgents: () => invoke<AgentView[]>("list_agents"),
  createAgent: (input: {
    name: string;
    instructions: string;
    tool_ids: string[];
    modelId?: string | null;
  }) => invoke<AgentView>("create_agent", { input }),
  updateAgent: (input: {
    id: string;
    name: string;
    instructions: string;
    tool_ids: string[];
    modelId?: string | null;
  }) => invoke<AgentView>("update_agent", { input }),
  // `delete_agent` was registered on the Rust side but never bound here, so
  // there was no way to remove an agent from the UI at all.
  deleteAgent: (id: string) => invoke<void>("delete_agent", { id }),

  diagnostics: () => invoke<DiagnosticsReport>("collect_diagnostics"),
  getRecentLogs: (lines?: number) =>
    invoke<string>("get_recent_logs", { lines: lines ?? null }),
  exportDiagnostics: () => invoke<DiagnosticsExport>("export_diagnostics"),
  diagnosticsBundle: () => invoke<string>("diagnostics_bundle"),
  /** Forward a React boundary crash to the Rust log tail in support bundles. */
  reportUiError: (input: UiErrorPayload) =>
    invoke<void>("report_ui_error", { input }),

  previewFileDiff: (
    path: string,
    content: string,
    rootPath?: string | null,
    oldString?: string,
    newString?: string,
  ) =>
    invoke<FileDiffView>("preview_file_diff", {
      input: {
        path,
        content,
        root_path: rootPath ?? null,
        old_string: oldString ?? null,
        new_string: newString ?? null,
      },
    }),
  readAttachment: (path: string) =>
    invoke<AttachmentPayload>("read_attachment", { path }),
  // Native pickers run in Rust so the chosen path is recorded as trusted by
  // the process that later reads/writes it. Do not use
  // `@tauri-apps/plugin-dialog` for a path that a file command will receive:
  // the Rust side cannot tell that return value apart from a forged one.
  pickOpenFile: (options?: {
    title?: string;
    filters?: PickerFilter[];
    multiple?: boolean;
  }) =>
    invoke<string[]>("pick_open_file", {
      title: options?.title ?? null,
      filters: options?.filters ?? null,
      multiple: options?.multiple ?? false,
    }),
  pickFolder: (title?: string) =>
    invoke<string | null>("pick_folder", { title: title ?? null }),
  pickSaveFile: (options?: {
    title?: string;
    defaultName?: string;
    filters?: PickerFilter[];
  }) =>
    invoke<string | null>("pick_save_file", {
      title: options?.title ?? null,
      defaultName: options?.defaultName ?? null,
      filters: options?.filters ?? null,
    }),
  openExternal: (url: string) => invoke<void>("open_external", { url }),
  saveTextFile: (path: string, content: string) =>
    invoke<number>("save_text_file", { path, content }),
  saveBase64File: (path: string, dataBase64: string) =>
    invoke<number>("save_base64_file", { path, dataBase64 }),

  // In-app updates. `checkForUpdate` resolves `null` when the running build is
  // already the newest; `downloadUpdate` verifies and stages the payload, and
  // `pendingUpdate` restores that staged state after a restart. The staged
  // update is applied on the next normal quit; there is no install command the
  // WebView can call to restart the app.
  appVersion: () => invoke<string>("app_version"),
  /** Stop live Runs and quit. Only call after the user confirmed. */
  quitApp: () => invoke<void>("quit_app"),
  checkForUpdate: () => invoke<UpdateInfo | null>("check_for_update"),
  downloadUpdate: () => invoke<UpdateInfo>("download_update"),
  pendingUpdate: () => invoke<UpdateInfo | null>("pending_update"),
  installUpdateNow: () => invoke<void>("install_update_now"),
};

/** Structured WebView exception forwarded into the diagnostics log tail. */
export interface UiErrorPayload {
  component: string;
  message: string;
  stack: string | null;
  route: string | null;
  conversation_id: string | null;
}

export interface SteeringMessageView {
  seq: number;
  content: string;
}

export interface RunEventPayload {
  run_id: string;
  sequence: number;
  kind: string;
  data: unknown;
  created_at: string;
}

/** Live agent-status snapshots (tray panel and shell indicators). */
export function listenAgentStatus(
  handler: (snapshot: AgentStatusSnapshot) => void,
): Promise<UnlistenFn> {
  return listen<AgentStatusSnapshot>("agent_status://changed", (event) =>
    handler(event.payload),
  );
}

export async function listenRunEvents(
  handler: (event: RunEventPayload) => void,
): Promise<UnlistenFn> {
  // The Rust bridge emits single events for milestones and batches for token
  // deltas. Both feed the same reducer; the batch is applied in arrival order,
  // which is also sequence order within a Run.
  const unlisteners = await Promise.all([
    listen<RunEventPayload>("run_event", (e) => handler(e.payload)),
    listen<RunEventPayload[]>("run_event_batch", (e) => {
      for (const event of e.payload) handler(event);
    }),
  ]);
  return () => {
    for (const unlisten of unlisteners) unlisten();
  };
}
