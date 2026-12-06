//! Shared truncation + secret-redaction helpers.
//!
//! Migrated here:
//! - `app/src/spotlight/payload.rs` (`truncate_flat` / `truncate_raw`, now
//!   re-exported from this module)
//! - `app/src/commands/diagnostics.rs` (`redact_token` / `redact_for_log`)
//!
//! Deliberately local (different representation, not duplicates):
//! - `tools/src/terminal/parsing.rs` (`truncate_output`) and
//!   `tools/src/terminal.rs` (`tail_output`) cap raw output buffers by bytes and
//!   must not split a UTF-8 sequence.
//! - `app/src/http/mod.rs` (`redact_path`) strips only the `?token=` query
//!   shape from a request target before it reaches a log line.

/// Collapse whitespace to single spaces and cap at `max` chars (ellipsis).
///
/// Mirrors the `push.rs` notification helper: one readable line, never splits
/// a char, appends `…` when truncated. `max == 0` yields an empty string.
pub fn truncate(s: &str, max: usize) -> String {
    let flat = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    if max == 0 {
        return String::new();
    }
    let cut: String = flat.chars().take(max.saturating_sub(1)).collect();
    format!("{cut}…")
}

/// Cap at `max` chars without collapsing line breaks (body text).
pub fn truncate_raw(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    if max == 0 {
        return String::new();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Cheap secret masking for log/UI strings.
///
/// Masks `name = value` / `name: value` pairs whose name looks like a
/// credential, well-known token prefixes (`sk-`, `ghp_`, …), JWT-shaped
/// strings, `Bearer <token>` continuations, and `https://user:pass@host`
/// userinfo. Deliberately conservative: a false positive hides a few chars,
/// a false negative leaks a secret.
///
/// This is a lightweight, dependency-free pass. For shaped-secret coverage on
/// tool payloads prefer `mixd_tools::redact::redact_text`, which also covers
/// env-value matching.
pub fn redact_secrets(text: &str) -> String {
    let mut out = Vec::new();
    let mut hide_next = false;
    for token in text.split_whitespace() {
        if hide_next {
            out.push("[REDACTED]".to_string());
            hide_next = false;
            continue;
        }
        if token.eq_ignore_ascii_case("bearer") {
            out.push(token.to_string());
            hide_next = true;
            continue;
        }
        out.push(redact_token(token));
    }
    out.join(" ")
}

fn redact_token(token: &str) -> String {
    if let Some(pos) = token.find(['=', ':']) {
        let key = token[..pos]
            .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .to_ascii_lowercase();
        if matches!(
            key.as_str(),
            "api_key"
                | "apikey"
                | "x_api_key"
                | "token"
                | "access_token"
                | "refresh_token"
                | "password"
                | "secret"
                | "client_secret"
                | "authorization"
                | "credential"
                | "cookie"
                | "session"
        ) {
            return format!("{}:=[REDACTED]", &token[..pos]);
        }
    }
    let lower = token.to_ascii_lowercase();
    if ["sk-", "rk-", "ghp_", "gho_", "xoxb-", "xoxp-", "ko-"]
        .iter()
        .any(|prefix| lower.starts_with(prefix))
        || (lower.starts_with("eyj") && lower.matches('.').count() >= 2)
    {
        return "[REDACTED]".to_string();
    }
    if let Some(scheme) = token.find("://") {
        let remainder = &token[scheme + 3..];
        if let Some(at) = remainder.find('@') {
            return format!(
                "{}[REDACTED]@{}",
                &token[..scheme + 3],
                &remainder[at + 1..]
            );
        }
    }
    token.to_string()
}

/// Clip to `limit` chars then mask secrets (diagnostics log path).
pub fn redact_for_log(value: Option<&str>, limit: usize) -> String {
    let Some(value) = value else {
        return String::new();
    };
    let clipped: String = value.trim().chars().take(limit).collect();
    redact_secrets(&clipped)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collapses_whitespace() {
        assert_eq!(truncate("a\n\n  b\tc", 100), "a b c");
    }

    #[test]
    fn short_text_is_untouched() {
        assert_eq!(truncate("done", 100), "done");
    }

    #[test]
    fn long_text_is_truncated_with_an_ellipsis() {
        let out = truncate(&"x".repeat(50), 10);
        assert_eq!(out.chars().count(), 10);
        assert!(out.ends_with('…'));
    }

    #[test]
    fn truncation_does_not_split_a_char() {
        let out = truncate(&"日本語テキスト".repeat(10), 5);
        assert!(out.ends_with('…'));
        assert!(!out.contains('\u{FFFD}'));
    }

    #[test]
    fn secrets_are_masked() {
        let masked = redact_secrets(
            "api_key=sk-secret123 Bearer abc.def.ghi GET https://user:hunter2@example.com",
        );
        assert!(!masked.contains("sk-secret123"));
        assert!(!masked.contains("hunter2"));
        assert!(!masked.contains("abc.def.ghi"));
        assert!(masked.contains("[REDACTED]"));
    }

    #[test]
    fn redact_for_log_clips_then_masks() {
        assert_eq!(
            redact_for_log(Some(&"x".repeat(100)), 10).chars().count(),
            10
        );
        let masked = redact_for_log(Some("token=hunter2hunter2"), 400);
        assert!(!masked.contains("hunter2"));
    }
}
