//! Usage-quota fetchers for API-key providers.
//!
//! Mirrors the Docker edition's `mix_agent.providers.quota`: OpenCode Go,
//! OpenCode Zen and OpenRouter expose usage windows read with an API key.
//! ChatGPT/Codex keeps its OAuth-aware implementation in `chatgpt/quota.rs`.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use async_trait::async_trait;
use chrono::DateTime;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::local_error;
use crate::{
    BillingMode, Provider, ProviderCapabilities, ProviderId, ProviderRequest, QuotaCredits,
    QuotaSnapshot, QuotaWindow, StreamBox,
};

/// Cache lifetime for quota snapshots (matches the Docker edition).
pub const QUOTA_TTL_SECONDS: u64 = 60;
const CACHE_MAX_AGE_SECS: u64 = 3600;
/// Remember transient quota failures briefly so retries cannot amplify load on
/// the upstream quota API (matches the Docker edition).
pub const QUOTA_NEGATIVE_TTL_SECONDS: u64 = 20;

pub fn is_key_preset(preset: &str) -> bool {
    matches!(preset, "opencode-go" | "opencode-zen" | "openrouter")
}

fn preset_name(preset: &str) -> &'static str {
    match preset {
        "opencode-go" => "OpenCode Go",
        "opencode-zen" => "OpenCode Zen",
        "openrouter" => "OpenRouter",
        _ => "",
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Clone, Copy)]
struct QuotaFailure(&'static str);

impl QuotaFailure {
    fn into_error(self) -> anyhow::Error {
        local_error::simple(self.0)
    }
}

/// Structured cache identity: exact matching for `clear_cache(Some(id))`, and
/// a base URL in the key so editing a provider endpoint never serves a
/// snapshot fetched from the previous host. Only the SHA-256 digest of the API
/// key is stored; the raw key is never retained in the map.
#[derive(Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    preset_id: String,
    provider_id: String,
    base_url: String,
    key_hash: String,
}

fn cache() -> &'static Mutex<HashMap<CacheKey, (u64, QuotaSnapshot)>> {
    static CACHE: OnceLock<Mutex<HashMap<CacheKey, (u64, QuotaSnapshot)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn negative_cache() -> &'static Mutex<HashMap<CacheKey, (u64, QuotaFailure)>> {
    static NEGATIVE: OnceLock<Mutex<HashMap<CacheKey, (u64, QuotaFailure)>>> = OnceLock::new();
    NEGATIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn key_hash(key: &str) -> String {
    let digest = Sha256::digest(key.as_bytes());
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn cache_key(preset_id: &str, provider_id: &str, base_url: &str, key: &str) -> CacheKey {
    CacheKey {
        preset_id: preset_id.to_string(),
        provider_id: provider_id.to_string(),
        base_url: base_url.trim().trim_end_matches('/').to_string(),
        key_hash: key_hash(key),
    }
}

fn read_cache(key: &CacheKey, now: u64) -> Option<(u64, QuotaSnapshot)> {
    let mut guard = cache().lock().ok()?;
    let cached = guard.get(key).cloned()?;
    if now.saturating_sub(cached.0) > CACHE_MAX_AGE_SECS {
        guard.remove(key);
        return None;
    }
    Some(cached)
}

fn write_cache(key: &CacheKey, snapshot: QuotaSnapshot) {
    let now = now_secs();
    if let Ok(mut guard) = cache().lock() {
        guard.retain(|_, (at, _)| now.saturating_sub(*at) <= CACHE_MAX_AGE_SECS);
        guard.insert(key.clone(), (now, snapshot));
    }
}

fn read_negative(key: &CacheKey, now: u64) -> Option<QuotaFailure> {
    let mut guard = negative_cache().lock().ok()?;
    let cached = guard.get(key).copied()?;
    if now.saturating_sub(cached.0) >= QUOTA_NEGATIVE_TTL_SECONDS {
        guard.remove(key);
        return None;
    }
    Some(cached.1)
}

fn write_negative(key: &CacheKey, failure: QuotaFailure) {
    let now = now_secs();
    if let Ok(mut guard) = negative_cache().lock() {
        guard.retain(|_, (at, _)| now.saturating_sub(*at) < QUOTA_NEGATIVE_TTL_SECONDS);
        guard.insert(key.clone(), (now, failure));
    }
}

fn remove_negative(key: &CacheKey) {
    if let Ok(mut guard) = negative_cache().lock() {
        guard.remove(key);
    }
}

/// Drop cached snapshots and failures for one provider (or all providers when
/// empty).
pub fn clear_cache(provider_id: Option<&str>) {
    if let Ok(mut guard) = cache().lock() {
        match provider_id {
            Some(id) => guard.retain(|key, _| key.provider_id != id),
            None => guard.clear(),
        }
    }
    if let Ok(mut guard) = negative_cache().lock() {
        match provider_id {
            Some(id) => guard.retain(|key, _| key.provider_id != id),
            None => guard.clear(),
        }
    }
}

/// Derive ``/usage`` from an OpenAI/Anthropic/Gemini-style base URL.
pub fn usage_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    let mut root = trimmed;
    for suffix in ["/chat/completions", "/responses", "/messages", "/models"] {
        if let Some(stripped) = root.strip_suffix(suffix) {
            root = stripped;
            break;
        }
    }
    format!("{root}/usage")
}

/// Return the key and credits endpoints for an OpenRouter base URL.
pub fn openrouter_urls(base_url: &str) -> (String, String) {
    let trimmed = base_url.trim().trim_end_matches('/');
    let mut root = trimmed;
    for suffix in ["/chat/completions", "/responses", "/messages", "/models"] {
        if let Some(stripped) = root.strip_suffix(suffix) {
            root = stripped;
            break;
        }
    }
    if root.is_empty() {
        root = "https://openrouter.ai/api/v1";
    }
    (format!("{root}/key"), format!("{root}/credits"))
}

fn number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok().filter(|v| v.is_finite()),
        _ => None,
    }
}

fn reset_seconds(value: Option<&Value>) -> u64 {
    match value {
        Some(Value::Number(number)) => {
            let raw = number.as_f64().unwrap_or(0.0).max(0.0);
            if raw > 1e12 {
                (raw / 1000.0) as u64
            } else {
                raw as u64
            }
        }
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return 0;
            }
            if let Ok(raw) = trimmed.parse::<f64>() {
                if raw > 1e12 {
                    return (raw / 1000.0) as u64;
                }
                return raw.max(0.0) as u64;
            }
            DateTime::parse_from_rfc3339(trimmed)
                .map(|parsed| parsed.timestamp().max(0) as u64)
                .unwrap_or(0)
        }
        _ => 0,
    }
}

fn text(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

fn is_limited_status(status: &str) -> bool {
    matches!(
        status,
        "limited" | "exceeded" | "reached" | "blocked" | "over_limit"
    )
}

pub fn normalize_opencode(payload: &Value, preset_id: &str, captured_at: u64) -> QuotaSnapshot {
    let usage = payload.get("usage").and_then(Value::as_object);
    let mut windows = Vec::new();
    let mut limited = false;
    for (period, id, minutes, seconds) in [
        ("rolling", "rolling", 300u64, 18000u64),
        ("weekly", "weekly", 10080, 604800),
        ("monthly", "monthly", 43200, 2592000),
    ] {
        let Some(item) = usage
            .and_then(|map| map.get(period))
            .and_then(Value::as_object)
        else {
            continue;
        };
        let Some(percent) = number(item.get("percent")) else {
            continue;
        };
        let used = percent.clamp(0.0, 100.0);
        if used >= 100.0 || is_limited_status(&text(item.get("status"))) {
            limited = true;
        }
        windows.push(QuotaWindow {
            id: id.to_string(),
            used_percent: used,
            window_minutes: minutes,
            window_seconds: seconds,
            resets_at: reset_seconds(item.get("resetsAt")),
            ..Default::default()
        });
    }
    QuotaSnapshot {
        plan_type: preset_name(preset_id).to_string(),
        captured_at,
        windows,
        credits: None,
        limit_reached: limited,
    }
}

fn window_with_amounts(
    id: &str,
    used_percent: f64,
    minutes: u64,
    seconds: u64,
    used_amount: f64,
    limit_amount: Option<f64>,
) -> QuotaWindow {
    QuotaWindow {
        id: id.to_string(),
        used_percent: used_percent.clamp(0.0, 100.0),
        window_minutes: minutes,
        window_seconds: seconds,
        resets_at: 0,
        used_amount: Some(used_amount),
        limit_amount,
        currency: Some("USD".to_string()),
    }
}

fn capped_percent(used: f64, limit: f64) -> f64 {
    if limit <= 0.0 {
        if used > 0.0 {
            100.0
        } else {
            0.0
        }
    } else {
        (used / limit * 100.0).clamp(0.0, 100.0)
    }
}

pub fn normalize_openrouter(
    key_payload: &Value,
    credits_payload: Option<&Value>,
    captured_at: u64,
) -> QuotaSnapshot {
    let data = key_payload.get("data").and_then(Value::as_object);
    let limit = data.and_then(|item| number(item.get("limit")));
    let limit_remaining = data.and_then(|item| number(item.get("limit_remaining")));
    let limit_reset = data
        .and_then(|item| item.get("limit_reset"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let mut windows = Vec::new();
    for (id, usage_key, minutes, seconds) in [
        ("daily", "usage_daily", 1440u64, 86400u64),
        ("weekly", "usage_weekly", 10080, 604800),
        ("monthly", "usage_monthly", 43200, 2592000),
    ] {
        let Some(used) = data.and_then(|item| number(item.get(usage_key))) else {
            continue;
        };
        let has_cap = limit.is_some() && limit_reset == id;
        let percent = match (has_cap, limit) {
            (true, Some(cap)) => capped_percent(used, cap),
            _ => 0.0,
        };
        windows.push(window_with_amounts(
            id,
            percent,
            minutes,
            seconds,
            used,
            if has_cap { limit } else { None },
        ));
    }
    let reset_matches_window = matches!(limit_reset.as_str(), "daily" | "weekly" | "monthly");
    if let Some(cap) = limit.filter(|_| !reset_matches_window) {
        let used = data
            .and_then(|item| number(item.get("usage")))
            .unwrap_or(0.0);
        windows.push(window_with_amounts(
            "key",
            capped_percent(used, cap),
            0,
            0,
            used,
            Some(cap),
        ));
    }
    let mut credits = None;
    if let Some(credit_data) = credits_payload
        .and_then(|payload| payload.get("data"))
        .and_then(Value::as_object)
    {
        if let (Some(total), Some(used)) = (
            number(credit_data.get("total_credits")),
            number(credit_data.get("total_usage")),
        ) {
            credits = Some(QuotaCredits {
                has_credits: total > 0.0,
                unlimited: false,
                balance: format!("{:.2}", (total - used).max(0.0)),
            });
        }
    }
    if credits.is_none() {
        if let Some(remaining) = limit_remaining {
            credits = Some(QuotaCredits {
                has_credits: true,
                unlimited: false,
                balance: format!("{:.2}", remaining.max(0.0)),
            });
        }
    }
    QuotaSnapshot {
        plan_type: preset_name("openrouter").to_string(),
        captured_at,
        windows,
        credits,
        limit_reached: limit_remaining.is_some_and(|remaining| remaining <= 0.0),
    }
}

const QUOTA_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const QUOTA_TIMEOUT: Duration = Duration::from_secs(20);

/// Dedicated quota HTTP client: never follows redirects (so the bearer API key
/// cannot be replayed to another host) and bounds the whole request duration.
fn quota_client() -> std::result::Result<&'static reqwest::Client, QuotaFailure> {
    static CLIENT: OnceLock<std::result::Result<reqwest::Client, String>> = OnceLock::new();
    let built = CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(QUOTA_CONNECT_TIMEOUT)
            .timeout(QUOTA_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .pool_max_idle_per_host(2)
            .build()
            .map_err(|err| format!("could not initialise the quota HTTP client: {err}"))
    });
    built.as_ref().map_err(|_| QuotaFailure("quota_failed"))
}

fn effective_base_url<'a>(preset_id: &str, base_url: &'a str) -> &'a str {
    let trimmed = base_url.trim();
    if trimmed.is_empty() && preset_id == "openrouter" {
        "https://openrouter.ai/api/v1"
    } else {
        trimmed
    }
}

/// Quota requests carry a bearer API key, so remote endpoints must use HTTPS;
/// plain HTTP is only accepted for loopback hosts (localhost/127.0.0.1/::1).
fn quota_base_url_allowed(base_url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(base_url) else {
        return false;
    };
    if parsed.host_str().is_none() {
        return false;
    }
    match parsed.scheme() {
        "https" => true,
        "http" => crate::discovery::is_loopback_base_url(base_url),
        _ => false,
    }
}

async fn get_json(
    client: &reqwest::Client,
    url: &str,
    key: &str,
) -> std::result::Result<Value, QuotaFailure> {
    let response = client
        .get(url)
        .bearer_auth(key)
        .header("Accept", "application/json")
        .header("User-Agent", "MIX-agent")
        .send()
        .await
        .map_err(|_| QuotaFailure("quota_failed"))?;
    let status = response.status();
    if matches!(status.as_u16(), 401 | 403) {
        return Err(QuotaFailure("quota_auth_failed"));
    }
    if status.as_u16() == 429 {
        return Err(QuotaFailure("quota_rate_limited"));
    }
    if !status.is_success() {
        return Err(QuotaFailure("quota_failed"));
    }
    response
        .json::<Value>()
        .await
        .map_err(|_| QuotaFailure("quota_failed"))
        .and_then(|payload| {
            if payload.is_object() {
                Ok(payload)
            } else {
                Err(QuotaFailure("quota_failed"))
            }
        })
}

async fn fetch_key_quota_inner(
    preset_id: &str,
    base_url: &str,
    key: &str,
) -> std::result::Result<QuotaSnapshot, QuotaFailure> {
    if !quota_base_url_allowed(base_url) {
        return Err(QuotaFailure("quota_unavailable"));
    }
    let client = quota_client()?;
    match preset_id {
        "opencode-go" | "opencode-zen" => {
            let payload = get_json(client, &usage_url(base_url), key).await?;
            let snapshot = normalize_opencode(&payload, preset_id, now_secs());
            if snapshot.windows.is_empty() {
                return Err(QuotaFailure("quota_failed"));
            }
            Ok(snapshot)
        }
        "openrouter" => {
            let (key_url, credits_url) = openrouter_urls(base_url);
            let key_payload = get_json(client, &key_url, key).await?;
            let credits_payload = get_json(client, &credits_url, key).await.ok();
            Ok(normalize_openrouter(
                &key_payload,
                credits_payload.as_ref(),
                now_secs(),
            ))
        }
        _ => Err(QuotaFailure("quota_unavailable")),
    }
}

pub async fn fetch_key_quota(
    preset_id: &str,
    provider_id: &str,
    base_url: &str,
    api_key: Option<&str>,
    force: bool,
) -> Result<QuotaSnapshot> {
    if !is_key_preset(preset_id) {
        return Err(local_error::simple("quota_unavailable"));
    }
    let Some(key) = api_key.filter(|value| !value.trim().is_empty()) else {
        return Err(local_error::simple("quota_unavailable"));
    };
    let base_url = effective_base_url(preset_id, base_url);
    if !quota_base_url_allowed(base_url) {
        return Err(local_error::simple("quota_unavailable"));
    }
    let cache_key = cache_key(preset_id, provider_id, base_url, key);
    let now = now_secs();
    let cached = read_cache(&cache_key, now);
    if let Some((fetched_at, snapshot)) = &cached {
        if !force && now.saturating_sub(*fetched_at) < QUOTA_TTL_SECONDS {
            return Ok(snapshot.clone());
        }
    }
    if !force {
        if let Some(failure) = read_negative(&cache_key, now) {
            return match cached {
                Some((_, snapshot)) => Ok(snapshot),
                None => Err(failure.into_error()),
            };
        }
    }
    match fetch_key_quota_inner(preset_id, base_url, key).await {
        Ok(snapshot) => {
            remove_negative(&cache_key);
            write_cache(&cache_key, snapshot.clone());
            Ok(snapshot)
        }
        Err(failure) => {
            if matches!(failure.0, "quota_rate_limited" | "quota_failed") {
                write_negative(&cache_key, failure);
            }
            // Keep the last snapshot for transient failures; auth/availability
            // errors must surface so the UI can ask for a new key.
            if matches!(failure.0, "quota_auth_failed" | "quota_unavailable") {
                Err(failure.into_error())
            } else if let Some((_, snapshot)) = cached {
                Ok(snapshot)
            } else {
                Err(failure.into_error())
            }
        }
    }
}

/// Wraps an ordinary API-key provider and adds the generic quota endpoint.
pub struct QuotaProvider {
    inner: std::sync::Arc<dyn Provider>,
    provider_id: String,
    preset_id: String,
    base_url: String,
    api_key: Option<String>,
}

impl QuotaProvider {
    pub fn new(
        inner: std::sync::Arc<dyn Provider>,
        provider_id: impl Into<String>,
        preset_id: impl Into<String>,
        base_url: impl Into<String>,
        api_key: Option<String>,
    ) -> Self {
        Self {
            inner,
            provider_id: provider_id.into(),
            preset_id: preset_id.into(),
            base_url: base_url.into(),
            api_key,
        }
    }
}

#[async_trait]
impl Provider for QuotaProvider {
    fn id(&self) -> &ProviderId {
        self.inner.id()
    }

    fn label(&self) -> &str {
        self.inner.label()
    }

    fn capabilities(&self) -> ProviderCapabilities {
        self.inner.capabilities()
    }

    async fn stream(&self, req: ProviderRequest) -> Result<StreamBox> {
        self.inner.stream(req).await
    }

    fn billing(&self) -> BillingMode {
        self.inner.billing()
    }

    async fn quota(&self) -> Result<Option<QuotaSnapshot>> {
        fetch_key_quota(
            &self.preset_id,
            &self.provider_id,
            &self.base_url,
            self.api_key.as_deref(),
            false,
        )
        .await
        .map(Some)
    }

    async fn refresh_quota(&self) -> Result<Option<QuotaSnapshot>> {
        fetch_key_quota(
            &self.preset_id,
            &self.provider_id,
            &self.base_url,
            self.api_key.as_deref(),
            true,
        )
        .await
        .map(Some)
    }

    async fn embed(&self, model: &str, texts: &[String]) -> Result<Vec<Vec<f64>>> {
        self.inner.embed(model, texts).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn usage_url_is_derived_from_the_base_endpoint() {
        assert_eq!(
            usage_url("https://opencode.ai/zen/go/v1"),
            "https://opencode.ai/zen/go/v1/usage"
        );
        assert_eq!(
            usage_url("https://opencode.ai/zen/v1/chat/completions"),
            "https://opencode.ai/zen/v1/usage"
        );
        assert_eq!(
            openrouter_urls("https://openrouter.ai/api/v1"),
            (
                "https://openrouter.ai/api/v1/key".to_string(),
                "https://openrouter.ai/api/v1/credits".to_string()
            )
        );
    }

    #[test]
    fn normalize_opencode_reads_percent_and_reset() {
        let snapshot = normalize_opencode(
            &json!({
                "usage": {
                    "rolling": {"status": "ok", "percent": 12.5, "resetsAt": "2026-12-16T12:00:00Z"},
                    "weekly": {"status": "ok", "percent": 45, "resetsAt": "2026-12-20T00:00:00Z"},
                    "monthly": {"status": "limited", "percent": 120, "resetsAt": "2027-01-01T00:00:00Z"}
                }
            }),
            "opencode-go",
            1_765_800_000,
        );
        assert_eq!(snapshot.plan_type, "OpenCode Go");
        assert!(snapshot.limit_reached);
        let ids: Vec<_> = snapshot.windows.iter().map(|w| w.id.as_str()).collect();
        assert_eq!(ids, vec!["rolling", "weekly", "monthly"]);
        assert_eq!(snapshot.windows[0].used_percent, 12.5);
        assert_eq!(snapshot.windows[0].resets_at, 1_797_422_400);
        assert_eq!(snapshot.windows[2].used_percent, 100.0);
    }

    #[test]
    fn normalize_openrouter_reads_amounts_limits_and_credits() {
        let snapshot = normalize_openrouter(
            &json!({"data": {
                "limit": 50.0,
                "limit_remaining": 12.5,
                "limit_reset": "monthly",
                "usage": 37.5,
                "usage_daily": 2.5,
                "usage_weekly": 10.0,
                "usage_monthly": 37.5
            }}),
            Some(&json!({"data": {"total_credits": 100.0, "total_usage": 37.5}})),
            1_765_800_000,
        );
        assert_eq!(snapshot.plan_type, "OpenRouter");
        assert_eq!(
            snapshot.credits,
            Some(QuotaCredits {
                has_credits: true,
                unlimited: false,
                balance: "62.50".to_string()
            })
        );
        assert!(!snapshot.limit_reached);
        assert_eq!(snapshot.windows[0].used_amount, Some(2.5));
        assert_eq!(snapshot.windows[0].limit_amount, None);
        assert_eq!(snapshot.windows[2].limit_amount, Some(50.0));
        assert_eq!(snapshot.windows[2].used_percent, 75.0);
    }

    #[test]
    fn normalize_openrouter_marks_a_reached_key_limit() {
        let snapshot = normalize_openrouter(
            &json!({"data": {"limit": 10, "limit_remaining": 0, "limit_reset": "daily", "usage_daily": 10}}),
            None,
            1,
        );
        assert!(snapshot.limit_reached);
        assert_eq!(snapshot.windows[0].used_percent, 100.0);
        assert_eq!(
            snapshot.credits.as_ref().map(|c| c.balance.as_str()),
            Some("0.00")
        );
    }

    #[test]
    fn reset_seconds_accepts_iso_and_epoch_values() {
        assert_eq!(
            reset_seconds(Some(&json!("2026-12-16T12:00:00Z"))),
            1_797_422_400
        );
        assert_eq!(reset_seconds(Some(&json!(1_797_422_400u64))), 1_797_422_400);
        assert_eq!(
            reset_seconds(Some(&json!(1_797_422_400_000u64))),
            1_797_422_400
        );
        assert_eq!(reset_seconds(Some(&json!("not-a-date"))), 0);
        assert_eq!(reset_seconds(None), 0);
    }

    #[tokio::test]
    async fn fetch_key_quota_requires_a_key() {
        let err = fetch_key_quota(
            "opencode-go",
            "p1",
            "https://opencode.ai/zen/go/v1",
            None,
            false,
        )
        .await
        .expect_err("missing key must fail");
        assert!(format!("{err:#}").contains("quota_unavailable"));
    }

    #[test]
    fn cache_key_includes_provider_base_url_and_hashed_key() {
        let left = cache_key(
            "openrouter",
            "p1",
            "https://a.example/api/v1",
            "sk-secret-value",
        );
        let other_base = cache_key(
            "openrouter",
            "p1",
            "https://b.example/api/v1",
            "sk-secret-value",
        );
        let other_provider = cache_key(
            "openrouter",
            "p2",
            "https://a.example/api/v1",
            "sk-secret-value",
        );
        let other_key = cache_key(
            "openrouter",
            "p1",
            "https://a.example/api/v1",
            "sk-other-value",
        );
        assert!(left != other_base);
        assert!(left != other_provider);
        assert!(left != other_key);
        assert_eq!(left.key_hash.len(), 64);
        assert!(left.key_hash.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(!format!("{:?}", left.key_hash).contains("sk-secret-value"));
    }

    #[test]
    fn clear_cache_matches_provider_id_exactly() {
        let id = format!("quota-test-{}", uuid::Uuid::new_v4());
        let other = format!("quota-other-{}", uuid::Uuid::new_v4());
        let first = cache_key("openrouter", &id, "https://a.example/v1", "key-1");
        let second = cache_key("openrouter", &other, "https://a.example/v1", "key-1");
        let snapshot = QuotaSnapshot {
            plan_type: "test".to_string(),
            captured_at: now_secs(),
            ..Default::default()
        };
        write_cache(&first, snapshot.clone());
        write_cache(&second, snapshot);
        clear_cache(Some(&id));
        assert!(read_cache(&first, now_secs()).is_none());
        assert!(
            read_cache(&second, now_secs()).is_some(),
            "another provider with a different id keeps its snapshot"
        );
        clear_cache(Some(&other));
    }

    #[test]
    fn quota_urls_must_be_https_off_localhost() {
        assert!(quota_base_url_allowed("https://opencode.ai/zen/go/v1"));
        assert!(!quota_base_url_allowed("http://opencode.ai/zen/go/v1"));
        assert!(!quota_base_url_allowed("http://192.168.1.5:11434/v1"));
        assert!(quota_base_url_allowed("http://127.0.0.1:11434/v1"));
        assert!(quota_base_url_allowed("http://localhost:11434/v1"));
        assert!(!quota_base_url_allowed("file:///tmp/quota"));
        assert!(!quota_base_url_allowed("not a url"));
    }

    #[tokio::test]
    async fn fetch_key_quota_rejects_plain_http_remote_endpoint() {
        let err = fetch_key_quota(
            "opencode-go",
            "p1",
            "http://example.com/v1",
            Some("sk-test"),
            false,
        )
        .await
        .expect_err("remote http must be refused before any request");
        assert!(format!("{err:#}").contains("quota_unavailable"));
    }

    #[test]
    fn quota_client_disables_redirects_and_builds() {
        assert!(quota_client().is_ok());
    }

    #[test]
    fn negative_cache_expires_and_clears_with_the_server_ttl() {
        let id = format!("quota-negative-{}", uuid::Uuid::new_v4());
        let key = cache_key("openrouter", &id, "https://a.example/v1", "key-1");
        let now = now_secs();
        write_negative(&key, QuotaFailure("quota_rate_limited"));
        let cached = read_negative(&key, now).expect("fresh failure is remembered");
        assert_eq!(cached.0, "quota_rate_limited");
        assert!(read_negative(&key, now + QUOTA_NEGATIVE_TTL_SECONDS).is_none());
        write_negative(&key, QuotaFailure("quota_failed"));
        clear_cache(Some(&id));
        assert!(read_negative(&key, now).is_none());
    }
}
