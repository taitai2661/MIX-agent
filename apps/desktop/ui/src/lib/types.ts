/// Shared TypeScript surface for the Tauri command payload shapes.

import type { RiskAssessment } from "./runEvents";

/** Legacy settings key. The only surface is the run status bar's 承認 action,
 *  which opens the review drawer; old `banner` rows are normalised to `status`
 *  by the backend. */
export type ApprovalDisplay = "status";

export interface HealthReport {
  status: string;
  storage: boolean;
  engine: boolean;
  safe_mode?: boolean;
}

export interface ProviderView {
  id: string;
  kind: string;
  label: string;
  base_url: string | null;
  enabled: boolean;
  has_api_key: boolean;
  preset: string | null;
  auth?: {
    account_id?: string;
    email?: string;
    plan_type?: string;
  } | null;
  status?: string | null;
  billing_mode?: string | null;
  /** Dedicated integration rows (ChatGPT) are hidden from the generic list. */
  dedicated?: boolean;
}

export interface UsageModelRow {
  modelId: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  pricedRequests: number;
  unpriced: boolean;
}

export interface UsageSummary {
  days: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  pricedRequests: number;
  unpricedRequests: number;
  models: UsageModelRow[];
}

export interface QuotaWindow {
  id: string;
  used_percent: number;
  window_minutes: number;
  window_seconds: number;
  resets_at: number;
  /** Spend-based windows (OpenRouter) carry USD amounts instead of a cap. */
  used_amount?: number | null;
  limit_amount?: number | null;
  currency?: string | null;
}

export interface QuotaSnapshot {
  plan_type: string;
  captured_at: number;
  windows: QuotaWindow[];
  credits: {
    has_credits: boolean;
    unlimited: boolean;
    balance: string;
  } | null;
  limit_reached: boolean;
}

export interface ChatGptDeviceStart {
  login_id: string;
  verification_url: string;
  user_code: string;
  expires_in: number;
  interval: number;
}

export interface ChatGptStatus {
  enabled: boolean;
  provider: ProviderView | null;
  models: number;
}

export interface ChatGptDeviceStatus {
  status: "pending" | "complete" | "error" | "expired";
  error: string | null;
  account: { email?: string; plan_type?: string; account_id?: string } | null;
}

export interface ProviderPresetView {
  slug: string;
  label: string;
  category: string;
  kind: string;
  default_url: string;
  api_key_required: boolean;
  allow_private_default: boolean;
  notes: string;
}

export interface ModelView {
  id: string;
  provider_id: string;
  label: string;
  context_window: number;
  supports_vision: boolean;
  supports_tool_calling: boolean;
  supports_reasoning: boolean;
  auto_candidate: boolean;
  // Optional so older test fixtures and rows written before native metadata
  // existed still type-check; the Rust command always serialises them.
  size_bytes?: number | null;
  parameter_size?: string | null;
  quantization?: string | null;
  family?: string | null;
  loaded?: boolean;
  capability_source?: string | null;
}

export interface ModelCapabilitiesView {
  chat: boolean | null;
  tools: boolean | null;
  vision: boolean | null;
  reasoning: boolean | null;
  embedding: boolean | null;
}

export interface DiscoveredModelView {
  id: string;
  label: string;
  context_window: number;
  parameter_size: string | null;
  quantization: string | null;
  size_bytes: number | null;
  family: string | null;
  loaded: boolean;
  model_type: string | null;
  capabilities: ModelCapabilitiesView | null;
}

export interface LocalRuntimeView {
  slug: string;
  label: string;
  kind: string;
  base_url: string;
  host: string;
  port: number;
  listening: boolean;
  online: boolean;
  latency_ms: number | null;
  version: string | null;
  installed: boolean;
  install_hint: string | null;
  launcher: string | null;
  can_open_app: boolean;
  can_start: boolean;
  can_pull: boolean;
  can_delete: boolean;
  can_load: boolean;
  can_unload: boolean;
  models: DiscoveredModelView[];
  error: string | null;
}

export interface LocalRuntimeSnapshotView {
  slug: string;
  label: string;
  kind: string;
  state:
    | "unknown"
    | "not_installed"
    | "stopped"
    | "starting"
    | "online"
    | "degraded"
    | "stopping"
    | "error";
  online: boolean;
  installed: boolean;
  managed: boolean;
  endpoint: string;
  version: string | null;
  executable: string | null;
  install_hint: string | null;
  launcher: string | null;
  error: string | null;
  models: DiscoveredModelView[];
  can_start: boolean;
  can_stop: boolean;
  can_open_app: boolean;
  can_pull: boolean;
  can_delete: boolean;
  can_load: boolean;
  can_unload: boolean;
  /** Set after the user explicitly stopped this runtime; send-time auto-start
   *  must not undo it until an explicit Start. */
  auto_start_suppressed: boolean;
}

export interface LocalJobView {
  id: string;
  runtime: string;
  kind: string;
  model: string;
  status: "running" | "success" | "error" | "cancelling" | string;
  completed: number;
  total: number;
  message: string;
  error: string | null;
}

export interface OccupiedPortView {
  port: number;
  note: string | null;
}

export interface LocalScanView {
  runtimes: LocalRuntimeView[];
  occupied_ports: OccupiedPortView[];
  hosts: string[];
  elapsed_ms: number;
  any_online: boolean;
}

export interface ConversationSummary {
  id: string;
  title: string;
  mode: string;
  model_id: string;
  updated_at: string;
  /** Raw timestamp used as the pagination cursor; do not re-format it. */
  cursor: string;
  preview: string | null;
  message_count: number;
  project_id: string | null;
  workspace_id: string | null;
}

export interface WorkspaceChange {
  path: string;
  status: string;
}

export interface WorkspaceChanges {
  available: boolean;
  files: WorkspaceChange[];
}

export interface SandboxStatus {
  available: boolean;
  reason: string | null;
  platform: "macos" | "linux" | "windows" | "other";
  network_supported: boolean;
  /** Non-fatal caveat, e.g. Windows has no filesystem write isolation. */
  warning: string | null;
  /** `MIXD_UNSANDBOXED_TERMINAL` is set: new shells start unsandboxed. */
  escape_hatch: boolean;
}

export interface ConversationPage {
  items: ConversationSummary[];
  has_more: boolean;
}

export interface ConversationStats {
  count: number;
  message_count: number;
  last_activity_at: string | null;
}

export interface MessageAttachmentView {
  kind: string;
  mime_type: string;
  filename: string | null;
}

export interface MessageSearchHit {
  message_id: string;
  conversation_id: string;
  conversation_title: string;
  conversation_mode: string;
  role: string;
  excerpt: string;
  created_at: string;
}

/** One hit from the run-event FTS index (`search_run_events`). */
export interface RunEventSearchHit {
  run_id: string;
  conversation_id: string | null;
  sequence: number;
  kind: string;
  excerpt: string;
  created_at: string;
}

export type MessageFeedbackValue = "up" | "down";

export interface MessageView {
  id: string;
  role: string;
  content: string;
  reasoning: string | null;
  model_id: string | null;
  run_id: string | null;
  kind: string;
  created_at: string;
  attachments: MessageAttachmentView[];
  /** Monotonic row cursor used to page older messages. */
  seq: number;
  /** True when Auto routing produced this assistant answer (rateable). */
  auto_selection?: boolean;
  /** Why Auto picked this model; shown as a tooltip on the Auto badge. */
  auto_reason?: string | null;
  /** `"up"` / `"down"` from the feedback table, or null. */
  feedback?: MessageFeedbackValue | null;
}

export interface RunEventView {
  run_id: string;
  sequence: number;
  kind: string;
  data: unknown;
  created_at: string;
}

export interface FileDiffView {
  path: string;
  unified_diff: string;
  added: number;
  removed: number;
  is_new: boolean;
  truncated: boolean;
}

export interface AttachmentPayload {
  kind: string;
  mime_type: string;
  data_base64: string;
  filename: string;
}

export interface SendMessageOutput {
  run_id: string;
}

/** Mirrors the Rust `SettingsView` one-for-one.
 *
 * Every key is listed even though the UI only edits a handful of them: the
 * backend replaces the stored document wholesale on every save, so a field the
 * type forgot to declare would be dropped from the row the next time the user
 * pressed Save anywhere in Settings.
 */
export interface SettingsView {
  default_model_id: string | null;
  default_mode: string | null;
  egress_allowlist: string[];
  /** Browser-only opt-in for loopback / private-network navigation. */
  browser_allow_local: boolean;
  language: string | null;
  theme: string | null;
  projects_root: string | null;
  project_doc_max_bytes: number | null;
  project_doc_fallback_filenames: string[];
  /** Post-response memory auto formation (memory spec §6). Ships enabled. */
  memory_auto_formation: boolean;
  /** Discover personal skills under the user's home. Ships enabled. */
  discover_user_skills: boolean;
  /**
   * §4 source (3): also write embedding-neighbour links after extraction.
   *
   * Ships **off** — §4 says 「(3) は既定オフ」 in as many words, because those
   * links grow with the square of the store. Never seed this `true`: a row read
   * before it arrives must render as "off", not as a switch the user never
   * threw.
   */
  memory_link_embedding_neighbors: boolean;
  /** Unofficial ChatGPT / Codex opt-in. Ships off; hidden until enabled. */
  chatgpt_enabled: boolean;
  /** App-wide default for the project's own `verify` gate (Rust `Option<String>`). */
  verify_command: string | null;
  /** App-wide default formatter/lint command reported to the model. */
  format_command: string | null;
  /** Refuse shell commands that write outside the workspace. */
  sandbox_terminal: boolean;
  sandbox_terminal_network: boolean;
  /** Strict profile: on macOS also denies credential reads and the network. */
  sandbox_terminal_strict: boolean;
  /** Pause every file edit for an explicit diff approval before applying. */
  review_edits: boolean;
  approval_ttl_minutes: number;
  /**
   * Legacy settings key, always `"status"` in current builds. The 承認 action
   * lives in the run status bar above the composer and opens the review drawer.
   */
  approval_display: ApprovalDisplay;
  monthly_budget_usd: number | null;
  /**
   * Reserved for the future SQLCipher migration; always `false` today.
   * The database is plain SQLite, so the UI must not present this as an
   * available protection.
   */
  database_encryption: boolean;
  onboarding_completed: boolean | null;
  /** Check GitHub Releases for a newer build once per launch. Ships enabled. */
  auto_check_updates: boolean;
  /** Download a found update in the background. It is installed on the next
   *  normal quit; the app never restarts itself. Ships enabled. */
  auto_download_updates: boolean;
  /** Sweep loopback for local runtimes after launch. Ships enabled. */
  local_scan_on_start: boolean;
  /** Stop only app-started runtime processes on exit. Ships enabled. */
  local_stop_on_exit: boolean;
  /** Auto-start imported local providers after launch. Ships disabled. */
  local_auto_start: boolean;
  /** `keep_alive` sent when the app loads an Ollama model. `null` → 5m. */
  local_keep_alive: string | null;
  /**
   * Ceiling for `num_ctx` on local models. `null` uses the built-in 8K default;
   * the model's advertised maximum is never sent as-is.
   */
  local_context_window: number | null;
  /** Give locally hosted models a bonus in Auto routing. Ships disabled. */
  local_prefer: boolean;
  /** Auto model routing priority. Ships `balanced`. */
  auto_priority: "balanced" | "speed" | "quality" | "cost";
  /** Pre-content Auto fallbacks after a retryable provider failure (0–2). */
  auto_fallback_attempts: 0 | 1 | 2;
  /**
   * Publish conversation/project/knowledge metadata to the macOS Spotlight
   * index. Ships **off**: a system-wide search surface is an explicit opt-in.
   */
  spotlight_enabled: boolean;
  /** Also send conversation/knowledge body text to Spotlight. Ships off. */
  spotlight_index_body: boolean;
  /**
   * Show the aggregate Run status as a macOS Live Activity (macOS 27.3+).
   * Ships enabled; unsupported platforms treat it as a no-op.
   */
  live_activities_enabled: boolean;
  /** Include Run titles and free-text details (default off). */
  live_activities_show_details: boolean;
}

/** macOS Live Activity availability shown in Settings. */
export interface LiveActivityStatus {
  supported: boolean;
  authorized: boolean;
  enabled: boolean;
  active: boolean;
  reason:
    | "os_unsupported"
    | "extension_missing"
    | "safe_mode"
    | "disabled"
    | "system_disabled"
    | "unavailable"
    | null;
}

/** macOS Spotlight index status shown in Settings. */
export interface SpotlightStatus {
  supported: boolean;
  reason: string | null;
  enabled: boolean;
  body_indexed: boolean;
  indexed_count: number;
  pending_count: number;
  last_sync: string | null;
  last_error: string | null;
}

/** A result click from Spotlight, delivered as `spotlight://open`. */
export interface SpotlightTarget {
  kind: "conversation" | "project" | "knowledge";
  id: string;
  mode?: string | null;
}

/** An update announced by the release manifest (`latest.json`). */
export interface UpdateInfo {
  /** Version currently running. */
  current_version: string;
  /** Version announced by the manifest. */
  version: string;
  notes: string | null;
  date: string | null;
  /** False for a Linux `.deb` install: the Release must be used instead. */
  installable: boolean;
}

/** Payload of the `update://progress` event while downloading. */
export interface UpdateProgress {
  downloaded: number;
  /** `null` when the server sends no `Content-Length`. */
  total: number | null;
  /** `"verifying"` once the last chunk has arrived and the signature is being
   *  checked; `"ready"` is delivered as a separate `update://ready` event. */
  stage?: "downloading" | "verifying" | "ready";
}

export interface ToolView {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  default_permission: string;
  /** True when the default decision depends on the arguments (e.g. `files`). */
  mixed?: boolean;
  parameters: unknown;
}

export interface McpConnectionView {
  id: string;
  name: string;
  transport: string;
  enabled: boolean;
  status: string;
  tool_count: number;
}

export interface MemoryView {
  id: string;
  title: string;
  body: string;
  role: string;
  scope: string;
  /** §1 `source_kind`: who or what wrote this row (`user` for direct input). */
  source_kind: string;
  lifecycle_state: string;
  verification: string;
  /** §1 `confidence`, 0..1 — the row's own certainty, not a search score. */
  confidence: number;
  /** §1 `salience`, 0..1 — how likely the row is to be recalled. */
  salience: number;
  /** §1 `strength`, 0..1 — how well the row is held; `decay` lowers it. */
  strength: number;
  /** §1 `pinned`: held — exempt from decay and always retrievable (§3). */
  pinned: boolean;
  /** §1 `superseded_by_id`: the Memory that replaced this one (§3). */
  superseded_by_id: string | null;
  /** §1 `disputed_by_id`: the Memory this one contradicts (§3). */
  disputed_by_id: string | null;
  /**
   * §4: how many `memory_links` edges touch this row, in either direction.
   *
   * **Absent when there are none** — the command omits the key rather than
   * sending `0`, so `undefined` here means "no edges", not "not loaded".
   */
  link_count?: number;
  updated_at: string;
}

/**
 * One row of `search_memories` (spec §7.2's `MemoryHit` plus §4's reason).
 *
 * Deliberately *not* `MemoryView`: the search path returns `content` (the §7.2
 * name) rather than `body`, carries `score`, and has none of §1's taxonomy
 * columns. Declaring it as `MemoryView` — which is what this used to do — made
 * `hit.body.slice(...)` type-check and then throw at runtime on the first
 * search.
 */
export interface MemorySearchHit {
  id: string;
  title: string;
  content: string;
  role: string;
  scope: string;
  /** §5's `score`. */
  score: number;
  /**
   * §4: `null` when the query matched this row, `"リンクから"` when the 1-hop
   * expansion pulled it in on an edge.
   */
  selection_reason: string | null;
}

/** What a settled dispute left behind (spec §3 `resolve_conflict`). */
export interface ConflictResolutionView {
  /** The adopted Memory, back to `active`. */
  winner: string;
  /** The rejected Memory; §3 deletes neither side. */
  loser: string;
  /** `superseded`, or `expired` when the resolution dismissed the pair. */
  loser_state: string;
  /** The resolution string sent through, echoed back. */
  resolution: string;
}

export interface SkillView {
  name: string;
  description: string;
  body_markdown: string;
  license: string;
  compatibility: string;
  metadata: Record<string, string>;
  allowed_tools: string[];
  resource_paths: string[];
  updated_at: string;
}

/** A page of durable Tool call rows. `truncated` means older calls exist but
 *  were not returned (the backend returns the most recent 2000). */
export interface ToolCallHistoryPage {
  calls: ToolCallHistoryView[];
  truncated: boolean;
}

/** A durable Tool call row from a past (or running) Run. Arguments, result and
 *  error are redacted in Rust before they cross the IPC boundary. */
export interface ToolCallHistoryView {
  id: string;
  run_id: string;
  status: string;
  tool_name: string;
  arguments: unknown;
  result: unknown | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
  approval_id: string | null;
}

/** One stored snapshot of a skill (written on overwrite and on delete). */
export interface SkillRevisionView {
  id: string;
  created_at: string;
  updated_at: string;
  name: string;
  description: string;
  body_chars: number;
}

export interface ProjectView {
  id: string;
  name: string;
  instructions: string;
  /** Absolute folder the project is rooted at — every project has one. */
  rootPath: string;
  /** Read-only extra folders the agent may read from (Codex `--add-dir`). */
  additionalPaths: string[];
  sources: string[];
  /** The project's own check; falls back to the app-wide default. */
  verifyCommand: string | null;
  /** Formatter/lint command applied after edits. */
  formatCommand: string | null;
  /** Commands the backend detected for this folder, offered as suggestions. */
  verifyCandidates: string[];
  created_at: string;
  updated_at: string;
}

export interface ScheduleJobView {
  id: string;
  name: string;
  cron: string;
  enabled: boolean;
  last_run_at: string | null;
  next_run_at: string | null;
  prompt: string;
  mode: string;
  model_id: string | null;
  conversation_id: string | null;
}

export interface AgentView {
  id: string;
  name: string;
  instructions: string;
  tool_ids: string[];
  /** Optional `provider:model` override; empty means the parent's model. */
  modelId: string | null;
  updated_at: string;
}

export interface DiagnosticsReport {
  data_dir: string;
  db_ok: boolean;
  secrets_ok: boolean;
  engine_ok: boolean;
  provider_count: number;
  model_count: number;
  memory_count: number;
  skill_count: number;
  active_runs: number;
  /// `true` when the Keychain already holds a DB master key,
  /// `false` when one will be minted at first use,
  /// `undefined` when the Keychain refused to answer.
  db_key_present?: boolean;
  /// True once the storage layer is encrypted at rest; always false until
  /// the SQLCipher migration lands.
  db_encrypted: boolean;
  /// Failures from the startup audit-chain check (tampering is never silent).
  warnings: string[];
}

export interface DiagnosticsExport {
  report: DiagnosticsReport;
  os: string;
  arch: string;
  app_version: string;
  recent_logs: string;
}

export interface CheckpointView {
  id: string;
  step_index: number;
  created_at: string;
}

/** One command from the terminal pane / the agent's persistent shell. */
export interface TerminalCommandView {
  command: string;
  args: string[];
  started_at: string;
  finished_at: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  cwd: string | null;
  persistent: boolean;
}

export interface ToolResultView {
  ok: boolean;
  content: unknown;
  error: string | null;
}

export interface UserShellStart {
  cwd: string;
  persistent: boolean;
}

export interface UserShellPoll {
  /** Output between the start marker and completion, capped to the tail. */
  output: string;
  done: boolean;
  /** No command is running (including after a tab switch detached). */
  idle: boolean;
  persistent: boolean;
  exit_code: number | null;
  cwd: string | null;
  /** Present when re-attaching to a command started in another window. */
  command: string | null;
  error: string | null;
}

export interface PermissionRuleView {
  id: string;
  tool_id: string;
  scope: string;
  decision: string;
  pattern: string | null;
  workspace_id: string | null;
}

export interface PendingApprovalView {
  approval_id: string;
  run_id: string;
  tool_call_id: string;
  tool_name: string;
  arguments: unknown;
  created_at: string;
  expires_at: string;
  /** Command-level grading; `null` for older rows and non-shell tools. */
  risk: RiskAssessment | null;
  conversation_id: string | null;
  conversation_title: string | null;
  conversation_mode: string | null;
}

/** The Run's step / tool-call / wall-clock budget, as persisted on its row. */
export interface RunBudget {
  stepLimit?: number;
  toolCallLimit?: number;
  wallClockMinutes?: number;
  /** Token ceiling, or `0` for unlimited. */
  tokenLimit?: number;
  tokensUsed?: number;
  grantsUsed?: number;
  maxGrants?: number;
}

export interface RunView {
  id: string;
  conversation_id: string;
  mode: string;
  status: string;
  model_id: string;
  step_count: number;
  tool_call_count: number;
  failed_tool_count?: number;
  started_at: string;
  updated_at: string;
  summary: string;
  budget: RunBudget | null;
  /** Cumulative token/spend summary, absent on Runs older than this field. */
  usage?: RunUsage | null;
  error: string | null;
  /** The persisted event log exceeds the replay window (newest events kept). */
  replay_truncated?: boolean;
}

/** A Run the previous session left mid-flight (crash, force-quit or quit guard). */
export interface InterruptedRunView {
  run_id: string;
  conversation_id: string;
  title: string;
  mode: string;
  updated_at: string;
  step_count: number;
  checkpoint_id: string | null;
  checkpoint_step: number | null;
}

/** A Run that is currently queued, running or waiting for approval. */
export interface ActiveRunView {
  run_id: string;
  conversation_id: string;
  title: string;
  mode: string;
  status: string;
  updated_at: string;
  step_count: number;
}

/** Token/cost summary carried by `usage` events and persisted on a Run row. */
export interface RunUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  /** Prompt tokens of the latest turn (the context meter's numerator). */
  context_tokens: number;
  /** Context window of the model, or 0 when the provider did not report one. */
  context_window: number;
  /** Estimated spend in USD, or null for a model outside the price table. */
  estimated_cost_usd: number | null;
}

/** One native WebView tab in the browser tab strip. */
export interface BrowserTabView {
  id: string;
  url: string | null;
  title: string | null;
  active: boolean;
}

export interface BrowserInvokeOutput {
  ok: boolean;
  payload: unknown;
  artifact_id: string | null;
  error: string | null;
}

export interface MemoryRevisionView {
  id: string;
  title: string;
  content: string;
  created_at: string;
}

/**
 * One `memory_links` row (spec §4): a directed edge between two Memories,
 * unique on (source, target, kind).
 *
 * `target_memory_id` is the row that carries §3's column and
 * `source_memory_id` is the Memory that column names — so `supersedes` reads
 * "source supersedes target". The table this describes is `memory_links`; the
 * legacy `memory_associations` table §9 #8 complained about is gone.
 */
export interface MemoryLinkView {
  id: string;
  source_memory_id: string;
  target_memory_id: string;
  kind: string;
  weight: number;
  coactivation_count: number;
  updated_at: string;
}

export interface KnowledgeDocView {
  doc_id: string;
  filename: string;
  chunk_count: number;
  created_at: string;
}

export interface KnowledgeSearchHit {
  id: string;
  doc_id: string;
  filename: string;
  text: string;
  score: number;
}

export interface SkillResourceView {
  path: string;
  content: string;
  binary: boolean;
  size: number;
}

export interface DirEntryView {
  name: string;
  is_dir: boolean;
  size: number;
  hidden: boolean;
}

export interface FileContentView {
  path: string;
  content: string;
  truncated: boolean;
  is_binary: boolean;
  /** Modification time (ms since epoch) for optimistic save checks. */
  mtime_ms?: number | null;
}

export interface GitStatusEntry {
  path: string;
  status: string;
  /** Index (staged) side of git's XY pair; a space means unchanged. */
  index_status?: string;
  /** Worktree (unstaged) side of git's XY pair; a space means unchanged. */
  worktree_status?: string;
}

export interface GitStatusView {
  available: boolean;
  branch: string | null;
  entries: GitStatusEntry[];
}

export interface GitDiffView {
  available: boolean;
  scope: string;
  unified_diff: string;
  truncated: boolean;
}

export interface GitBranchesView {
  current: string | null;
  branches: string[];
  remotes?: string[];
}

export interface GitCommitView {
  hash: string;
  short_hash: string;
  subject: string;
  author: string;
  date: string;
}

export interface ContentMatchView {
  path: string;
  line: number;
  column: number;
  preview: string;
}

export interface WorkspaceDiagnosticsView {
  /** False when no supported language server binary is installed. */
  available: boolean;
  diagnostics: unknown[];
}

export interface PtyReadView {
  /** Base64-encoded raw terminal bytes. */
  data: string;
  next_offset: number;
  alive: boolean;
  /** Bytes evicted from the ring before this read consumed them. */
  dropped?: number;
  /** More bytes are already buffered; read again without waiting. */
  has_more?: boolean;
}

export interface RollbackToMessageOutput {
  reverted_runs: number;
  git_baselines: number;
  removed_messages: number;
}

/** Coarse lifecycle phase of an agent Run, as shown in the tray and panel. */
export type AgentPhase =
  | "queued"
  | "thinking"
  | "generating"
  | "running_tool"
  | "waiting_approval"
  | "waiting_question"
  | "budget_extension_pending"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface AgentRiskReason {
  code: string;
  detail: string;
}

export interface AgentRiskInfo {
  level: "safe" | "elevated" | "dangerous" | string;
  reasons: AgentRiskReason[];
}

export interface AgentApprovalPrompt {
  approval_id: string;
  tool_call_id: string;
  tool_name: string;
  arguments: unknown;
  expires_at: string | null;
  risk: AgentRiskInfo | null;
  requested_at: string | null;
}

export interface AgentQuestionOption {
  label: string;
  description: string;
}

export interface AgentQuestionPrompt {
  question_id: string;
  question: string;
  options: AgentQuestionOption[];
  multi_select: boolean;
  recommended: string | null;
  timeout_secs: number | null;
  asked_at: string | null;
}

export interface AgentTodoItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | string;
}

/** One Run as projected by the backend status reducer. */
export interface AgentRunProgress {
  run_id: string;
  conversation_id: string | null;
  title: string;
  mode: string;
  model_id: string | null;
  phase: AgentPhase;
  current_tool: string | null;
  step_count: number;
  tool_call_count: number;
  todos: AgentTodoItem[];
  pending_approval: AgentApprovalPrompt | null;
  pending_question: AgentQuestionPrompt | null;
  budget_reason: string | null;
  last_error: string | null;
  summary: string | null;
  started_at: string | null;
  updated_at: string;
  finished_at: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  estimated_cost_usd: number | null;
  context_tokens: number;
  context_window: number;
}

export interface AgentStatusSnapshot {
  generated_at: string;
  runs: AgentRunProgress[];
  recent: AgentRunProgress[];
  running_count: number;
  attention_count: number;
  approval_count: number;
  question_count: number;
  budget_count: number;
  recent_count: number;
}

/** Navigation request emitted when the tray (or a notification) opens a Run. */
export interface OpenTarget {
  run_id?: string | null;
  conversation_id?: string | null;
  title?: string | null;
  mode?: string | null;
  approval_id?: string | null;
  question_id?: string | null;
}
