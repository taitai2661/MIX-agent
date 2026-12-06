//! Regression tests for agent-loop reliability: bounded retries, stream
//! deadlines and the cache-aware budget/cost accounting.
//!
//! These use a scripted provider rather than an HTTP server, so a "timeout"
//! here is a stream that never emits its completion signal. The transport-level
//! deadline helper itself is covered by its own unit test in `mixd-providers`.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use mixd_core::mode::Mode;
use mixd_core::runs::engine::{RunEngine, RunRequest};
use mixd_core::runs::state::RunStatus;
use mixd_providers::{
    BillingMode, Provider, ProviderCapabilities, ProviderRequest, StreamBox, StreamEvent, Usage,
};
use mixd_storage::SecretStore;
use mixd_tools::{EgressPolicy, ToolRegistry};
use uuid::Uuid;

struct ScriptedProvider {
    turns: std::sync::Mutex<Vec<Vec<StreamEvent>>>,
    calls: AtomicUsize,
}

impl ScriptedProvider {
    fn new(turns: Vec<Vec<StreamEvent>>) -> Self {
        Self {
            turns: std::sync::Mutex::new(turns),
            calls: AtomicUsize::new(0),
        }
    }

    fn request_count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

/// Fails at the transport boundary (before a stream exists) for the first
/// `failures` calls, then answers normally. This exercises the engine-level
/// pinned retry, which is separate from the in-stream retry.
struct OpenFailingProvider {
    calls: AtomicUsize,
    failures: usize,
}

#[async_trait]
impl Provider for OpenFailingProvider {
    fn id(&self) -> &String {
        static ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        ID.get_or_init(|| "p1".to_string())
    }
    fn label(&self) -> &str {
        "OpenFailing"
    }
    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            vision: false,
            tool_calling: true,
            reasoning: false,
            streaming: true,
        }
    }
    async fn stream(&self, _req: ProviderRequest) -> anyhow::Result<StreamBox> {
        let index = self.calls.fetch_add(1, Ordering::SeqCst);
        if index < self.failures {
            return Err(anyhow::anyhow!(
                "provider HTTP 503 after 1 attempt(s): overloaded"
            ));
        }
        Ok(Box::pin(futures_util::stream::iter(vec![
            StreamEvent::TextDelta("recovered".to_string()),
            StreamEvent::Finished {
                finish_reason: "stop".to_string(),
                usage: Some(Usage::default()),
            },
        ])))
    }
}

#[async_trait]
impl Provider for ScriptedProvider {
    fn id(&self) -> &String {
        // One shared id is enough: every test in this file has a single provider.
        static ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        ID.get_or_init(|| "p1".to_string())
    }
    fn label(&self) -> &str {
        "Scripted"
    }
    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            vision: false,
            tool_calling: true,
            reasoning: false,
            streaming: true,
        }
    }
    fn billing(&self) -> BillingMode {
        BillingMode::Metered
    }
    async fn stream(&self, _req: ProviderRequest) -> anyhow::Result<StreamBox> {
        let index = self.calls.fetch_add(1, Ordering::SeqCst);
        let script = self.turns.lock().unwrap();
        let turn = script
            .get(index)
            .or_else(|| script.last())
            .cloned()
            .unwrap_or_default();
        Ok(Box::pin(futures_util::stream::iter(turn)))
    }
}

struct Harness {
    engine: Arc<RunEngine>,
    provider: Arc<ScriptedProvider>,
    conversation_id: Uuid,
    data_dir: std::path::PathBuf,
}

impl Harness {
    async fn new(turns: Vec<Vec<StreamEvent>>) -> Self {
        let unique = format!("mixd-reliability-test-{}", Uuid::new_v4());
        let base = std::env::temp_dir().join(unique);
        let data_dir = base.join("data");
        let workspace = base.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let storage = Arc::new(
            mixd_storage::Storage::open(&data_dir)
                .await
                .expect("open storage"),
        );
        let engine = Arc::new(RunEngine::with_storage_and_tools(
            storage.clone(),
            Arc::new(SecretStore::new()),
            ToolRegistry::new(EgressPolicy::default()),
        ));
        let provider = Arc::new(ScriptedProvider::new(turns));
        engine
            .providers
            .register("p1".to_string(), provider.clone())
            .await;
        let conversation_id = Uuid::new_v4();
        sqlx::query("INSERT INTO conversations (id, owner_id, data) VALUES (?, ?, ?)")
            .bind(conversation_id.to_string())
            .bind(mixd_storage::records::SINGLE_USER_ID)
            .bind("{}")
            .execute(storage.pool())
            .await
            .expect("insert conversation");
        Self {
            engine,
            provider,
            conversation_id,
            data_dir,
        }
    }

    async fn request(&self) -> RunRequest {
        RunRequest {
            run_id: Uuid::new_v4(),
            conversation_id: self.conversation_id,
            workspace_id: Uuid::new_v4(),
            root_path: None,
            additional_paths: Vec::new(),
            mode: Mode::Thinking,
            model_id: "gpt-4o-mini".to_string(),
            provider_id: "p1".to_string(),
            system: None,
            verify_command: None,
            format_command: None,
            context_window: 0,
            temperature: None,
            reasoning: None,
            max_tokens: None,
            keep_alive: None,
            temporary: false,
            tools: Arc::new(self.engine.tool_specs().await),
            history: Vec::new(),
            user_message: "do the thing".to_string(),
            resume_from: None,
            auto_fallbacks: Vec::new(),
            step_models: Vec::new(),
            monthly_pressure: 0.0,
        }
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

fn text_turn(text: &str) -> Vec<StreamEvent> {
    vec![
        StreamEvent::TextDelta(text.to_string()),
        StreamEvent::Finished {
            finish_reason: "stop".to_string(),
            usage: Some(Usage::default()),
        },
    ]
}

/// Collect the broadcast events for a run without letting the channel fill.
fn drain_events(
    engine: &Arc<RunEngine>,
) -> Arc<std::sync::Mutex<Vec<(String, serde_json::Value)>>> {
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut rx = engine.subscribe();
    let sink = Arc::clone(&events);
    tokio::spawn(async move {
        while let Ok(event) = rx.recv().await {
            sink.lock().unwrap().push((event.kind, event.data));
        }
    });
    events
}

#[tokio::test]
async fn a_pinned_model_retries_a_transient_failure_before_content() {
    let harness = Harness::new(vec![
        vec![StreamEvent::Error("503 Service Unavailable".to_string())],
        text_turn("recovered"),
    ])
    .await;
    let events = drain_events(&harness.engine);
    let outcome = harness
        .engine
        .execute(harness.request().await)
        .await
        .expect("run");
    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(outcome.text, "recovered");
    assert_eq!(outcome.steps, 1, "a failed attempt is not a step");
    assert_eq!(harness.provider.request_count(), 2);
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|(kind, data)| kind == "provider_retry"
                && data.get("failureKind").and_then(|v| v.as_str()) == Some("provider_5xx")),
        "the retry must be visible on the event stream"
    );
}

#[tokio::test]
async fn a_failure_after_content_is_never_retried() {
    let harness = Harness::new(vec![vec![
        StreamEvent::TextDelta("partial answer".to_string()),
        StreamEvent::Error("503 Service Unavailable".to_string()),
    ]])
    .await;
    let _events = drain_events(&harness.engine);
    let outcome = harness
        .engine
        .execute(harness.request().await)
        .await
        .expect("run");
    assert_eq!(outcome.status, RunStatus::Failed);
    assert_eq!(
        harness.provider.request_count(),
        1,
        "replaying a partially streamed answer would duplicate it"
    );
}

#[tokio::test]
async fn a_truncated_stream_before_content_is_retried_once_on_the_same_model() {
    let harness = Harness::new(vec![
        // No Finished event: the provider closed the stream mid-answer.
        Vec::new(),
        text_turn("recovered after truncation"),
    ])
    .await;
    let events = drain_events(&harness.engine);
    let outcome = harness
        .engine
        .execute(harness.request().await)
        .await
        .expect("run");
    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(outcome.text, "recovered after truncation");
    assert_eq!(harness.provider.request_count(), 2);
    assert!(
        events.lock().unwrap().iter().any(|(kind, data)| {
            kind == "provider_retry"
                && data.get("reason").and_then(|v| v.as_str())
                    == Some("stream_failed_before_content")
        }),
        "a pre-content stream failure must be retried on this model"
    );
}

#[tokio::test]
async fn retry_attempts_are_bounded_for_a_permanently_failing_provider() {
    let harness = Harness::new(vec![vec![StreamEvent::Error(
        "503 Service Unavailable".to_string(),
    )]])
    .await;
    let _events = drain_events(&harness.engine);
    let outcome = harness
        .engine
        .execute(harness.request().await)
        .await
        .expect("run");
    assert_eq!(outcome.status, RunStatus::Failed);
    assert!(
        harness.provider.request_count() <= 4,
        "one initial attempt plus at most three retries, got {}",
        harness.provider.request_count()
    );
    assert!(
        harness.provider.request_count() >= 2,
        "a transient error is retried"
    );
}

#[tokio::test]
async fn a_transient_stream_open_failure_is_retried_at_the_engine_level() {
    let harness = Harness::new(vec![text_turn("unused")]).await;
    let opener = Arc::new(OpenFailingProvider {
        calls: AtomicUsize::new(0),
        failures: 2,
    });
    harness
        .engine
        .providers
        .register("p1".to_string(), opener.clone())
        .await;
    let events = drain_events(&harness.engine);
    let outcome = harness
        .engine
        .execute(harness.request().await)
        .await
        .expect("run");
    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(outcome.text, "recovered");
    assert_eq!(outcome.steps, 1);
    assert_eq!(opener.calls.load(Ordering::SeqCst), 3);
    assert!(
        events.lock().unwrap().iter().any(|(kind, data)| {
            kind == "provider_retry"
                && data.get("reason").and_then(|v| v.as_str()) == Some("transient_provider_failure")
        }),
        "a pinned provider's transient open failure must take the bounded retry path"
    );
}

#[tokio::test]
async fn cache_tokens_count_towards_budget_and_cost() {
    let harness = Harness::new(vec![vec![StreamEvent::Finished {
        finish_reason: "stop".to_string(),
        usage: Some(Usage {
            input_tokens: 1_000,
            output_tokens: 100,
            cache_read_tokens: 2_000,
            cache_write_tokens: 500,
            context_tokens: None,
        }),
    }]])
    .await;
    let events = drain_events(&harness.engine);
    let outcome = harness
        .engine
        .execute(harness.request().await)
        .await
        .expect("run");
    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(outcome.totals.total_tokens(), 3_600);
    assert_eq!(outcome.totals.cache_read_tokens, 2_000);
    assert_eq!(outcome.totals.cache_write_tokens, 500);
    // gpt-4o-mini: 3_500 input-side tokens at $0.15/M plus 100 output at
    // $0.60/M. Ignoring cache tokens would have reported only $0.000165.
    let cost = outcome.totals.estimated_cost_usd.expect("priced model");
    assert!((cost - 0.000585).abs() < 1e-9, "got {cost}");
    let totals = outcome.totals.clone();
    assert!(events.lock().unwrap().iter().any(|(kind, data)| {
        kind == "usage"
            && data.get("cacheReadTokens").and_then(|v| v.as_u64())
                == Some(totals.cache_read_tokens)
    }));
}
