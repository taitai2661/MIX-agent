//! Approximate per-token pricing, for the budget card and the Run summary.
//!
//! Deliberately a small static table rather than a fetched catalogue. The
//! number is presented as an estimate, and a stale-but-honest table that costs
//! nothing to consult beats a network dependency in the middle of a Run. An
//! unlisted model reports `None` rather than a guess — silently pricing a local
//! Ollama model as GPT-4o would be worse than showing no figure at all.

use std::sync::{OnceLock, RwLock};

use mixd_providers::Usage;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ModelPrice {
    pub input_per_million: f64,
    pub output_per_million: f64,
}

/// Provider-specific cache rates, in USD per million tokens.
///
/// `None` means "bill this bucket at the model's plain input rate", which is
/// the conservative fallback for a provider whose cache pricing is unknown.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct CachePrice {
    #[serde(default)]
    pub read_per_million: Option<f64>,
    #[serde(default)]
    pub write_per_million: Option<f64>,
}

/// A runtime cache-rate override, keyed by provider and a wire-model fragment.
///
/// `provider: None` applies to every provider. The longest matching model
/// fragment wins, and an explicit provider match beats a wildcard.
#[derive(Debug, Clone, PartialEq)]
pub struct CacheRateOverride {
    pub provider: Option<String>,
    pub model_fragment: String,
    pub price: CachePrice,
}

static CACHE_OVERRIDES: OnceLock<RwLock<Vec<CacheRateOverride>>> = OnceLock::new();

fn cache_overrides() -> &'static RwLock<Vec<CacheRateOverride>> {
    CACHE_OVERRIDES.get_or_init(|| RwLock::new(Vec::new()))
}

/// Register (or replace) a per-provider/model cache price.
///
/// A caller that knows its deployment's negotiated rates can call this at
/// startup; the built-in table below is only a default.
pub fn register_cache_rate(provider: Option<&str>, model_fragment: &str, price: CachePrice) {
    // A poisoned lock here carries no invariant: the table is only rates. Recover
    // the guard instead of turning a pricing lookup into a panic.
    let mut list = cache_overrides()
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    list.retain(|entry| {
        entry.provider.as_deref() != provider || entry.model_fragment != model_fragment
    });
    list.push(CacheRateOverride {
        provider: provider.map(str::to_string),
        model_fragment: model_fragment.to_string(),
        price,
    });
}

/// Remove all runtime overrides, restoring the built-in table.
pub fn clear_cache_rates() {
    cache_overrides()
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clear();
}

/// Built-in cache prices: `(provider id, model fragment, read $/M, write $/M)`.
///
/// Providers that bill cache reads at a discount (Anthropic, OpenAI) are listed
/// explicitly. Providers without a well-known cache rate fall back to the
/// model's input rate rather than being priced as zero.
const PROVIDER_CACHE_PRICES: &[(&str, &str, f64, f64)] = &[
    ("anthropic", "claude-opus-4", 1.50, 18.75),
    ("anthropic", "claude-sonnet-4", 0.30, 3.75),
    ("anthropic", "claude-3-5-haiku", 0.08, 1.00),
    ("openai", "gpt-4o-mini", 0.075, 0.15),
    ("openai", "gpt-4o", 1.25, 2.50),
    ("openai", "gpt-4.1-mini", 0.20, 0.40),
    ("openai", "gpt-4.1", 1.00, 2.00),
];

/// Cache price for `provider` / `model`, from runtime overrides first and then
/// the built-in table. A poisoned lock is treated as "no override": pricing an
/// estimate must never take down a run.
pub fn cache_price_for(provider: &str, model: &str) -> CachePrice {
    let name = model.to_ascii_lowercase();
    let provider_name = provider.to_ascii_lowercase();
    if let Ok(list) = cache_overrides().read() {
        if let Some(best) = list
            .iter()
            .filter(|entry| {
                name.contains(&entry.model_fragment.to_ascii_lowercase())
                    && entry
                        .provider
                        .as_ref()
                        .is_none_or(|p| p.eq_ignore_ascii_case(&provider_name))
            })
            .max_by_key(|entry| (entry.provider.is_some(), entry.model_fragment.len()))
        {
            return best.price;
        }
    }
    PROVIDER_CACHE_PRICES
        .iter()
        .filter(|(p, fragment, _, _)| {
            provider_name.eq_ignore_ascii_case(p) && name.contains(fragment)
        })
        .max_by_key(|(_, fragment, _, _)| fragment.len())
        .map(|(_, _, read, write)| CachePrice {
            read_per_million: Some(*read),
            write_per_million: Some(*write),
        })
        .unwrap_or_default()
}

/// `(model name fragment, input $/M, output $/M)`.
///
/// Matched as a substring of the wire model name, longest fragment first, so
/// `gpt-4o-mini` is not priced as `gpt-4o`.
const PRICES: &[(&str, f64, f64)] = &[
    ("claude-opus-4", 15.0, 75.0),
    ("claude-sonnet-4", 3.0, 15.0),
    ("claude-3-5-haiku", 0.80, 4.0),
    ("gpt-4o-mini", 0.15, 0.60),
    ("gpt-4o", 2.50, 10.0),
    ("gpt-4.1-mini", 0.40, 1.60),
    ("gpt-4.1", 2.00, 8.00),
    ("o4-mini", 1.10, 4.40),
    ("o3", 2.00, 8.00),
    ("gemini-2.5-pro", 1.25, 10.0),
    ("gemini-2.5-flash", 0.30, 2.50),
    ("deepseek", 0.27, 1.10),
];

/// The price for a model, or `None` when it is not in the table.
pub fn price_for(model: &str) -> Option<ModelPrice> {
    let name = model.to_ascii_lowercase();
    PRICES
        .iter()
        .filter(|(fragment, _, _)| name.contains(fragment))
        .max_by_key(|(fragment, _, _)| fragment.len())
        .map(|(_, input, output)| ModelPrice {
            input_per_million: *input,
            output_per_million: *output,
        })
}

/// Estimated cost of `usage` on `model`, with cache tokens at the input rate.
///
/// Kept for callers that do not know the provider; the run engine uses
/// [`estimate_cost_usd_for`] so cached tokens get their provider's real rate.
pub fn estimate_cost_usd(model: &str, usage: &Usage) -> Option<f64> {
    estimate_cost_usd_with_rates(model, usage, CachePrice::default())
}

/// Estimated cost of `usage` on `model` served by `provider`.
///
/// Cache reads and writes are billed separately: a Claude prompt-cache hit
/// costs a fraction of a fresh input token, and charging it at the full input
/// rate overstated long runs badly. Unknown provider/model pairs fall back to
/// the plain input rate, which stays conservative.
pub fn estimate_cost_usd_for(provider: &str, model: &str, usage: &Usage) -> Option<f64> {
    let rates = cache_price_for(provider, model);
    estimate_cost_usd_with_rates(model, usage, rates)
}

fn estimate_cost_usd_with_rates(model: &str, usage: &Usage, cache: CachePrice) -> Option<f64> {
    let price = price_for(model)?;
    let read_rate = cache.read_per_million.unwrap_or(price.input_per_million);
    let write_rate = cache.write_per_million.unwrap_or(price.input_per_million);
    Some(
        (usage.input_tokens as f64 / 1_000_000.0) * price.input_per_million
            + (usage.cache_read_tokens as f64 / 1_000_000.0) * read_rate
            + (usage.cache_write_tokens as f64 / 1_000_000.0) * write_rate
            + (usage.output_tokens as f64 / 1_000_000.0) * price.output_per_million,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    // `register_cache_rate` is a process-global table; parallel tests would
    // otherwise observe each other's overrides.
    static CACHE_RATE_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn usage(input: u64, output: u64) -> Usage {
        Usage {
            input_tokens: input,
            output_tokens: output,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            context_tokens: None,
        }
    }

    #[test]
    fn a_known_model_is_priced_from_its_own_rows() {
        let cost = estimate_cost_usd("gpt-4o-mini", &usage(1_000_000, 1_000_000))
            .expect("a listed model must be priced");
        assert!((cost - 0.75).abs() < 1e-9, "got {cost}");
    }

    #[test]
    fn the_longest_fragment_wins() {
        let mini = estimate_cost_usd("gpt-4o-mini", &usage(1_000_000, 0)).unwrap();
        let full = estimate_cost_usd("gpt-4o", &usage(1_000_000, 0)).unwrap();
        assert!(mini < full, "mini must not be priced as the full model");
    }

    #[test]
    fn an_unlisted_model_has_no_estimate() {
        assert!(price_for("llama3.1:8b").is_none());
        assert!(estimate_cost_usd("llama3.1:8b", &usage(10, 10)).is_none());
    }

    #[test]
    fn cache_tokens_are_counted_rather_than_ignored() {
        let plain = estimate_cost_usd("claude-sonnet-4", &usage(1_000_000, 0)).unwrap();
        let cached = estimate_cost_usd(
            "claude-sonnet-4",
            &Usage {
                input_tokens: 0,
                output_tokens: 0,
                cache_read_tokens: 1_000_000,
                cache_write_tokens: 0,
                context_tokens: None,
            },
        )
        .unwrap();
        assert!(cached > 0.0 && cached == plain);
    }

    #[test]
    fn matching_ignores_case_and_a_provider_prefix() {
        assert!(price_for("openai:GPT-4o").is_some());
    }

    #[test]
    fn provider_cache_rates_price_reads_and_writes_separately() {
        let _guard = CACHE_RATE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        clear_cache_rates();
        let usage = Usage {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 1_000_000,
            cache_write_tokens: 1_000_000,
            context_tokens: None,
        };
        let cost = estimate_cost_usd_for("anthropic", "claude-sonnet-4", &usage).unwrap();
        // 0.30 read + 3.75 write, not two full-price input tokens.
        assert!((cost - 4.05).abs() < 1e-9, "got {cost}");
        // An unknown provider keeps the conservative input-rate estimate.
        let unknown = estimate_cost_usd_for("self-hosted", "claude-sonnet-4", &usage).unwrap();
        assert!((unknown - 6.0).abs() < 1e-9, "got {unknown}");
    }

    #[test]
    fn runtime_overrides_win_over_the_built_in_table() {
        let _guard = CACHE_RATE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        clear_cache_rates();
        register_cache_rate(
            Some("anthropic"),
            "claude-sonnet-4",
            CachePrice {
                read_per_million: Some(0.01),
                write_per_million: Some(0.02),
            },
        );
        let usage = Usage {
            cache_read_tokens: 1_000_000,
            cache_write_tokens: 1_000_000,
            ..Default::default()
        };
        let cost = estimate_cost_usd_for("anthropic", "claude-sonnet-4", &usage).unwrap();
        assert!((cost - 0.03).abs() < 1e-9, "got {cost}");
        // An override for another provider must not leak across providers.
        assert_eq!(
            cache_price_for("openai", "claude-sonnet-4"),
            CachePrice::default()
        );
        clear_cache_rates();
    }
}
