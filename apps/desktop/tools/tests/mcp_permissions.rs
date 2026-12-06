//! MCP permission targets. A call to `mcp__<connection>__<tool>` now exposes
//! both the server (legacy, primary target) and the fully qualified tool name
//! plus its string arguments (additional targets), so a rule can be scoped to
//! one tool without losing server-wide rules written before that existed.

use mixd_storage::policy::{decide_from_file_any, parse_policy_toml, PolicyDecision};
use mixd_tools::egress::EgressPolicy;
use mixd_tools::execute::{PermissionContext, ToolExecutor};
use mixd_tools::permission::{
    pattern_digest, pattern_digest_for_targets, PermissionDecision, RuleScope,
};
use mixd_tools::registry::ToolRegistry;
use std::sync::Arc;

fn registry() -> ToolRegistry {
    ToolRegistry::new(EgressPolicy::default())
}

/// Every target of a call, in the order the permission resolver sees them.
fn targets(registry: &ToolRegistry, name: &str, args: &serde_json::Value) -> Vec<String> {
    registry
        .pattern_target_for(name, args)
        .into_iter()
        .chain(registry.pattern_targets_for(name, args))
        .collect()
}

fn refs(targets: &[String]) -> Vec<&str> {
    targets.iter().map(String::as_str).collect()
}

#[test]
fn a_rule_for_one_mcp_tool_allows_that_tool_but_not_its_sibling() {
    let registry = registry();
    let args = serde_json::json!({ "path": "notes.txt" });
    let read = targets(&registry, "mcp__srv__read", &args);
    let write = targets(&registry, "mcp__srv__write", &args);

    // The qualified name is a target of its own tool only — this is what makes
    // a tool-scoped rule possible.
    assert!(read.iter().any(|t| t == "mcp__srv__read"));
    assert!(!read.iter().any(|t| t == "mcp__srv__write"));
    assert!(write.iter().any(|t| t == "mcp__srv__write"));
    assert!(!write.iter().any(|t| t == "mcp__srv__read"));

    // One deny rule names only the write tool. With an explicit allow default,
    // the read tool is allowed and its sibling is not.
    let policy = parse_policy_toml(
        "version = 1\n\
         [defaults]\n\
         decision = \"allow\"\n\
         [[rules]]\n\
         tool = \"*\"\n\
         pattern = \"mcp__srv__write\"\n\
         decision = \"deny\"\n",
    )
    .expect("policy parses");
    assert!(
        decide_from_file_any(&policy, "mcp__srv__read", &refs(&read)).is_none(),
        "the read tool must not match a rule for its sibling"
    );
    assert_eq!(
        decide_from_file_any(&policy, "mcp__srv__write", &refs(&write))
            .map(|rule| rule.decision.clone()),
        Some(PolicyDecision::Deny)
    );
    // The engine falls back to the file's explicit default when no rule hits.
    assert_eq!(policy.default_decision, PolicyDecision::Allow);
}

#[tokio::test]
async fn a_stored_allow_rule_for_one_tool_does_not_allow_its_sibling() {
    let dir = std::env::temp_dir().join(format!("mixd-mcp-rule-{}", uuid::Uuid::new_v4()));
    let storage = Arc::new(mixd_storage::Storage::open(&dir).await.expect("open"));
    let executor = ToolExecutor::new(storage, Arc::new(mixd_storage::SecretStore::new()));
    executor
        .remember_rule(
            "mcp__srv__read",
            PermissionDecision::Allow,
            RuleScope::Global,
            None,
            None,
        )
        .await
        .expect("remember rule");

    let registry = registry();
    let args = serde_json::json!({});
    let read_primary = registry.pattern_target_for("mcp__srv__read", &args);
    let read_extra = registry.pattern_targets_for("mcp__srv__read", &args);
    let read_ctx = PermissionContext {
        workspace_id: None,
        pattern_target: read_primary.as_deref(),
        pattern_targets: read_extra,
    };
    let write_primary = registry.pattern_target_for("mcp__srv__write", &args);
    let write_extra = registry.pattern_targets_for("mcp__srv__write", &args);
    let write_ctx = PermissionContext {
        workspace_id: None,
        pattern_target: write_primary.as_deref(),
        pattern_targets: write_extra,
    };
    // Rules are keyed on the fully qualified tool id, so a grant for one tool
    // is never loaded for its sibling — the sibling keeps the safe default.
    assert_eq!(
        executor
            .resolve_permission("mcp__srv__read", &read_ctx, PermissionDecision::Ask)
            .await,
        PermissionDecision::Allow
    );
    assert_eq!(
        executor
            .resolve_permission("mcp__srv__write", &write_ctx, PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_connection_level_rule_still_covers_both_tools() {
    let registry = registry();
    // A rule written against just the server id keeps matching every tool of
    // that server, because the connection id is still the primary target.
    let policy = parse_policy_toml(
        "version = 1\n\
         [[rules]]\n\
         tool = \"*\"\n\
         pattern = \"srv\"\n\
         decision = \"deny\"\n",
    )
    .expect("policy parses");
    for name in ["mcp__srv__read", "mcp__srv__write"] {
        let args = serde_json::json!({});
        let all = targets(&registry, name, &args);
        assert_eq!(all.first().map(String::as_str), Some("srv"));
        assert_eq!(
            decide_from_file_any(&policy, name, &refs(&all)).map(|rule| rule.decision.clone()),
            Some(PolicyDecision::Deny),
            "connection rule must cover {name}"
        );
    }
}

#[test]
fn mcp_string_arguments_become_extra_targets() {
    let registry = registry();
    let args = serde_json::json!({
        "path": "reports/q3.md",
        "count": 3,
        "nested": { "path": "secret.md" },
        "empty": "",
    });
    assert_eq!(
        registry
            .pattern_target_for("mcp__srv__read", &args)
            .as_deref(),
        Some("srv")
    );
    // Non-string and empty values cannot be globbed, and duplicates are
    // dropped so one value cannot need two copies of a rule.
    assert_eq!(
        registry.pattern_targets_for("mcp__srv__read", &args),
        vec!["mcp__srv__read".to_string(), "reports/q3.md".to_string()]
    );
    // A rule can now be narrowed to one argument as well.
    let policy = parse_policy_toml(
        "version = 1\n\
         [[rules]]\n\
         tool = \"*\"\n\
         pattern = \"reports/*\"\n\
         decision = \"deny\"\n",
    )
    .expect("policy parses");
    let all = targets(&registry, "mcp__srv__read", &args);
    assert_eq!(
        decide_from_file_any(&policy, "mcp__srv__read", &refs(&all))
            .map(|rule| rule.decision.clone()),
        Some(PolicyDecision::Deny)
    );
}

#[test]
fn mcp_targets_keep_the_existing_digest_and_precedence_rules() {
    let registry = registry();
    let args = serde_json::json!({ "path": "a.md" });
    let primary = registry
        .pattern_target_for("mcp__srv__read", &args)
        .expect("primary target");
    let extra = registry.pattern_targets_for("mcp__srv__read", &args);
    let all = std::iter::once(primary.as_str())
        .chain(extra.iter().map(String::as_str))
        .collect::<Vec<_>>();
    assert_eq!(primary, "srv");
    // Same helper, same join separator: a remembered multi-target call digests
    // to the whole list, while a single-target call digests to one string.
    assert_eq!(
        pattern_digest_for_targets(&all),
        Some(pattern_digest(&all.join("\u{1f}")))
    );
    assert_eq!(
        pattern_digest_for_targets(&["srv"]),
        Some(pattern_digest("srv"))
    );
}
