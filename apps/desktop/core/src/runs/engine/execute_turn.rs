use super::*;

/// What one provider stream produced, before DSML healing and tool-call
/// assembly. Kept separate from `TurnResult` so the stream itself can be bound
/// by a hard deadline and retried without re-emitting content to the user.
struct CollectedStream {
    text: String,
    reasoning: String,
    usage: Option<Usage>,
    finish_reason: Option<String>,
    error: Option<String>,
    native_items: Vec<serde_json::Value>,
    pending: HashMap<String, (String, String)>,
    order: Vec<String>,
    ttft: Option<Duration>,
    /// A retryable failure arrived before ANY visible content (text, reasoning
    /// or a tool call). The caller may re-request the same model once; replaying
    /// a partially delivered answer would duplicate it in the transcript.
    retryable_before_content: bool,
}

impl CollectedStream {
    fn timed_out(message: String) -> Self {
        Self {
            text: String::new(),
            reasoning: String::new(),
            usage: None,
            finish_reason: None,
            error: Some(message),
            native_items: Vec::new(),
            pending: HashMap::new(),
            order: Vec::new(),
            ttft: None,
            // The deadline error names a timeout and is classified as Transport
            // by `ProviderErrorKind::from_message`. The engine's pinned-retry
            // path (or Auto fallback) handles it like any other transport
            // failure; no content from this attempt is replayed.
            retryable_before_content: false,
        }
    }
}

/// Consume one provider stream.
///
/// Runs inside [`mixd_providers::transport::with_stream_deadline`] so a peer
/// that keeps sending just often enough to avoid `read_timeout` still cannot
/// extend the turn forever and defer the boundary budget checks. Cancellation
/// remains cooperative: it is polled alongside every stream item, biased ahead
/// of the stream, and already-emitted deltas stay in the returned collection.
async fn collect_stream(
    engine: &RunEngine,
    run_id: RunId,
    provider_id: &str,
    stream: &mut mixd_providers::StreamBox,
    started: Instant,
    cancellation: &RunCancellation,
) -> CollectedStream {
    let mut out = CollectedStream {
        text: String::new(),
        reasoning: String::new(),
        usage: None,
        finish_reason: None,
        error: None,
        native_items: Vec::new(),
        pending: HashMap::new(),
        order: Vec::new(),
        ttft: None,
        retryable_before_content: false,
    };
    // Any user-visible signal disables retries: text and reasoning have been
    // streamed to the UI already, and a tool call may have been declared. Tool
    // arguments alone are not visible until the call starts, but in practice a
    // start always precedes them.
    let mut content_emitted = false;

    loop {
        let next = tokio::select! {
            biased;
            _ = cancellation.cancelled_signal() => {
                out.error = Some("run cancelled".to_string());
                break;
            }
            ev = futures_util::StreamExt::next(stream) => ev,
        };
        let Some(ev) = next else {
            break;
        };
        match ev {
            StreamEvent::TextDelta(delta) => {
                if out.ttft.is_none() {
                    out.ttft = Some(started.elapsed());
                }
                content_emitted = true;
                out.text.push_str(&delta);
                engine
                    .emit(run_id, "text", serde_json::json!({ "delta": delta }))
                    .await;
            }
            StreamEvent::ReasoningDelta(delta) => {
                if out.ttft.is_none() {
                    out.ttft = Some(started.elapsed());
                }
                content_emitted = true;
                out.reasoning.push_str(&delta);
                engine
                    .emit(run_id, "reasoning", serde_json::json!({ "delta": delta }))
                    .await;
            }
            StreamEvent::ToolCallStart { id, name } => {
                if out.ttft.is_none() {
                    out.ttft = Some(started.elapsed());
                }
                content_emitted = true;
                out.pending
                    .entry(id.clone())
                    .or_insert((name, String::new()));
                if !out.order.contains(&id) {
                    out.order.push(id);
                }
            }
            StreamEvent::ToolCallArgumentDelta { id, delta } => {
                if let Some(entry) = out.pending.get_mut(&id) {
                    entry.1.push_str(&delta);
                }
            }
            StreamEvent::ToolCallFinish {
                id,
                name,
                arguments,
            } => {
                content_emitted = true;
                let entry = out
                    .pending
                    .entry(id.clone())
                    .or_insert((name, String::new()));
                if !arguments.is_empty() {
                    entry.1 = arguments;
                }
                if !out.order.contains(&id) {
                    out.order.push(id);
                }
            }
            StreamEvent::NativeOutput(items) => {
                content_emitted = true;
                out.native_items = items;
            }
            StreamEvent::Finished {
                finish_reason: reason,
                usage: u,
            } => {
                out.finish_reason = Some(reason);
                out.usage = u;
                break;
            }
            StreamEvent::Error(err) => {
                // Buffer the failure rather than reporting it immediately: an
                // error before any content is often a transient 429/503 and can
                // be re-requested on the same model once. After content, the
                // error goes straight down the existing failure path.
                if !content_emitted && ProviderErrorKind::from_message(&err).is_retryable() {
                    out.retryable_before_content = true;
                }
                out.error = Some(err);
                break;
            }
        }
    }

    if out.error.is_none() && out.finish_reason.is_none() {
        // The connection dropped or the server closed the stream early.
        // Without this the fragment collected so far was stored as a complete
        // answer, and the run's next turn looked like progress. An EOF before
        // any content is a transport-shaped failure: retry it once rather than
        // silently treating a truncated answer as final.
        tracing::warn!(
            %run_id,
            provider = provider_id,
            text_chars = out.text.len(),
            "provider stream ended without a completion signal"
        );
        out.error = Some("the provider stream ended without a completion signal".to_string());
        if !content_emitted {
            out.retryable_before_content = true;
        }
    }
    out
}

impl RunEngine {
    pub(super) async fn run_turn(
        &self,
        run_id: RunId,
        provider: &dyn Provider,
        request: &RunRequest,
        serving: &ServingModel,
        messages: Vec<Message>,
        system: &str,
    ) -> anyhow::Result<TurnResult> {
        let req = ProviderRequest {
            model: serving.wire_model().to_string(),
            messages,
            system: if system.trim().is_empty() {
                None
            } else {
                Some(system.to_string())
            },
            tools: Arc::clone(&request.tools),
            temperature: request.temperature,
            top_p: None,
            max_tokens: request.max_tokens,
            reasoning: request.reasoning,
            stream: true,
            session_id: Some(request.conversation_id.to_string()),
            context_window: Some(serving.context_window).filter(|value| *value > 0),
            keep_alive: serving.keep_alive.clone(),
        };

        self.emit(
            run_id,
            "model_started",
            serde_json::json!({ "model_id": serving.model_id }),
        )
        .await;

        let started = Instant::now();
        let cancellation = self.cancellation_of(run_id).await;
        let mut retried_stream = false;

        // A connection-level failure (bad key, DNS, refused socket) used to
        // escape through `?` before any terminal event was emitted, so the row
        // stayed `running` and the UI spun forever. It is reported exactly like
        // an in-stream error. Engine-level pinned retries still cover these;
        // here we only retry failures that arrived *inside* an already-open
        // stream before any content was visible.
        let collected = loop {
            let stream = match provider.stream(req.clone()).await {
                Ok(stream) => stream,
                Err(err) => {
                    tracing::error!(%run_id, provider = provider.id(), %err, "provider stream failed to open");
                    let kind = ProviderErrorKind::from_error(err.as_ref());
                    return Ok(TurnResult {
                        text: String::new(),
                        reasoning: String::new(),
                        tool_calls: Vec::new(),
                        native_items: Vec::new(),
                        usage: None,
                        finish_reason: None,
                        error: Some(err.to_string()),
                        retried_stream,
                        perf: TurnPerformance {
                            model_id: serving.model_id.clone(),
                            provider_id: serving.provider_id.clone(),
                            ttft_ms: None,
                            duration_ms: started.elapsed().as_millis() as u64,
                            input_tokens: None,
                            output_tokens: None,
                            failure_kind: Some(kind),
                        },
                    });
                }
            };
            let mut s = stream;
            // Hard ceiling over the *whole* consumption future. A trickling
            // peer never trips `read_timeout` (120 s between reads), so without
            // this the turn — and therefore the turn-boundary budget checks —
            // could be deferred indefinitely.
            let outcome = match mixd_providers::transport::with_stream_deadline(
                async {
                    Ok::<_, anyhow::Error>(
                        collect_stream(self, run_id, provider.id(), &mut s, started, &cancellation)
                            .await,
                    )
                },
                mixd_providers::transport::MAX_STREAM_DURATION,
            )
            .await
            {
                Ok(outcome) => outcome,
                Err(err) => {
                    tracing::warn!(%run_id, provider = provider.id(), %err, "stream deadline hit");
                    CollectedStream::timed_out(err.to_string())
                }
            };

            // Auto runs recover from a pre-content failure by switching to the
            // next configured model in the engine loop; spending an extra call
            // on the same model first would delay that fallback and consume the
            // allowance a real pinned run needs. Only pinned runs retry here.
            if outcome.retryable_before_content
                && request.auto_fallbacks.is_empty()
                && !retried_stream
                && !cancellation.is_cancelled()
            {
                let kind =
                    ProviderErrorKind::from_message(outcome.error.as_deref().unwrap_or_default());
                // Truncation is an unexpected EOF rather than a status-bearing
                // error; classify it as a transport failure for this one retry.
                let kind = if outcome.error.as_deref()
                    == Some("the provider stream ended without a completion signal")
                {
                    ProviderErrorKind::Transport
                } else {
                    kind
                };
                self.emit(
                    run_id,
                    "provider_retry",
                    serde_json::json!({
                        "reason": "stream_failed_before_content",
                        "failureKind": kind.as_str(),
                        "modelId": serving.model_id,
                        "providerId": serving.provider_id,
                    }),
                )
                .await;
                retried_stream = true;
                continue;
            }
            break outcome;
        };

        let CollectedStream {
            mut text,
            reasoning,
            usage,
            finish_reason,
            error,
            native_items,
            pending,
            order,
            ttft,
            retryable_before_content: _,
        } = collected;

        // Fallback heal for leaked DeepSeek DSML markup. The OpenAI-compatible
        // adapter already filters the live stream, but any other transport —
        // or a turn assembled from cached history — can still carry raw
        // `<｜DSML｜…>` tags in `text`. Parse them back into tool calls so the
        // turn executes instead of stalling, and never persist raw tags.
        let mut tool_calls: Vec<AssistantToolCall> = order
            .iter()
            .filter_map(|id| {
                pending.get(id).map(|(name, args)| AssistantToolCall {
                    id: id.clone(),
                    kind: "function".to_string(),
                    function: AssistantToolCallFn {
                        name: name.clone(),
                        arguments: args.clone(),
                    },
                })
            })
            .collect();
        if error.is_none() && mixd_providers::dsml::contains_dsml(&text) {
            let (cleaned, healed) = mixd_providers::dsml::sanitize_assistant_text(&text);
            if !healed.is_empty() {
                tracing::warn!(
                    %run_id,
                    healed = healed.len(),
                    "healed leaked DSML tool call(s) from turn text"
                );
                for call in healed {
                    tool_calls.push(AssistantToolCall {
                        id: mixd_providers::dsml::synthesize_call_id(),
                        kind: "function".to_string(),
                        function: AssistantToolCallFn {
                            name: call.name,
                            arguments: call.arguments,
                        },
                    });
                }
            }
            text = cleaned;
        }

        let input_tokens = usage.as_ref().map(|u| u.input_tokens);
        let output_tokens = usage.as_ref().map(|u| u.output_tokens);
        Ok(TurnResult {
            text,
            reasoning,
            tool_calls,
            native_items,
            usage,
            finish_reason,
            perf: TurnPerformance {
                model_id: serving.model_id.clone(),
                provider_id: serving.provider_id.clone(),
                ttft_ms: ttft.map(|d| d.as_millis() as u64),
                duration_ms: started.elapsed().as_millis() as u64,
                input_tokens,
                output_tokens,
                failure_kind: error.as_deref().map(ProviderErrorKind::from_message),
            },
            error,
            retried_stream,
        })
    }
}

/// One provider turn's measured performance.
///
/// Kept on the `TurnResult` and carried into `RunOutcome` so the app layer can
/// persist it after the Run (the engine never blocks a streamed turn on a
/// statistics write). `failure_kind` is the normalized provider taxonomy, not
/// a free-form message.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct TurnPerformance {
    pub model_id: String,
    pub provider_id: String,
    /// Time to the first text / reasoning / tool-call signal, including the
    /// connection and queueing time. `None` when the turn failed before any
    /// content arrived.
    pub ttft_ms: Option<u64>,
    pub duration_ms: u64,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub failure_kind: Option<ProviderErrorKind>,
}

pub(super) struct TurnResult {
    pub(super) text: String,
    pub(super) reasoning: String,
    pub(super) tool_calls: Vec<AssistantToolCall>,
    /// Raw Responses items attached to this assistant turn.
    pub(super) native_items: Vec<serde_json::Value>,
    pub(super) usage: Option<Usage>,
    pub(super) finish_reason: Option<String>,
    pub(super) perf: TurnPerformance,
    pub(super) error: Option<String>,
    /// True when a mid-stream failure was retried once on this same model, so
    /// the engine-level pinned retry does not stack another three attempts on
    /// top of it.
    pub(super) retried_stream: bool,
}
