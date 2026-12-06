//! `allowed-tools` is enforced at dispatch: loading a skill restricts the
//! tools the run may call until the skill is reset. Builtin tools keep their
//! Allow default when no skill is active.

use mixd_tools::egress::EgressPolicy;
use mixd_tools::registry::ToolRegistry;
use mixd_tools::skill::{SkillSource, SkillSummary};
use mixd_tools::ToolContext;
use std::sync::Arc;
use uuid::Uuid;

struct Catalogue(Vec<SkillSummary>);

#[async_trait::async_trait]
impl SkillSource for Catalogue {
    async fn skills(&self, _root: Option<&str>) -> anyhow::Result<Vec<SkillSummary>> {
        Ok(self.0.clone())
    }
}

fn skills(allowed_tools: Vec<String>) -> Arc<dyn SkillSource> {
    Arc::new(Catalogue(vec![
        SkillSummary {
            name: "expense-report".into(),
            description: "Build expense reports".into(),
            body_markdown: "1. Collect receipts".into(),
            allowed_tools,
            ..SkillSummary::default()
        },
        SkillSummary {
            name: "unrestricted".into(),
            description: "No declared tools".into(),
            body_markdown: "Do anything".into(),
            ..SkillSummary::default()
        },
    ]))
}

fn ctx(run_id: Uuid) -> ToolContext {
    ToolContext {
        run_id,
        workspace_id: Uuid::new_v4(),
        root_path: None,
        additional_paths: Vec::new(),
        approval_token: None,
    }
}

#[tokio::test]
async fn a_disallowed_tool_is_rejected_while_a_skill_is_active() {
    let registry =
        ToolRegistry::new(EgressPolicy::default()).with_skills(skills(vec!["files".to_string()]));
    let run = Uuid::new_v4();
    assert!(registry.skill_allows(run, "terminal"));

    let loaded = registry
        .dispatch(
            ctx(run),
            "skill",
            serde_json::json!({ "name": "expense-report" }),
        )
        .await
        .expect("load skill");
    assert!(loaded.ok, "{:?}", loaded.error);
    assert_eq!(
        registry.active_skill(run).as_deref(),
        Some("expense-report")
    );

    // The declared tool still dispatches.
    assert!(registry.skill_allows(run, "files"));
    let allowed = registry
        .dispatch(
            ctx(run),
            "files",
            serde_json::json!({ "action": "list", "path": "." }),
        )
        .await
        .expect("files dispatch");
    assert!(allowed.ok, "{:?}", allowed.error);

    // Anything else is refused by the registry before it reaches the tool.
    assert!(!registry.skill_allows(run, "terminal"));
    let err = registry
        .dispatch(ctx(run), "terminal", serde_json::json!({}))
        .await
        .expect_err("terminal must be rejected");
    assert!(
        err.to_string().contains("not allowed while skill"),
        "unexpected error: {err}"
    );
    assert!(err.to_string().contains("expense-report"));

    // The grant is per-run: another run keeps normal dispatch.
    assert!(registry.skill_allows(Uuid::new_v4(), "terminal"));
}

#[tokio::test]
async fn normal_dispatch_is_restored_after_the_skill_finishes() {
    let registry =
        ToolRegistry::new(EgressPolicy::default()).with_skills(skills(vec!["files".to_string()]));
    let run = Uuid::new_v4();
    registry
        .dispatch(
            ctx(run),
            "skill",
            serde_json::json!({ "name": "expense-report" }),
        )
        .await
        .expect("load skill");

    // Use an unknown tool so the test exercises the dispatch path without
    // actually running a shell command.
    let err = registry
        .dispatch(ctx(run), "not_a_tool", serde_json::json!({}))
        .await
        .expect_err("skill gate");
    assert!(err.to_string().contains("not allowed while skill"));

    // Explicit clear (the engine does this on a failed skill call) ...
    registry.clear_skill(run);
    assert_eq!(registry.active_skill(run), None);
    let err = registry
        .dispatch(ctx(run), "not_a_tool", serde_json::json!({}))
        .await
        .expect_err("unknown tool");
    assert!(
        err.to_string().contains("unknown tool"),
        "unexpected error: {err}"
    );

    // ... and re-listing the catalogue also ends the previous skill.
    registry
        .dispatch(
            ctx(run),
            "skill",
            serde_json::json!({ "name": "expense-report" }),
        )
        .await
        .expect("load skill again");
    registry
        .dispatch(ctx(run), "skill", serde_json::json!({}))
        .await
        .expect("list skills");
    assert!(registry.skill_allows(run, "terminal"));
    let err = registry
        .dispatch(ctx(run), "not_a_tool", serde_json::json!({}))
        .await
        .expect_err("unknown tool after reset");
    assert!(err.to_string().contains("unknown tool"));
}

#[tokio::test]
async fn an_unknown_skill_or_an_empty_catalogue_never_leaves_a_stale_grant() {
    let registry =
        ToolRegistry::new(EgressPolicy::default()).with_skills(skills(vec!["files".to_string()]));
    let run = Uuid::new_v4();

    // Load a skill, then ask for one that does not exist — the failed lookup
    // clears the previous grant rather than leaving the old restriction on.
    registry
        .dispatch(
            ctx(run),
            "skill",
            serde_json::json!({ "name": "expense-report" }),
        )
        .await
        .expect("load skill");
    let missing = registry
        .dispatch(ctx(run), "skill", serde_json::json!({ "name": "nope" }))
        .await
        .expect("unknown skill");
    assert!(!missing.ok);
    assert!(registry.skill_allows(run, "terminal"));
}

#[tokio::test]
async fn a_skill_without_allowed_tools_does_not_restrict_dispatch() {
    let registry = ToolRegistry::new(EgressPolicy::default()).with_skills(skills(Vec::new()));
    let run = Uuid::new_v4();
    let loaded = registry
        .dispatch(
            ctx(run),
            "skill",
            serde_json::json!({ "name": "unrestricted" }),
        )
        .await
        .expect("load skill");
    assert!(loaded.ok, "{:?}", loaded.error);
    assert_eq!(registry.active_skill(run), None);
    assert!(registry.skill_allows(run, "terminal"));
}

#[tokio::test]
async fn cancelled_run_drops_its_skill_allowlist() {
    let registry =
        ToolRegistry::new(EgressPolicy::default()).with_skills(skills(vec!["files".to_string()]));
    let run = Uuid::new_v4();
    registry
        .dispatch(
            ctx(run),
            "skill",
            serde_json::json!({ "name": "expense-report" }),
        )
        .await
        .expect("load skill");
    registry.cancel_run(&run.to_string()).await;
    assert!(registry.skill_allows(run, "terminal"));
}
