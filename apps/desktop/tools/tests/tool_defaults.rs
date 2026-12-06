//! Shipped tool defaults: ordinary work runs without a prompt, while the
//! plan hand-off, web search, language-server startup and durable-memory
//! writes stay explicit gates. Credential targets are never runnable.

use mixd_tools::egress::EgressPolicy;
use mixd_tools::permission::PermissionDecision;
use mixd_tools::registry::ToolRegistry;
use mixd_tools::Tool as _;

struct NoopMemory;

#[async_trait::async_trait]
impl mixd_tools::memory::MemoryDispatch for NoopMemory {
    async fn recall(&self, _query: &str, _limit: usize) -> anyhow::Result<serde_json::Value> {
        Ok(serde_json::json!([]))
    }
    async fn remember(
        &self,
        _title: &str,
        _content: &str,
        _scope: &str,
    ) -> anyhow::Result<serde_json::Value> {
        Ok(serde_json::json!({}))
    }
    async fn forget(&self, _id: &str) -> anyhow::Result<serde_json::Value> {
        Ok(serde_json::json!({}))
    }
    async fn search_knowledge(
        &self,
        _query: &str,
        _limit: usize,
    ) -> anyhow::Result<serde_json::Value> {
        Ok(serde_json::json!([]))
    }
}

#[test]
fn ordinary_builtin_tools_default_to_allow() {
    let registry = ToolRegistry::new(EgressPolicy::default());
    let args = serde_json::json!({});
    for id in [
        "terminal",
        "files",
        "edit",
        "network",
        "web_fetch",
        "web_fetch_pdf",
        "glob",
        "grep",
        "git",
        "symbols",
        "workspace_check",
        "image_vision",
        "todo",
        "ask_user",
    ] {
        let tool = registry
            .get(id)
            .unwrap_or_else(|| panic!("{id} registered"));
        assert_eq!(tool.decision_for(&args), PermissionDecision::Allow, "{id}");
    }
}

#[test]
fn gates_that_touch_the_outside_world_still_ask() {
    let registry = ToolRegistry::new(EgressPolicy::default());
    let args = serde_json::json!({});
    for id in ["user_plan", "web_search", "lsp"] {
        let tool = registry
            .get(id)
            .unwrap_or_else(|| panic!("{id} registered"));
        assert_eq!(tool.decision_for(&args), PermissionDecision::Ask, "{id}");
    }
}

#[test]
fn durable_memory_writes_still_ask_but_reads_are_free() {
    let tool = mixd_tools::memory::MemoryTool::new(std::sync::Arc::new(NoopMemory));
    for action in ["recall", "search_knowledge"] {
        assert_eq!(
            tool.decision_for(&serde_json::json!({ "action": action })),
            PermissionDecision::Allow,
            "{action}"
        );
    }
    for action in ["remember", "forget"] {
        assert_eq!(
            tool.decision_for(&serde_json::json!({ "action": action })),
            PermissionDecision::Ask,
            "{action}"
        );
    }
}

#[test]
fn destructive_file_actions_ask() {
    let registry = ToolRegistry::new(EgressPolicy::default());
    let files = registry.get("files").expect("files registered");
    assert_eq!(
        files.decision_for(&serde_json::json!({ "action": "read", "path": "src/app.rs" })),
        PermissionDecision::Allow
    );
    for action in ["write", "delete"] {
        assert_eq!(
            files.decision_for(&serde_json::json!({ "action": action, "path": "src/app.rs" })),
            PermissionDecision::Ask,
            "{action}"
        );
    }
}

#[test]
fn credential_targets_are_denied_for_every_action() {
    let registry = ToolRegistry::new(EgressPolicy::default());
    let files = registry.get("files").expect("files registered");
    for action in ["read", "write", "delete", "list", "search"] {
        assert_eq!(
            files.decision_for(&serde_json::json!({ "action": action, "path": ".env" })),
            PermissionDecision::Deny,
            "{action}"
        );
    }
    let edit = registry.get("edit").expect("edit registered");
    assert_eq!(
        edit.decision_for(&serde_json::json!({
            "edits": [{ "path": "safe.rs", "old_string": "a", "new_string": "b" },
                      { "path": "config/.env.local", "old_string": "a", "new_string": "b" }]
        })),
        PermissionDecision::Deny
    );
}

#[test]
fn batch_edits_ignore_a_stale_top_level_path_and_expose_all_targets() {
    let registry = ToolRegistry::new(EgressPolicy::default());
    let edit = registry.get("edit").expect("edit registered");
    let args = serde_json::json!({
        // `invoke` ignores this field when `edits` is present, so the
        // permission check must ignore it too.
        "path": ".env",
        "edits": [{ "path": "safe.rs", "old_string": "a", "new_string": "b" },
                  { "path": "other.rs", "old_string": "a", "new_string": "b" }]
    });
    assert_eq!(edit.decision_for(&args), PermissionDecision::Allow);
    assert_eq!(edit.pattern_target(&args).as_deref(), Some("safe.rs"));
    assert_eq!(
        registry.pattern_targets_for("edit", &args),
        vec!["other.rs".to_string()]
    );
}
