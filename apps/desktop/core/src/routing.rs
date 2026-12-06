//! Provider routing & capability probe.
//!
//! Cost-aware step routing (B9): a Run serves different steps with different
//! model tiers instead of pinning one model for the whole Run.
//!
//! ```text
//! Local  — on-device / LAN runtime (Ollama, LM Studio, …). $0, never leaves
//!          the machine. Best for compression, exploration sweeps, follow-ups.
//! Cheap  — small cloud models (mini / haiku / flash class). Cents per run.
//! Strong — frontier models. Reserved for analysis and the final answer.
//! ```
//!
//! Design notes:
//!
//! - Step classification is a cheap heuristic, not a planner: exploration
//!   sweeps, verification follow-ups and history compression are
//!   cheap-model-friendly (they rephrase or emit read-only calls), while
//!   analysis (Thinking / Plan) and the concluding turns stay on Strong.
//! - Budget pressure *downgrades* tiers before the hard budget gate fires:
//!   token spend vs `token_limit` and monthly spend vs the configured cap both
//!   push routing toward cheaper tiers. Pressure ≥ 0.7 downgrades one tier,
//!   ≥ 0.9 forces the cheapest tier available.
//! - Pure functions only. The engine resolves *availability* (which tier
//!   models are actually configured — Auto runs pre-resolve them at dispatch)
//!   and performs the switch; this module only decides. That keeps routing
//!   unit-testable without a database or a provider registry.

use serde::{Deserialize, Serialize};

use crate::auto::RequestKind;
use crate::mode::Mode;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityState {
    #[default]
    Unknown,
    Supported,
    Unsupported,
}

/// Cost tier one step of a Run may be served by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepTier {
    Local,
    Cheap,
    Strong,
}

impl StepTier {
    pub fn as_str(self) -> &'static str {
        match self {
            StepTier::Local => "local",
            StepTier::Cheap => "cheap",
            StepTier::Strong => "strong",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "local" => Some(Self::Local),
            "cheap" => Some(Self::Cheap),
            "strong" => Some(Self::Strong),
            _ => None,
        }
    }

    /// Cheaper rank first: Local < Cheap < Strong.
    fn rank(self) -> u8 {
        match self {
            StepTier::Local => 0,
            StepTier::Cheap => 1,
            StepTier::Strong => 2,
        }
    }

    /// One step cheaper, saturating at [`StepTier::Local`].
    pub fn downgraded(self) -> Self {
        match self {
            StepTier::Strong => StepTier::Cheap,
            StepTier::Cheap => StepTier::Local,
            StepTier::Local => StepTier::Local,
        }
    }
}

/// One pre-resolved model serving a tier. Resolved by the app layer at
/// dispatch (Auto runs: primary + fallbacks classified by
/// [`classify_candidate`]); the engine only switches between these.
#[derive(Debug, Clone)]
pub struct TierModel {
    pub tier: StepTier,
    pub model_id: String,
    pub provider_id: String,
    pub context_window: u32,
    pub keep_alive: Option<String>,
    /// Task-specific quality priors in a fixed order:
    /// general, coding, reasoning, math, translation, summarize, extraction.
    /// Populated by the app layer from the same prior table Auto uses.
    pub task_quality: [f64; 7],
    /// Decayed success probability in `[0, 1]` (0.5 when unknown).
    pub reliability: f64,
    /// Measured speed bonus in `[-1, 1]` (0 when unknown).
    pub speed: f64,
    /// Estimated USD cost for this turn (0 for local).
    pub cost: f64,
    pub is_local: bool,
}

impl Default for TierModel {
    fn default() -> Self {
        Self {
            tier: StepTier::Cheap,
            model_id: String::new(),
            provider_id: String::new(),
            context_window: 0,
            keep_alive: None,
            task_quality: [0.5; 7],
            reliability: 0.5,
            speed: 0.0,
            cost: 0.0,
            is_local: false,
        }
    }
}

fn task_index(task: &str) -> usize {
    match task {
        "coding" => 1,
        "reasoning" => 2,
        "math" => 3,
        "translation" => 4,
        "summarize" => 5,
        "extraction" => 6,
        _ => 0,
    }
}

fn tier_score(model: &TierModel, task: &str) -> f64 {
    let quality = model.task_quality[task_index(task)];
    // Weight rationale: quality dominates (0.65) because a wrong answer costs
    // more than a slow or pricey one; reliability (0.20) rewards models with a
    // proven success record; speed (0.15, range +/-0.15) breaks near-ties. The
    // cost term is capped at min(cost, 0.10) * 4.0 = max 0.40: a typical turn
    // costs cents ($0.001-$0.05), so the old cap of $0.01 (max 0.04) was always
    // buried under the +/-0.15 speed swing and price never decided. The 0.10
    // cap lets a clearly cheaper rival win close quality contests while still
    // letting a large quality gap justify the frontier model.
    quality * 0.65 + model.reliability * 0.20 + model.speed * 0.15
        - if model.is_local {
            0.0
        } else {
            model.cost.min(0.10) * 4.0
        }
}

/// [`tier_score`] with non-finite inputs replaced by their priors, so ordering
/// models can never silently collapse to `Ordering::Equal` on a NaN
/// comparison. Unknown quality/reliability fall back to 0.5 (the "unknown"
/// prior [`TierModel`] itself uses) and unknown speed to 0.0.
fn sanitized_score(model: &TierModel, task: &str) -> f64 {
    let mut sanitized = model.clone();
    for quality in sanitized.task_quality.iter_mut() {
        if !quality.is_finite() {
            *quality = 0.5;
        }
    }
    if !sanitized.reliability.is_finite() {
        sanitized.reliability = 0.5;
    }
    if !sanitized.speed.is_finite() {
        sanitized.speed = 0.0;
    }
    if !sanitized.cost.is_finite() {
        sanitized.cost = 0.0;
    }
    tier_score(&sanitized, task)
}

/// The base tier for a turn, before budget pressure is applied.
///
/// `steps_taken` is the number of provider turns already served (0 for the
/// first turn). `verification_pending` covers both halves of the strict
/// verification gate: an unconfirmed destructive effect, or changed files the
/// project's own check has not blessed yet. Either way the next turn only has
/// to read something back and report it — no frontier model required.
pub fn base_tier(mode: Mode, steps_taken: u32, verification_pending: bool) -> StepTier {
    if verification_pending {
        return StepTier::Cheap;
    }
    match mode {
        // Analysis is the product: keep it on the strongest model available.
        Mode::Thinking | Mode::Plan => StepTier::Strong,
        // Early agent steps are usually an exploration sweep (reads, greps,
        // listings). Emitting read-only calls needs tool discipline, not
        // reasoning depth.
        Mode::Agent if steps_taken < 2 => StepTier::Cheap,
        // Chat is short-lived; quality first, pressure still downgrades.
        _ => StepTier::Strong,
    }
}

/// Combined budget pressure in `[0, 1]`: the worse of the token-ceiling spend
/// ratio and the monthly-cap spend ratio. Either one approaching 1 means the
/// corresponding hard gate is about to fire.
pub fn budget_pressure(token_ratio: f32, monthly_ratio: f32) -> f32 {
    token_ratio.max(monthly_ratio).clamp(0.0, 1.0)
}

/// Downgrade `base` under `pressure` (see [`budget_pressure`]).
///
/// - `pressure >= 0.9` forces [`StepTier::Local`]: the run is one turn away
///   from a hard stop, so only a $0 model keeps it alive.
/// - `pressure >= 0.7` downgrades one tier: Strong → Cheap → Local.
/// - Below that the base tier stands.
pub fn apply_pressure(base: StepTier, pressure: f32) -> StepTier {
    if pressure >= 0.9 {
        StepTier::Local
    } else if pressure >= 0.7 {
        base.downgraded()
    } else {
        base
    }
}

/// One decision, auditable on the `step_routing` event.
#[derive(Debug, Clone)]
pub struct TierDecision {
    pub base: StepTier,
    pub tier: StepTier,
    pub pressure: f32,
    pub request_kind: RequestKind,
}

impl TierDecision {
    pub fn reason(&self) -> String {
        if self.tier != self.base {
            format!(
                "{} のため予算圧力 {:.0}% で {} → {} にダウングレード",
                self.request_kind.as_str(),
                self.pressure * 100.0,
                self.base.as_str(),
                self.tier.as_str()
            )
        } else {
            format!(
                "{}: {} tier（予算圧力 {:.0}%）",
                self.request_kind.as_str(),
                self.tier.as_str(),
                self.pressure * 100.0
            )
        }
    }
}

/// Classify one provider request.  This is deliberately derived from engine
/// state rather than a model call: it is cheap, deterministic and available on
/// every turn, including retries and verification follow-ups.
pub fn request_kind(steps_taken: u32, verification_pending: bool) -> RequestKind {
    if verification_pending {
        RequestKind::Verification
    } else if steps_taken == 0 {
        RequestKind::Initial
    } else {
        RequestKind::ToolContinue
    }
}

/// Decide the tier for one turn.
pub fn decide_tier(
    mode: Mode,
    steps_taken: u32,
    verification_pending: bool,
    token_ratio: f32,
    monthly_ratio: f32,
) -> TierDecision {
    let base = base_tier(mode, steps_taken, verification_pending);
    let pressure = budget_pressure(token_ratio, monthly_ratio);
    let tier = apply_pressure(base, pressure);
    TierDecision {
        base,
        tier,
        pressure,
        request_kind: request_kind(steps_taken, verification_pending),
    }
}

/// Name fragments that mark the small/cheap cloud class.
///
/// The price table is a small, deliberately stale static list, so a price-only
/// test misclassifies models whose entry is a little above the threshold —
/// `o4-mini` is listed at $1.10/M and was being served on the Strong tier.
/// The model family name is the primary signal; price remains the secondary
/// one for cheap models that do not carry one of these markers.
const CHEAP_NAME_FRAGMENTS: &[&str] = &["mini", "haiku", "flash", "deepseek", "gpt-3.5"];

/// Classify a configured model into a tier.
///
/// A local runtime is always [`StepTier::Local`] (estimated cost zero). For a
/// cloud model the family name is checked first ([`CHEAP_NAME_FRAGMENTS`]),
/// then its listed input price below $1/M. An unlisted cloud model with no
/// cheap marker is Strong: never assume cheap.
pub fn classify_candidate(is_local: bool, model_name: &str) -> StepTier {
    if is_local {
        return StepTier::Local;
    }
    let lowered = model_name.to_ascii_lowercase();
    // "gemini" contains the substring "mini", so a bare fragment test would
    // classify `gemini-2.5-pro` as cheap. Neutralise that one family prefix;
    // its flash variant still matches on "flash".
    let haystack = lowered.replace("gemini", "gem");
    if CHEAP_NAME_FRAGMENTS
        .iter()
        .any(|fragment| haystack.contains(fragment))
    {
        return StepTier::Cheap;
    }
    match crate::pricing::price_for(model_name) {
        Some(price) if price.input_per_million < 1.0 => StepTier::Cheap,
        _ => StepTier::Strong,
    }
}

/// Exact tier lookup. Used for preferences (e.g. the summariser) where
/// falling back to a *more expensive* tier would defeat the purpose.
pub fn tier_model_exact(models: &[TierModel], tier: StepTier) -> Option<TierModel> {
    models.iter().find(|m| m.tier == tier).cloned()
}

/// Pick the model to serve `requested`: exact match first, otherwise the
/// nearest tier by rank distance, ties toward the cheaper tier.
///
/// Returns `None` when no tier model is configured at all (fixed-model runs),
/// in which case the caller keeps the current model.
pub fn select_tier_model(
    requested: StepTier,
    models: &[TierModel],
    task: &str,
) -> Option<TierModel> {
    if models.is_empty() {
        return None;
    }
    if let Some(exact) = models
        .iter()
        .filter(|m| m.tier == requested)
        .max_by(|a, b| sanitized_score(a, task).total_cmp(&sanitized_score(b, task)))
    {
        return Some(exact.clone());
    }
    models
        .iter()
        .min_by_key(|m| {
            let dist = m.tier.rank().abs_diff(requested.rank());
            (dist, m.tier.rank())
        })
        .cloned()
}

/// Tiers acceptable for history-compression turns, in preference order.
///
/// Compression rephrases rather than reasons, so the cheapest configured
/// model does it. Deliberately exact-match only: falling back to Strong here
/// would spend frontier money on the turn that exists to *save* money.
pub const SUMMARY_TIER_PREFERENCE: [StepTier; 2] = [StepTier::Local, StepTier::Cheap];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verification_follow_ups_are_cheap() {
        assert_eq!(
            base_tier(Mode::Agent, 50, true),
            StepTier::Cheap,
            "a read-back turn needs no frontier model"
        );
        assert_eq!(base_tier(Mode::Thinking, 3, true), StepTier::Cheap);
    }

    #[test]
    fn analysis_modes_stay_strong() {
        assert_eq!(base_tier(Mode::Thinking, 0, false), StepTier::Strong);
        assert_eq!(base_tier(Mode::Plan, 5, false), StepTier::Strong);
    }

    #[test]
    fn early_agent_steps_explore_cheap() {
        assert_eq!(base_tier(Mode::Agent, 0, false), StepTier::Cheap);
        assert_eq!(base_tier(Mode::Agent, 1, false), StepTier::Cheap);
        assert_eq!(
            base_tier(Mode::Agent, 2, false),
            StepTier::Strong,
            "later steps decide and conclude"
        );
    }

    #[test]
    fn pressure_downgrades_before_the_hard_gate() {
        assert_eq!(apply_pressure(StepTier::Strong, 0.0), StepTier::Strong);
        assert_eq!(apply_pressure(StepTier::Strong, 0.69), StepTier::Strong);
        assert_eq!(apply_pressure(StepTier::Strong, 0.7), StepTier::Cheap);
        assert_eq!(apply_pressure(StepTier::Cheap, 0.8), StepTier::Local);
        assert_eq!(
            apply_pressure(StepTier::Strong, 0.95),
            StepTier::Local,
            "one turn from a hard stop: only $0 keeps the run alive"
        );
        assert_eq!(apply_pressure(StepTier::Local, 1.0), StepTier::Local);
    }

    #[test]
    fn pressure_takes_the_worse_of_both_spends() {
        assert!((budget_pressure(0.9, 0.1) - 0.9).abs() < f32::EPSILON);
        assert!((budget_pressure(0.1, 0.9) - 0.9).abs() < f32::EPSILON);
        assert_eq!(budget_pressure(2.0, -1.0), 1.0);
    }

    #[test]
    fn local_is_always_local_and_unknown_is_strong() {
        assert_eq!(classify_candidate(true, "gpt-4o"), StepTier::Local);
        assert_eq!(
            classify_candidate(true, "anything-unknown",),
            StepTier::Local
        );
        assert_eq!(classify_candidate(false, "gpt-4o-mini"), StepTier::Cheap);
        assert_eq!(
            classify_candidate(false, "claude-3-5-haiku-latest"),
            StepTier::Cheap
        );
        // Priced at $1.10/M — above the old price-only threshold, but still a
        // "mini" model and therefore a cheap step candidate.
        assert_eq!(classify_candidate(false, "o4-mini"), StepTier::Cheap);
        assert_eq!(
            classify_candidate(false, "gemini-2.5-flash"),
            StepTier::Cheap
        );
        assert_eq!(classify_candidate(false, "gpt-4o"), StepTier::Strong);
        assert_eq!(
            classify_candidate(false, "gemini-2.5-pro"),
            StepTier::Strong
        );
        assert_eq!(
            classify_candidate(false, "some-unlisted-model-xyz"),
            StepTier::Strong,
            "never assume cheap"
        );
    }

    fn tier_model(tier: StepTier, id: &str) -> TierModel {
        TierModel {
            tier,
            model_id: id.to_string(),
            provider_id: "p".to_string(),
            context_window: 128_000,
            keep_alive: None,
            ..Default::default()
        }
    }

    #[test]
    fn exact_match_wins_then_nearest_cheaper() {
        let models = vec![
            tier_model(StepTier::Cheap, "cheap"),
            tier_model(StepTier::Strong, "strong"),
        ];
        assert_eq!(
            select_tier_model(StepTier::Cheap, &models, "general")
                .unwrap()
                .model_id,
            "cheap"
        );
        // Local requested, none configured: nearest is Cheap (dist 1), not Strong.
        assert_eq!(
            select_tier_model(StepTier::Local, &models, "general")
                .unwrap()
                .model_id,
            "cheap"
        );
        // Strong requested, only Cheap configured: serve it rather than stall.
        assert_eq!(
            select_tier_model(
                StepTier::Strong,
                &[tier_model(StepTier::Cheap, "c")],
                "general"
            )
            .unwrap()
            .model_id,
            "c"
        );
        assert!(select_tier_model(StepTier::Strong, &[], "general").is_none());
    }

    #[test]
    fn the_turn_specialist_wins_inside_a_tier() {
        let mut general = tier_model(StepTier::Strong, "general");
        general.task_quality = [0.80, 0.55, 0.55, 0.50, 0.50, 0.50, 0.50];
        let mut coder = tier_model(StepTier::Strong, "coder");
        coder.task_quality = [0.70, 0.92, 0.60, 0.50, 0.50, 0.50, 0.50];
        let models = vec![general, coder];
        assert_eq!(
            select_tier_model(StepTier::Strong, &models, "coding")
                .unwrap()
                .model_id,
            "coder"
        );
        assert_eq!(
            select_tier_model(StepTier::Strong, &models, "general")
                .unwrap()
                .model_id,
            "general"
        );
    }

    #[test]
    fn request_kind_ignores_mode_and_tracks_progress() {
        assert_eq!(request_kind(0, false), crate::auto::RequestKind::Initial);
        assert_eq!(
            request_kind(3, false),
            crate::auto::RequestKind::ToolContinue
        );
        assert_eq!(
            request_kind(50, true),
            crate::auto::RequestKind::Verification
        );
    }

    #[test]
    fn cost_penalty_can_outweigh_the_speed_swing() {
        // Same quality/reliability/speed: the $0.08/turn gap costs
        // 0.08 * 4.0 = 0.32, well above the +/-0.15 speed range, so the
        // cheaper model wins. Under the old $0.01 cap the penalty stalled at
        // 0.04 and price never decided.
        let mut pricey = tier_model(StepTier::Cheap, "pricey");
        pricey.cost = 0.10;
        let mut thrifty = tier_model(StepTier::Cheap, "thrifty");
        thrifty.cost = 0.02;
        assert_eq!(
            select_tier_model(StepTier::Cheap, &[pricey, thrifty], "general")
                .unwrap()
                .model_id,
            "thrifty"
        );
    }

    #[test]
    fn non_finite_scores_fall_back_to_priors_instead_of_tying() {
        let mut nan = tier_model(StepTier::Strong, "nan");
        nan.reliability = f64::NAN;
        nan.speed = f64::INFINITY;
        nan.task_quality = [f64::NAN; 7];
        let mut sane = tier_model(StepTier::Strong, "sane");
        sane.reliability = 0.9;
        // Sanitized: quality 0.5, reliability 0.5, speed 0.0 -> 0.5*0.65 +
        // 0.5*0.20 = 0.425. Sane: 0.5*0.65 + 0.9*0.20 = 0.505, so the sane
        // model must win rather than tie on an `unwrap_or(Equal)` NaN.
        assert_eq!(
            select_tier_model(StepTier::Strong, &[nan, sane], "general")
                .unwrap()
                .model_id,
            "sane"
        );
        assert!(
            (sanitized_score(&tier_model(StepTier::Strong, "x"), "general") - 0.425).abs() < 1e-12
        );
    }

    #[test]
    fn tier_round_trips() {
        for tier in [StepTier::Local, StepTier::Cheap, StepTier::Strong] {
            assert_eq!(StepTier::parse(tier.as_str()), Some(tier));
        }
        assert_eq!(StepTier::parse("frontier"), None);
    }
}
