//! Tool Registry and executor.
//!
//! Each built-in Tool implements the [`Tool`] trait. The [`registry`] holds the
//! canonical tool list for each mode (Chat / Thinking / Agent) and the
//! [`execute`] module serialises side-effecting operations.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

pub mod agent;
pub mod approval;
pub mod args;
pub mod ask_user;
pub mod edit;
pub mod egress;
pub mod execute;
pub mod files;
pub mod git;
pub mod image_vision;
pub mod knowledge;
pub mod lsp;
pub mod memory;
pub mod network;
pub mod pdf;
pub mod permission;
pub mod redact;
pub mod registry;
pub mod risk;
pub mod search;
pub mod skill;
pub mod symbols;
pub mod terminal;
pub mod todo;
pub mod user_plan;
pub mod web;
pub mod workspace_check;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolContext {
    pub run_id: uuid::Uuid,
    pub workspace_id: uuid::Uuid,
    /// Absolute folder the run is scoped to. `None` → process CWD.
    #[serde(default)]
    pub root_path: Option<String>,
    /// Extra folders the agent may read from but not write to. Parity with
    /// Codex's `--add-dir` flag for monorepos.
    #[serde(default)]
    pub additional_paths: Vec<String>,
    pub approval_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolResult {
    pub ok: bool,
    pub content: serde_json::Value,
    pub error: Option<String>,
}

impl ToolResult {
    pub fn ok(content: serde_json::Value) -> Self {
        Self {
            ok: true,
            content,
            error: None,
        }
    }

    pub fn fail(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            content: serde_json::json!({}),
            error: Some(message.into()),
        }
    }
}

/// Tool spec handed to a Provider when the model is offered the tool list.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

#[async_trait]
pub trait Tool: Send + Sync {
    fn id(&self) -> &str;
    fn name(&self) -> &str;
    fn description(&self) -> &str;
    fn parameters(&self) -> serde_json::Value;
    /// The decision to use for this specific call when no stored rule or
    /// explicit policy rule matches.
    ///
    /// This is the *single* permission knob. Ships as `Allow`: ordinary work —
    /// reads, edits, network lookups, non-destructive shell commands — must not
    /// need a click on every turn. Override it for tools or actions that are
    /// approval gates in their own right (`user_plan`, memory writes, file
    /// deletion, starting a language server, web search) or that must never run
    /// (credential paths return `Deny`).
    ///
    /// Three guarantees are enforced outside this method:
    /// - a `Deny` returned here is a hard floor — `ToolExecutor::resolve_permission`
    ///   short-circuits on it, and the run engine applies it again as defence
    ///   in depth;
    /// - dangerous shell commands are graded by `risk::assess_tool_call` and
    ///   upgraded from `Allow` to `Ask` after resolution;
    /// - tools dispatched by name but absent from the registry (MCP, browser)
    ///   are treated as `Ask` by the run engine rather than optimistically
    ///   allowed.
    fn decision_for(&self, _args: &serde_json::Value) -> permission::PermissionDecision {
        permission::PermissionDecision::Allow
    }

    /// The string a `pattern`-scoped permission rule should be matched against.
    ///
    /// Most tools look at a path or URL in their arguments. Tools that have no
    /// obvious target (e.g. `todo`) return `None`, which means a pattern rule
    /// cannot match them and the rule falls through to the next bucket.
    fn pattern_target(&self, _args: &serde_json::Value) -> Option<String> {
        None
    }

    /// Additional targets for a call that touches more than one path — e.g. a
    /// batch of edits. A pattern-scoped rule matches when it matches *any* of
    /// these or [`Self::pattern_target`], so a stored `deny` cannot be bypassed
    /// by putting the disallowed file later in a batch.
    fn pattern_targets(&self, _args: &serde_json::Value) -> Vec<String> {
        Vec::new()
    }

    async fn invoke(&self, ctx: ToolContext, args: serde_json::Value)
        -> anyhow::Result<ToolResult>;

    /// Release resources that have been idle for a while.
    ///
    /// Called by a low-frequency housekeeping loop, not on the tool path.
    /// Tools that hold a subprocess (the language server) override it; the
    /// default is a no-op.
    async fn idle_sweep(&self) {}
}

pub use egress::EgressPolicy;
pub use execute::PermissionContext;
pub use knowledge::KnowledgeDispatch;
pub use memory::MemoryDispatch;
pub use permission::{is_valid_pattern, PermissionDecision, PermissionRule, RuleScope};
pub use registry::{McpDispatch, ToolRegistry};
