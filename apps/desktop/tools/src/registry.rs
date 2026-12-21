//! Tool Registry: holds the canonical tool list per Run mode.
//!
//! Besides the built-in Tools the registry routes two dynamic families:
//!
//! - `browser` — routed through the engine-neutral `mixd-browser::BrowserHost`.
//! - `mcp__<connection>__<tool>` — handled by the MCP host (`mixd-mcp`).

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use crate::agent::{AgentRunner, AgentSource, AgentTool};
use crate::ask_user::AskUserTool;
use crate::edit::EditTool;
use crate::egress::EgressPolicy;
use crate::files::FilesTool;
use crate::git::GitTool;
use crate::image_vision::ImageVisionTool;
use crate::knowledge::{KnowledgeDispatch, KnowledgeTool};
use crate::lsp::LspTool;
use crate::memory::{MemoryDispatch, MemoryTool};
use crate::network::{NetworkTool, WebSearchTool};
use crate::pdf::WebFetchPdfTool;
use crate::search::{GlobTool, GrepTool};
use crate::skill::{SkillActivation, SkillResourceTool, SkillSource, SkillTool};
use crate::symbols::SymbolsTool;
use crate::terminal::TerminalTool;
use crate::todo::{TodoStore, TodoTool};
use crate::user_plan::UserPlanTool;
use crate::web::WebFetchTool;
use crate::workspace_check::WorkspaceCheckTool;
use crate::{Tool, ToolContext, ToolResult};

/// The Docker builtin vocabulary, mirroring `apps/server/mix_agent/tools/
/// registry.py::BUILTINS`. Like `packages/tool_contracts/*.json`, the list is
/// the shared vocabulary; each name must have a disposition in this module.
/// The test at the bottom fails when Docker adds a tool nobody classified.
pub const DOCKER_BUILTIN_TOOLS: &[&str] = &[
    "web_search",
    "web_fetch",
    "web_fetch_pdf",
    "files_list",
    "read_file",
    "write_file",
    "create_artifact",
    "edit_file",
    "delete_file",
    "search_files",
    "run_terminal",
    "workspace_check",
    "process_list",
    "process_stop",
    "browser_open",
    "browser_click",
    "browser_type",
    "browser_hover",
    "browser_press",
    "browser_select",
    "browser_check",
    "browser_reload",
    "browser_back",
    "browser_forward",
    "browser_close",
    "browser_read",
    "browser_screenshot",
    "browser_extract",
    "browser_wait",
    "knowledge_add",
    "knowledge_search",
    "knowledge_delete",
    "web_clip_save",
    "memory_recall",
    "memory_remember",
    "memory_forget",
    "memory_search",
    "memory_add",
    "memory_update",
    "skill_search",
    "skill_resource",
    "skill_add",
    "skill_update",
    "memory_delete",
    "update_plan",
    "schedule_list",
    "schedule_create",
    "schedule_update",
    "schedule_delete",
    "schedule_run",
];

/// Docker names that map onto a consolidated Desktop tool. The rewrite in
/// [`docker_alias`] is the only difference: from that point on the call goes
/// through the same permission resolver, risk grading and pattern targets as a
/// native call, so an alias cannot bypass a stored deny rule.
pub const DOCKER_TOOL_ALIASES: &[(&str, &str)] = &[
    ("files_list", "files"),
    ("read_file", "files"),
    ("write_file", "files"),
    ("edit_file", "edit"),
    ("delete_file", "files"),
    ("search_files", "files"),
    ("knowledge_search", "knowledge"),
    ("knowledge_delete", "knowledge"),
    ("web_clip_save", "knowledge"),
    ("memory_recall", "memory"),
    ("memory_remember", "memory"),
    ("memory_forget", "memory"),
    ("memory_search", "memory"),
    ("memory_delete", "memory"),
    // `check-browser-parity.py` maps every Docker `browser_*` tool onto an
    // action of the one Desktop `browser` tool. The flat names are accepted
    // here so a Docker-shaped caller reaches the same egress gates.
    ("browser_open", "browser"),
    ("browser_click", "browser"),
    ("browser_type", "browser"),
    ("browser_read", "browser"),
    ("browser_extract", "browser"),
    ("browser_wait", "browser"),
    ("browser_screenshot", "browser"),
    ("browser_hover", "browser"),
    ("browser_press", "browser"),
    ("browser_select", "browser"),
    ("browser_check", "browser"),
    ("browser_reload", "browser"),
    ("browser_back", "browser"),
    ("browser_forward", "browser"),
    ("browser_close", "browser"),
];

/// Docker names that are already Desktop tool names (no rewrite needed).
pub const DOCKER_TOOL_NATIVE: &[&str] = &[
    "web_search",
    "web_fetch",
    "web_fetch_pdf",
    "workspace_check",
    "skill_resource",
];

/// Docker builtins deliberately absent from Desktop, with the reason. A name
/// is only added here when a safe, contract-equivalent implementation cannot
/// live in this crate — the same "explicit unsupported" style as the contract
/// JSONs' `surfaces.*.unsupported` lists.
pub const DOCKER_TOOL_GAPS: &[(&str, &str)] = &[
    (
        "create_artifact",
        "Docker returns a DB-backed downloadable artifact; Desktop has no artifact delivery surface in the tools crate, so the output contract cannot be met.",
    ),
    (
        "run_terminal",
        "Docker's `background` flag starts an asynchronous process group; the Desktop terminal tool only has synchronous run/send and cannot honour that argument.",
    ),
    (
        "process_list",
        "Docker lists container process groups; Desktop owns in-process PTY sessions keyed by workspace, so `process_id` has no equivalent.",
    ),
    (
        "process_stop",
        "Stopping a Docker process group has no Desktop counterpart; cancelling a Run already goes through `ToolRegistry::cancel_run`.",
    ),
    (
        "knowledge_add",
        "Docker's `source_type` (workspace/url/text) has no 1:1 mapping to Desktop's `knowledge/add` (filename/text); a faithful conversion needs path resolution and a URL fetch the alias layer must not invent.",
    ),
    (
        "skill_search",
        "Desktop's `skill` returns the whole catalogue and has no `query` argument; silently ignoring the filter would break the contract.",
    ),
    (
        "skill_add",
        "Desktop skills are SKILL.md packages managed by the import/export UI, not writable through a tool.",
    ),
    (
        "skill_update",
        "Desktop skills are SKILL.md packages managed by the import/export UI, not writable through a tool.",
    ),
    (
        "memory_add",
        "Docker's confidence/salience/entities/concepts ranking arguments are absent from the Desktop `memory` tool; dropping them would silently change ranking.",
    ),
    (
        "memory_update",
        "The Desktop `memory` tool has no update action, so an id-scoped partial update cannot be expressed.",
    ),
    (
        "update_plan",
        "Docker's steps/pending/verification schema differs from Desktop's `todo` (todos[]); a blind alias would fail schema validation.",
    ),
    (
        "schedule_list",
        "Desktop schedules are owned by the app's Tauri commands, not by a dispatch handle available to this crate.",
    ),
    (
        "schedule_create",
        "Desktop schedules are owned by the app's Tauri commands, not by a dispatch handle available to this crate.",
    ),
    (
        "schedule_update",
        "Desktop schedules are owned by the app's Tauri commands, not by a dispatch handle available to this crate.",
    ),
    (
        "schedule_delete",
        "Desktop schedules are owned by the app's Tauri commands, not by a dispatch handle available to this crate.",
    ),
    (
        "schedule_run",
        "Desktop schedules are owned by the app's Tauri commands, not by a dispatch handle available to this crate.",
    ),
];

/// Canonicalise a Docker builtin alias into the native tool call.
///
/// The Run Engine must apply this **before** resolving permissions and risk.
/// `registry.get` only knows native ids, so a gate that sees the alias would
/// fall back to the unknown-tool `Ask` default, skip the native tool's `Deny`
/// floor, and persist a target-less "Always Allow" rule keyed to the alias
/// (which later matches every alias call). Returning `None` means the name is
/// already native or unknown and must be handled as-is.
pub fn canonicalize_call(
    name: &str,
    args: &serde_json::Value,
) -> Option<(&'static str, serde_json::Value)> {
    docker_alias(name, args.clone())
}

/// Rewrite a Docker call into its Desktop equivalent.
///
/// Only the names in [`DOCKER_TOOL_ALIASES`] are accepted. Unrecognised Docker
/// names are *not* guessed: they either already exist under the same name
/// ([`DOCKER_TOOL_NATIVE`]) or are documented in [`DOCKER_TOOL_GAPS`].
fn docker_alias(name: &str, args: serde_json::Value) -> Option<(&'static str, serde_json::Value)> {
    fn rewrite(
        args: serde_json::Value,
        target: &'static str,
        action: &'static str,
        renames: &[(&str, &str)],
    ) -> (&'static str, serde_json::Value) {
        let mut object = match args {
            serde_json::Value::Object(object) => object,
            _ => serde_json::Map::new(),
        };
        for (from, to) in renames {
            if let Some(value) = object.remove(*from) {
                object.entry(*to).or_insert(value);
            }
        }
        object.insert(
            "action".to_string(),
            serde_json::Value::String(action.to_string()),
        );
        (target, serde_json::Value::Object(object))
    }

    // Every `files` action resolves a path, even `list`; Docker omits it for
    // `files_list` and `search_files`. An empty path is the workspace root.
    fn default_path(args: &mut serde_json::Value) {
        if let serde_json::Value::Object(object) = args {
            object
                .entry("path".to_string())
                .or_insert_with(|| serde_json::Value::String(String::new()));
        }
    }

    match name {
        "files_list" => {
            let (target, mut args) = rewrite(args, "files", "list", &[]);
            default_path(&mut args);
            Some((target, args))
        }
        "read_file" => Some(rewrite(args, "files", "read", &[])),
        "write_file" => Some(rewrite(args, "files", "write", &[])),
        "delete_file" => Some(rewrite(args, "files", "delete", &[])),
        "search_files" => {
            // Docker matches a plain substring; `files/search` takes a regex.
            let (target, mut args) = rewrite(args, "files", "search", &[("query", "pattern")]);
            if let Some(pattern) = args
                .get("pattern")
                .and_then(|value| value.as_str())
                .map(str::to_string)
            {
                args["pattern"] = serde_json::Value::String(regex::escape(&pattern));
            }
            default_path(&mut args);
            Some((target, args))
        }
        "edit_file" => Some(rewrite(
            args,
            "edit",
            "replace",
            &[("old", "old_string"), ("new", "new_string")],
        )),
        "knowledge_search" => Some(rewrite(args, "knowledge", "search", &[("top_k", "limit")])),
        "knowledge_delete" => Some(rewrite(args, "knowledge", "delete", &[])),
        "web_clip_save" => Some(rewrite(args, "knowledge", "clip", &[])),
        "memory_recall" | "memory_search" => Some(rewrite(args, "memory", "recall", &[])),
        "memory_remember" => {
            let (target, mut args) = rewrite(args, "memory", "remember", &[]);
            // Docker stores one short fact with no title; Desktop's Memory row
            // requires one. Derive it from the first line of the same content
            // rather than inventing a label the user never wrote.
            let has_title = args
                .get("title")
                .and_then(|value| value.as_str())
                .is_some_and(|title| !title.trim().is_empty());
            if !has_title {
                let title: String = args
                    .get("content")
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .chars()
                    .take(80)
                    .collect();
                if !title.is_empty() {
                    if let serde_json::Value::Object(object) = &mut args {
                        object.insert("title".to_string(), serde_json::Value::String(title));
                    }
                }
            }
            Some((target, args))
        }
        "memory_forget" | "memory_delete" => Some(rewrite(args, "memory", "forget", &[])),
        // The flat Docker tools carry exactly the arguments `browser_action`
        // already reads; only the tool name differs from the Desktop contract.
        "browser_open" | "browser_click" | "browser_type" | "browser_read" | "browser_extract"
        | "browser_wait" | "browser_screenshot" | "browser_hover" | "browser_press"
        | "browser_select" | "browser_check" | "browser_reload" | "browser_back"
        | "browser_forward" | "browser_close" => {
            let action = match name {
                "browser_open" => "navigate",
                "browser_click" => "click",
                "browser_type" => "type",
                "browser_read" => "dom",
                "browser_extract" => "extract",
                "browser_wait" => "wait_for",
                "browser_screenshot" => "screenshot",
                "browser_hover" => "hover",
                "browser_press" => "press",
                "browser_select" => "select",
                "browser_check" => "check",
                "browser_reload" => "reload",
                "browser_back" => "back",
                "browser_forward" => "forward",
                _ => "close",
            };
            Some(rewrite(args, "browser", action, &[]))
        }
        _ => None,
    }
}

/// MCP-backed Tools are dispatched through this hook rather than the static
/// registry, because the live list depends on which servers are connected.
#[async_trait::async_trait]
pub trait McpDispatch: Send + Sync {
    async fn dispatch(
        &self,
        qualified_name: &str,
        arguments: serde_json::Value,
    ) -> anyhow::Result<ToolResult>;
}

#[derive(Clone)]
pub struct ToolRegistry {
    pub egress: EgressPolicy,
    pub tools: HashMap<String, Arc<dyn Tool>>,
    pub browser: Option<Arc<dyn mixd_browser::BrowserHost>>,
    pub mcp: Option<Arc<dyn McpDispatch>>,
    /// Checklist shared with the Run Engine so it can re-render the list each turn.
    pub todos: TodoStore,
    /// Live MCP tool specs, so the engine can advertise what the host exposes.
    mcp_specs: Arc<Vec<crate::ToolSpec>>,
    /// The skill catalogue, so the engine can list it in the system prompt.
    skill_tool: Option<Arc<SkillTool>>,
    /// `allowed-tools` of the skill active in each run. Shared with the skill
    /// tool, so loading a skill sets the allowlist that dispatch enforces.
    skill_activation: Option<Arc<SkillActivation>>,
    /// Held typed as well so the caches can be dropped when the user edits a
    /// profile; a `dyn Tool` cannot be downcast back.
    agent_tool: Option<Arc<AgentTool>>,
    /// Held typed so the app can flip the terminal sandbox after a settings
    /// change without rebuilding the registry.
    terminal_tool: Option<Arc<TerminalTool>>,
    /// Held typed so the Problems panel can query live language-server
    /// diagnostics without going through the agent's tool loop.
    lsp_tool: Option<Arc<LspTool>>,
    /// The advertised spec list, built on first use.
    ///
    /// Materialising it asks every tool to write out its JSON schema, and the
    /// list is re-read on every run, every sub-agent delegation and every
    /// diagnostics call — so the schemas were rebuilt from scratch each time.
    specs_cache: OnceLock<Arc<Vec<crate::ToolSpec>>>,
}

impl ToolRegistry {
    pub fn new(egress: EgressPolicy) -> Self {
        let mut tools: HashMap<String, Arc<dyn Tool>> = HashMap::new();
        let network = Arc::new(NetworkTool::new(egress.clone()));
        tools.insert("network".to_string(), network.clone());
        tools.insert(
            "web_search".to_string(),
            Arc::new(WebSearchTool::new(egress.clone())),
        );
        tools.insert(
            "web_fetch_pdf".to_string(),
            Arc::new(WebFetchPdfTool::new(egress.clone())),
        );
        tools.insert(
            "web_fetch".to_string(),
            Arc::new(WebFetchTool::new(NetworkTool::new(egress.clone()))),
        );
        tools.insert("files".to_string(), Arc::new(FilesTool));
        tools.insert("edit".to_string(), Arc::new(EditTool));
        tools.insert("glob".to_string(), Arc::new(GlobTool));
        tools.insert("grep".to_string(), Arc::new(GrepTool));
        let terminal = Arc::new(TerminalTool::default());
        tools.insert("terminal".to_string(), terminal.clone());
        tools.insert("symbols".to_string(), Arc::new(SymbolsTool));
        let lsp = Arc::new(LspTool::default());
        tools.insert("lsp".to_string(), lsp.clone());
        tools.insert("git".to_string(), Arc::new(GitTool));
        tools.insert("workspace_check".to_string(), Arc::new(WorkspaceCheckTool));
        tools.insert("image_vision".to_string(), Arc::new(ImageVisionTool));
        tools.insert("user_plan".to_string(), Arc::new(UserPlanTool));
        tools.insert("ask_user".to_string(), Arc::new(AskUserTool));
        // One store shared with the registry, not a second one: the engine
        // re-renders `registry.todos` into the head block each turn, and two
        // stores would mean the checklist the model writes is never the one it
        // can see.
        let todos = TodoStore::new();
        tools.insert(
            "todo".to_string(),
            Arc::new(TodoTool {
                store: todos.clone(),
            }),
        );
        Self {
            egress,
            tools,
            browser: None,
            mcp: None,
            todos,
            mcp_specs: Arc::new(Vec::new()),
            skill_tool: None,
            skill_activation: None,
            agent_tool: None,
            terminal_tool: Some(terminal),
            lsp_tool: Some(lsp),
            specs_cache: OnceLock::new(),
        }
    }

    /// Enable or disable the OS sandbox for shells spawned from now on.
    pub fn set_terminal_sandbox(&self, enabled: bool) {
        if let Some(tool) = &self.terminal_tool {
            tool.set_sandbox(enabled);
        }
    }

    /// Kill the live PTY shells owned by a cancelled Run.
    pub async fn cancel_run(&self, run_id: &str) {
        if let Ok(id) = uuid::Uuid::parse_str(run_id) {
            // A cancelled run cannot load another skill; drop its allowlist so
            // no stale grant survives the run.
            self.clear_skill(id);
        }
        if let Some(tool) = &self.terminal_tool {
            tool.cancel_run(run_id).await;
        }
    }

    /// Run a command typed by the user in the terminal pane.
    pub async fn terminal_run_user(
        &self,
        root: &str,
        command: &str,
        max_ms: u64,
    ) -> anyhow::Result<crate::terminal::TerminalCommand> {
        match &self.terminal_tool {
            Some(tool) => tool.run_user_command(root, command, max_ms).await,
            None => anyhow::bail!("terminal tool is not available"),
        }
    }

    /// Start a streamed command in the pane's shell.
    pub async fn terminal_start_user(
        &self,
        root: &str,
        command: &str,
        max_ms: u64,
    ) -> anyhow::Result<crate::terminal::UserShellStart> {
        match &self.terminal_tool {
            Some(tool) => tool.start_user_command(root, command, max_ms).await,
            None => anyhow::bail!("terminal tool is not available"),
        }
    }

    /// Poll a streamed command's output.
    pub async fn terminal_poll_user(
        &self,
        root: &str,
    ) -> anyhow::Result<crate::terminal::UserShellPoll> {
        match &self.terminal_tool {
            Some(tool) => tool.poll_user_command(root).await,
            None => anyhow::bail!("terminal tool is not available"),
        }
    }

    /// Send Ctrl-C to the pane's foreground process.
    pub async fn terminal_interrupt_user(&self, root: &str) -> anyhow::Result<()> {
        match &self.terminal_tool {
            Some(tool) => tool.interrupt_user_command(root).await,
            None => anyhow::bail!("terminal tool is not available"),
        }
    }

    /// Type into the user's live shell (interactive programs).
    pub async fn terminal_send_user(
        &self,
        root: &str,
        input: &str,
        wait_ms: u64,
    ) -> anyhow::Result<crate::ToolResult> {
        match &self.terminal_tool {
            Some(tool) => tool.send_user_input(root, input, wait_ms).await,
            None => anyhow::bail!("terminal tool is not available"),
        }
    }

    /// Live language-server diagnostics for the Problems panel.
    ///
    /// When `paths` is empty the caller supplies the candidate files; this
    /// method filters them to supported languages and returns the flattened
    /// normalized diagnostics.
    pub async fn workspace_diagnostics(
        &self,
        root: &std::path::Path,
        paths: &[std::path::PathBuf],
        wait_ms: u64,
    ) -> Vec<serde_json::Value> {
        match &self.lsp_tool {
            Some(tool) => tool.diagnostics_for_paths(root, paths, wait_ms).await,
            None => Vec::new(),
        }
    }

    /// True when the file extension has a configured language server.
    pub fn lsp_supports_path(path: &std::path::Path) -> bool {
        LspTool::supports_path(path)
    }

    /// True when at least one language server binary is installed.
    pub fn lsp_available(&self) -> bool {
        self.lsp_tool
            .as_ref()
            .is_some_and(|_| LspTool::has_any_server())
    }

    /// Recent agent + user commands, for the terminal pane's first paint.
    pub async fn terminal_history(&self) -> Vec<crate::terminal::TerminalCommand> {
        match &self.terminal_tool {
            Some(tool) => tool.history().await,
            None => Vec::new(),
        }
    }

    /// Also deny network inside the terminal sandbox (macOS only today).
    pub fn set_terminal_sandbox_network(&self, enabled: bool) {
        if let Some(tool) = &self.terminal_tool {
            tool.set_sandbox_network(enabled);
        }
    }

    /// Opt into the strict terminal sandbox profile (macOS: also denies
    /// credential reads and the network). The relaxed write-confinement
    /// profile remains the default.
    pub fn set_terminal_sandbox_strict(&self, enabled: bool) {
        if let Some(tool) = &self.terminal_tool {
            tool.set_sandbox_strict(enabled);
        }
    }

    /// Attach the skill catalogue so the `skill` and `skill_resource` Tools
    /// become available.
    pub fn with_skills(mut self, source: Arc<dyn SkillSource>) -> Self {
        let tool = Arc::new(SkillTool::new(source.clone()));
        // The skill tool sets the allowlist and the registry reads it on every
        // dispatch; both must see the same state even if the registry is cloned.
        self.skill_activation = Some(tool.activation());
        self.tools.insert(tool.id().to_string(), tool.clone());
        self.skill_tool = Some(tool);
        let resources = Arc::new(SkillResourceTool::new(source));
        self.tools.insert(resources.id().to_string(), resources);
        // The advertised spec list was derived from the old tool map.
        self.specs_cache.take();
        self
    }

    /// Attach the agent-profile source and runner so `agent` becomes available.
    pub fn with_agents(
        mut self,
        source: Arc<dyn AgentSource>,
        runner: Arc<dyn AgentRunner>,
    ) -> Self {
        let tool = Arc::new(AgentTool::new(source, runner));
        self.tools.insert("agent".to_string(), tool.clone());
        self.agent_tool = Some(tool);
        self.specs_cache.take();
        self
    }

    /// Attach the Memory / Knowledge tool so the agent can recall and persist.
    pub fn with_memory(mut self, dispatch: Arc<dyn MemoryDispatch>) -> Self {
        self.tools
            .insert("memory".to_string(), Arc::new(MemoryTool::new(dispatch)));
        self.specs_cache.take();
        self
    }

    /// Attach the writable Knowledge store (`add` / `search` / `delete` /
    /// `clip`). Search stays on `memory` as well; this is the write surface.
    pub fn with_knowledge(mut self, dispatch: Arc<dyn KnowledgeDispatch>) -> Self {
        let tool = Arc::new(KnowledgeTool::new(dispatch, self.egress.clone()));
        self.tools.insert(tool.id().to_string(), tool);
        self.specs_cache.take();
        self
    }

    /// The skill catalogue rendered for the system prompt, or an empty string.
    ///
    /// `root` scopes the catalogue to one project folder: project skills are
    /// discovered there, so a catalogue built for another root would list
    /// skills this run cannot see.
    pub async fn skills_prompt(&self, root: Option<&str>) -> String {
        match &self.skill_tool {
            Some(tool) => tool.catalogue_prompt(root).await,
            None => String::new(),
        }
    }

    /// Drop cached skill and agent catalogues so a newly saved one is visible
    /// to the next run without restarting the app.
    pub async fn invalidate_catalogues(&self) {
        if let Some(tool) = &self.skill_tool {
            tool.invalidate().await;
        }
        if let Some(tool) = &self.agent_tool {
            tool.invalidate().await;
        }
    }

    /// Attach the browser host so the `browser` Tool becomes available.
    pub fn with_browser(mut self, host: Arc<dyn mixd_browser::BrowserHost>) -> Self {
        self.browser = Some(host);
        // `build_specs` adds a `browser` spec when a host is present.
        self.specs_cache.take();
        self
    }

    /// Attach the MCP host so `mcp__<connection>__<tool>` becomes available.
    pub fn with_mcp(mut self, mcp: Arc<dyn McpDispatch>) -> Self {
        self.mcp = Some(mcp);
        self
    }

    /// Record the tools the MCP host currently exposes.
    ///
    /// The host connects and disconnects independently of the registry, so the
    /// advertised spec list has to be pushed in explicitly; without this the
    /// `mcp__*` tools are dispatchable but the model is never told they exist.
    pub fn set_mcp_specs(&mut self, specs: Vec<crate::ToolSpec>) {
        self.mcp_specs = Arc::new(specs);
        // The advertised list just changed, so the memoised one is stale.
        self.specs_cache.take();
    }

    pub fn mcp_specs(&self) -> Vec<crate::ToolSpec> {
        self.mcp_specs.as_ref().clone()
    }

    /// Let tools release idle subprocesses. Called by the app's housekeeping
    /// loop; never on the request path.
    pub async fn sweep_idle(&self) {
        for tool in self.tools.values() {
            tool.idle_sweep().await;
        }
    }

    pub fn list(&self) -> Vec<Arc<dyn Tool>> {
        let mut out: Vec<Arc<dyn Tool>> = self.tools.values().cloned().collect();
        out.sort_by(|a, b| a.id().cmp(b.id()));
        out
    }

    /// Tool specs the Run Engine advertises, including Browser and MCP Tools.
    ///
    /// The returned `Arc` is shared: callers read it without rebuilding, and a
    /// run hands the very same list to every one of its provider turns.
    pub fn specs(&self) -> Arc<Vec<crate::ToolSpec>> {
        self.specs_cache
            .get_or_init(|| Arc::new(self.build_specs()))
            .clone()
    }

    /// Mode-filtered specs, mirroring Docker's `allowed_modes` boundary.
    ///
    /// Takes `&str` (not `mixd_core::Mode`) on purpose: `mixd-core` depends on
    /// this crate, so importing its `Mode` here would be a dependency cycle.
    /// The typed boundary lives one layer up
    /// (`RunEngine::tool_specs_for_mode(Mode)`); unknown strings fall back to
    /// the thinking/plan set with a warning rather than silently.
    /// Docker's chat/thinking runs exclude delegation and long-work planning:
    /// `update_plan` is agent-only, and delegation is agent-only. The Desktop
    /// equivalents are `todo` (= checklist) and `agent` (= sub-delegate);
    /// `user_plan` blocks on user confirmation and is noise in a quick chat.
    /// Thinking keeps `todo`/`user_plan` (the built-in procedure references the
    /// checklist) but still cannot delegate. Plan is read-only (enforced in the
    /// engine, not by withholding read tools) but must not delegate either: a
    /// sub-agent would run outside the read-only refusal.
    pub fn specs_for_mode(&self, mode: &str) -> Arc<Vec<crate::ToolSpec>> {
        if mode == "agent" {
            return self.specs();
        }
        if !matches!(mode, "chat" | "thinking" | "plan") {
            tracing::warn!(
                mode,
                "unknown mode for tool specs; using the thinking/plan set"
            );
        }
        let excluded: &[&str] = if mode == "chat" {
            &["agent", "todo", "user_plan"]
        } else {
            // thinking + plan: no delegation; plan keeps its read tools and
            // checklist, the engine refuses mutating calls.
            &["agent"]
        };
        let full = self.specs();
        Arc::new(
            full.iter()
                .filter(|s| !excluded.contains(&s.name.as_str()))
                .cloned()
                .collect(),
        )
    }

    fn build_specs(&self) -> Vec<crate::ToolSpec> {
        let mut out: Vec<crate::ToolSpec> = self
            .list()
            .iter()
            .map(|t| crate::ToolSpec {
                name: t.id().to_string(),
                description: t.description().to_string(),
                parameters: t.parameters(),
            })
            .collect();
        if self.browser.is_some() {
            let spec = mixd_browser::browser_tool_spec();
            let description = spec["description"].as_str().unwrap_or_else(|| {
                tracing::debug!("browser tool spec has no description; advertising empty");
                ""
            });
            out.push(crate::ToolSpec {
                name: "browser".to_string(),
                description: description.to_string(),
                parameters: spec["parameters"].clone(),
            });
        }
        out.extend(self.mcp_specs.iter().cloned());
        out
    }

    pub fn get(&self, id: &str) -> Option<Arc<dyn Tool>> {
        self.tools.get(id).cloned()
    }

    /// Name of the skill whose `allowed-tools` is currently restricting this
    /// run, if any.
    pub fn active_skill(&self, run_id: uuid::Uuid) -> Option<String> {
        self.skill_activation
            .as_ref()
            .and_then(|state| state.active_skill(run_id))
    }

    /// End the active skill's allowlist for `run_id`; subsequent dispatches go
    /// back to the normal permission path.
    pub fn clear_skill(&self, run_id: uuid::Uuid) {
        if let Some(state) = &self.skill_activation {
            state.clear(run_id);
        }
    }

    /// Whether `name` may be dispatched while a skill is active.
    ///
    /// The two skill-lifecycle tools stay available even when a skill declares
    /// no tools: they are how the model reads bundled references and switches
    /// to another skill, not capabilities the procedure acts with. Every other
    /// tool must be on the active skill's declared list. With no active skill,
    /// this is unconditionally true — builtin tools keep their Allow default.
    pub fn skill_allows(&self, run_id: uuid::Uuid, name: &str) -> bool {
        match &self.skill_activation {
            None => true,
            Some(state) => {
                if name == "skill" || name == "skill_resource" {
                    return true;
                }
                state.allows(run_id, name)
            }
        }
    }

    pub async fn dispatch(
        &self,
        ctx: ToolContext,
        name: &str,
        mut args: serde_json::Value,
    ) -> anyhow::Result<ToolResult> {
        // Docker's `memory_forget` also accepts a short query instead of an id.
        // Resolve it through the same memory tool (the dispatch handle is
        // already here) so the alias honours the contract without a new
        // backend surface. Native `memory/forget` still needs an explicit id.
        if matches!(name, "memory_forget" | "memory_delete") {
            let missing_id = args
                .get("id")
                .and_then(|value| value.as_str())
                .is_none_or(|id| id.trim().is_empty());
            if missing_id {
                if let Some(query) = args
                    .get("query")
                    .and_then(|value| value.as_str())
                    .filter(|query| !query.trim().is_empty())
                {
                    if let Some(memory) = self.tools.get("memory") {
                        let recalled = memory
                            .invoke(
                                ctx.clone(),
                                serde_json::json!({
                                    "action": "recall",
                                    "query": query,
                                    "limit": 1,
                                }),
                            )
                            .await?;
                        if let Some(id) = recalled
                            .content
                            .get("memories")
                            .and_then(|value| value.as_array())
                            .and_then(|hits| hits.first())
                            .and_then(|hit| hit.get("id"))
                            .and_then(|value| value.as_str())
                        {
                            if let serde_json::Value::Object(object) = &mut args {
                                object.insert(
                                    "id".to_string(),
                                    serde_json::Value::String(id.to_string()),
                                );
                            }
                        }
                    }
                }
            }
        }
        // Docker callers may use the flat builtin names. Rewrite them before
        // any gate so the alias hits exactly the same skill allowlist,
        // permission rules and risk grading as a native Desktop call. The
        // aliases are deliberately not advertised in `specs()`: Desktop's
        // tool names stay canonical in the model's tool list.
        let (name, args): (&str, serde_json::Value) = match docker_alias(name, args.clone()) {
            Some((target, args)) => (target, args),
            None => (name, args),
        };
        // Skill `allowed-tools` is a dispatch gate, not a prompt hint. It is
        // checked here (rather than the engine's permission resolver) so it
        // applies to every caller of the registry for this run without
        // changing the builtin Allow defaults.
        if !self.skill_allows(ctx.run_id, name) {
            let skill = self.active_skill(ctx.run_id).unwrap_or_default();
            anyhow::bail!("tool `{name}` is not allowed while skill `{skill}` is active");
        }
        tracing::debug!(tool = %name, run = %ctx.run_id, "tool dispatch started");
        let outcome = self.dispatch_inner(ctx, name, args).await;
        match &outcome {
            Ok(result) if result.ok => {}
            Ok(result) => tracing::warn!(
                tool = %name,
                error = result.error.as_deref().unwrap_or(""),
                "tool reported a failure"
            ),
            Err(err) => tracing::warn!(tool = %name, %err, "tool dispatch failed"),
        }
        outcome
    }

    async fn dispatch_inner(
        &self,
        ctx: ToolContext,
        name: &str,
        args: serde_json::Value,
    ) -> anyhow::Result<ToolResult> {
        if name == "browser" {
            let Some(host) = &self.browser else {
                return Err(anyhow::anyhow!("browser backend is not available"));
            };
            let action = browser_action(&args)?;
            // The browser is a second execution channel that used to bypass the
            // egress policy entirely. At minimum, gate direct navigation on the
            // same allowlist + private-IP deny the HTTP tools use. `wait_for`
            // with a URL condition is gated the same way: without it the URL
            // poll would be the hole the navigate gate closed (the backend
            // re-checks with DNS resolution before dialling; this parse-time
            // literal check fails fast on the obvious shapes).
            let allow_local = host.allows_local();
            if let mixd_browser::BrowserAction::Navigate { url } = &action {
                self.egress.resolve_async_with(url, allow_local).await?;
                mixd_browser::reject_private_navigate_url_with(url, allow_local)?;
            }
            if let mixd_browser::BrowserAction::WaitFor {
                condition: mixd_browser::WaitCondition::Url { url },
                ..
            } = &action
            {
                self.egress.resolve_async_with(url, allow_local).await?;
                mixd_browser::reject_private_navigate_url_with(url, allow_local)?;
            }
            // `new_tab` is a second navigation entry point. Without this arm it
            // reached the engine with `file:`/`data:` untouched (and its
            // http(s) URL only checked inside the backend).
            if let mixd_browser::BrowserAction::NewTab { url: Some(url) } = &action {
                if url != "about:blank" {
                    self.egress.resolve_async_with(url, allow_local).await?;
                    mixd_browser::reject_private_navigate_url_with(url, allow_local)?;
                }
            }
            let response = host
                .invoke(mixd_browser::BrowserCall {
                    workspace_id: ctx.workspace_id,
                    action,
                })
                .await?;
            return Ok(ToolResult {
                ok: response.ok,
                content: response.payload,
                error: response.error,
            });
        }
        if name.starts_with("mcp__") {
            let Some(mcp) = &self.mcp else {
                return Err(anyhow::anyhow!("MCP host is not available"));
            };
            let result = mcp.dispatch(name, args).await;
            // An MCP server can write files through its own filesystem tools.
            // We cannot know which, so conservatively drop the walk cache.
            crate::search::invalidate_walk_cache();
            return result;
        }
        let tool = self
            .tools
            .get(name)
            .ok_or_else(|| anyhow::anyhow!("unknown tool: {}", name))?;
        tool.invoke(ctx, args).await
    }

    /// The string a `pattern`-scoped rule should match against.
    ///
    /// Wraps the tool lookup so callers (the Run Engine in particular) can ask
    /// for the right target without knowing whether the tool is a builtin,
    /// `browser`, or an `mcp__<conn>__<tool>` proxy.
    ///
    /// For MCP calls the *primary* target stays the connection id. Rules (and
    /// their remembered digests) written against a server before tool-level
    /// targets existed must keep covering every tool of that server. The fully
    /// qualified name is exposed through [`Self::pattern_targets_for`] instead,
    /// so a rule can also be scoped to one tool without losing that backward
    /// compatibility.
    pub fn pattern_target_for(&self, name: &str, args: &serde_json::Value) -> Option<String> {
        if name == "browser" {
            // The browser tool's call surface is a single `action` plus
            // target fields. Expose the action together with the URL (for
            // `navigate` / `wait_for(url)`) so a rule can match a specific
            // site (`pattern = "navigate*example.com*"`) instead of only the
            // bare action, which could never distinguish one site from another.
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
            let url = args.get("url").and_then(|v| v.as_str()).unwrap_or("");
            if action.is_empty() && url.is_empty() {
                return None;
            }
            if url.is_empty() {
                return Some(action.to_string());
            }
            return Some(format!("{action} {url}"));
        }
        if let Some(rest) = name.strip_prefix("mcp__") {
            // Keep the connection id as the primary target: rules (and
            // remembered digests) written against a whole server still apply
            // to every one of its tools. `pattern_targets_for` adds the
            // qualified name and the string arguments for tool-level rules.
            let connection_id = rest.split("__").next().unwrap_or(rest);
            return Some(connection_id.to_string());
        }
        self.tools
            .get(name)
            .and_then(|tool| tool.pattern_target(args))
    }

    /// Additional targets of a multi-target call (batch edits, and MCP calls).
    ///
    /// An MCP call has no single "path" the way a builtin does, so it exposes
    /// two distinct things a rule may want to match:
    ///
    /// - the fully qualified `mcp__<conn>__<tool>` name, which distinguishes
    ///   one tool of a server from its siblings (the connection id remains the
    ///   primary target from [`Self::pattern_target_for`], so a
    ///   connection-level rule still covers all of them);
    /// - the call's top-level string arguments, so a rule can be narrowed to a
    ///   particular file path, query, URL, and so on — the same shape the
    ///   builtin tools expose through [`crate::Tool::pattern_target`].
    ///
    /// Non-string and empty values are skipped: the pattern engine globs
    /// strings, so a number or object cannot usefully be matched. Duplicate
    /// values are dropped so one argument appearing twice cannot require two
    /// copies of the same rule.
    pub fn pattern_targets_for(&self, name: &str, args: &serde_json::Value) -> Vec<String> {
        if name.starts_with("mcp__") {
            let mut targets = vec![name.to_string()];
            if let Some(object) = args.as_object() {
                for value in object.values() {
                    if let Some(text) = value.as_str().filter(|s| !s.is_empty()) {
                        if !targets.iter().any(|existing| existing == text) {
                            targets.push(text.to_string());
                        }
                    }
                }
            }
            return targets;
        }
        self.tools
            .get(name)
            .map(|tool| tool.pattern_targets(args))
            .unwrap_or_default()
    }
}

/// Translate the flat JSON arguments the model produces into a typed action.
fn browser_action(args: &serde_json::Value) -> anyhow::Result<mixd_browser::BrowserAction> {
    use mixd_browser::BrowserAction as A;
    let action = crate::args::str_arg(args, "action")
        .ok_or_else(|| anyhow::anyhow!("browser action is required"))?;
    let text = |key: &str| crate::args::str_or(args, key, "").to_string();
    let optional_text = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    // Missing/invalid numbers fall back to 0 (origin scroll): logged at debug
    // so a malformed model argument is visible without failing the turn.
    let number = |key: &str| {
        args.get(key).and_then(|v| v.as_i64()).unwrap_or_else(|| {
            if args.get(key).is_some() {
                tracing::debug!(key, "browser numeric arg is not an integer; using 0");
            }
            0
        }) as i32
    };
    let positive = |key: &str, default: u64, max: u64| {
        args.get(key)
            .and_then(|v| v.as_u64())
            .map(|value| value.clamp(1, max))
            .unwrap_or(default)
    };
    let condition = || -> anyhow::Result<mixd_browser::WaitCondition> {
        Ok(match crate::args::str_or(args, "condition", "selector") {
            "url" => mixd_browser::WaitCondition::Url { url: text("url") },
            "text" => mixd_browser::WaitCondition::Text { text: text("text") },
            "load" => mixd_browser::WaitCondition::Load,
            "function" => mixd_browser::WaitCondition::Function {
                script: text("script"),
            },
            _ => mixd_browser::WaitCondition::Selector {
                selector: text("selector"),
            },
        })
    };
    Ok(match action {
        "navigate" => A::Navigate { url: text("url") },
        "click" => A::Click {
            selector: text("selector"),
            reference: optional_text("ref"),
        },
        "click_at" => A::ClickAt {
            x: number("x"),
            y: number("y"),
        },
        "type" => A::Type {
            selector: text("selector"),
            text: text("text"),
            reference: optional_text("ref"),
            clear: crate::args::bool_or(args, "clear", false),
        },
        "type_active" => A::TypeActive { text: text("text") },
        "press" => A::Press { key: text("key") },
        "hover" => A::Hover {
            selector: text("selector"),
            reference: optional_text("ref"),
        },
        "select" => A::Select {
            selector: text("selector"),
            value: text("value"),
            reference: optional_text("ref"),
        },
        "check" => A::Check {
            selector: text("selector"),
            checked: crate::args::bool_or(args, "checked", true),
            reference: optional_text("ref"),
        },
        "scroll" => A::Scroll {
            x: number("x"),
            y: number("y"),
        },
        "dom" => A::Dom {
            selector: optional_text("selector"),
        },
        "extract" => A::Extract {
            selector: text("selector"),
            limit: positive("limit", 20, mixd_browser::MAX_EXTRACT_ITEMS as u64) as usize,
        },
        "snapshot" => A::Snapshot {
            max_nodes: positive("max_nodes", 300, mixd_browser::MAX_SNAPSHOT_NODES as u64) as usize,
        },
        "screenshot" => A::Screenshot {
            full_page: crate::args::bool_or(args, "full_page", false),
        },
        "evaluate" => A::Evaluate {
            script: text("script"),
        },
        "wait_for" => A::WaitFor {
            condition: condition()?,
            timeout_ms: args
                .get("timeout_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(10_000)
                .min(60_000),
        },
        "info" => A::Info,
        "reload" => A::Reload,
        "back" => A::Back,
        "forward" => A::Forward,
        "tabs" => A::Tabs,
        "new_tab" => A::NewTab {
            url: optional_text("url"),
        },
        "switch_tab" => A::SwitchTab {
            tab_id: text("tab_id"),
        },
        "close_tab" => A::CloseTab {
            tab_id: optional_text("tab_id"),
        },
        "close" => A::Close,
        other => return Err(anyhow::anyhow!("unknown browser action: {}", other)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::skill::SkillSummary;

    #[test]
    fn parses_navigate() {
        let action = browser_action(
            &serde_json::json!({ "action": "navigate", "url": "https://example.com" }),
        )
        .expect("parse");
        assert!(
            matches!(action, mixd_browser::BrowserAction::Navigate { url } if url == "https://example.com")
        );
    }

    #[test]
    fn parses_wait_for_with_condition() {
        let action = browser_action(&serde_json::json!({
            "action": "wait_for",
            "condition": "selector",
            "selector": "#done",
            "timeout_ms": 5000,
        }))
        .expect("parse");
        match action {
            mixd_browser::BrowserAction::WaitFor {
                condition,
                timeout_ms,
            } => {
                assert_eq!(timeout_ms, 5000);
                assert!(
                    matches!(condition, mixd_browser::WaitCondition::Selector { selector } if selector == "#done")
                );
            }
            other => panic!("unexpected action: {:?}", other),
        }
    }

    #[test]
    fn rejects_unknown_action() {
        assert!(browser_action(&serde_json::json!({ "action": "teleport" })).is_err());
    }

    #[test]
    fn private_literal_ips_are_rejected_at_parse_time_for_navigate_and_wait_for_url() {
        // Parse-time (sync) literal gate; the backend re-checks with DNS
        // resolution before dialling. `dispatch_inner` enforces both, so the
        // parser staying total here is intentional — this only documents the
        // gate location, the enforcement lives in `dispatch_inner`.
        for args in [
            serde_json::json!({ "action": "navigate", "url": "http://127.0.0.1/" }),
            serde_json::json!({ "action": "navigate", "url": "http://169.254.169.254/" }),
        ] {
            let action = browser_action(&args).expect("navigate parses");
            match action {
                mixd_browser::BrowserAction::Navigate { url } => {
                    assert!(mixd_browser::reject_private_navigate_url(&url).is_err())
                }
                other => panic!("unexpected action: {:?}", other),
            }
        }
        let action = browser_action(&serde_json::json!({
            "action": "wait_for",
            "condition": "url",
            "url": "http://10.0.0.1/",
        }))
        .expect("wait_for parses");
        match action {
            mixd_browser::BrowserAction::WaitFor { condition, .. } => match condition {
                mixd_browser::WaitCondition::Url { url } => {
                    assert!(mixd_browser::reject_private_navigate_url(&url).is_err())
                }
                other => panic!("unexpected condition: {:?}", other),
            },
            other => panic!("unexpected action: {:?}", other),
        }
    }

    #[test]
    fn every_contract_action_is_parseable_from_the_flat_arguments() {
        for action in mixd_browser::desktop_contract_actions() {
            let args = serde_json::json!({ "action": action });
            assert!(
                browser_action(&args).is_ok(),
                "contract action {action} is advertised but the registry cannot parse it"
            );
        }
    }

    struct OneSkill;

    #[async_trait::async_trait]
    impl SkillSource for OneSkill {
        async fn skills(&self, _root: Option<&str>) -> anyhow::Result<Vec<SkillSummary>> {
            Ok(vec![SkillSummary {
                name: "expense-report".into(),
                description: "Build expense reports".into(),
                body_markdown: "1. Collect receipts".into(),
                ..SkillSummary::default()
            }])
        }
    }

    fn ctx() -> ToolContext {
        ToolContext {
            run_id: uuid::Uuid::new_v4(),
            workspace_id: uuid::Uuid::new_v4(),
            root_path: None,
            additional_paths: Vec::new(),
            approval_token: None,
        }
    }

    #[tokio::test]
    async fn skill_is_registered_and_dispatchable() {
        let registry = ToolRegistry::new(EgressPolicy::default()).with_skills(Arc::new(OneSkill));
        assert!(registry.get("skill").is_some(), "skill tool not registered");
        assert!(
            registry.get("skill_resource").is_some(),
            "skill_resource tool not registered"
        );
        assert!(
            registry.specs().iter().any(|s| s.name == "skill"),
            "skill spec not advertised"
        );
        let result = registry
            .dispatch(ctx(), "skill", serde_json::json!({}))
            .await
            .expect("dispatch");
        assert!(result.ok, "skill dispatch failed: {:?}", result.error);
        assert_eq!(result.content["skills"][0]["name"], "expense-report");
    }

    #[test]
    fn chat_specs_exclude_delegation_and_planning_but_keep_search_and_files() {
        let registry = ToolRegistry::new(EgressPolicy::default());
        let specs = registry.specs_for_mode("chat");
        let names: Vec<&str> = specs.iter().map(|s| s.name.as_str()).collect();
        assert!(
            !names.is_empty(),
            "chat must now carry tools (Docker parity)"
        );
        for excluded in ["agent", "todo", "user_plan"] {
            assert!(
                !names.contains(&excluded),
                "{excluded} must stay agent-only"
            );
        }
        for required in [
            "files",
            "edit",
            "glob",
            "grep",
            "lsp",
            "terminal",
            "workspace_check",
            "web_search",
            "web_fetch",
            "web_fetch_pdf",
            "network",
        ] {
            assert!(names.contains(&required), "{required} must be in chat");
        }
    }

    #[test]
    fn thinking_keeps_the_checklist_but_still_cannot_delegate() {
        let registry = ToolRegistry::new(EgressPolicy::default());
        let specs = registry.specs_for_mode("thinking");
        let names: Vec<&str> = specs.iter().map(|s| s.name.as_str()).collect();
        assert!(!names.contains(&"agent"));
        assert!(names.contains(&"todo"));
    }

    #[test]
    fn agent_mode_keeps_everything() {
        let registry = ToolRegistry::new(EgressPolicy::default());
        assert_eq!(
            registry.specs_for_mode("agent").len(),
            registry.specs().len()
        );
    }

    #[test]
    fn docker_builtins_have_exactly_one_desktop_disposition() {
        let mut seen = std::collections::HashSet::new();
        for name in DOCKER_BUILTIN_TOOLS {
            assert!(seen.insert(*name), "duplicate Docker builtin {name}");
            let covered = DOCKER_TOOL_ALIASES.iter().any(|(from, _)| from == name)
                || DOCKER_TOOL_NATIVE.contains(name)
                || DOCKER_TOOL_GAPS.iter().any(|(from, _)| from == name);
            assert!(covered, "Docker tool {name} has no Desktop disposition");
        }
        for (from, to) in DOCKER_TOOL_ALIASES {
            assert!(
                DOCKER_BUILTIN_TOOLS.contains(from),
                "alias source {from} is not a Docker builtin"
            );
            assert!(!to.is_empty(), "alias {from} has an empty target");
            assert!(
                DOCKER_TOOL_GAPS.iter().all(|(name, _)| name != from),
                "{from} is both aliased and listed as a gap"
            );
        }
        for (name, reason) in DOCKER_TOOL_GAPS {
            assert!(
                DOCKER_BUILTIN_TOOLS.contains(name),
                "gap {name} is not a Docker builtin"
            );
            assert!(!reason.trim().is_empty(), "gap {name} needs a reason");
            assert!(
                DOCKER_TOOL_ALIASES.iter().all(|(from, _)| from != name)
                    && !DOCKER_TOOL_NATIVE.contains(name),
                "{name} is both covered and listed as a gap"
            );
        }
        for name in DOCKER_TOOL_NATIVE {
            assert!(
                DOCKER_BUILTIN_TOOLS.contains(name),
                "native name {name} is not a Docker builtin"
            );
        }
    }

    struct StubMemory;

    #[async_trait::async_trait]
    impl crate::MemoryDispatch for StubMemory {
        async fn recall(&self, query: &str, limit: usize) -> anyhow::Result<serde_json::Value> {
            Ok(serde_json::json!({
                "action": "recall",
                "query": query,
                "limit": limit,
                "memories": [{ "id": "m-1" }],
            }))
        }
        async fn remember(
            &self,
            title: &str,
            content: &str,
            scope: &str,
        ) -> anyhow::Result<serde_json::Value> {
            Ok(serde_json::json!({ "title": title, "content": content, "scope": scope }))
        }
        async fn forget(&self, id: &str) -> anyhow::Result<serde_json::Value> {
            Ok(serde_json::json!({ "id": id }))
        }
        async fn search_knowledge(
            &self,
            query: &str,
            limit: usize,
        ) -> anyhow::Result<serde_json::Value> {
            Ok(serde_json::json!({ "query": query, "limit": limit }))
        }
    }

    struct StubKnowledge;

    #[async_trait::async_trait]
    impl crate::KnowledgeDispatch for StubKnowledge {
        async fn ingest(&self, _filename: &str, _text: &str) -> anyhow::Result<serde_json::Value> {
            Ok(serde_json::json!({ "saved": true }))
        }
        async fn delete(&self, _doc_id: &str) -> anyhow::Result<serde_json::Value> {
            Ok(serde_json::json!({ "deleted": true }))
        }
        async fn search(&self, _query: &str, _limit: usize) -> anyhow::Result<serde_json::Value> {
            Ok(serde_json::json!({ "hits": [] }))
        }
    }

    #[test]
    fn docker_alias_targets_are_registered_desktop_tools() {
        let registry = ToolRegistry::new(EgressPolicy::default())
            .with_skills(Arc::new(OneSkill))
            .with_memory(Arc::new(StubMemory))
            .with_knowledge(Arc::new(StubKnowledge));
        for (from, to) in DOCKER_TOOL_ALIASES {
            // `browser` is a dynamic tool: its host is attached with
            // `with_browser`, so it is not a key of the static `tools` map.
            assert!(
                *to == "browser" || registry.get(to).is_some(),
                "alias {from} targets unregistered tool {to}"
            );
        }
    }

    #[test]
    fn canonicalize_call_resolves_aliases_before_the_permission_gate() {
        // The Run Engine resolves permissions against the canonical name, so
        // this must map the alias and rewrite its arguments.
        let (name, args) = canonicalize_call(
            "write_file",
            &serde_json::json!({ "path": "a.txt", "content": "hello" }),
        )
        .expect("write alias");
        assert_eq!(name, "files");
        assert_eq!(args["action"], serde_json::json!("write"));
        assert_eq!(args["path"], serde_json::json!("a.txt"));

        // Native and unknown names are left to the caller.
        assert!(canonicalize_call("files", &serde_json::json!({})).is_none());
        assert!(canonicalize_call("not_a_tool", &serde_json::json!({})).is_none());
    }

    #[test]
    fn docker_aliases_rewrite_arguments_without_silent_loss() {
        let (tool, args) = docker_alias(
            "edit_file",
            serde_json::json!({ "path": "a.txt", "old": "x", "new": "y" }),
        )
        .expect("edit alias");
        assert_eq!(tool, "edit");
        assert_eq!(args["action"], serde_json::json!("replace"));
        assert_eq!(args["old_string"], serde_json::json!("x"));
        assert_eq!(args["new_string"], serde_json::json!("y"));

        let (tool, args) = docker_alias("search_files", serde_json::json!({ "query": "a.b" }))
            .expect("search alias");
        assert_eq!(tool, "files");
        // Docker's plain substring becomes an escaped regex, not a wildcard.
        assert_eq!(
            args["pattern"].as_str(),
            Some(regex::escape("a.b").as_str())
        );
        assert_eq!(args["path"], serde_json::json!(""));

        assert!(docker_alias("create_artifact", serde_json::json!({})).is_none());

        let (tool, args) = docker_alias(
            "browser_open",
            serde_json::json!({ "url": "https://example.com" }),
        )
        .expect("browser alias");
        assert_eq!(tool, "browser");
        assert_eq!(args["action"], serde_json::json!("navigate"));
        assert_eq!(args["url"], serde_json::json!("https://example.com"));

        let (tool, args) = docker_alias(
            "memory_remember",
            serde_json::json!({ "content": "日本語で答える\n詳細" }),
        )
        .expect("remember alias");
        assert_eq!(tool, "memory");
        assert_eq!(args["title"], serde_json::json!("日本語で答える"));
    }

    #[tokio::test]
    async fn docker_alias_dispatch_reaches_the_native_tool() {
        let registry = ToolRegistry::new(EgressPolicy::default()).with_memory(Arc::new(StubMemory));
        let result = registry
            .dispatch(
                ctx(),
                "memory_recall",
                serde_json::json!({ "query": "pref", "limit": 3 }),
            )
            .await
            .expect("dispatch");
        assert!(result.ok, "alias dispatch failed: {:?}", result.error);
        assert_eq!(result.content["action"], serde_json::json!("recall"));
        assert_eq!(result.content["query"], serde_json::json!("pref"));
        assert_eq!(result.content["limit"], serde_json::json!(3));
    }

    #[tokio::test]
    async fn docker_memory_forget_resolves_a_query_to_an_id() {
        let registry = ToolRegistry::new(EgressPolicy::default()).with_memory(Arc::new(StubMemory));
        let result = registry
            .dispatch(
                ctx(),
                "memory_forget",
                serde_json::json!({ "query": "日本語で答える" }),
            )
            .await
            .expect("dispatch");
        assert!(result.ok, "alias dispatch failed: {:?}", result.error);
        assert_eq!(result.content["id"], serde_json::json!("m-1"));
    }
}
