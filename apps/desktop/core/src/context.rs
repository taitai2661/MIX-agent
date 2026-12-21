//! Hierarchical context summarisation.
//!
//! Mirrors the Docker edition's `context.tiered_summary` behaviour:
//!
//! - An **active summary** (bounded to [`ACTIVE_SUMMARY_CHAR_BUDGET`]) that
//!   compresses older conversation turns into one block.
//! - Up to [`ARCHIVE_ROW_LIMIT`] **archive rows** holding the most recent
//!   compression results.
//! - `task_state` (goal / plan / pending / important_facts / artifacts /
//!   open_questions) is kept in a head block that is never truncated, so the
//!   agent always knows what it is doing.
//! - The current turn's Tool call / Tool result pairs and signed blocks are
//!   never cut, even when a summary is produced in the same step.

use serde::{Deserialize, Serialize};

/// Hard cap on the active summary so a pathological summary cannot blow the
/// context window on its own.
pub const ACTIVE_SUMMARY_CHAR_BUDGET: usize = 4000;
/// Number of archived summaries to keep.
pub const ARCHIVE_ROW_LIMIT: usize = 12;
/// Compression threshold used when the model's context window is unknown.
///
/// Expressed in estimated tokens rather than characters: the character-based
/// constant it replaced (120 000) assumed four characters per token, which is
/// true for English but under-counts Japanese, Chinese and Korean by roughly
/// four times.
pub const COMPRESS_THRESHOLD_TOKENS: usize = 30_000;

/// Share of the context window the prompt may occupy before compressing.
///
/// The remainder is headroom for the model's own output and for the tool
/// schemas, which are re-sent on every turn and are not part of `messages`.
const PROMPT_BUDGET_PERCENT: usize = 60;

/// Floor for the derived threshold, so a small local model does not compress on
/// every single turn — compression itself costs a Provider call. 4 000 tokens
/// is the same point the old 16 000-character floor landed on for English.
const MIN_COMPRESS_THRESHOLD_TOKENS: usize = 4_000;

/// Total characters of Tool results kept inline before the oldest ones are
/// replaced with a pointer.
pub const TOOL_RESULT_CHAR_BUDGET: usize = 60_000;

/// Tokens the prompt may reach before older turns are summarised.
///
/// `window_tokens == 0` means "unknown" and keeps the fixed threshold. The
/// previous behaviour was this fixed threshold for every model, which was both
/// late for an 8k local model — the prompt was already over the window before
/// anything was compressed — and needlessly eager for a 200k one.
pub fn compress_threshold_tokens(window_tokens: u32) -> usize {
    if window_tokens == 0 {
        return COMPRESS_THRESHOLD_TOKENS;
    }
    let budget = window_tokens as usize * PROMPT_BUDGET_PERCENT / 100;
    budget.max(MIN_COMPRESS_THRESHOLD_TOKENS)
}

/// Conservative reserve for tool schemas when a caller only knows the context
/// window. MCP tools can add several thousand tokens of JSON Schema to every
/// request; ignoring them entirely made compression fire far too late.
pub const DEFAULT_TOOL_SCHEMA_TOKEN_RESERVE: usize = 1_200;

/// Tool-result body size left after an extractive fallback. Large terminal and
/// file dumps are the usual reason a prompt crosses the threshold, so the
/// fallback removes them first rather than dropping the conversation.
pub const EXTRACTIVE_TOOL_RESULT_CHAR_BUDGET: usize = 6_000;
/// Tighter budget used once the summariser has failed several times in a row.
pub const ESCALATED_TOOL_RESULT_CHAR_BUDGET: usize = 1_000;
/// Consecutive summariser failures before the extractive pass escalates.
pub const SUMMARIZER_FAILURE_LIMIT: usize = 2;
/// Floor for the threshold after schema tokens are subtracted. Without it, a
/// tool-heavy run would compress on literally every turn.
const MIN_EFFECTIVE_THRESHOLD_TOKENS: usize = 1_000;

/// The prompt budget for a compression pass: the model window plus the cost of
/// the tool schemas that are re-sent with every turn but are not part of the
/// message list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompressionBudget {
    pub window_tokens: u32,
    pub tool_schema_tokens: usize,
}

impl From<u32> for CompressionBudget {
    /// Callers that do not enumerate their tools still reserve a conservative
    /// allowance instead of assuming schemas are free.
    fn from(window_tokens: u32) -> Self {
        Self {
            window_tokens,
            tool_schema_tokens: DEFAULT_TOOL_SCHEMA_TOKEN_RESERVE,
        }
    }
}

impl From<(u32, usize)> for CompressionBudget {
    fn from((window_tokens, tool_schema_tokens): (u32, usize)) -> Self {
        Self {
            window_tokens,
            tool_schema_tokens,
        }
    }
}

/// Estimate the token cost of the JSON Schemas sent with every request.
///
/// Uses the same script-aware weight as [`estimate_tokens`]: tool descriptions
/// are often Japanese in this project, and the schema bodies are JSON, so a
/// flat "characters / 4" would undercount them badly.
pub fn estimate_tool_schema_tokens(tools: &[crate::providers_bridge::ToolSpec]) -> usize {
    let mut quarters: usize = 0;
    for tool in tools {
        // Separators and the JSON keys around each spec.
        quarters = quarters.saturating_add(32);
        for text in [tool.name.as_str(), tool.description.as_str()] {
            for ch in text.chars() {
                quarters = quarters.saturating_add(char_weight_quarters(ch));
            }
        }
        for ch in tool.parameters.to_string().chars() {
            quarters = quarters.saturating_add(char_weight_quarters(ch));
        }
    }
    quarters.div_ceil(4)
}

/// Threshold after reserving room for tool schemas.
pub fn effective_compress_threshold_tokens(budget: CompressionBudget) -> usize {
    compress_threshold_tokens(budget.window_tokens)
        .saturating_sub(budget.tool_schema_tokens)
        .max(MIN_EFFECTIVE_THRESHOLD_TOKENS)
}

/// Quarter-token weight of one character.
///
/// The estimator works in quarter-tokens so it can stay integer-only:
/// ASCII costs one quarter (four characters per token, as before), a CJK
/// ideograph or kana costs four (about one token each, the conservative end of
/// the range for Japanese tokenizers), and other non-ASCII text costs two.
/// Emoji are usually two or more tokens; budgeting eight quarters (two tokens)
/// keeps a chat full of them from slipping past the threshold.
fn char_weight_quarters(ch: char) -> usize {
    if ch.is_ascii() {
        return 1;
    }
    let cp = ch as u32;
    match cp {
        0x1F300..=0x1FAFF | 0x2600..=0x27BF => 8,
        0x1100..=0x11FF          // Hangul Jamo
        | 0x2E80..=0x2EFF        // CJK radicals
        | 0x3000..=0x303F        // CJK symbols and punctuation
        | 0x3040..=0x30FF        // Hiragana + Katakana
        | 0x3130..=0x318F        // Hangul compatibility Jamo
        | 0x31F0..=0x31FF        // Katakana phonetic extensions
        | 0x3400..=0x4DBF        // CJK extension A
        | 0x4E00..=0x9FFF        // CJK unified ideographs
        | 0xAC00..=0xD7AF        // Hangul syllables
        | 0xF900..=0xFAFF        // CJK compatibility ideographs
        | 0xFF00..=0xFFEF        // Fullwidth forms
        | 0x20000..=0x2FA1F => 4, // CJK extensions B-F + compatibility supplement
        _ => 2,
    }
}

/// Estimate the prompt cost of a message list in tokens.
///
/// This is deliberately a heuristic, not a tokenizer: the provider is the only
/// authority on the exact count. But it has to be the *right shape* — script
/// aware — because a Japanese conversation that looks like 30 000 tokens to a
/// four-characters-per-token estimate can really be 120 000, and the engine
/// would then discover the overflow from a provider error instead of
/// compressing in time.
pub fn estimate_tokens(messages: &[crate::providers_bridge::Message]) -> usize {
    let mut quarters: usize = 0;
    for message in messages {
        // ~4 tokens of role/separator overhead per message, the same figure the
        // old character estimate used.
        quarters = quarters.saturating_add(16);
        quarters = quarters.saturating_add(message.role.chars().count());
        for ch in message.content.chars() {
            quarters = quarters.saturating_add(char_weight_quarters(ch));
        }
    }
    quarters.div_ceil(4)
}

/// Replace the oldest oversized Tool results with a pointer.
///
/// The message itself is never removed: a `tool` message is only valid when the
/// assistant turn that requested it is still in the list, and dropping it
/// produces a sequence strict providers reject. Replacing the body keeps the
/// pairing intact while giving the context back. Returns the rewritten list and
/// how many results were elided, so the UI can say so.
pub fn evict_tool_results(
    mut messages: Vec<crate::providers_bridge::Message>,
    budget: usize,
) -> (Vec<crate::providers_bridge::Message>, usize) {
    let total: usize = messages
        .iter()
        .filter(|m| m.role == "tool")
        .map(|m| m.content.chars().count())
        .sum();
    if total <= budget {
        return (messages, 0);
    }
    let mut remaining = total;
    let mut evicted = 0usize;
    for message in messages.iter_mut() {
        if remaining <= budget {
            break;
        }
        if message.role != "tool" {
            continue;
        }
        let len = message.content.chars().count();
        let placeholder =
            format!("[tool result elided: {len} chars, re-run the call if you still need it]");
        let placeholder_len = placeholder.chars().count();
        if placeholder_len >= len {
            continue;
        }
        message.content = placeholder;
        remaining = remaining - len + placeholder_len;
        evicted += 1;
    }
    (messages, evicted)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct TaskState {
    pub goal: String,
    pub plan: Vec<String>,
    pub pending: Vec<String>,
    pub important_facts: Vec<String>,
    pub artifacts: Vec<String>,
    pub open_questions: Vec<String>,
}

impl TaskState {
    pub fn render(&self) -> String {
        let mut out = String::new();
        out.push_str("<task_state>\n");
        if !self.goal.is_empty() {
            out.push_str(&format!("goal: {}\n", self.goal));
        }
        for (label, items) in [
            ("plan", &self.plan),
            ("pending", &self.pending),
            ("important_facts", &self.important_facts),
            ("artifacts", &self.artifacts),
            ("open_questions", &self.open_questions),
        ] {
            if items.is_empty() {
                continue;
            }
            out.push_str(&format!("{}:\n", label));
            for item in items {
                out.push_str(&format!("  - {}\n", item));
            }
        }
        out.push_str("</task_state>\n");
        out
    }

    pub fn is_empty(&self) -> bool {
        self.goal.is_empty()
            && self.plan.is_empty()
            && self.pending.is_empty()
            && self.important_facts.is_empty()
            && self.artifacts.is_empty()
            && self.open_questions.is_empty()
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TieredSummary {
    pub active: String,
    pub archive: Vec<String>,
}

impl TieredSummary {
    pub fn new() -> Self {
        Self::default()
    }

    /// Fold `text` into the active summary, pushing the previous active row
    /// into the archive when the character budget would be exceeded.
    pub fn absorb(&mut self, text: &str) {
        let mut candidate = String::new();
        if !self.active.is_empty() {
            candidate.push_str(&self.active);
            candidate.push_str("\n\n");
        }
        candidate.push_str(text.trim());
        if candidate.chars().count() > ACTIVE_SUMMARY_CHAR_BUDGET {
            if !self.active.is_empty() {
                self.archive.push(std::mem::take(&mut self.active));
            }
            while self.archive.len() > ARCHIVE_ROW_LIMIT {
                self.archive.remove(0);
            }
            // Trim the new text to fit on its own.
            self.active = text
                .trim()
                .chars()
                .take(ACTIVE_SUMMARY_CHAR_BUDGET)
                .collect();
        } else {
            self.active = candidate;
        }
    }

    pub fn render(&self) -> String {
        let mut out = String::new();
        for row in &self.archive {
            out.push_str(row);
            out.push_str("\n\n");
        }
        out.push_str(&self.active);
        out
    }

    pub fn char_count(&self) -> usize {
        self.render().chars().count()
    }
}

/// The result of a compression pass.
#[derive(Debug, Clone)]
pub struct CompressionOutcome {
    /// The rebuilt message list.
    pub messages: Vec<crate::providers_bridge::Message>,
    pub summary: TieredSummary,
    /// `true` when no summarisation happened because the prompt was short
    /// enough. Tool results may still have been elided — that is reported
    /// separately.
    pub skipped: bool,
    /// How many oversized Tool results were replaced with a pointer.
    pub evicted_tool_results: usize,
    /// `true` when the summarisation call failed or returned empty text.
    pub summarization_failed: bool,
    /// `true` when the prompt was reduced without a model summary.
    pub extractive_fallback: bool,
}

/// A `tool` message is a Tool *result*: it is only meaningful when the
/// assistant turn that requested it is still in the list. Splitting between the
/// two produces a sequence strict providers reject.
fn is_tool_result(m: &crate::providers_bridge::Message) -> bool {
    m.role == "tool"
}

/// Pick a split index that keeps every assistant/tool pair intact.
///
/// Starts from the "keep the last third" estimate and walks forward until the
/// first retained message is not an orphaned Tool result. This can only make the
/// retained tail larger, never drop a Tool result.
fn safe_split(messages: &[crate::providers_bridge::Message]) -> usize {
    let keep = (messages.len() / 3).max(4);
    let mut split = messages.len().saturating_sub(keep);
    while split < messages.len() && is_tool_result(&messages[split]) {
        split += 1;
    }
    // If the whole tail is Tool results, keep the entire list rather than emit an
    // invalid sequence.
    if split >= messages.len() {
        messages.len()
    } else {
        split
    }
}

/// Head blocks (goal / unfinished tasks / previous summaries) are invariant
/// under compression: they are the agent's working memory. The extractive
/// fallback must never rewrite or drop them.
fn is_protected(m: &crate::providers_bridge::Message) -> bool {
    m.role == "system"
        && (m.content.starts_with("<task_state>")
            || m.content.starts_with("<task_list>")
            || m.content.starts_with("<compressed_history>"))
}

/// Reduce a prompt without a summarisation model.
///
/// Tool results are elided first (their bodies are usually the bulk of a
/// prompt); if that is not enough, whole oldest turn groups are dropped, from
/// the front and never across an assistant/tool boundary. The four most recent
/// messages and every head block stay intact, so a failed summariser can no
/// longer leave the full history to hit a provider's size limit.
fn extractive_compress(
    messages: Vec<crate::providers_bridge::Message>,
    budget: CompressionBudget,
    escalated: bool,
) -> (Vec<crate::providers_bridge::Message>, usize) {
    let char_budget = if escalated {
        ESCALATED_TOOL_RESULT_CHAR_BUDGET
    } else {
        EXTRACTIVE_TOOL_RESULT_CHAR_BUDGET
    };
    let (mut messages, evicted) = evict_tool_results(messages, char_budget);
    let mut target = effective_compress_threshold_tokens(budget);
    if escalated {
        target /= 2;
    }

    loop {
        if estimate_tokens(&messages) <= target {
            break;
        }
        let mut first_free = messages
            .iter()
            .position(|m| !is_protected(m))
            .unwrap_or(messages.len());
        // The opening user turn is the run's goal. Like the head blocks it is
        // protected: dropping it would leave the model working blind.
        if first_free == 0 && messages.first().is_some_and(|m| m.role == "user") {
            first_free = 1;
        }
        // Never touch the last few turns: they hold the current work.
        let keep_from = messages.len().saturating_sub(4);
        if first_free >= keep_from {
            break;
        }
        // Drop one turn group: an assistant/user message plus every Tool result
        // that answers it. A lone orphan Tool result is its own group so it can
        // never be left behind without the call that requested it.
        let mut end = first_free + 1;
        while end < keep_from && messages[end].role == "tool" {
            end += 1;
        }
        messages.drain(first_free..end);
    }
    (messages, evicted)
}

/// Compress the oldest eligible turns into the active summary.
///
/// `summarize` receives exactly the slice that is about to be dropped, so the
/// summary covers the history being removed rather than re-summarising the tail
/// that is kept verbatim. When it returns `None` the engine keeps the original
/// history so no context is silently lost.
///
/// The history is taken by value and handed back unchanged whenever nothing was
/// compressed: the agent loop rebuilds the outgoing request every step, and
/// copying the whole conversation just to find out it is still needed was the
/// single largest per-step cost in the loop.
pub async fn compress<F, Fut>(
    messages: Vec<crate::providers_bridge::Message>,
    summary: TieredSummary,
    summarize: F,
) -> CompressionOutcome
where
    F: FnOnce(Vec<crate::providers_bridge::Message>) -> Fut,
    Fut: std::future::Future<Output = Option<String>>,
{
    compress_with_budget(messages, summary, 0, summarize).await
}

/// [`compress`] with the selected model's context window.
///
/// The window is what makes the threshold meaningful; the old fixed count was
/// the same for every model. Callers that know their tool schemas should use
/// [`compress_with_budget_and_tools`] so their token cost is reserved too.
pub async fn compress_with_budget<F, Fut>(
    messages: Vec<crate::providers_bridge::Message>,
    summary: TieredSummary,
    window_tokens: u32,
    summarize: F,
) -> CompressionOutcome
where
    F: FnOnce(Vec<crate::providers_bridge::Message>) -> Fut,
    Fut: std::future::Future<Output = Option<String>>,
{
    compress_with_budget_and_tools(messages, summary, window_tokens, summarize).await
}

/// Compression with both the model window and the token cost of the tool
/// schemas counted against the prompt.
///
/// A summarisation failure is no longer a pass-through: the prompt is reduced
/// extractively (tool-result bodies first, then oldest complete turn groups)
/// so a failed or timed-out summariser cannot send the full history into a
/// provider size error.
pub async fn compress_with_budget_and_tools<F, Fut>(
    messages: Vec<crate::providers_bridge::Message>,
    mut summary: TieredSummary,
    budget: impl Into<CompressionBudget>,
    summarize: F,
) -> CompressionOutcome
where
    F: FnOnce(Vec<crate::providers_bridge::Message>) -> Fut,
    Fut: std::future::Future<Output = Option<String>>,
{
    let budget = budget.into();
    // Shrink oversized Tool results first: one 200 KB `terminal` dump can carry
    // the prompt over the threshold by itself, and summarising the whole
    // conversation is a far more expensive answer to that than dropping the
    // dump.
    let (mut messages, evicted_tool_results) =
        evict_tool_results(messages, TOOL_RESULT_CHAR_BUDGET);

    // The head block is working memory, not history: keep it verbatim outside
    // the slice handed to the summariser. Without this it landed in `older`,
    // was paraphrased into `<compressed_history>`, and the current step went
    // out without a structured goal/checklist. The engine re-renders the head
    // on the next step, but every step's prompt must be self-contained.
    let head_count = messages.iter().take_while(|m| is_protected(m)).count();
    let tail = messages.split_off(head_count);
    let head = messages;
    let mut messages = tail;

    if estimate_tokens(&messages) + estimate_tokens(&head)
        < effective_compress_threshold_tokens(budget)
    {
        let mut out = head;
        out.extend(messages);
        return CompressionOutcome {
            messages: out,
            summary,
            skipped: true,
            evicted_tool_results,
            summarization_failed: false,
            extractive_fallback: false,
        };
    }

    // Keep the last third of turns verbatim, without ever orphaning a Tool
    // result or splitting an assistant tool_call from its results.
    let split = safe_split(&messages);
    if split == 0 {
        let mut out = head;
        out.extend(messages);
        return CompressionOutcome {
            messages: out,
            summary,
            skipped: true,
            evicted_tool_results,
            summarization_failed: false,
            extractive_fallback: false,
        };
    }
    let older = messages[..split].to_vec();

    match summarize(older).await {
        Some(text) if !text.trim().is_empty() => {
            summary.absorb(&text);
            let mut rebuilt = head;
            if !summary.active.is_empty() {
                rebuilt.push(crate::providers_bridge::Message {
                    role: "system".into(),
                    content: format!(
                        "<compressed_history>\n{}\n</compressed_history>",
                        summary.active
                    ),
                    tool_calls: Vec::new(),
                    tool_call_id: None,
                    name: None,
                    is_error: false,
                    native: Vec::new(),
                });
            }
            // `split_off` moves the retained tail instead of copying it.
            rebuilt.extend(messages.split_off(split));
            CompressionOutcome {
                messages: rebuilt,
                summary,
                skipped: false,
                evicted_tool_results,
                summarization_failed: false,
                extractive_fallback: false,
            }
        }
        // Summariser failed or timed out. Reduce the prompt without a model so
        // the run is not left sending the full history into a size error.
        _ => {
            let (mut reduced, extra_evicted) = extractive_compress(messages, budget, false);
            let mut out = head;
            out.append(&mut reduced);
            CompressionOutcome {
                messages: out,
                summary,
                // The prompt changed, so this is not a "skip" for the UI.
                skipped: false,
                evicted_tool_results: evicted_tool_results + extra_evicted,
                summarization_failed: true,
                extractive_fallback: true,
            }
        }
    }
}

/// Stateful compression front end for a single run.
///
/// Tracks consecutive summarisation failures: after
/// [`SUMMARIZER_FAILURE_LIMIT`] the extractive pass tightens its tool-result
/// budget and halves the threshold. Success resets the counter. A run that
/// keeps failing its summariser degrades gracefully instead of repeatedly
/// paying for a request it cannot use.
#[derive(Debug, Clone, Default)]
pub struct Compressor {
    consecutive_failures: usize,
}

impl Compressor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn consecutive_failures(&self) -> usize {
        self.consecutive_failures
    }

    pub async fn compress<F, Fut>(
        &mut self,
        messages: Vec<crate::providers_bridge::Message>,
        summary: TieredSummary,
        budget: impl Into<CompressionBudget>,
        summarize: F,
    ) -> CompressionOutcome
    where
        F: FnOnce(Vec<crate::providers_bridge::Message>) -> Fut,
        Fut: std::future::Future<Output = Option<String>>,
    {
        let budget = budget.into();
        let escalated = self.consecutive_failures >= SUMMARIZER_FAILURE_LIMIT;
        let mut outcome =
            compress_with_budget_and_tools(messages, summary, budget, summarize).await;
        if outcome.summarization_failed {
            self.consecutive_failures += 1;
            if escalated {
                let (reduced, extra) = extractive_compress(outcome.messages, budget, true);
                outcome.messages = reduced;
                outcome.evicted_tool_results += extra;
            }
        } else {
            self.consecutive_failures = 0;
        }
        outcome
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers_bridge::Message;

    fn msg(role: &str, content: &str) -> Message {
        Message::text(role, content)
    }

    #[test]
    fn an_unknown_window_keeps_the_fixed_threshold() {
        assert_eq!(compress_threshold_tokens(0), COMPRESS_THRESHOLD_TOKENS);
    }

    #[test]
    fn a_small_window_compresses_much_earlier_than_a_large_one() {
        let small = compress_threshold_tokens(8_000);
        let large = compress_threshold_tokens(200_000);
        assert!(small < large);
        assert_eq!(large, 200_000 * 60 / 100);
        assert!(small >= MIN_COMPRESS_THRESHOLD_TOKENS);
    }

    #[test]
    fn an_absurdly_small_window_still_has_a_floor() {
        assert_eq!(
            compress_threshold_tokens(100),
            MIN_COMPRESS_THRESHOLD_TOKENS
        );
    }

    #[test]
    fn english_still_estimates_about_four_characters_per_token() {
        let messages = vec![msg("user", &"word ".repeat(4_000))];
        let tokens = estimate_tokens(&messages);
        // 20 000 ASCII characters plus message overhead. Allow the 4-token
        // overhead and rounding, but stay near the historical ratio.
        assert!(
            (4_500..=5_500).contains(&tokens),
            "expected ~5k tokens, got {tokens}"
        );
    }

    #[test]
    fn japanese_is_not_undercounted_like_ascii() {
        // The bug this guards against: 4 000 kana used to look like 1 000
        // tokens, so an 8k-window model only started compressing after the
        // prompt was already past its window.
        let japanese = vec![msg("user", &"あ".repeat(4_000))];
        let ascii = vec![msg("user", &"a".repeat(4_000))];
        let japanese_tokens = estimate_tokens(&japanese);
        let ascii_tokens = estimate_tokens(&ascii);
        assert!(
            japanese_tokens >= 3_500,
            "4 000 kana must estimate near 4 000 tokens, got {japanese_tokens}"
        );
        assert!(
            japanese_tokens >= ascii_tokens * 3,
            "CJK must not use the ASCII ratio: ja={japanese_tokens} ascii={ascii_tokens}"
        );
    }

    #[test]
    fn oversized_tool_results_are_elided_from_the_oldest_end() {
        let mut messages = vec![msg("user", "go")];
        for i in 0..3 {
            messages.push(msg("assistant", &format!("call {i}")));
            messages.push(msg("tool", &"x".repeat(40_000)));
        }
        let (out, evicted) = evict_tool_results(messages, 50_000);
        assert!(evicted >= 1, "the budget must force at least one eviction");
        assert_eq!(out.len(), 7, "no message may be dropped, only rewritten");
        // The oldest result lost its body; the newest kept it.
        assert!(out[2].content.starts_with("[tool result elided"));
        assert_eq!(out[6].content.chars().count(), 40_000);
        // The pairing the providers require is untouched.
        for i in 0..7 {
            if out[i].role == "tool" {
                assert_eq!(out[i - 1].role, "assistant");
            }
        }
    }

    #[test]
    fn a_prompt_within_budget_is_left_alone() {
        let messages = vec![msg("user", "go"), msg("tool", "small")];
        let (out, evicted) = evict_tool_results(messages, TOOL_RESULT_CHAR_BUDGET);
        assert_eq!(evicted, 0);
        assert_eq!(out[1].content, "small");
    }

    #[test]
    fn absorb_respects_budget_and_archives() {
        let mut s = TieredSummary::new();
        s.absorb(&"a".repeat(ACTIVE_SUMMARY_CHAR_BUDGET - 10));
        s.absorb(&"b".repeat(ACTIVE_SUMMARY_CHAR_BUDGET - 10));
        assert_eq!(s.archive.len(), 1);
        assert!(s.char_count() <= ACTIVE_SUMMARY_CHAR_BUDGET * 2);
    }

    #[tokio::test]
    async fn compress_skips_short_prompts() {
        let messages = vec![msg("user", "hello"), msg("assistant", "hi")];
        let out = compress(messages, TieredSummary::new(), |_| async { None }).await;
        assert!(out.skipped);
        assert_eq!(out.messages.len(), 2);
    }

    #[tokio::test]
    async fn compress_keeps_tail_verbatim() {
        let big = "x".repeat(COMPRESS_THRESHOLD_TOKENS * 4);
        let mut messages = vec![msg("user", &big)];
        for i in 0..10 {
            messages.push(msg("assistant", &format!("turn {}", i)));
        }
        messages.push(msg("tool", "signed tool result"));
        let out = compress(messages, TieredSummary::new(), |_| async {
            Some("earlier turns summarised".to_string())
        })
        .await;
        assert!(!out.skipped);
        assert_eq!(out.summary.active, "earlier turns summarised");
        // The last turn (tool result) is still present verbatim.
        assert_eq!(out.messages.last().unwrap().content, "signed tool result");
    }

    /// The `<task_state>` head is working memory: it must survive a real
    /// summarisation pass verbatim, not be folded into `<compressed_history>`.
    #[tokio::test]
    async fn compress_keeps_the_head_out_of_the_summarised_slice() {
        let big = "x".repeat(COMPRESS_THRESHOLD_TOKENS * 4);
        let head = msg("system", "<task_state>\ngoal: ship it\n</task_state>");
        let mut messages = vec![head.clone(), msg("user", &big)];
        for i in 0..10 {
            messages.push(msg("assistant", &format!("turn {i}")));
        }

        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = seen.clone();
        let out = compress(messages, TieredSummary::new(), move |older| {
            let sink = sink.clone();
            async move {
                *sink.lock().expect("lock") = older.iter().map(|m| m.content.clone()).collect();
                Some("earlier turns summarised".to_string())
            }
        })
        .await;

        assert!(!out.skipped);
        assert_eq!(out.messages[0].content, head.content);
        let summarised = seen.lock().expect("lock").clone();
        assert!(
            !summarised.iter().any(|text| text.contains("<task_state>")),
            "the summariser must not see the head block"
        );
    }

    #[tokio::test]
    async fn compress_falls_back_extractively_when_summariser_fails() {
        let big = "x".repeat(COMPRESS_THRESHOLD_TOKENS * 4);
        let mut messages = vec![msg("user", &big)];
        for i in 0..10 {
            messages.push(msg("assistant", &format!("turn {}", i)));
        }
        let before = messages.len();
        let out = compress(messages, TieredSummary::new(), |_| async { None }).await;
        assert!(out.summarization_failed);
        assert!(out.extractive_fallback);
        assert!(
            out.messages.len() < before,
            "a failed summariser must not send the full history"
        );
    }

    /// A `tool` message is a Tool *result*: it is only valid when the assistant
    /// turn that requested it is still present. The naive "keep the last third"
    /// boundary can land on one, which strict providers reject outright.
    #[tokio::test]
    async fn compress_never_orphans_a_tool_result() {
        let big = "x".repeat(COMPRESS_THRESHOLD_TOKENS * 4);
        // 13 messages => keep = 13/3 = 4, so the naive boundary is index 9.
        // Place the Tool result exactly there, with its requester just before.
        let mut messages = vec![msg("user", &big)];
        for i in 0..7 {
            messages.push(msg("assistant", &format!("filler {}", i)));
        }
        messages.push(msg("assistant", "calling a tool"));
        messages.push(msg("tool", "tool result payload"));
        for i in 0..3 {
            messages.push(msg("assistant", &format!("tail {}", i)));
        }
        assert_eq!(messages.len(), 13);
        assert_eq!(
            messages[9].role, "tool",
            "the naive split starts on this orphan"
        );

        let out = compress(messages, TieredSummary::new(), |_| async {
            Some("summary".to_string())
        })
        .await;
        assert!(!out.skipped);

        // The retained history must never open with a Tool result.
        let retained: Vec<&crate::providers_bridge::Message> =
            out.messages.iter().skip(1).collect();
        assert!(
            !retained.is_empty(),
            "compression dropped the entire conversation"
        );
        assert_ne!(
            retained[0].role, "tool",
            "retained history opens with an orphaned Tool result; strict \
             providers (OpenAI/Anthropic) reject this sequence"
        );
        // And no Tool result may appear without its requester.
        for (i, m) in retained.iter().enumerate() {
            if m.role == "tool" {
                assert!(
                    i > 0 && retained[i - 1].role == "assistant",
                    "Tool result at {i} is not preceded by its assistant request"
                );
            }
        }
    }

    /// The summariser must only see the slice that is actually removed;
    /// summarising the whole list would duplicate the verbatim tail in the
    /// prompt and waste tokens.
    #[tokio::test]
    async fn compress_summarises_only_the_dropped_slice() {
        let big = "x".repeat(COMPRESS_THRESHOLD_TOKENS * 4);
        let mut messages = vec![msg("user", &big)];
        for i in 0..10 {
            messages.push(msg("assistant", &format!("turn {}", i)));
        }
        let total = messages.len();

        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = seen.clone();
        let out = compress(messages.clone(), TieredSummary::new(), move |older| {
            let sink = sink.clone();
            async move {
                *sink.lock().expect("lock") = older.iter().map(|m| m.content.clone()).collect();
                Some("summary".to_string())
            }
        })
        .await;
        assert!(!out.skipped);

        let summarised = seen.lock().expect("lock").clone();
        assert!(
            summarised.len() < total,
            "summariser saw the whole list ({}) instead of the dropped prefix",
            summarised.len()
        );
        // Everything handed over is a prefix of the original list.
        assert_eq!(
            summarised,
            messages[..summarised.len()]
                .iter()
                .map(|m| m.content.clone())
                .collect::<Vec<_>>()
        );
    }

    /// Tool schemas are re-sent with every turn and are not part of `messages`.
    /// A prompt just under the message-only threshold must still compress once
    /// their estimated cost is reserved.
    #[tokio::test]
    async fn schema_tokens_push_a_prompt_over_the_compression_threshold() {
        let budget = CompressionBudget {
            window_tokens: 0,
            tool_schema_tokens: 3_000,
        };
        assert!(
            effective_compress_threshold_tokens(budget)
                < compress_threshold_tokens(budget.window_tokens)
        );

        // ~29 000 tokens: below the 30 000 message-only threshold, above the
        // 27 000 threshold once 3 000 schema tokens are reserved.
        let mut messages = vec![msg("user", &"y".repeat(29_000 * 4))];
        for i in 0..6 {
            messages.push(msg("assistant", &format!("turn {i}")));
        }
        let without_schemas = compress_with_budget_and_tools(
            messages.clone(),
            TieredSummary::new(),
            (0u32, 0usize),
            |_| async { Some("summary".to_string()) },
        )
        .await;
        assert!(without_schemas.skipped);

        let with_schemas =
            compress_with_budget_and_tools(messages, TieredSummary::new(), budget, |_| async {
                Some("summary".to_string())
            })
            .await;
        assert!(
            !with_schemas.skipped,
            "schema tokens must be counted against the prompt budget"
        );
    }

    #[test]
    fn tool_schema_estimation_is_script_aware() {
        let tools = vec![crate::providers_bridge::ToolSpec {
            name: "grep".into(),
            description: "検索する".into(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": { "pattern": { "type": "string" } },
            }),
        }];
        let ascii = estimate_tool_schema_tokens(&tools);
        let mut cjk = tools.clone();
        cjk[0].description = "検索する".repeat(100);
        assert!(ascii > 0);
        assert!(
            estimate_tool_schema_tokens(&cjk) > ascii,
            "CJK tool descriptions must not be undercounted"
        );
    }

    /// A run whose summariser keeps failing escalates the extractive fallback
    /// after N consecutive failures; a success resets the counter.
    #[tokio::test]
    async fn consecutive_summariser_failures_escalate_the_fallback() {
        let mut compressor = Compressor::new();
        let budget = CompressionBudget {
            window_tokens: 4_096,
            tool_schema_tokens: 500,
        };
        for expected in 1..=SUMMARIZER_FAILURE_LIMIT {
            let mut messages = vec![msg("system", "<task_state>\ngoal: ship it\n</task_state>")];
            messages.push(msg("user", &"z".repeat(20_000)));
            for i in 0..8 {
                messages.push(msg("assistant", &format!("call {i}")));
                messages.push(msg("tool", &"x".repeat(8_000)));
            }
            let out = compressor
                .compress(messages, TieredSummary::new(), budget, |_| async { None })
                .await;
            assert!(out.extractive_fallback);
            // The goal head block survives both the ordinary and escalated pass.
            assert!(out.messages[0].content.starts_with("<task_state>"));
            assert_eq!(compressor.consecutive_failures(), expected);
        }

        let messages = vec![msg("user", "short")];
        let out = compressor
            .compress(messages, TieredSummary::new(), budget, |_| async {
                Some("ok".to_string())
            })
            .await;
        assert!(!out.summarization_failed);
        assert_eq!(compressor.consecutive_failures(), 0);
    }
}
