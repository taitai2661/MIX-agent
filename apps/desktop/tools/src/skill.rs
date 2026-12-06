//! Skill retrieval.
//!
//! The catalogue of `SKILL.md` procedures is injected into the system prompt as
//! names and descriptions only; the body is fetched here, on demand. That split
//! is the whole point: a library of twenty skills should cost a few hundred
//! tokens, not twenty documents.
//!
//! Bundled files (`scripts/`, `references/`, `assets/`) are listed with the
//! skill and read one at a time through [`SkillResourceTool`]. They are always
//! returned as data: this crate never executes a bundled script.
//!
//! The tools delegate storage lookup to the host because the tools crate has no
//! database handle of its own beyond the approval tables.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, RwLock as StdRwLock};

use async_trait::async_trait;
use tokio::sync::RwLock;

use super::{Tool, ToolContext, ToolResult};

/// A skill as the tools crate sees it: the fields the prompt needs, nothing more.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct SkillSummary {
    pub name: String,
    pub description: String,
    pub body_markdown: String,
    #[serde(default)]
    pub license: String,
    #[serde(default)]
    pub compatibility: String,
    #[serde(default)]
    pub metadata: BTreeMap<String, String>,
    #[serde(default)]
    pub allowed_tools: Vec<String>,
    /// Relative paths of bundled files. Contents stay on disk/database until
    /// [`SkillSource::resource`] asks for one.
    #[serde(default)]
    pub resources: Vec<String>,
}

/// One bundled file, returned by [`SkillSource::resource`].
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SkillResourceData {
    pub path: String,
    /// Text content, or base64 when `binary` is true.
    pub content: String,
    #[serde(default)]
    pub binary: bool,
    #[serde(default)]
    pub size: usize,
}

/// Supplies the catalogue. Implemented by the app shell, which owns the database,
/// and by the project/user folder discovery sources.
///
/// `root` is the run's project folder. Sources that are not project-scoped (the
/// database and the user-level folder) ignore it; a project-scoped source
/// returns nothing when it is `None`.
#[async_trait]
pub trait SkillSource: Send + Sync {
    async fn skills(&self, root: Option<&str>) -> anyhow::Result<Vec<SkillSummary>>;

    /// Read one bundled file by relative path.
    ///
    /// Defaults to `None` so a source that only lists skills still works; the
    /// composite source walks its children until one returns a file.
    async fn resource(
        &self,
        _root: Option<&str>,
        _skill: &str,
        _path: &str,
    ) -> anyhow::Result<Option<SkillResourceData>> {
        Ok(None)
    }
}

/// Several sources behind one: project skills, user-level skills, then stored
/// skills.
///
/// Concatenated in order, first name wins. A name clash is worth a log line —
/// the two were authored independently, so the ambiguity is a real
/// configuration mistake, and the resolution must not depend on directory
/// iteration order.
pub struct CompositeSkillSource {
    sources: Vec<Arc<dyn SkillSource>>,
}

impl CompositeSkillSource {
    pub fn new(sources: Vec<Arc<dyn SkillSource>>) -> Self {
        Self { sources }
    }
}

#[async_trait]
impl SkillSource for CompositeSkillSource {
    async fn skills(&self, root: Option<&str>) -> anyhow::Result<Vec<SkillSummary>> {
        let mut out: Vec<SkillSummary> = Vec::new();
        for source in &self.sources {
            // A broken source must not take the whole catalogue with it.
            match source.skills(root).await {
                Ok(batch) => {
                    for skill in batch {
                        if out.iter().any(|s| s.name == skill.name) {
                            tracing::warn!(
                                name = %skill.name,
                                "skill name supplied by more than one source; keeping the first"
                            );
                            continue;
                        }
                        out.push(skill);
                    }
                }
                Err(err) => tracing::warn!(%err, "skill source failed; continuing without it"),
            }
        }
        Ok(out)
    }

    async fn resource(
        &self,
        root: Option<&str>,
        skill: &str,
        path: &str,
    ) -> anyhow::Result<Option<SkillResourceData>> {
        for source in &self.sources {
            match source.resource(root, skill, path).await {
                Ok(Some(found)) => return Ok(Some(found)),
                Ok(None) => {}
                Err(err) => {
                    tracing::warn!(%err, skill, path, "skill resource source failed; continuing")
                }
            }
        }
        Ok(None)
    }
}

/// The `allowed-tools` frontmatter of the skill currently loaded in a run.
///
/// A skill body is Markdown handed to the model; the run lifecycle has no
/// "skill started / skill finished" event to hang a scope on. The grant is
/// therefore keyed by run id and shared (`Arc`) between the skill tool, which
/// sets it when a named skill is loaded, and the registry, which enforces it on
/// every dispatch. The tool resets it when the model lists skills again or asks
/// for an unknown one (both mean the previous skill is no longer being
/// followed), on error paths, and `clear` lets a caller end it explicitly.
///
/// An empty allowlist means "the skill declared no restriction", so it removes
/// any grant rather than denying every tool.
#[derive(Debug, Clone, Default)]
pub struct SkillActivation {
    grants: Arc<StdRwLock<HashMap<uuid::Uuid, SkillGrant>>>,
}

#[derive(Debug, Clone)]
struct SkillGrant {
    skill: String,
    /// Empty would mean "no restriction" and is never stored.
    tools: HashSet<String>,
}

impl SkillActivation {
    /// Replace the active skill for `run_id`. An empty `allowed_tools` clears
    /// the restriction, matching the documented meaning of the frontmatter.
    pub fn activate(&self, run_id: uuid::Uuid, skill: String, allowed_tools: Vec<String>) {
        let tools: HashSet<String> = allowed_tools
            .into_iter()
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty())
            .collect();
        let mut grants = self.grants.write().unwrap_or_else(|e| e.into_inner());
        if tools.is_empty() {
            grants.remove(&run_id);
        } else {
            grants.insert(run_id, SkillGrant { skill, tools });
        }
    }

    /// End the active skill for `run_id`. Safe to call repeatedly.
    pub fn clear(&self, run_id: uuid::Uuid) {
        self.grants
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&run_id);
    }

    /// Name of the active skill, if any.
    pub fn active_skill(&self, run_id: uuid::Uuid) -> Option<String> {
        self.grants
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(&run_id)
            .map(|grant| grant.skill.clone())
    }

    /// Whether `tool` may be dispatched while the skill is active. With no
    /// grant this is always true — normal dispatch is completely unaffected.
    pub fn allows(&self, run_id: uuid::Uuid, tool: &str) -> bool {
        match self
            .grants
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(&run_id)
        {
            None => true,
            Some(grant) => grant.tools.contains(tool),
        }
    }
}

pub struct SkillTool {
    source: Arc<dyn SkillSource>,
    /// One entry per project root: a run for another folder must not reuse a
    /// catalogue that does not contain that folder's skills.
    cache: Arc<RwLock<HashMap<Option<String>, Vec<SkillSummary>>>>,
    /// Shared with the registry so a loaded skill's `allowed-tools` is enforced
    /// at the tool-call boundary.
    activation: Arc<SkillActivation>,
}

impl SkillTool {
    pub fn new(source: Arc<dyn SkillSource>) -> Self {
        Self {
            source,
            cache: Arc::new(RwLock::new(HashMap::new())),
            activation: Arc::new(SkillActivation::default()),
        }
    }

    /// The activation state shared with the registry (see
    /// [`crate::registry::ToolRegistry::with_skills`]).
    pub fn activation(&self) -> Arc<SkillActivation> {
        self.activation.clone()
    }

    /// The catalogue for this project folder, cached for the process.
    ///
    /// Skills change only when the user edits them, and a run may call this
    /// many times; re-reading every row per call would be pure overhead.
    pub async fn catalogue(&self, root: Option<&str>) -> anyhow::Result<Vec<SkillSummary>> {
        let key = root.map(str::to_string);
        if let Some(hit) = self.cache.read().await.get(&key) {
            return Ok(hit.clone());
        }
        let loaded = self.source.skills(root).await?;
        self.cache.write().await.insert(key, loaded.clone());
        Ok(loaded)
    }

    /// Drop every cached catalogue, so a newly saved skill is visible to the
    /// next run.
    pub async fn invalidate(&self) {
        self.cache.write().await.clear();
    }

    /// The catalogue rendered for the system prompt, as `core::skills` does it.
    ///
    /// Duplicated rather than shared because `mixd-tools` cannot depend on
    /// `mixd-core` (core depends on tools). The two are kept in step by the
    /// tests in `core::skills`, which assert the same shape.
    pub async fn catalogue_prompt(&self, root: Option<&str>) -> String {
        let Ok(skills) = self.catalogue(root).await else {
            return String::new();
        };
        if skills.is_empty() {
            return String::new();
        }
        let mut out = String::from(
            "<skills>\nThe following skills are available. Each has a procedure you have \
             not been shown yet. To use one, call the `skill` tool with its name to read \
             the full instructions before acting.\n",
        );
        for skill in &skills {
            out.push_str(&format!("- {}: {}", skill.name, skill.description));
            if !skill.allowed_tools.is_empty() {
                out.push_str(&format!(
                    " [allowed-tools: {}]",
                    skill.allowed_tools.join(", ")
                ));
            }
            out.push('\n');
        }
        out.push_str("</skills>");
        out
    }
}

#[async_trait]
impl Tool for SkillTool {
    fn id(&self) -> &str {
        "skill"
    }
    fn name(&self) -> &str {
        "Skill"
    }
    fn description(&self) -> &str {
        "Read a skill's full procedure. Call with no name to list what is available. \
         Read a skill before acting on it — the catalogue in your instructions only \
         names them. Bundled files listed by the result are read with `skill_resource`."
    }
    fn parameters(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "name": {
                    "type": "string",
                    "description": "Skill name. Omit to list every available skill."
                }
            },
            "required": []
        })
    }

    async fn invoke(
        &self,
        ctx: ToolContext,
        args: serde_json::Value,
    ) -> anyhow::Result<ToolResult> {
        // An error here must not leave a previous skill's allowlist in force.
        let catalogue = match self.catalogue(ctx.root_path.as_deref()).await {
            Ok(catalogue) => catalogue,
            Err(err) => {
                self.activation.clear(ctx.run_id);
                return Err(err);
            }
        };
        let name = args.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if catalogue.is_empty() {
            self.activation.clear(ctx.run_id);
            return Ok(ToolResult {
                ok: false,
                content: serde_json::json!({ "skills": [] }),
                error: Some("no skills are installed".to_string()),
            });
        }
        let name = name.trim();
        if name.is_empty() {
            // Re-listing the catalogue means the model is choosing again, so
            // the previous skill is no longer active.
            self.activation.clear(ctx.run_id);
            return Ok(ToolResult {
                ok: true,
                content: serde_json::json!({
                    "skills": catalogue
                        .iter()
                        .map(|s| serde_json::json!({
                            "name": s.name,
                            "description": s.description,
                            "allowed_tools": s.allowed_tools,
                            "resources": s.resources,
                        }))
                        .collect::<Vec<_>>(),
                }),
                error: None,
            });
        }
        match catalogue.iter().find(|s| s.name.eq_ignore_ascii_case(name)) {
            Some(skill) => {
                // The frontmatter is a promise about what the procedure needs;
                // enforce it from here on. `activate` with an empty list is a
                // no-op clear, so skills without `allowed-tools` stay normal.
                self.activation.activate(
                    ctx.run_id,
                    skill.name.clone(),
                    skill.allowed_tools.clone(),
                );
                Ok(ToolResult {
                    ok: true,
                    content: serde_json::to_value(skill).unwrap_or_else(|_| serde_json::json!({})),
                    error: None,
                })
            }
            None => {
                self.activation.clear(ctx.run_id);
                Ok(ToolResult {
                    ok: false,
                    content: serde_json::json!({
                        "available": catalogue
                            .iter()
                            .map(|s| s.name.clone())
                            .collect::<Vec<_>>()
                    }),
                    error: Some(format!("no skill named {name:?}")),
                })
            }
        }
    }
}

/// Lists or reads a bundled file of a skill.
///
/// Kept separate from [`SkillTool`] so the common path (`skill` → body) does
/// not pay for a second large response, and so the permission table can treat
/// resource reads like the read-only operation they are.
pub struct SkillResourceTool {
    source: Arc<dyn SkillSource>,
}

impl SkillResourceTool {
    pub fn new(source: Arc<dyn SkillSource>) -> Self {
        Self { source }
    }
}

#[async_trait]
impl Tool for SkillResourceTool {
    fn id(&self) -> &str {
        "skill_resource"
    }
    fn name(&self) -> &str {
        "Skill resource"
    }
    fn description(&self) -> &str {
        "List or read a bundled file from a skill as read-only data. Omit `path` to \
         list the files. Bundled scripts are never executed."
    }
    fn parameters(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "skill": {
                    "type": "string",
                    "description": "Skill name."
                },
                "path": {
                    "type": "string",
                    "description": "Relative path of a bundled file. Omit to list files."
                }
            },
            "required": ["skill"]
        })
    }

    async fn invoke(
        &self,
        ctx: ToolContext,
        args: serde_json::Value,
    ) -> anyhow::Result<ToolResult> {
        let skill = args
            .get("skill")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if skill.is_empty() {
            return Ok(ToolResult {
                ok: false,
                content: serde_json::json!({}),
                error: Some("`skill` is required".to_string()),
            });
        }
        let path = args
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let root = ctx.root_path.as_deref();

        if path.is_empty() {
            let catalogue = self.source.skills(root).await?;
            let Some(summary) = catalogue
                .iter()
                .find(|s| s.name.eq_ignore_ascii_case(skill))
            else {
                return Ok(ToolResult {
                    ok: false,
                    content: serde_json::json!({
                        "available": catalogue.iter().map(|s| s.name.clone()).collect::<Vec<_>>()
                    }),
                    error: Some(format!("no skill named {skill:?}")),
                });
            };
            return Ok(ToolResult {
                ok: true,
                content: serde_json::json!({
                    "skill": summary.name,
                    "files": summary.resources,
                }),
                error: None,
            });
        }

        // The common path reads one file without materialising every skill's
        // resource list first; the catalogue is only needed to explain a miss.
        if let Some(found) = self.source.resource(root, skill, path).await? {
            return Ok(ToolResult {
                ok: true,
                content: serde_json::to_value(found).unwrap_or_else(|_| serde_json::json!({})),
                error: None,
            });
        }
        let catalogue = self.source.skills(root).await?;
        let Some(summary) = catalogue
            .iter()
            .find(|s| s.name.eq_ignore_ascii_case(skill))
        else {
            return Ok(ToolResult {
                ok: false,
                content: serde_json::json!({
                    "available": catalogue.iter().map(|s| s.name.clone()).collect::<Vec<_>>()
                }),
                error: Some(format!("no skill named {skill:?}")),
            });
        };
        Ok(ToolResult {
            ok: false,
            content: serde_json::json!({
                "skill": summary.name,
                "files": summary.resources,
            }),
            error: Some(format!(
                "no bundled file {path:?} in skill {:?}",
                summary.name
            )),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct StaticSource(Vec<SkillSummary>);

    #[async_trait]
    impl SkillSource for StaticSource {
        async fn skills(&self, _root: Option<&str>) -> anyhow::Result<Vec<SkillSummary>> {
            Ok(self.0.clone())
        }

        async fn resource(
            &self,
            _root: Option<&str>,
            skill: &str,
            path: &str,
        ) -> anyhow::Result<Option<SkillResourceData>> {
            if skill != "expense-report" {
                return Ok(None);
            }
            match path {
                "references/POLICY.md" => Ok(Some(SkillResourceData {
                    path: path.to_string(),
                    content: "policy body".into(),
                    binary: false,
                    size: 11,
                })),
                _ => Ok(None),
            }
        }
    }

    struct CountingSource {
        skills: Vec<SkillSummary>,
        calls: Arc<std::sync::atomic::AtomicUsize>,
    }

    #[async_trait]
    impl SkillSource for CountingSource {
        async fn skills(&self, _root: Option<&str>) -> anyhow::Result<Vec<SkillSummary>> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(self.skills.clone())
        }
    }

    fn sample() -> Vec<SkillSummary> {
        vec![
            SkillSummary {
                name: "expense-report".into(),
                description: "Build expense reports from receipts".into(),
                body_markdown: "1. Collect receipts\n2. Categorise".into(),
                allowed_tools: vec!["files".into(), "terminal".into()],
                resources: vec!["references/POLICY.md".into()],
                ..SkillSummary::default()
            },
            SkillSummary {
                name: "release-notes".into(),
                description: "Draft release notes from a git log".into(),
                body_markdown: "Run git log".into(),
                ..SkillSummary::default()
            },
        ]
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
    async fn lists_the_catalogue_when_no_name_is_given() {
        let tool = SkillTool::new(Arc::new(StaticSource(sample())));
        let result = tool
            .invoke(ctx(), serde_json::json!({}))
            .await
            .expect("invoke");
        assert!(result.ok);
        let skills = result.content["skills"].as_array().expect("array");
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[0]["name"], "expense-report");
        // The listing must stay cheap: no bodies.
        assert!(!result.content.to_string().contains("Categorise"));
        assert_eq!(skills[0]["resources"][0], "references/POLICY.md");
    }

    #[tokio::test]
    async fn returns_the_body_for_a_named_skill() {
        let tool = SkillTool::new(Arc::new(StaticSource(sample())));
        let result = tool
            .invoke(ctx(), serde_json::json!({ "name": "expense-report" }))
            .await
            .expect("invoke");
        assert!(result.ok);
        assert!(result.content["body_markdown"]
            .as_str()
            .unwrap_or_default()
            .contains("Categorise"));
    }

    #[tokio::test]
    async fn the_name_match_is_case_insensitive() {
        let tool = SkillTool::new(Arc::new(StaticSource(sample())));
        let result = tool
            .invoke(ctx(), serde_json::json!({ "name": "  Expense-Report " }))
            .await
            .expect("invoke");
        assert!(result.ok, "{:?}", result.error);
    }

    #[tokio::test]
    async fn an_unknown_name_lists_what_is_available() {
        let tool = SkillTool::new(Arc::new(StaticSource(sample())));
        let result = tool
            .invoke(ctx(), serde_json::json!({ "name": "nope" }))
            .await
            .expect("invoke");
        assert!(!result.ok);
        assert_eq!(result.content["available"][0], "expense-report");
    }

    #[tokio::test]
    async fn an_empty_catalogue_reports_clearly() {
        let tool = SkillTool::new(Arc::new(StaticSource(Vec::new())));
        let result = tool
            .invoke(ctx(), serde_json::json!({}))
            .await
            .expect("invoke");
        assert!(!result.ok);
        assert_eq!(tool.catalogue_prompt(None).await, "");
    }

    #[tokio::test]
    async fn the_catalogue_is_cached_until_invalidated() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let tool = SkillTool::new(Arc::new(CountingSource {
            skills: sample(),
            calls: calls.clone(),
        }));
        for _ in 0..5 {
            tool.catalogue(None).await.expect("catalogue");
        }
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        tool.invalidate().await;
        tool.catalogue(None).await.expect("catalogue");
        assert_eq!(
            calls.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "invalidate must force a reload so a new skill is visible"
        );
    }

    struct FailingSource;

    #[async_trait]
    impl SkillSource for FailingSource {
        async fn skills(&self, _root: Option<&str>) -> anyhow::Result<Vec<SkillSummary>> {
            anyhow::bail!("storage is down")
        }
    }

    #[tokio::test]
    async fn a_composite_keeps_the_first_of_two_skills_with_the_same_name() {
        let composite = CompositeSkillSource::new(vec![
            Arc::new(StaticSource(sample())),
            Arc::new(StaticSource(vec![SkillSummary {
                name: "expense-report".into(),
                description: "the other one".into(),
                body_markdown: "other".into(),
                ..SkillSummary::default()
            }])),
        ]);
        let skills = composite.skills(None).await.expect("skills");
        assert_eq!(skills.len(), 2, "the clash must collapse to one entry");
        assert_eq!(skills[0].description, "Build expense reports from receipts");
    }

    #[tokio::test]
    async fn a_composite_survives_a_broken_source() {
        let composite = CompositeSkillSource::new(vec![
            Arc::new(FailingSource),
            Arc::new(StaticSource(sample())),
        ]);
        let skills = composite.skills(None).await.expect("skills");
        assert_eq!(
            skills.len(),
            2,
            "one bad source must not empty the catalogue"
        );
    }

    #[tokio::test]
    async fn the_catalogue_is_cached_per_project_root() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let tool = SkillTool::new(Arc::new(CountingSource {
            skills: sample(),
            calls: calls.clone(),
        }));
        tool.catalogue(Some("/a")).await.expect("catalogue a");
        tool.catalogue(Some("/a")).await.expect("catalogue a again");
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        tool.catalogue(Some("/b")).await.expect("catalogue b");
        assert_eq!(
            calls.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "another root has its own entry"
        );
        tool.invalidate().await;
        tool.catalogue(Some("/a"))
            .await
            .expect("catalogue a after invalidate");
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 3);
    }

    #[test]
    fn the_prompt_shows_names_and_tools_but_not_bodies() -> anyhow::Result<()> {
        let tool = SkillTool::new(Arc::new(StaticSource(sample())));
        // Test-only runtime: `catalogue_prompt` is async but this test asserts
        // sync prompt shape. Never copy this into production code — production
        // callers already run on the Tauri async runtime, and a nested
        // `Runtime::block_on` there would panic.
        let runtime = tokio::runtime::Runtime::new()?;
        debug_assert!(
            tokio::runtime::Handle::try_current().is_err(),
            "must not nest a runtime inside an async context"
        );
        let prompt = runtime.block_on(tool.catalogue_prompt(None));
        assert!(prompt.contains("expense-report"));
        assert!(prompt.contains("allowed-tools: files, terminal"));
        assert!(!prompt.contains("Categorise"));
        Ok(())
    }

    /// Sync guard for the `core::skills::catalogue_prompt` duplication.
    ///
    /// `mixd-tools` cannot depend on `mixd-core` (core depends on tools), so
    /// the renderer is duplicated — see the comment on
    /// [`SkillTool::catalogue_prompt`]. The core-side tests pin the same
    /// shape there; this test pins it here from the other direction, so a
    /// wording change in either copy fails loudly instead of drifting.
    #[test]
    fn the_catalogue_shape_matches_the_core_renderer() -> anyhow::Result<()> {
        let tool = SkillTool::new(Arc::new(StaticSource(vec![SkillSummary {
            name: "expense-report".into(),
            description: "Build expense reports from receipts".into(),
            body_markdown: "A very long procedure that should not be inlined.".into(),
            allowed_tools: vec!["files".into()],
            ..SkillSummary::default()
        }])));
        let runtime = tokio::runtime::Runtime::new()?;
        let prompt = runtime.block_on(tool.catalogue_prompt(None));
        assert!(
            prompt.starts_with("<skills>\n"),
            "must open with <skills>: {prompt}"
        );
        assert!(
            prompt.ends_with("</skills>"),
            "must close with </skills>: {prompt}"
        );
        assert!(
            prompt.contains(
                "- expense-report: Build expense reports from receipts [allowed-tools: files]"
            ),
            "name/description/allowed-tools line drifted: {prompt}"
        );
        assert!(
            !prompt.contains("very long procedure"),
            "the body must not be inlined: {prompt}"
        );
        // The empty catalogue renders nothing (core asserts the same).
        let empty = SkillTool::new(Arc::new(StaticSource(Vec::new())));
        assert_eq!(runtime.block_on(empty.catalogue_prompt(None)), "");
        Ok(())
    }

    #[tokio::test]
    async fn skill_resource_lists_files() {
        let tool = SkillResourceTool::new(Arc::new(StaticSource(sample())));
        let result = tool
            .invoke(ctx(), serde_json::json!({ "skill": "expense-report" }))
            .await
            .expect("invoke");
        assert!(result.ok);
        assert_eq!(result.content["files"][0], "references/POLICY.md");
    }

    #[tokio::test]
    async fn skill_resource_reads_one_file() {
        let tool = SkillResourceTool::new(Arc::new(StaticSource(sample())));
        let result = tool
            .invoke(
                ctx(),
                serde_json::json!({
                    "skill": "expense-report",
                    "path": "references/POLICY.md"
                }),
            )
            .await
            .expect("invoke");
        assert!(result.ok, "{:?}", result.error);
        assert_eq!(result.content["content"], "policy body");
    }

    #[tokio::test]
    async fn skill_resource_reports_an_unknown_path() {
        let tool = SkillResourceTool::new(Arc::new(StaticSource(sample())));
        let result = tool
            .invoke(
                ctx(),
                serde_json::json!({ "skill": "expense-report", "path": "../secret" }),
            )
            .await
            .expect("invoke");
        assert!(!result.ok);
        assert_eq!(result.content["files"][0], "references/POLICY.md");
    }

    #[tokio::test]
    async fn skill_resource_reports_an_unknown_skill() {
        let tool = SkillResourceTool::new(Arc::new(StaticSource(sample())));
        let result = tool
            .invoke(ctx(), serde_json::json!({ "skill": "nope" }))
            .await
            .expect("invoke");
        assert!(!result.ok);
        assert_eq!(result.content["available"][0], "expense-report");
    }
}
