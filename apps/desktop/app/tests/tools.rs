//! The tool list's `default_permission` / `mixed` labels come from probing
//! real argument shapes. These tests pin the classification for a few tools
//! whose defaults differ by action, plus uniform tools that must stay clean.

use std::sync::Arc;

use mix_agent_desktop::commands::tools::sensitivity;
use mixd_tools::egress::EgressPolicy;
use mixd_tools::memory::MemoryDispatch;
use mixd_tools::ToolRegistry;

/// `sensitivity` only calls `decision_for`, so the dispatch can be inert.
struct NoopMemory;

#[async_trait::async_trait]
impl MemoryDispatch for NoopMemory {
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

fn label(registry: &ToolRegistry, id: &str) -> (String, bool) {
    let tool = registry.tools.get(id).expect("tool is registered");
    sensitivity(tool.as_ref())
}

#[test]
fn sensitivity_reflects_the_real_action_vocabularies() {
    let registry = ToolRegistry::new(EgressPolicy::default()).with_memory(Arc::new(NoopMemory));

    // Reads are free but deletes are gated; recall is free but remembering a
    // durable fact needs approval.
    assert_eq!(label(&registry, "files"), ("allow".into(), true));
    assert_eq!(label(&registry, "memory"), ("allow".into(), true));

    // Uniform tools: a single label is honest, so `mixed` must stay false.
    assert_eq!(label(&registry, "web_search"), ("ask".into(), false));
    assert_eq!(label(&registry, "lsp"), ("ask".into(), false));
    assert_eq!(label(&registry, "edit"), ("allow".into(), false));
    assert_eq!(label(&registry, "web_fetch"), ("allow".into(), false));
    assert_eq!(label(&registry, "terminal"), ("allow".into(), false));
}
