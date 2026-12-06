//! Auto model routing: pick the best model per request.
//!
//! Port of the Docker edition's `mix_agent.routing` + `model_roles` +
//! `model_quality` trio. The selection is local and deterministic — it never
//! contacts a provider. It filters the Auto candidate list down to models that
//! can serve the turn (chat-eligible, context window fits, vision/tools when
//! required), then scores the survivors on:
//!
//! - learned feedback (Beta mean + UCB exploration, Docker parity),
//! - a static quality prior from well-known families / parameter size,
//! - cost efficiency (via [`crate::pricing`]),
//! - reliability penalties learned from `auto_reliability_events`,
//! - small continuity / reasoning bonuses that avoid flapping.
//!
//! Exact ties are broken by a deterministic per-request draw so a retry with
//! the same `request_key` resolves the same way.

use std::collections::HashMap;

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::{Deserialize, Serialize};

/// Context assumed for a model whose window discovery could not report.
///
/// This is a safety ceiling, not a guess at the model's capability: a turn
/// larger than this is refused for an unknown model instead of being sent and
/// failing at the provider with a context-length error.
pub const UNKNOWN_CONTEXT_SAFE_TOKENS: u64 = 32_768;

/// Bumped whenever the scoring policy changes so decisions can be replayed and
/// compared without guessing which build produced them.
pub const POLICY_VERSION: u32 = 2;

/// One provider call is one routing decision.  The kind changes the objective
/// (summary is cost-first, retry prefers another provider, tool_continue may
/// hand over to a better specialist) while every kind shares the hard filters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestKind {
    #[default]
    Initial,
    ToolContinue,
    Retry,
    Summary,
    Verification,
}

impl RequestKind {
    pub fn parse(value: &str) -> Self {
        match value {
            "tool_continue" => Self::ToolContinue,
            "retry" => Self::Retry,
            "summary" => Self::Summary,
            "verification" => Self::Verification,
            _ => Self::Initial,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Initial => "initial",
            Self::ToolContinue => "tool_continue",
            Self::Retry => "retry",
            Self::Summary => "summary",
            Self::Verification => "verification",
        }
    }
}

/// One model that may serve an Auto turn.
#[derive(Debug, Clone)]
pub struct AutoCandidate {
    pub id: String,
    pub provider_id: String,
    pub model_name: String,
    pub context_window: u32,
    pub vision: bool,
    pub tool_calling: bool,
    pub reasoning: bool,
    /// Locally hosted runtime (Ollama / LM Studio / vLLM / …).
    pub is_local: bool,
}

/// User-selectable tradeoff, mirroring Docker's `PRIORITIES`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoPriority {
    #[default]
    Balanced,
    Quality,
    Speed,
    Cost,
}

impl AutoPriority {
    pub fn parse(value: &str) -> Self {
        match value {
            "quality" => Self::Quality,
            "speed" => Self::Speed,
            "cost" => Self::Cost,
            _ => Self::Balanced,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Balanced => "balanced",
            Self::Quality => "quality",
            Self::Speed => "speed",
            Self::Cost => "cost",
        }
    }

    fn weights(self) -> (f64, f64, f64, f64) {
        // (quality_strength, speed_scale, cost_weight, explore)
        match self {
            Self::Balanced => (4.0, 1.0, 0.03, 0.35),
            Self::Quality => (8.0, 0.6, 0.0, 0.35),
            Self::Speed => (2.0, 1.8, 0.02, 0.30),
            Self::Cost => (2.0, 0.6, 0.18, 0.30),
        }
    }
}

/// Extra signals the DB layer may supply per candidate. All fields are
/// optional so a fresh install (no history) still routes sensibly.
#[derive(Debug, Clone, Default)]
pub struct CandidateSignals {
    /// `(up, down)` feedback counts for the current route profile.
    pub feedback: (f64, f64),
    /// Total weighted feedback across all profiles (for the UCB term).
    pub _total_feedback: f64,
    /// Penalty in `[0, ~1.7]` from recent failures / cooldowns.
    pub reliability_penalty: f64,
    /// Human-readable reason for the penalty, if any.
    pub reliability_reason: Option<String>,
    /// Hierarchical success probability in `[0, 1]`, or `None` without history.
    pub reliability_probability: Option<f64>,
    /// Bounded speed bonus in `[-0.16, 0.16]`.
    pub speed_score: f64,
}

/// Options for one selection.
#[derive(Debug, Clone)]
pub struct AutoSelectOptions {
    pub content: String,
    pub mode: String,
    pub tools_required: bool,
    pub has_image: bool,
    pub required_tokens: u64,
    pub current_model_id: Option<String>,
    pub prefer_other_provider_than: Option<String>,
    pub priority: AutoPriority,
    pub request_key: String,
    /// Give locally hosted models a modest score bonus. The user opts into
    /// this; capability and context filters still apply first.
    pub prefer_local: bool,
    /// What this provider call is for. Defaults to `Initial` so existing
    /// callers keep their old behaviour.
    pub request_kind: RequestKind,
}

/// One candidate's auditable score breakdown. Kept numeric and bounded so the
/// UI can render bars and the replay harness can recompute a policy offline.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CandidateScore {
    pub score: f64,
    pub quality: Option<f64>,
    pub feedback_up: f64,
    pub feedback_down: f64,
    pub exploration: f64,
    pub speed: f64,
    pub cost: Option<f64>,
    pub cost_score: f64,
    pub context_penalty: f64,
    pub reliability_penalty: f64,
    pub continuity: f64,
    pub local: bool,
}

/// Auditable details about the selection, persisted on the run.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutoSelection {
    pub profile: String,
    pub priority: String,
    pub candidate_count: usize,
    pub candidate_ids: Vec<String>,
    pub required_tokens: u64,
    pub selected_id: String,
    pub reason: String,
    #[serde(default)]
    pub policy_version: u32,
    #[serde(default)]
    pub request_kind: String,
    #[serde(default)]
    pub task: String,
    #[serde(default)]
    pub score: f64,
    #[serde(default)]
    pub margin: f64,
    #[serde(default)]
    pub runner_up: Option<RunnerUp>,
    #[serde(default)]
    pub candidate_scores: HashMap<String, CandidateScore>,
    #[serde(default)]
    pub reason_codes: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RunnerUp {
    pub model_id: String,
    pub score: f64,
}

/// Outcome of one completed provider call, as seen by the shared breaker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BreakerEvent {
    /// A successful turn resets both the model and provider streaks.
    Success,
    /// A retryable failure (`rate_limit`, `provider_5xx`, `timeout`, …).
    Failure,
    /// A credential failure: trips the provider immediately (not the model).
    AuthFailure,
}

/// Which identity a breaker blocks. Both levels are kept: a healthy model on
/// a broken provider must not be called either.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BreakerScope {
    Model,
    Provider,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct BreakerState {
    failures: u32,
    last_event_at: Option<DateTime<Utc>>,
    tripped_until: Option<DateTime<Utc>>,
}

impl BreakerState {
    fn reset(&mut self) {
        self.failures = 0;
        self.tripped_until = None;
    }
}

/// Consecutive-failure circuit breaker for provider calls.
///
/// The state is plain data so the app layer can rebuild it from the already
/// persisted `auto_reliability_events` stream on every Auto resolution: all
/// windows / processes then share the same view without a new table or API.
/// It never changes the engine's retry or fallback rules — it only removes a
/// tripped model/provider from the candidates *before* a provider is called.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CircuitBreakers {
    models: HashMap<String, BreakerState>,
    providers: HashMap<String, BreakerState>,
}

impl CircuitBreakers {
    /// Three consecutive retryable failures trip one model.
    pub const MODEL_FAILURE_THRESHOLD: u32 = 3;
    /// Four consecutive failures across models trip the whole provider.
    pub const PROVIDER_FAILURE_THRESHOLD: u32 = 4;
    /// Authentication is a provider-wide configuration problem, so one hit is
    /// enough. This matches the existing 30-minute auth cooldown.
    pub const AUTH_FAILURE_THRESHOLD: u32 = 1;
    pub const MODEL_COOLDOWN: ChronoDuration = ChronoDuration::seconds(120);
    pub const PROVIDER_COOLDOWN: ChronoDuration = ChronoDuration::seconds(300);
    pub const AUTH_COOLDOWN: ChronoDuration = ChronoDuration::minutes(30);
    /// Failures separated by more than this are not "consecutive" any more.
    pub const STREAK_GAP: ChronoDuration = ChronoDuration::minutes(30);

    /// True while the key is tripped. Once the cooldown has elapsed the streak
    /// is cleared, so a half-open probe needs a fresh run of failures to trip
    /// again.
    pub fn is_open(&mut self, scope: BreakerScope, key: &str, now: DateTime<Utc>) -> bool {
        let state = match scope {
            BreakerScope::Model => self.models.entry(key.to_string()).or_default(),
            BreakerScope::Provider => self.providers.entry(key.to_string()).or_default(),
        };
        match state.tripped_until {
            Some(until) if now < until => true,
            Some(_) => {
                state.reset();
                false
            }
            None => false,
        }
    }

    /// Fold one provider outcome into the shared state.
    pub fn observe(
        &mut self,
        model_id: &str,
        provider_id: &str,
        event: BreakerEvent,
        now: DateTime<Utc>,
    ) {
        if event == BreakerEvent::Success {
            if let Some(state) = self.models.get_mut(model_id) {
                state.reset();
            }
            if let Some(state) = self.providers.get_mut(provider_id) {
                state.reset();
            }
            return;
        }
        let is_auth = event == BreakerEvent::AuthFailure;
        let bump = |state: &mut BreakerState, threshold: u32, cooldown: ChronoDuration| {
            let gap_expired = state
                .last_event_at
                .is_some_and(|last| now.signed_duration_since(last) > Self::STREAK_GAP);
            if gap_expired {
                state.reset();
            }
            state.failures = state.failures.saturating_add(1);
            state.last_event_at = Some(now);
            if state.failures >= threshold {
                state.tripped_until = Some(now + cooldown);
            }
        };
        if is_auth {
            // Auth failures say nothing about the model's quality.
            let state = self.providers.entry(provider_id.to_string()).or_default();
            bump(state, Self::AUTH_FAILURE_THRESHOLD, Self::AUTH_COOLDOWN);
            return;
        }
        let state = self.models.entry(model_id.to_string()).or_default();
        bump(state, Self::MODEL_FAILURE_THRESHOLD, Self::MODEL_COOLDOWN);
        let state = self.providers.entry(provider_id.to_string()).or_default();
        bump(
            state,
            Self::PROVIDER_FAILURE_THRESHOLD,
            Self::PROVIDER_COOLDOWN,
        );
    }
}

/// Models in these namespaces are endpoint-specific (embedding, rerank,
/// image/audio, safety classifiers, …) and never chat-capable. Unknown models
/// stay eligible — only known non-chat IDs are excluded.
fn is_known_non_chat(model_name: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "nvidia/nemotron-parse",
        "nvidia/nv-embed",
        "nvidia/nv-rerank",
        "nvidia/parakeet",
        "nvidia/llama-nemotron-embed",
        "nvidia/llama-nemotron-rerank",
        "nvidia/rerank-",
        "nvidia/llama-3.2-nemoretriever",
        "nvidia/gliner",
        "baai/bge-",
        "black-forest-labs/flux",
        "nvidia/cosmos-transfer",
        "nvidia/cosmos-predict",
        "nvidia/sparsedrive",
        "nvidia/bevformer",
        "nvidia/streampetr",
        "nvidia/active-speaker-detection",
        "nvidia/synthetic-video-detector",
        "nvidia/magpie-tts",
        "nvidia/studiovoice",
        "nvidia/usdcode",
        "nvidia/usdvalidate",
        "nvidia/nemotron-content-safety",
        "nvidia/nemotron-3-content-safety",
        "nvidia/llama-3.1-nemotron-safety-guard",
        "meta/esmfold",
        "meta/esm2-",
        "nvidia/riva-translate-4b-instruct",
        "google/recurrentgemma-2b",
    ];
    let id = model_name.to_ascii_lowercase();
    PREFIXES.iter().any(|p| id.starts_with(p))
}

/// Weighted task intent.  A mixed request can carry evidence for several
/// tasks; the dominant score is explicit instead of depending on regex order.
pub fn task_type(content: &str) -> &'static str {
    let lower = content.to_ascii_lowercase();
    let coding = (if lower.contains("```") { 3.0 } else { 0.0 })
        + if [
            "python",
            "javascript",
            "typescript",
            "react",
            "sql",
            "docker",
            "api",
            "bug",
            "code",
        ]
        .iter()
        .any(|w| contains_word(&lower, w))
            || content.contains("コード")
            || content.contains("実装")
            || content.contains("修正")
        {
            1.0
        } else {
            0.0
        };
    let translation = if contains_any(&lower, &["translate", "translation"])
        || content.contains("英訳")
        || content.contains("和訳")
        || content.contains("翻訳")
    {
        2.0
    } else {
        0.0
    };
    let summarize =
        if lower.contains("summar") || content.contains("要約") || content.contains("まとめ") {
            2.0
        } else {
            0.0
        };
    let extraction = if contains_any(&lower, &["json", "yaml", "schema", "extract"])
        || content.contains("構造化")
        || content.contains("抽出")
        || content.contains("表形式")
    {
        2.0
    } else {
        0.0
    };
    let math = if contains_any(
        &lower,
        &[
            "calculate",
            "compute",
            "equation",
            "integral",
            "derivative",
            "math",
        ],
    ) || content.contains("数学")
        || content.contains("計算")
        || content.contains("解け")
    {
        2.0
    } else {
        0.0
    };
    let reasoning = if contains_any(
        &lower,
        &["why", "prove", "derive", "analyze", "analyse", "reason"],
    ) || content.contains("比較")
        || content.contains("理由")
        || content.contains("証明")
        || content.contains("推論")
        || content.contains("考察")
        || content.contains("複雑")
    {
        1.5
    } else {
        0.0
    };
    let mut best = ("general", 0.0);
    for (name, score) in [
        ("coding", coding),
        ("translation", translation),
        ("summarize", summarize),
        ("extraction", extraction),
        ("math", math),
        ("reasoning", reasoning),
    ] {
        if score > best.1 {
            best = (name, score);
        }
    }
    best.0
}

/// Stable, non-user-visible feature key for the current turn.
pub fn routing_profile(content: &str, mode: &str, tools_required: bool, has_image: bool) -> String {
    routing_profile_for(
        content,
        mode,
        tools_required,
        has_image,
        RequestKind::Initial,
    )
}

pub fn routing_profile_for(
    content: &str,
    mode: &str,
    tools_required: bool,
    has_image: bool,
    request_kind: RequestKind,
) -> String {
    let lower = content.to_ascii_lowercase();
    let task = if request_kind == RequestKind::Summary {
        "summary"
    } else {
        task_type(content)
    };
    let mut tokens = vec![if task == "coding" {
        "coding"
    } else {
        "general"
    }
    .to_string()];
    if lower.contains("why")
        || lower.contains("prove")
        || lower.contains("reason")
        || mode == "thinking"
    {
        tokens.push("reasoning".to_string());
    }
    if tools_required {
        tokens.push("tools".to_string());
    }
    if has_image {
        tokens.push("vision".to_string());
    }
    let difficulty = if task == "reasoning" || task == "math" {
        "high"
    } else if task == "coding" {
        "mid"
    } else {
        "low"
    };
    let lang = if content
        .chars()
        .any(|c| ('\u{3040}'..='\u{30ff}').contains(&c) || ('\u{4e00}'..='\u{9fff}').contains(&c))
    {
        "ja"
    } else {
        "en"
    };
    format!(
        "{}:lang:{lang}:task:{task}:diff:{difficulty}",
        tokens.join(":")
    )
}

fn contains_word(haystack: &str, word: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = haystack[start..].find(word) {
        let s = start + pos;
        let e = s + word.len();
        let before = haystack[..s]
            .chars()
            .next_back()
            .map(is_word_char)
            .unwrap_or(false);
        let after = haystack[e..]
            .chars()
            .next()
            .map(is_word_char)
            .unwrap_or(false);
        if !before && !after {
            return true;
        }
        start = e;
    }
    false
}

fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn contains_any(haystack: &str, words: &[&str]) -> bool {
    words.iter().any(|w| contains_word(haystack, w))
}

/// Static capability prior in `[0, 1]`, or `None` when unknown.
pub fn quality_prior(model_name: &str, reasoning: bool) -> Option<f64> {
    quality_prior_for(model_name, reasoning, None)
}

/// Task-aware quality prior. The task adds only a small specialisation nudge,
/// so a strong general model can still win when its track record is better.
pub fn quality_prior_for(model_name: &str, reasoning: bool, task: Option<&str>) -> Option<f64> {
    const TIERS: &[(&str, f64)] = &[
        ("gpt-5", 0.90),
        ("gpt-4.1-mini", 0.55),
        ("gpt-4.1", 0.78),
        ("gpt-4o-mini", 0.45),
        ("gpt-4o", 0.70),
        ("o4-mini", 0.60),
        ("o3", 0.85),
        ("o1", 0.78),
        ("gpt-4", 0.55),
        ("claude-opus", 0.90),
        ("claude-sonnet", 0.75),
        ("claude-haiku", 0.48),
        ("claude-3", 0.55),
        ("gemini-3", 0.88),
        ("gemini-2.5-pro", 0.85),
        ("gemini-2.5-flash", 0.58),
        ("gemini-2", 0.62),
        ("gemini-1.5-pro", 0.58),
        ("gemini-1.5-flash", 0.42),
        // Open-weight families dominate local Auto lists.  Without a family
        // prior a general 70B outranked a coding-specialised 30B for code.
        ("qwen3-coder", 0.78),
        ("qwen2.5-coder", 0.72),
        ("qwen3", 0.68),
        ("qwen2.5", 0.60),
        ("deepseek-coder", 0.72),
        ("deepseek-r1", 0.82),
        ("deepseek-v3", 0.76),
        ("deepseek", 0.65),
        ("llama-4", 0.70),
        ("llama-3.3", 0.64),
        ("llama-3.1", 0.58),
        ("llama", 0.50),
        ("mistral-large", 0.66),
        ("mistral", 0.45),
        ("mixtral", 0.52),
        ("glm-4", 0.62),
        ("kimi-k2", 0.76),
        ("kimi", 0.62),
    ];
    let id = model_name
        .to_ascii_lowercase()
        .trim_start_matches("models/")
        .to_string();
    let short = id.rsplit('/').next().unwrap_or(&id).to_string();
    let mut best: Option<(usize, f64)> = None;
    for candidate in [&id, &short] {
        for (prefix, value) in TIERS {
            if candidate.starts_with(prefix)
                && best.map(|(len, _)| prefix.len() > len).unwrap_or(true)
            {
                best = Some((prefix.len(), *value));
            }
        }
    }
    let size = size_prior(&id);
    let mut value = match (best.map(|(_, v)| v), size) {
        // Blend family and size for open-weight models: 70B stays above 8B,
        // while a specialised 30B can still beat a general 70B.
        (Some(tier), Some(size)) => tier * 0.6 + size * 0.4,
        (Some(tier), None) => tier,
        (None, Some(size)) => size,
        (None, None) => return None,
    };
    if reasoning {
        value = (value + 0.04).min(1.0);
    }
    const TASK_BIAS: &[(&str, &[(&str, f64)])] = &[
        ("coding", &[("coder", 0.10), ("code", 0.06), ("qwen", 0.03)]),
        (
            "reasoning",
            &[
                ("r1", 0.08),
                ("reason", 0.08),
                ("thinking", 0.06),
                ("o1", 0.05),
                ("o3", 0.06),
            ],
        ),
        ("math", &[("math", 0.08), ("r1", 0.05)]),
        ("vision", &[("vision", 0.10), ("vl", 0.04)]),
        ("translation", &[("translate", 0.06)]),
    ];
    if let Some(task) = task {
        if let Some((_, biases)) = TASK_BIAS.iter().find(|(name, _)| *name == task) {
            if let Some((_, bonus)) = biases.iter().find(|(needle, _)| id.contains(needle)) {
                value = (value + bonus).min(1.0);
            }
        }
    }
    Some(value)
}

fn size_prior(id: &str) -> Option<f64> {
    // Parameter count in billions, e.g. `...-70b` or `...-1.5b`.
    let bytes = id.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let mut j = i;
            while j < bytes.len() && (bytes[j].is_ascii_digit() || bytes[j] == b'.') {
                j += 1;
            }
            let is_b = j < bytes.len()
                && (bytes[j] == b'b' || bytes[j] == b'B')
                && (j + 1 >= bytes.len() || !bytes[j + 1].is_ascii_alphabetic());
            let boundary_before =
                i == 0 || (!bytes[i - 1].is_ascii_digit() && bytes[i - 1] != b'.');
            if is_b && boundary_before {
                if let Ok(params) = id[i..j].parse::<f64>() {
                    return Some(if params >= 200.0 {
                        0.85
                    } else if params >= 100.0 {
                        0.78
                    } else if params >= 60.0 {
                        0.68
                    } else if params >= 30.0 {
                        0.55
                    } else if params >= 12.0 {
                        0.45
                    } else if params >= 6.0 {
                        0.35
                    } else if params >= 2.0 {
                        0.22
                    } else {
                        0.15
                    });
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }
    None
}

fn request_cost_usd(model_name: &str, input_tokens: u64, output_tokens: u64) -> Option<f64> {
    let price = crate::pricing::price_for(model_name)?;
    let input = input_tokens as f64 / 1_000_000.0;
    let output = output_tokens as f64 / 1_000_000.0;
    Some(input * price.input_per_million + output * price.output_per_million)
}

/// Deterministic per-request tiebreak. The hash is folded with the feedback
/// evidence so stronger evidence wins ties, and FNV-1a is used instead of
/// `DefaultHasher` because the latter is explicitly allowed to change between
/// Rust releases — a persisted retry key must resolve the same way after an
/// app update.
fn tiebreak(request_key: &str, entries: &[(usize, f64, f64, f64, f64)]) -> usize {
    // entries: (index, up, down, prior_up, prior_down)
    let mut best: Option<(usize, u64)> = None;
    for (index, up, down, prior_up, prior_down) in entries {
        let seed = format!(
            "{request_key}\u{1f}{index}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{}",
            (up * 1000.0).round() as u64,
            (down * 1000.0).round() as u64,
            (prior_up * 1000.0).round() as u64,
            (prior_down * 1000.0).round() as u64,
        );
        let v = fnv1a64(seed.as_bytes());
        if best.map(|(_, b)| v > b).unwrap_or(true) {
            best = Some((*index, v));
        }
    }
    best.map(|(i, _)| i).unwrap_or(0)
}

/// FNV-1a (64-bit), fixed for the lifetime of the product.
fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Select the best model for one turn, or return a user-facing reason.
pub fn select_auto_model(
    candidates: &[AutoCandidate],
    signals: &HashMap<String, CandidateSignals>,
    opts: &AutoSelectOptions,
    excluded_ids: &[String],
) -> Result<(AutoCandidate, AutoSelection), String> {
    let profile = routing_profile_for(
        &opts.content,
        &opts.mode,
        opts.tools_required,
        opts.has_image,
        opts.request_kind,
    );
    let task = if opts.request_kind == RequestKind::Summary {
        "summary"
    } else {
        task_type(&opts.content)
    };
    let mut excluded: HashMap<&str, usize> = HashMap::new();
    let excluded_set: std::collections::HashSet<&str> =
        excluded_ids.iter().map(|s| s.as_str()).collect();
    let mut eligible: Vec<&AutoCandidate> = Vec::new();
    for c in candidates {
        if excluded_set.contains(c.id.as_str()) {
            continue;
        }
        if is_known_non_chat(&c.model_name) {
            *excluded.entry("chat").or_default() += 1;
            continue;
        }
        if c.context_window > 0 && opts.required_tokens > c.context_window as u64 {
            *excluded.entry("context").or_default() += 1;
            continue;
        }
        // `0` means discovery could not report a window, not "unlimited".
        // Treat it as unknown and refuse a turn larger than a conservative
        // ceiling; otherwise an unknown model could be asked for 100K tokens.
        if c.context_window == 0 && opts.required_tokens > UNKNOWN_CONTEXT_SAFE_TOKENS {
            *excluded.entry("context_unknown").or_default() += 1;
            continue;
        }
        if opts.has_image && !c.vision {
            *excluded.entry("vision").or_default() += 1;
            continue;
        }
        if opts.tools_required && !c.tool_calling {
            *excluded.entry("tools").or_default() += 1;
            continue;
        }
        eligible.push(c);
    }
    // Compression is a rephrase task.  Keep a known frontier reasoner out of
    // it unless nothing cheaper fits; unknown-quality models stay eligible
    // because they are often the local/free option.
    if opts.request_kind == RequestKind::Summary {
        let cheap: Vec<&AutoCandidate> = eligible
            .iter()
            .copied()
            .filter(|c| {
                quality_prior_for(&c.model_name, c.reasoning, Some("summary"))
                    .map(|q| q <= 0.72)
                    .unwrap_or(true)
            })
            .collect();
        if !cheap.is_empty() {
            eligible = cheap;
        }
    }
    if eligible.is_empty() {
        let mut kinds: Vec<&str> = excluded.keys().copied().collect();
        kinds.sort_unstable();
        let details = kinds
            .iter()
            .map(|k| match *k {
                "chat" => "通常チャット",
                "context" => "Context Window",
                "context_unknown" => "Context Window（不明）",
                "vision" => "Vision",
                "tools" => "Tool Calling",
                _ => "条件",
            })
            .collect::<Vec<_>>()
            .join("、");
        return Err(format!(
            "Autoで使用可能なモデルに必要な{}を満たすものがありません。",
            if details.is_empty() {
                "条件".to_string()
            } else {
                details
            }
        ));
    }

    let (quality_strength, speed_scale, cost_weight, explore) =
        if opts.request_kind == RequestKind::Summary {
            (1.0, 1.0, 0.70, 0.0)
        } else {
            opts.priority.weights()
        };
    let total_feedback: f64 = eligible
        .iter()
        .map(|c| {
            let s = signals.get(&c.id);
            s.map(|s| s.feedback.0 + s.feedback.1).unwrap_or(0.0)
        })
        .sum();

    // Cost signal: reward candidates cheaper than the median.
    let reserved = 4096u64;
    let costs: HashMap<&str, Option<f64>> = eligible
        .iter()
        .map(|c| {
            (
                c.id.as_str(),
                if c.is_local {
                    // Local tokens are free at the margin.  Keeping `None`
                    // meant a cost priority could never reward the one class
                    // that actually costs nothing.
                    Some(0.0)
                } else {
                    request_cost_usd(&c.model_name, opts.required_tokens, reserved)
                },
            )
        })
        .collect();
    let mut known_costs: Vec<f64> = costs
        .values()
        .filter_map(|v| *v)
        .filter(|v| *v >= 0.0)
        .collect();
    known_costs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median_cost = if known_costs.len() >= 2 {
        Some(known_costs[known_costs.len() / 2])
    } else {
        None
    };
    let cost_score = |id: &str| -> f64 {
        if eligible.iter().any(|c| c.id == id && c.is_local) {
            return 1.0;
        }
        match (costs.get(id).copied().flatten(), median_cost) {
            (Some(cost), Some(median)) if cost > 0.0 && median > 0.0 => {
                (median / cost).ln().clamp(-1.0, 1.0)
            }
            _ => 0.0,
        }
    };

    let has_other_provider = opts
        .prefer_other_provider_than
        .as_ref()
        .is_some_and(|p| eligible.iter().any(|c| &c.provider_id != p));

    let mut ranked: Vec<(f64, usize)> = Vec::new();
    let mut tie_entries: Vec<(usize, f64, f64, f64, f64)> = Vec::new();
    let mut candidate_scores: HashMap<String, CandidateScore> = HashMap::new();
    for (i, c) in eligible.iter().enumerate() {
        let sig = signals.get(&c.id);
        let (up, down) = sig.map(|s| s.feedback).unwrap_or((0.0, 0.0));
        let quality = quality_prior_for(&c.model_name, c.reasoning, Some(task));
        let (prior_up, prior_down) = match quality {
            None => (8.0, 8.0),
            Some(q) => (
                8.0 + quality_strength * q,
                8.0 + quality_strength * (1.0 - q),
            ),
        };
        let count = up + down;
        let mean = (up + prior_up) / (count + prior_up + prior_down);
        let exploration = explore
            * (2.0 * (total_feedback + (prior_up + prior_down) * eligible.len() as f64 + 1.0).ln()
                / (count + prior_up + prior_down))
                .sqrt();
        let reasoning_bonus = if opts.mode == "thinking" && c.reasoning {
            0.04
        } else {
            0.0
        };
        let usage = if c.context_window > 0 {
            Some(opts.required_tokens as f64 / c.context_window as f64)
        } else {
            None
        };
        let context_penalty = usage.map(|u| (u - 0.5).max(0.0) * 0.1).unwrap_or(0.0);
        let reliability_penalty = sig.map(|s| s.reliability_penalty).unwrap_or(0.0);
        let reliability_bonus = sig
            .and_then(|s| s.reliability_probability)
            .map(|p| (p - 0.5) * 0.20)
            .unwrap_or(0.0);
        let provider_retry_penalty = if has_other_provider
            && opts.prefer_other_provider_than.as_ref() == Some(&c.provider_id)
        {
            1.0
        } else {
            0.0
        };
        let continuity_bonus = if opts.current_model_id.as_ref() == Some(&c.id) {
            // A tool loop may hand over to a real specialist; keep only a
            // little hysteresis so a marginal score change does not flap.
            if opts.request_kind == RequestKind::ToolContinue {
                0.01
            } else {
                0.03
            }
        } else {
            0.0
        };
        let local_bonus = if opts.prefer_local && c.is_local {
            0.15
        } else {
            0.0
        };
        let speed = sig.map(|s| s.speed_score).unwrap_or(0.0) * speed_scale;
        let cost = cost_score(&c.id) * cost_weight;
        let score = mean
            + exploration
            + reasoning_bonus
            + speed
            + cost
            + continuity_bonus
            + local_bonus
            + reliability_bonus
            - context_penalty
            - reliability_penalty
            - provider_retry_penalty;
        ranked.push((score, i));
        tie_entries.push((i, up, down, prior_up, prior_down));
        candidate_scores.insert(
            c.id.clone(),
            CandidateScore {
                score,
                quality,
                feedback_up: up,
                feedback_down: down,
                exploration,
                speed: sig.map(|s| s.speed_score).unwrap_or(0.0),
                cost: costs.get(c.id.as_str()).copied().flatten(),
                cost_score: cost_score(&c.id),
                context_penalty,
                reliability_penalty,
                continuity: continuity_bonus,
                local: c.is_local,
            },
        );
    }
    let best = ranked
        .iter()
        .map(|(s, _)| *s)
        .fold(f64::NEG_INFINITY, f64::max);
    let tied: Vec<usize> = ranked
        .iter()
        .filter(|(s, _)| (s - best).abs() < 1e-12)
        .map(|(_, i)| *i)
        .collect();
    let chosen = if tied.len() > 1 {
        let entries: Vec<_> = tied.iter().map(|i| tie_entries[*i]).collect();
        tiebreak(&opts.request_key, &entries)
    } else {
        tied[0]
    };
    let selected = eligible[chosen].clone();
    let selected_score = ranked
        .iter()
        .find(|(_, index)| *index == chosen)
        .map(|(score, _)| *score)
        .unwrap_or(0.0);
    let runner = ranked
        .iter()
        .filter(|(_, index)| *index != chosen)
        .max_by(|left, right| {
            left.0
                .partial_cmp(&right.0)
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .map(|(score, index)| (eligible[*index].id.clone(), *score));
    let margin = selected_score - runner.as_ref().map(|(_, s)| *s).unwrap_or(selected_score);

    let sig = signals.get(&selected.id);
    let mut parts = vec![format!(
        "Auto: {profile} ({}) の実績・探索度・既知Contextの余裕から選択",
        opts.priority.as_str()
    )];
    let mut reason_codes = vec!["selected.best_utility".to_string()];
    if let Some(reason) = sig.and_then(|s| s.reliability_reason.clone()) {
        parts.push(reason);
        reason_codes.push("reliability.caution".to_string());
    }
    if quality_prior_for(&selected.model_name, selected.reasoning, Some(task)).is_some() {
        parts.push("モデル能力の事前知識も考慮".to_string());
        reason_codes.push("quality.prior".to_string());
    }
    if cost_score(&selected.id) != 0.0 {
        parts.push("コスト効率も考慮".to_string());
        reason_codes.push("cost.efficient".to_string());
    }
    if selected.is_local {
        reason_codes.push("local.free".to_string());
    }
    Ok((
        selected.clone(),
        AutoSelection {
            profile,
            priority: opts.priority.as_str().to_string(),
            candidate_count: eligible.len(),
            candidate_ids: eligible.iter().map(|c| c.id.clone()).collect(),
            required_tokens: opts.required_tokens,
            selected_id: selected.id.clone(),
            reason: parts.join("。"),
            policy_version: POLICY_VERSION,
            request_kind: opts.request_kind.as_str().to_string(),
            task: task.to_string(),
            score: selected_score,
            margin,
            runner_up: runner.map(|(model_id, score)| RunnerUp { model_id, score }),
            candidate_scores,
            reason_codes,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate(id: &str, provider: &str, model: &str) -> AutoCandidate {
        AutoCandidate {
            id: id.to_string(),
            provider_id: provider.to_string(),
            model_name: model.to_string(),
            context_window: 128_000,
            vision: true,
            tool_calling: true,
            reasoning: false,
            is_local: false,
        }
    }

    fn opts(content: &str) -> AutoSelectOptions {
        AutoSelectOptions {
            content: content.to_string(),
            mode: "chat".to_string(),
            tools_required: false,
            has_image: false,
            required_tokens: 1000,
            current_model_id: None,
            prefer_other_provider_than: None,
            priority: AutoPriority::Balanced,
            request_key: "test-key".to_string(),
            prefer_local: false,
            request_kind: RequestKind::Initial,
        }
    }

    #[test]
    fn vision_requirement_filters_candidates() {
        let candidates = vec![
            AutoCandidate {
                vision: false,
                ..candidate("a", "p1", "gpt-4o-mini")
            },
            AutoCandidate {
                vision: true,
                ..candidate("b", "p1", "gpt-4o")
            },
        ];
        let mut o = opts("hello");
        o.has_image = true;
        let (selected, _) =
            select_auto_model(&candidates, &HashMap::new(), &o, &[]).expect("select");
        assert_eq!(selected.id, "b");
    }

    #[test]
    fn context_window_filters_candidates() {
        let candidates = vec![
            AutoCandidate {
                context_window: 1000,
                ..candidate("a", "p1", "small-model-1b")
            },
            candidate("b", "p1", "gpt-4o"),
        ];
        let mut o = opts("hello");
        o.required_tokens = 50_000;
        let (selected, _) =
            select_auto_model(&candidates, &HashMap::new(), &o, &[]).expect("select");
        assert_eq!(selected.id, "b");
    }

    #[test]
    fn prefer_local_breaks_an_otherwise_equal_choice() {
        let local = AutoCandidate {
            id: "local".into(),
            provider_id: "p2".into(),
            is_local: true,
            ..candidate("local", "p2", "gpt-4o")
        };
        let cloud = candidate("cloud", "p1", "gpt-4o");
        let mut o = opts("hello");
        o.prefer_local = true;
        let (selected, _) =
            select_auto_model(&[local, cloud], &HashMap::new(), &o, &[]).expect("select");
        assert_eq!(selected.id, "local");
    }

    #[test]
    fn no_eligible_candidate_returns_a_reason() {
        let candidates = vec![AutoCandidate {
            vision: false,
            ..candidate("a", "p1", "gpt-4o-mini")
        }];
        let mut o = opts("hello");
        o.has_image = true;
        let err = select_auto_model(&candidates, &HashMap::new(), &o, &[]).unwrap_err();
        assert!(err.contains("Vision"), "got: {err}");
    }

    #[test]
    fn known_non_chat_models_are_excluded() {
        let candidates = vec![
            candidate("a", "p1", "nvidia/nv-embed-qa-4"),
            candidate("b", "p1", "gpt-4o-mini"),
        ];
        let (selected, _) =
            select_auto_model(&candidates, &HashMap::new(), &opts("hello"), &[]).expect("select");
        assert_eq!(selected.id, "b");
    }

    #[test]
    fn quality_prior_prefers_known_strong_models() {
        assert!(
            quality_prior("gpt-4o", false).unwrap() > quality_prior("gpt-4o-mini", false).unwrap()
        );
        assert!(
            quality_prior("claude-opus-4-1", false).unwrap()
                > quality_prior("claude-3-5-haiku-latest", false).unwrap()
        );
        assert!(quality_prior("llama3.1:8b", false).is_some());
        assert!(quality_prior("some-unknown-model-xyz", false).is_none());
    }

    #[test]
    fn routing_profile_is_stable_and_distinguishes_tasks() {
        let coding = routing_profile("```python\nprint(1)\n```", "chat", false, false);
        let general = routing_profile("hello", "chat", false, false);
        assert_ne!(coding, general);
        assert_eq!(
            coding,
            routing_profile("```python\nprint(1)\n```", "chat", false, false)
        );
        assert!(general.contains("task:general"));
        assert!(coding.contains("task:coding") || coding.starts_with("coding:"));
    }

    #[test]
    fn continuity_breaks_near_ties_toward_the_current_model() {
        let candidates = vec![
            candidate("a", "p1", "some-unknown-model-alpha"),
            candidate("b", "p2", "some-unknown-model-beta"),
        ];
        let mut o = opts("hello");
        o.current_model_id = Some("b".to_string());
        let (selected, _) =
            select_auto_model(&candidates, &HashMap::new(), &o, &[]).expect("select");
        assert_eq!(selected.id, "b");
    }

    #[test]
    fn deterministic_tiebreak_is_stable_per_request_key() {
        let candidates = vec![
            candidate("a", "p1", "some-unknown-model-alpha"),
            candidate("b", "p1", "some-unknown-model-beta"),
        ];
        let o = opts("hello");
        let (first, _) = select_auto_model(&candidates, &HashMap::new(), &o, &[]).expect("select");
        let (second, _) = select_auto_model(&candidates, &HashMap::new(), &o, &[]).expect("select");
        assert_eq!(first.id, second.id);
    }

    #[test]
    fn tiebreak_hash_is_pinned_across_rust_versions() {
        // FNV-1a is fixed by this test, not by the standard library. If a
        // refactor changes the seed format, persisted retry keys would resolve
        // differently after an upgrade.
        assert_eq!(fnv1a64(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(fnv1a64(b"a"), 0xaf63_dc4c_8601_ec8c);
    }

    #[test]
    fn speed_priority_prefers_measured_fast_model() {
        let candidates = vec![
            candidate("slow", "p1", "some-unknown-model-alpha"),
            candidate("fast", "p2", "some-unknown-model-beta"),
        ];
        let mut signals = HashMap::new();
        signals.insert(
            "slow".to_string(),
            CandidateSignals {
                speed_score: -0.16,
                ..Default::default()
            },
        );
        signals.insert(
            "fast".to_string(),
            CandidateSignals {
                speed_score: 0.16,
                ..Default::default()
            },
        );
        let mut o = opts("hello");
        o.priority = AutoPriority::Speed;
        let (selected, _) = select_auto_model(&candidates, &signals, &o, &[]).expect("select");
        assert_eq!(selected.id, "fast");
    }

    #[test]
    fn unknown_context_is_not_treated_as_unlimited() {
        let candidates = vec![AutoCandidate {
            context_window: 0,
            ..candidate("unknown", "p1", "some-unknown-model")
        }];
        let mut o = opts("hello");
        o.required_tokens = UNKNOWN_CONTEXT_SAFE_TOKENS + 1;
        let err = select_auto_model(&candidates, &HashMap::new(), &o, &[]).unwrap_err();
        assert!(err.contains("不明"), "got: {err}");
    }

    #[test]
    fn breaker_trips_after_three_consecutive_model_failures() {
        let now = Utc::now();
        let mut breakers = CircuitBreakers::default();
        for _ in 0..2 {
            breakers.observe("m1", "p1", BreakerEvent::Failure, now);
        }
        assert!(!breakers.is_open(BreakerScope::Model, "m1", now));
        breakers.observe("m1", "p1", BreakerEvent::Failure, now);
        assert!(breakers.is_open(BreakerScope::Model, "m1", now));
        assert!(!breakers.is_open(BreakerScope::Provider, "p1", now));
    }

    #[test]
    fn breaker_success_resets_the_streak_and_auth_trips_the_provider() {
        let now = Utc::now();
        let mut breakers = CircuitBreakers::default();
        breakers.observe("m1", "p1", BreakerEvent::AuthFailure, now);
        assert!(breakers.is_open(BreakerScope::Provider, "p1", now));
        assert!(!breakers.is_open(BreakerScope::Model, "m1", now));
        breakers.observe("m1", "p1", BreakerEvent::Success, now);
        assert!(!breakers.is_open(BreakerScope::Provider, "p1", now));
    }

    #[test]
    fn weighted_task_type_handles_mixed_requests() {
        assert_eq!(task_type("write a python function"), "coding");
        assert_eq!(task_type("translate this paragraph"), "translation");
        assert_eq!(task_type("why is this design better?"), "reasoning");
        // "summarise" is the explicit instruction even though the text also
        // contains a code word later.
        assert_eq!(task_type("summarise this code review"), "summarize");
    }

    #[test]
    fn local_free_model_wins_cost_priority() {
        let candidates = vec![
            AutoCandidate {
                is_local: true,
                ..candidate("local", "p1", "llama3.1:8b")
            },
            candidate("cloud", "p2", "gpt-4o-mini"),
        ];
        let mut o = opts("hello");
        o.priority = AutoPriority::Cost;
        let (selected, selection) =
            select_auto_model(&candidates, &HashMap::new(), &o, &[]).expect("select");
        assert_eq!(selected.id, "local");
        assert_eq!(selection.candidate_scores["local"].cost, Some(0.0));
        assert!(selection.reason_codes.contains(&"local.free".to_string()));
    }

    #[test]
    fn summary_route_avoids_a_frontier_reasoner() {
        let candidates = vec![
            AutoCandidate {
                is_local: true,
                ..candidate("local", "p1", "qwen3:8b")
            },
            candidate("strong", "p2", "gpt-4.1"),
        ];
        let mut o = opts("summarise the conversation");
        o.request_kind = RequestKind::Summary;
        let (selected, selection) =
            select_auto_model(&candidates, &HashMap::new(), &o, &[]).expect("select");
        assert_eq!(selected.id, "local");
        assert_eq!(selection.request_kind, "summary");
        assert_eq!(selection.task, "summary");
    }

    #[test]
    fn selection_records_score_breakdown_and_margin() {
        let candidates = vec![
            candidate("strong", "p1", "gpt-4.1"),
            candidate("light", "p1", "gpt-4o-mini"),
        ];
        let mut o = opts("hello");
        o.priority = AutoPriority::Quality;
        let (_, selection) =
            select_auto_model(&candidates, &HashMap::new(), &o, &[]).expect("select");
        assert_eq!(selection.policy_version, POLICY_VERSION);
        assert!(selection.score > 0.0);
        assert!(selection.margin >= 0.0);
        assert_eq!(selection.candidate_scores.len(), 2);
        assert!(selection.runner_up.is_some());
        assert!(selection
            .reason_codes
            .contains(&"selected.best_utility".to_string()));
    }

    #[test]
    fn breaker_cooldown_clears_the_streak() {
        let now = Utc::now();
        let mut breakers = CircuitBreakers::default();
        for _ in 0..3 {
            breakers.observe("m1", "p1", BreakerEvent::Failure, now);
        }
        assert!(breakers.is_open(BreakerScope::Model, "m1", now));
        let after = now + CircuitBreakers::MODEL_COOLDOWN + ChronoDuration::seconds(1);
        assert!(!breakers.is_open(BreakerScope::Model, "m1", after));
        // A fresh failure must not immediately re-trip the half-open model.
        breakers.observe("m1", "p1", BreakerEvent::Failure, after);
        assert!(!breakers.is_open(BreakerScope::Model, "m1", after));
    }
}
