use crate::AppState;
use mixd_browser::BrowserHost as _;
use serde::{Deserialize, Serialize};
use tauri::{Manager, State};

/// Context ceiling used for locally hosted models when the user has not
/// chosen one. Chosen to fit an 8 GB GPU with a 7–8B Q4 model; the model's
/// advertised maximum (often 128k) is a capability, not a sensible default.
pub const DEFAULT_LOCAL_CONTEXT_WINDOW: u32 = 8192;

/// Where a pending tool approval is surfaced in the conversation.
///
/// There is now one surface: the compact run status bar above the composer,
/// whose 承認 action opens the review drawer. The stored document and the Tauri
/// JSON contract keep the plain `"status"` string so older rows remain
/// readable; `"banner"` is accepted as a legacy alias and normalised to
/// `"status"` instead of being rejected or rendered.
// No serde derives on purpose: the JSON contract is a plain `String` in
// `SettingsView`. Deriving serde here would tempt callers to serialize the enum
// and turn an unknown future value into a parse error instead of a normalised
// view. `parse` / `as_str` are the only bridges to the stored string.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum ApprovalDisplay {
    /// Compact run status bar above the composer; opens the approval drawer.
    #[default]
    Status,
}

impl ApprovalDisplay {
    /// Parse the stored/JSON string form. `"banner"` is a legacy value from
    /// builds that offered a transcript banner; it maps to the one surface we
    /// still render, so a downgrade/upgrade cycle cannot poison the row.
    fn parse(value: &str) -> Option<Self> {
        match value {
            "status" | "banner" => Some(Self::Status),
            _ => None,
        }
    }

    /// The string form persisted in `app_settings` and sent over Tauri.
    fn as_str(self) -> &'static str {
        match self {
            Self::Status => "status",
        }
    }
}

/// The single settings document.
///
/// `#[serde(default)]` sits on the container rather than on individual fields
/// so one rule covers the whole struct: any key missing from the stored JSON
/// falls back to `Default` instead of failing the parse. Without it a
/// hand-edited or truncated row would deserialize to an error and
/// [`read_settings`] would throw away *every* stored preference, not just the
/// unreadable one. It also means a field added in a future version reads back
/// as its default rather than blanking the document written by an older build.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct SettingsView {
    pub default_model_id: Option<String>,
    pub default_mode: Option<String>,
    pub egress_allowlist: Vec<String>,
    /// Browser-only opt-in for loopback / private-network navigation.
    ///
    /// This is separate from the egress allowlist on purpose: the agent needs
    /// `localhost:5173` to verify a dev server, but the user must say so
    /// explicitly. Link-local/metadata addresses stay blocked either way.
    pub browser_allow_local: bool,
    /// UI language override: `"ja" | "en"`; `None` follows the browser.
    pub language: Option<String>,
    /// UI theme: `"light" | "dark" | "system"`; `None` follows the OS.
    pub theme: Option<String>,
    /// Default parent folder for auto-generated project workspaces
    /// (Projectless chats, legacy backfills). `None` →
    /// `~/Documents/MIX-agent Projects`.
    pub projects_root: Option<String>,
    /// Codex-compatible `project_doc_max_bytes`: combined byte cap for the
    /// `AGENTS.md` chain. `None` → 32 KiB.
    pub project_doc_max_bytes: Option<u64>,
    /// Codex-compatible `project_doc_fallback_filenames`: extra instruction
    /// filenames consulted after `AGENTS.override.md` / `AGENTS.md`.
    pub project_doc_fallback_filenames: Vec<String>,
    /// App-wide default for the project's own check, used by any project that
    /// does not override it. `None` leaves the verification gate off.
    pub verify_command: Option<String>,
    /// App-wide default formatter/lint command reported to the model.
    pub format_command: Option<String>,
    /// Refuse shell commands that write outside the workspace, and any
    /// privilege-escalation wrapper, instead of merely flagging them.
    ///
    /// Off by default on every platform until the user opts in. Availability
    /// alone never enables it; `MIXD_UNSANDBOXED_TERMINAL=1` also overrides an
    /// earlier stored opt-in (with a warning in `--doctor` and the startup
    /// banner). On Windows the Job Object confines only the process tree.
    pub sandbox_terminal: bool,
    /// Also deny network inside the terminal sandbox. Off by default:
    /// package installs and test suites need it. Only takes effect when
    /// `sandbox_terminal` is on and the platform supports it.
    pub sandbox_terminal_network: bool,
    /// Strict sandbox profile: on macOS this additionally denies reads of
    /// credential directories (`.ssh`, `.aws`, `.env`, …) and forces the
    /// network denial on. A no-op on platforms without a strict profile.
    /// Only meaningful while `sandbox_terminal` is on.
    pub sandbox_terminal_strict: bool,
    /// When true, every file edit (`edit`, `files` write/delete) pauses for
    /// an explicit diff approval before it is applied. Defaults to false:
    /// ordinary edits apply straight away and can be rolled back by Run.
    pub review_edits: bool,
    /// How long a tool-approval prompt stays answerable, in minutes.
    ///
    /// The desktop app is routinely left in the background, so a short TTL
    /// silently denied tools while the user was away. Defaults to a day;
    /// `0`, negative and absurd values are clamped by the executor.
    pub approval_ttl_minutes: u32,
    /// Where a pending tool approval is surfaced in the conversation.
    ///
    /// Stored as the plain string form of [`ApprovalDisplay`] (`"status"`), so
    /// the JSON contract is unchanged. A `String` rather than the enum itself
    /// is deliberate: a legacy `"banner"` value must still deserialize, so
    /// [`read_settings`] can normalise the returned view without rejecting or
    /// rewriting the stored row.
    ///
    /// Always `"status"` in current builds: the compact bar leaves the
    /// transcript in view and its 承認 action opens the review drawer.
    pub approval_display: String,
    /// Hard monthly cloud-spend cap in USD. `None`/`0` disables the cap.
    ///
    /// Local providers are exempt: their estimated cost is zero and blocking
    /// them because a cloud budget ran out would make the app unusable
    /// offline.
    pub monthly_budget_usd: Option<f64>,
    /// Whether skills under the user's home (`~/.mix/skills`,
    /// `~/.claude/skills`, `~/.agents/skills`) are discovered and offered to
    /// the agent. Project skills are always discovered.
    ///
    /// Defaults to `true`: a personal skill should apply across projects, and
    /// a row written before this key existed has no explicit `false`.
    pub discover_user_skills: bool,
    /// Whether finished turns are mined for durable Memory afterwards
    /// (memory spec §6 自動形成).
    ///
    /// Ships enabled: the spec defines `false` as the opt-out, and a row
    /// written before this key existed must keep behaving like a fresh
    /// install. That is also why `Default` is implemented by hand below — a
    /// derived one would give every `bool` `false` and silently disable the
    /// feature for every existing user.
    pub memory_auto_formation: bool,
    /// §4 source (3): also write embedding-neighbour links after extraction.
    ///
    /// **Defaults `false`**, because §4 says so in as many words (「(3) は既定
    /// オフ」): links made here grow with the square of the store. `false` is
    /// also what `embedding_neighbor_links_if_enabled` answers for a row that
    /// predates this key, so a document written by an older build and a fresh
    /// install behave the same — which is why `Default` below spells it out
    /// rather than inheriting a derived `false` by accident of it being `false`
    /// once. It must be a member of this struct either way: `write_settings`
    /// replaces the stored document wholesale, so a key the struct does not
    /// carry would be dropped from the row the next time Settings was saved.
    pub memory_link_embedding_neighbors: bool,
    /// Opt-in for the unofficial ChatGPT / Codex integration.
    ///
    /// Defaults to `false`: the preset is hidden and the device flow refuses
    /// to start until the operator turns it on in the Providers pane. Existing
    /// rows stay visible so they can be logged out or deleted.
    pub chatgpt_enabled: bool,
    /// Reserved for the future SQLCipher migration; **not available yet**.
    ///
    /// Kept in the document so the key survives a round trip and an older
    /// client cannot erase it, but [`read_settings`] always answers `false`
    /// and [`validate_settings`] rejects `true`. The database is plain SQLite
    /// protected only by owner-only file permissions; OS disk encryption is
    /// the actual at-rest boundary today.
    pub database_encryption: bool,
    /// Whether the first-run wizard has been finished or explicitly deferred.
    ///
    /// `None` is the same as `false` to the UI: a fresh install has never
    /// written this key, and the wizard must appear. It is persisted rather
    /// than kept in `localStorage` so that "あとで" survives a webview data
    /// wipe, travels with a backup/restore, and does not resurrect the wizard
    /// on another machine once the user has already set the app up.
    ///
    /// This is *not* a mirror of "a provider exists": deleting the only
    /// provider would otherwise re-arm the wizard for someone who already
    /// finished it.
    pub onboarding_completed: Option<bool>,
    /// Check GitHub Releases for a newer build once per launch.
    ///
    /// Defaults to `true`: the updater verifies every payload against the
    /// embedded public key, and the check is a single manifest request. The
    /// user can still turn it off (and check manually) in Settings → Updates.
    pub auto_check_updates: bool,
    /// Download a newer build in the background once the launch check finds
    /// one.
    ///
    /// Defaults to `true`, matching `auto_check_updates`. The payload is only
    /// staged: it is installed when the user quits the app normally, so the
    /// next launch runs the new build. This setting never makes the app quit
    /// or restart by itself.
    pub auto_download_updates: bool,
    /// Sweep loopback for local runtimes once after launch so the Providers
    /// pane and auto-start do not begin from an empty table.
    pub local_scan_on_start: bool,
    /// Stop only the processes this app started when it exits. Runtimes the
    /// user launched themselves are never touched.
    pub local_stop_on_exit: bool,
    /// Start an imported local provider automatically when the app launches.
    /// A provider row can override this with `data.local.autoStart`.
    ///
    /// Defaults to `false`: spawning `ollama serve` for someone who manages
    /// Ollama through Homebrew/systemd is a surprise, and the Providers pane
    /// has an explicit Start button for the users who want it.
    pub local_auto_start: bool,
    /// Keep-alive sent to Ollama. Used both for explicit load requests and for
    /// each chat turn of a locally hosted Ollama provider.
    pub local_keep_alive: Option<String>,
    /// Ceiling for `num_ctx` on locally hosted models.
    ///
    /// Discovery records the model's *maximum* context (often 128k+), and
    /// sending that as `num_ctx` makes Ollama reserve a KV cache large enough
    /// to fail or crawl on consumer GPUs. `None` uses
    /// [`DEFAULT_LOCAL_CONTEXT_WINDOW`]; a run never asks a local model for
    /// more than this.
    pub local_context_window: Option<u32>,
    /// Give locally hosted models a modest bonus in Auto routing.
    pub local_prefer: bool,
    /// Auto routing priority: `balanced`, `speed`, `quality`, or `cost`.
    ///
    /// Ships `balanced`: the measured-speed signal is only trusted after a
    /// model has produced successful turns, and a user who wants the fastest
    /// answer can opt into `speed` explicitly.
    pub auto_priority: String,
    /// How many pre-content Auto fallbacks may run after a retryable provider
    /// failure. `0` disables fallback; the maximum is 2 so a broken provider
    /// chain cannot turn one Run into an unbounded retry loop.
    pub auto_fallback_attempts: u8,
    /// Publish conversation/project/knowledge metadata to the macOS Spotlight
    /// index. **Defaults off**: thread titles can contain customer or project
    /// names, and a system-wide search surface is a privacy decision the user
    /// should make explicitly.
    pub spotlight_enabled: bool,
    /// Also send conversation and knowledge body text to Spotlight. Separate
    /// from [`Self::spotlight_enabled`] because body text can contain secrets;
    /// credentials are redacted before indexing, but the metadata-only mode is
    /// still the safer default.
    pub spotlight_index_body: bool,
    /// Show the aggregate Run status as a macOS Live Activity (macOS 27.3+).
    /// Ships enabled and can be turned off in Settings; unsupported platforms
    /// treat it as a no-op.
    pub live_activities_enabled: bool,
    /// Whether the Live Activity may include the Run title and free-text detail
    /// (questions, errors, summaries). Defaults off so a persistent menu-bar
    /// surface never exposes thread content unless the user opts in.
    pub live_activities_show_details: bool,
}

impl SettingsView {
    /// `"ja"` or `"en"` for native chrome (menu bar, tray).
    ///
    /// The WebView picks its language from `navigator.languages`; Rust has no
    /// such API, so an unset preference follows the OS locale and falls back
    /// to English only when the locale does not start with `ja`.
    pub fn ui_language(&self) -> &'static str {
        match self.language.as_deref() {
            Some("ja") => "ja",
            Some("en") => "en",
            _ => {
                if sys_locale::get_locale()
                    .map(|locale| locale.to_ascii_lowercase().starts_with("ja"))
                    .unwrap_or(false)
                {
                    "ja"
                } else {
                    "en"
                }
            }
        }
    }
}

impl Default for SettingsView {
    fn default() -> Self {
        Self {
            default_model_id: None,
            default_mode: None,
            egress_allowlist: Vec::new(),
            browser_allow_local: false,
            language: None,
            theme: None,
            projects_root: None,
            project_doc_max_bytes: None,
            project_doc_fallback_filenames: Vec::new(),
            verify_command: None,
            format_command: None,
            // macOS/Linux default on when OS write confinement is available;
            // Windows stays opt-in. This is the same helper the TerminalTool
            // itself uses, so a missing row and a fresh tool cannot disagree
            // about the default.
            sandbox_terminal: mixd_tools::terminal::sandbox_default_enabled(),
            sandbox_terminal_network: false,
            sandbox_terminal_strict: false,
            review_edits: false,
            approval_ttl_minutes: 24 * 60,
            // One surface: the run status bar carries the 承認 action, and the
            // drawer holds the details. Legacy `"banner"` rows normalise here.
            approval_display: ApprovalDisplay::Status.as_str().to_string(),
            monthly_budget_usd: None,
            // Personal skills apply across projects; explicit opt-out only.
            discover_user_skills: true,
            // Memory auto formation ships on (memory spec §6): only an
            // explicit `false` in the stored document stops it, and a
            // document written before the key existed has no such `false`.
            memory_auto_formation: true,
            // §4 「(3) は既定オフ」 — off until this row says otherwise.
            memory_link_embedding_neighbors: false,
            // Unofficial integration: explicit opt-in, off by default.
            chatgpt_enabled: false,
            // Codex parity: defaults to false (plain SQLite).
            database_encryption: false,
            onboarding_completed: None,
            auto_check_updates: true,
            auto_download_updates: true,
            local_scan_on_start: true,
            local_stop_on_exit: true,
            local_auto_start: false,
            local_keep_alive: None,
            local_context_window: None,
            local_prefer: false,
            auto_priority: "balanced".to_string(),
            auto_fallback_attempts: 1,
            // Opt-in: the OS index is visible outside the app.
            spotlight_enabled: false,
            spotlight_index_body: false,
            live_activities_enabled: true,
            live_activities_show_details: false,
        }
    }
}

#[tauri::command]
pub async fn get_settings(state: State<'_, AppState>) -> Result<SettingsView, String> {
    read_settings(state.storage.pool()).await
}

/// Estimated cloud spend in the current calendar month (UTC).
///
/// Runs store `usage.estimatedCostUsd`; models outside the price table store
/// `null`, which contributes zero. The value is an estimate, so the cap is a
/// guardrail against runaway loops, not a billing statement.
pub async fn monthly_spend_usd(pool: &sqlx::Pool<sqlx::Sqlite>) -> Result<f64, String> {
    sqlx::query_scalar::<_, f64>(
        "SELECT COALESCE(SUM(CAST(json_extract(data, '$.usage.estimatedCostUsd') AS REAL)), 0.0) \
           FROM runs WHERE created_at >= strftime('%Y-%m-01T00:00:00Z', 'now')",
    )
    .fetch_one(pool)
    .await
    .map_err(crate::error::cmd_err)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageModelRowView {
    pub model_id: String,
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub total_tokens: i64,
    pub cost_usd: f64,
    pub priced_requests: i64,
    pub unpriced: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryView {
    pub days: u32,
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub total_tokens: i64,
    pub cost_usd: f64,
    pub priced_requests: i64,
    pub unpriced_requests: i64,
    pub models: Vec<UsageModelRowView>,
}

/// Aggregate saved Run usage over the last `days` days for the local usage card.
///
/// Runs persist their cumulative `usage` snapshot when they reach a terminal
/// status, so this reads only local SQLite rows (no network or prompt text).
#[tauri::command]
pub async fn get_usage_summary(
    state: State<'_, AppState>,
    days: Option<u32>,
) -> Result<UsageSummaryView, String> {
    let days = days.unwrap_or(30).clamp(1, 90);
    let modifier = format!("-{days} days");
    let since = "%Y-%m-%dT%H:%M:%fZ";
    type UsageSummaryRow = (String, i64, i64, i64, i64, i64, f64, i64);
    let rows: Vec<UsageSummaryRow> = sqlx::query_as(
        "SELECT COALESCE(json_extract(data, '$.modelId'), 'unknown') AS model_id, \
                COUNT(*) AS requests, \
                COALESCE(SUM(CAST(json_extract(data, '$.usage.inputTokens') AS INTEGER)), 0), \
                COALESCE(SUM(CAST(json_extract(data, '$.usage.outputTokens') AS INTEGER)), 0), \
                COALESCE(SUM(CAST(json_extract(data, '$.usage.cacheReadTokens') AS INTEGER)), 0), \
                COALESCE(SUM(CAST(json_extract(data, '$.usage.cacheWriteTokens') AS INTEGER)), 0), \
                COALESCE(SUM(CAST(json_extract(data, '$.usage.estimatedCostUsd') AS REAL)), 0.0), \
                COUNT(json_extract(data, '$.usage.estimatedCostUsd')) \
         FROM runs \
         WHERE created_at >= strftime(?, 'now', ?) \
           AND json_extract(data, '$.usage') IS NOT NULL \
         GROUP BY model_id \
         ORDER BY ( \
             COALESCE(SUM(CAST(json_extract(data, '$.usage.inputTokens') AS INTEGER)), 0) + \
             COALESCE(SUM(CAST(json_extract(data, '$.usage.outputTokens') AS INTEGER)), 0) + \
             COALESCE(SUM(CAST(json_extract(data, '$.usage.cacheReadTokens') AS INTEGER)), 0) + \
             COALESCE(SUM(CAST(json_extract(data, '$.usage.cacheWriteTokens') AS INTEGER)), 0) \
         ) DESC, model_id",
    )
    .bind(since)
    .bind(&modifier)
    .fetch_all(state.storage.pool())
    .await
    .map_err(crate::error::cmd_err)?;

    let mut models = Vec::with_capacity(rows.len());
    let mut totals = UsageSummaryView {
        days,
        requests: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        total_tokens: 0,
        cost_usd: 0.0,
        priced_requests: 0,
        unpriced_requests: 0,
        models: Vec::new(),
    };
    for (
        model_id,
        requests,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        cost_usd,
        priced_requests,
    ) in rows
    {
        let total_tokens = input_tokens + output_tokens + cache_read_tokens + cache_write_tokens;
        totals.requests += requests;
        totals.input_tokens += input_tokens;
        totals.output_tokens += output_tokens;
        totals.cache_read_tokens += cache_read_tokens;
        totals.cache_write_tokens += cache_write_tokens;
        totals.total_tokens += total_tokens;
        totals.cost_usd += cost_usd;
        totals.priced_requests += priced_requests;
        models.push(UsageModelRowView {
            model_id,
            requests,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_write_tokens,
            total_tokens,
            cost_usd,
            priced_requests,
            unpriced: priced_requests == 0,
        });
    }
    totals.unpriced_requests = totals.requests - totals.priced_requests;
    totals.models = models;
    Ok(totals)
}

#[tauri::command]
pub async fn get_monthly_spend(state: State<'_, AppState>) -> Result<f64, String> {
    monthly_spend_usd(state.storage.pool()).await
}

#[tauri::command]
pub async fn update_settings(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    input: SettingsView,
) -> Result<SettingsView, String> {
    validate_settings(&input)?;
    let previous_language = read_settings(state.storage.pool())
        .await
        .map(|settings| settings.ui_language())
        .unwrap_or("en");
    let view = write_settings(state.storage.pool(), input).await?;
    // Provider credential/endpoint edits already invalidate their quota cache
    // inside the provider commands; a UI-only settings save (theme, language,
    // default model…) must not throw away every provider's cached snapshot.
    // Rebuild native chrome when the display language changes. The WebView
    // switches immediately; leaving the menu/tray English until the next
    // launch was the visible half of the old bug.
    if previous_language != view.ui_language() {
        if let Err(err) = crate::menu::install(&app, view.ui_language()) {
            tracing::warn!(%err, "could not rebuild the native menu after a language change");
        }
        if let Some(status_state) = app.try_state::<crate::agent_status::AgentStatusState>() {
            status_state.set_language(view.ui_language());
        }
        let _ = app.remove_tray_by_id("main");
        if let Err(err) = crate::tray::install(&app, view.ui_language()) {
            tracing::warn!(%err, "could not rebuild the tray after a language change");
        } else if let Some(status_state) = app.try_state::<crate::agent_status::AgentStatusState>()
        {
            crate::tray::render(&app, &status_state.snapshot(), view.ui_language());
        }
    }
    // Turning Spotlight on/off (or changing body indexing) applies now, not at
    // the next launch. The service reacts to the transition: enable -> rebuild,
    // disable -> delete, body toggle -> rebuild.
    state.spotlight.apply_settings(&view);
    // Turning Live Activities off ends the running Activity immediately;
    // turning it back on starts one for any currently active Run.
    crate::live_activity::configure(
        &app,
        view.live_activities_enabled,
        view.live_activities_show_details,
    );
    // Apply the browser opt-in immediately; waiting for a relaunch would make
    // the setting look broken.
    state
        .browser
        .set_allow_local(view.browser_allow_local)
        .await;
    // `default_model_id` decides which provider embeds Memory text, so moving
    // the default can change the embedding source; re-derive it on the next
    // recall instead of embedding with the previous provider until relaunch.
    state.embeddings.invalidate();
    // Re-read the allowlist and rebuild the registry. Without this a change to
    // the egress list took effect only after an MCP connect or a browser
    // install, and the manual pane kept the startup copy until a relaunch.
    crate::refresh_registry(&state).await;
    // New shells pick this up; a shell that is already running keeps the
    // profile it was spawned with.
    let sandbox = mixd_tools::terminal::effective_sandbox_enabled(view.sandbox_terminal);
    state.engine.set_terminal_sandbox(sandbox).await;
    state
        .engine
        .set_terminal_sandbox_network(sandbox && view.sandbox_terminal_network)
        .await;
    state
        .engine
        .set_terminal_sandbox_strict(sandbox && view.sandbox_terminal_strict)
        .await;
    state.engine.set_review_edits(view.review_edits);
    state
        .engine
        .set_approval_ttl_secs(i64::from(view.approval_ttl_minutes) * 60);
    Ok(view)
}

/// What the host can actually enforce, so the settings pane can disable a
/// toggle instead of accepting one that would silently run unsandboxed.
#[derive(Serialize)]
pub struct SandboxStatus {
    pub available: bool,
    pub reason: Option<String>,
    /// `macos` | `linux` | `windows` | `other`
    pub platform: String,
    /// Whether the stricter no-network profile is supported on this platform.
    pub network_supported: bool,
    /// Caveat the Settings pane must show next to the sandbox toggle. Windows
    /// has Job Object process-tree isolation plus a best-effort command check
    /// (no OS-level filesystem writes gate), and the developer escape hatch
    /// deliberately disables the sandbox.
    pub warning: Option<String>,
    /// `MIXD_UNSANDBOXED_TERMINAL` is set, so newly spawned shells skip the OS
    /// sandbox. The shell shows a startup banner when this is true; a Windows
    /// caveat alone must not trigger it on every launch.
    pub escape_hatch: bool,
}

#[tauri::command]
pub fn sandbox_status() -> SandboxStatus {
    let platform = if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(windows) {
        "windows"
    } else {
        "other"
    };
    let warning = if cfg!(windows) {
        Some(
            "Windows の Job Object はプロセスツリーのみを隔離し、ファイルへの書き込みはOSレベルで隔離しません。\
             サンドボックス有効時はワークスペース外への明示的な書き込みをコマンド文字列で検出して拒否しますが、\
             実行時に組み立てるパスやバイナリ自身の書き込みはすり抜けます。\
             完全な隔離が必要なら別の低権限ユーザーで実行するか、WSL2 / Docker コンテナ内で作業してください。\
             / Windows Job Objects confine the process tree but NOT file writes at the OS level. \
             An explicit command check rejects literal writes outside the workspace, but runtime-built paths \
             and writes by binaries bypass it. Use a separate low-privilege user or a WSL2 / Docker container for full isolation."
                .to_string(),
        )
    } else if mixd_tools::terminal::sandbox_escape_hatch_enabled() {
        Some(
            "MIXD_UNSANDBOXED_TERMINAL=1 is set: shells are running WITHOUT OS filesystem \
             sandboxing (developer escape hatch)."
                .to_string(),
        )
    } else {
        None
    };
    SandboxStatus {
        available: mixd_tools::terminal::os_sandbox_available(),
        reason: mixd_tools::terminal::os_sandbox_unavailable_reason().map(str::to_string),
        platform: platform.to_string(),
        network_supported: cfg!(any(target_os = "macos", target_os = "linux")),
        warning,
        escape_hatch: mixd_tools::terminal::sandbox_escape_hatch_enabled(),
    }
}

/// Reject empty, huge or malformed values before they reach the store.
fn validate_settings(input: &SettingsView) -> Result<(), String> {
    if cfg!(windows) && input.sandbox_terminal {
        tracing::warn!(
            "sandbox_terminal on Windows confines the process tree via a Job Object and \
             applies a best-effort command gate; there is no OS-level filesystem write isolation"
        );
    }
    if input.sandbox_terminal && !mixd_tools::terminal::os_sandbox_available() {
        return Err(mixd_tools::terminal::os_sandbox_unavailable_reason()
            .unwrap_or("the terminal sandbox is unavailable on this machine")
            .to_string());
    }
    if input.sandbox_terminal_network && !cfg!(any(target_os = "macos", target_os = "linux")) {
        return Err(
            "the terminal network sandbox is only available on macOS and Linux".to_string(),
        );
    }
    if input.sandbox_terminal_network && !input.sandbox_terminal {
        return Err("enable the terminal sandbox before denying its network".to_string());
    }
    if input.sandbox_terminal_strict && !input.sandbox_terminal {
        return Err("enable the terminal sandbox before using the strict profile".to_string());
    }
    if input.approval_ttl_minutes == 0 || input.approval_ttl_minutes > 7 * 24 * 60 {
        return Err("approval_ttl_minutes must be between 1 and 10080".to_string());
    }
    if ApprovalDisplay::parse(&input.approval_display).is_none() {
        return Err(format!(
            "invalid approval_display: {} (expected \"status\")",
            input.approval_display
        ));
    }
    if let Some(budget) = input.monthly_budget_usd {
        if !budget.is_finite() || !(0.0..=1_000_000.0).contains(&budget) {
            return Err("monthly_budget_usd must be between 0 and 1000000".to_string());
        }
    }
    // At-rest encryption is staged but not wired (see `mixd_storage::db`):
    // SQLCipher is not applied to the connection, so accepting `true` here
    // would tell the user their database is encrypted while it stays plaintext.
    // Keep the key in the document for forward compatibility, but only ever
    // accept the honest value until the migration ships.
    if input.database_encryption {
        return Err(
            "database encryption is not available in this build; keep the SQLite file behind \
             disk-level encryption (FileVault / BitLocker / LUKS)"
                .to_string(),
        );
    }
    if let Some(lang) = &input.language {
        match lang.as_str() {
            "ja" | "en" => {}
            _ => return Err("invalid language (expected \"ja\" or \"en\")".to_string()),
        }
    }
    if let Some(theme) = &input.theme {
        match theme.as_str() {
            "light" | "dark" | "system" => {}
            _ => {
                return Err("invalid theme (expected \"light\", \"dark\" or \"system\")".to_string())
            }
        }
    }
    if let Some(model) = &input.default_model_id {
        if model.trim().is_empty() {
            return Err("default model must not be empty".to_string());
        }
        if model.chars().count() > 256 {
            return Err("default model is too long".to_string());
        }
    }
    if let Some(mode) = &input.default_mode {
        if mode.trim().is_empty() {
            return Err("default mode must not be empty".to_string());
        }
        mode.parse::<mixd_core::Mode>()
            .map_err(|_| "invalid mode (expected chat, thinking, plan or agent)".to_string())?;
    }
    if input.egress_allowlist.len() > 100 {
        return Err("egress allowlist has too many entries (max 100)".to_string());
    }
    for entry in &input.egress_allowlist {
        if entry.trim().is_empty() {
            return Err("egress allowlist must not contain empty entries".to_string());
        }
        if entry.chars().count() > 253 {
            return Err(format!("egress allowlist entry too long: {entry}"));
        }
    }
    if let Some(max) = input.project_doc_max_bytes {
        if max == 0 || max > 10 * 1024 * 1024 {
            return Err("project_doc_max_bytes must be between 1 and 10485760".to_string());
        }
    }
    if input.project_doc_fallback_filenames.len() > 20 {
        return Err("too many fallback filenames (max 20)".to_string());
    }
    for name in &input.project_doc_fallback_filenames {
        if name.trim().is_empty() {
            return Err("fallback filenames must not contain empty entries".to_string());
        }
        if name.chars().count() > 256 {
            return Err("fallback filename too long".to_string());
        }
    }
    for cmd in [&input.verify_command, &input.format_command]
        .into_iter()
        .flatten()
    {
        if cmd.chars().count() > 2000 {
            return Err("command too long (max 2000 chars)".to_string());
        }
    }
    if let Some(cap) = input.local_context_window {
        if !(512..=1_048_576).contains(&cap) {
            return Err("local_context_window must be between 512 and 1048576".to_string());
        }
    }
    if !matches!(
        input.auto_priority.as_str(),
        "balanced" | "speed" | "quality" | "cost"
    ) {
        return Err("auto_priority must be balanced, speed, quality or cost".to_string());
    }
    if input.auto_fallback_attempts > 2 {
        return Err("auto_fallback_attempts must be between 0 and 2".to_string());
    }
    if let Some(keep_alive) = &input.local_keep_alive {
        if !valid_keep_alive(keep_alive) {
            return Err(
                "local_keep_alive must be -1 or a duration such as 5m, 30m, 2h".to_string(),
            );
        }
    }
    Ok(())
}

/// Ollama accepts `-1` (never unload) or a duration string (`5m`, `30s`, `2h`).
/// Keep the stored value to that vocabulary instead of forwarding an arbitrary
/// string as `OLLAMA_KEEP_ALIVE` and as a request option.
fn valid_keep_alive(value: &str) -> bool {
    let value = value.trim();
    if value == "-1" {
        return true;
    }
    if value.is_empty() || value.len() > 32 {
        return false;
    }
    let numeric = value.strip_suffix(['s', 'm', 'h']).unwrap_or(value);
    !numeric.is_empty() && numeric.chars().all(|ch| ch.is_ascii_digit())
}

/// Apply the same normalisations to any `SettingsView` the app hands back.
///
/// Both `get_settings` and `update_settings` return this shape, so they must
/// agree: the legacy encryption flag never encrypted anything, and a display
/// value this build cannot render is shown as the default. This only affects
/// the returned view; it never silently rewrites a stored row.
fn normalize_view(mut view: SettingsView) -> SettingsView {
    view.database_encryption = false;
    // `"banner"` is a legacy value, not a second surface: show the one mode we
    // still render. Unknown future values take the same path.
    if view.approval_display != ApprovalDisplay::Status.as_str() {
        view.approval_display = ApprovalDisplay::Status.as_str().to_string();
    }
    view
}

/// Read the single settings row, falling back to the defaults.
///
/// Kept separate from the command so the `ON CONFLICT` semantics below can be
/// exercised against a real database.
pub async fn read_settings(pool: &sqlx::Pool<sqlx::Sqlite>) -> Result<SettingsView, String> {
    let row: Option<(String,)> =
        sqlx::query_as("SELECT data FROM app_settings WHERE id = 'singleton'")
            .fetch_optional(pool)
            .await
            .map_err(crate::error::cmd_err)?;
    Ok(match row {
        Some((data,)) => match serde_json::from_str::<SettingsView>(&data) {
            // Normalise the view only. A hand-edited row (or one written by a
            // future build) may carry a display value this build cannot name;
            // showing the default avoids an autosave that `validate_settings`
            // would reject with no visible cause. The stored row is NOT
            // rewritten here — it stays intact until an explicit save.
            Ok(view) => normalize_view(view),
            Err(err) => {
                // A corrupt row must stay visible instead of silently
                // resetting every preference to the defaults: log it and
                // surface an error so the caller can preserve the row.
                tracing::error!(%err, "app_settings singleton is corrupt; preserving row");
                return Err(format!("settings data is corrupt: {err}"));
            }
        },
        None => SettingsView::default(),
    })
}

/// Merge the incoming document into the single settings row.
///
/// The input wins per key, so a field written by a newer build or another
/// window survives. The merge is a single SQLite `json_patch` statement rather
/// than a SELECT → merge → UPDATE: the old sequence let two windows read the
/// same row and the later write silently drop the earlier one.
pub async fn write_settings(
    pool: &sqlx::Pool<sqlx::Sqlite>,
    mut input: SettingsView,
) -> Result<SettingsView, String> {
    validate_settings(&input)?;
    // An older client may still send the legacy `"banner"` value. Validation
    // accepts it for compatibility, but an explicit save is where the row is
    // allowed to change: persist the single surface from now on.
    input.approval_display = ApprovalDisplay::Status.as_str().to_string();
    let patch = serde_json::to_string(&input).map_err(crate::error::cmd_err)?;
    sqlx::query(
        "INSERT INTO app_settings (id, owner_id, data) VALUES ('singleton', ?, json(?)) \
         ON CONFLICT(id) DO UPDATE SET data = json_patch(app_settings.data, json(excluded.data))",
    )
    .bind(mixd_storage::records::SINGLE_USER_ID)
    .bind(&patch)
    .execute(pool)
    .await
    .map_err(crate::error::cmd_err)?;
    // Return the merged row, not just the input, so callers see fields that
    // were preserved from another writer. Apply the same normalisation as
    // `read_settings` so `get_settings` and `update_settings` never disagree.
    // An explicit save does persist the normalised value: unlike a read, it
    // is allowed to replace what a previous build stored.
    let raw: Option<(String,)> =
        sqlx::query_as("SELECT data FROM app_settings WHERE id = 'singleton'")
            .fetch_optional(pool)
            .await
            .map_err(crate::error::cmd_err)?;
    Ok(normalize_view(
        raw.and_then(|(raw,)| serde_json::from_str::<SettingsView>(&raw).ok())
            .unwrap_or(input),
    ))
}

#[cfg(test)]
mod tests {
    use super::{
        normalize_view, valid_keep_alive, validate_settings, ApprovalDisplay, SettingsView,
        DEFAULT_LOCAL_CONTEXT_WINDOW,
    };

    #[test]
    fn keep_alive_accepts_only_ollama_durations() {
        for value in ["-1", "0", "5s", "30m", "2h"] {
            assert!(valid_keep_alive(value), "{value}");
        }
        for value in ["", " ", "5d", "-2", "5m30s", "infinity", "5 m"] {
            assert!(!valid_keep_alive(value), "{value}");
        }
    }

    #[test]
    fn sandbox_default_matches_the_terminal_tool() {
        let settings = SettingsView::default();
        assert_eq!(
            settings.sandbox_terminal,
            mixd_tools::terminal::sandbox_default_enabled()
        );
        // macOS/Linux with OS write confinement default to sandboxed shells;
        // Windows remains opt-in. The developer escape hatch forces it off
        // even when a previous session stored an opt-in.
        let expected = !cfg!(windows) && mixd_tools::terminal::os_sandbox_available();
        assert_eq!(settings.sandbox_terminal, expected);
        assert_eq!(mixd_tools::terminal::sandbox_default_enabled(), expected);
    }

    #[test]
    fn strict_profile_cannot_be_enabled_without_the_sandbox() {
        let view = SettingsView {
            sandbox_terminal: false,
            sandbox_terminal_strict: true,
            ..Default::default()
        };
        let err = validate_settings(&view).expect_err("strict needs the base sandbox");
        assert!(err.contains("strict"), "unexpected error: {err}");
    }

    #[test]
    fn auto_start_is_opt_in() {
        let settings = SettingsView::default();
        assert!(!settings.local_auto_start);
        assert_eq!(settings.local_context_window, None);
        assert_eq!(DEFAULT_LOCAL_CONTEXT_WINDOW, 8192);
        // A system-wide search surface is opt-in.
        assert!(!settings.spotlight_enabled);
        assert!(!settings.spotlight_index_body);
    }

    #[test]
    fn normalization_is_shared_by_the_read_and_write_paths() {
        for raw in ["future-mode", "banner"] {
            let view = SettingsView {
                database_encryption: true,
                approval_display: raw.into(),
                ..Default::default()
            };
            let normalized = normalize_view(view);
            assert!(!normalized.database_encryption);
            assert_eq!(normalized.approval_display, "status", "raw = {raw}");
        }
    }

    #[test]
    fn approval_display_uses_the_enum_vocabulary() {
        assert_eq!(
            SettingsView::default().approval_display,
            ApprovalDisplay::Status.as_str()
        );
        let value = ApprovalDisplay::Status;
        let mut settings = SettingsView {
            approval_display: value.as_str().to_string(),
            ..Default::default()
        };
        assert_eq!(ApprovalDisplay::parse(value.as_str()), Some(value));
        assert!(validate_settings(&settings).is_ok());

        // Legacy rows still parse so they normalise instead of failing to read.
        assert_eq!(
            ApprovalDisplay::parse("banner"),
            Some(ApprovalDisplay::Status)
        );
        settings.approval_display = "banner".into();
        assert!(validate_settings(&settings).is_ok());

        for value in ["", "top", "STATUS", "banner "] {
            let settings = SettingsView {
                approval_display: value.to_string(),
                ..Default::default()
            };
            assert!(ApprovalDisplay::parse(value).is_none(), "{value}");
            let err = validate_settings(&settings).expect_err(value);
            assert!(
                err.contains(value),
                "offending value must be reported: {err}"
            );
        }
    }
}
