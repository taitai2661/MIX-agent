//! User-facing Plan Tool: renders a structured proposal in the transcript.
//!
//! The Tool is sensitive, so the call goes through the ordinary approval
//! prompt: the Run pauses until the user approves or denies the plan. Approving
//! it is what lifts Plan mode inside the engine for the rest of the Run (see
//! `RunEngine`), so "present a plan" and "start implementing it" are one
//! continuous flow instead of two conversations.

use async_trait::async_trait;
use chrono::{Duration, Utc};

use super::{Tool, ToolContext, ToolResult};

#[derive(Default)]
pub struct UserPlanTool;

#[async_trait]
impl Tool for UserPlanTool {
    fn id(&self) -> &str {
        "user_plan"
    }
    fn name(&self) -> &str {
        "User plan"
    }
    /// This tool *is* the approval gate — auto-approving it would hand
    /// implementation permission to the model without the user ever seeing the
    /// proposal. Approving the prompt lifts Plan mode for the rest of the Run.
    fn decision_for(&self, _args: &serde_json::Value) -> crate::permission::PermissionDecision {
        crate::permission::PermissionDecision::Ask
    }
    fn description(&self) -> &str {
        "Present a structured plan to the user for review. The Run pauses until the \
         user approves or denies it; approval lifts Plan mode for this Run."
    }
    fn parameters(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "title": { "type": "string" },
                "steps": { "type": "array", "items": { "type": "string" } },
                "done": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Measurable completion criteria, checked before the agent reports the work finished"
                },
                "risk": { "type": "string", "enum": ["low", "medium", "high"], "default": "low" }
            },
            "required": ["title"]
        })
    }
    async fn invoke(
        &self,
        _ctx: ToolContext,
        args: serde_json::Value,
    ) -> anyhow::Result<ToolResult> {
        let title = crate::args::str_or(&args, "title", "Plan").to_string();
        let steps = crate::args::str_vec(&args, "steps");
        let done = crate::args::str_vec(&args, "done");
        let risk = crate::args::str_or(&args, "risk", "low").to_string();
        let approval_id = uuid::Uuid::new_v4().to_string();
        let now = Utc::now();
        Ok(ToolResult::ok(serde_json::json!({
            "kind": "user_plan",
            "approval_id": approval_id,
            "title": title,
            "steps": steps,
            "done": done,
            "risk": risk,
            "expires_at": (now + Duration::hours(1)).to_rfc3339(),
        })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Tool, ToolContext};

    fn context() -> ToolContext {
        ToolContext {
            run_id: uuid::Uuid::new_v4(),
            workspace_id: uuid::Uuid::new_v4(),
            root_path: None,
            additional_paths: Vec::new(),
            approval_token: None,
        }
    }

    #[tokio::test]
    async fn a_plan_carries_its_definition_of_done() {
        let tool = UserPlanTool;
        let params = tool.parameters();
        assert!(params["properties"]["done"].is_object());

        let result = tool
            .invoke(
                context(),
                serde_json::json!({
                    "title": "refactor auth",
                    "steps": ["read auth.rs", "split helpers"],
                    "done": ["cargo test --workspace passes", "no TODO left"],
                }),
            )
            .await
            .expect("invoke");
        let payload = result.content;
        assert_eq!(payload["title"], "refactor auth");
        assert_eq!(payload["done"][1], "no TODO left");
    }
}
