//! Permission policy engine.
//!
//! Phase 2 implements the Always Allow / Ask / Deny state machine and the
//! persistent approval records.
//!
//! Rules are evaluated with a stable precedence so the same tool can be allowed
//! globally but denied for a particular workspace, or have one pattern carve
//! out an exception over the broader rule. The order is documented next to
//! [`PermissionRule::precedence_bucket`].

use serde::{Deserialize, Serialize};

/// Validate a rule pattern with the same parser the executor uses for matching.
///
/// Keeping this next to the matcher prevents the settings UI and runtime from
/// disagreeing about which patterns are usable.
pub fn is_valid_pattern(pattern: &str) -> bool {
    glob::Pattern::new(pattern).is_ok()
}

/// True when a path points at a well-known credential file or directory.
///
/// File-targeting tools deny these paths under the permissive tool defaults.
/// This is a deliberately *best-effort* deny list, not a security boundary:
/// only path components are inspected, so a renamed or novel secret file can
/// slip through. Shell commands get the equivalent `Dangerous` grade from
/// `risk.rs`, and tool results are redacted by the run engine as a second line
/// of defence. Templates (`.env.example`, `.env.template`) are safe to read and
/// are exempt.
///
/// Keep this the single vocabulary for credential *paths*; `risk.rs` holds the
/// separate shell-command vocabulary and `terminal/sandbox.rs` the filesystem
/// write deny-list. A path such as `config/.env.local` or
/// `C:\\Users\\me\\.ssh\\id_rsa` is caught in any directory.
pub fn is_secret_path(path: &str) -> bool {
    path.split(['/', '\\'])
        .filter(|part| !part.is_empty())
        .any(|part| {
            let lower = part.to_ascii_lowercase();
            // Windows ignores trailing dots/spaces and treats `name:stream` as
            // an alternate data stream of `name`, so `id_rsa.`, `id_rsa `, and
            // `id_rsa:$DATA` all resolve to the credential. Normalise before
            // matching; on POSIX this only makes the deny slightly stricter.
            let lower = lower
                .split(':')
                .next()
                .unwrap_or(lower.as_str())
                .trim_end_matches(['.', ' '])
                .to_string();
            // Committed templates contain no live credentials.
            if matches!(
                lower.as_str(),
                ".env.example" | ".env.template" | ".env.sample" | ".env.dist"
            ) {
                return false;
            }
            lower == ".env"
                || lower.starts_with(".env.")
                || lower.ends_with(".pem")
                || matches!(
                    lower.as_str(),
                    ".envrc"
                        | ".npmrc"
                        | ".pypirc"
                        | ".ssh"
                        | ".aws"
                        | ".gnupg"
                        | "id_rsa"
                        | "id_ed25519"
                        | "credentials.json"
                        | "secrets.yaml"
                        | "secrets.yml"
                )
        })
}

/// Deny check that also looks at the path a symlink resolves to.
///
/// [`is_secret_path`] only sees components the caller typed. A file named
/// `safe.txt` that is a symlink to `.env.local` passes that check, yet the
/// Tools resolve symlinks before opening the file. Callers must therefore
/// check both spellings: the raw argument (cheap, works for paths that do not
/// exist yet) and the resolved/canonical path (catches symlinks).
///
/// `root` lets a caller resolve a workspace-relative path against the right
/// folder; pass `None` when only a literal/absolute path is available (the
/// permission gate's `decision_for` has no ToolContext).
pub fn is_secret_path_resolved(path: &str, root: Option<&std::path::Path>) -> bool {
    if is_secret_path(path) {
        return true;
    }
    let candidate = match root {
        Some(root) => root.join(path),
        None => std::path::PathBuf::from(path),
    };
    match std::fs::canonicalize(&candidate) {
        Ok(resolved) => is_secret_path(&resolved.to_string_lossy()),
        // A path that cannot be resolved has no revealed target; the raw check
        // above already covered its literal spelling.
        Err(_) => false,
    }
}

/// Stable digest for a *remembered* call target.
///
/// "Always Allow" used to persist the raw target — for `terminal` that is the
/// whole shell command, including any credential typed into it. A rule only
/// needs to know whether a later call has the same target, so we store this
/// non-reversible digest instead and keep a redacted copy for display. Two
/// independent FNV-1a passes give 128 bits without pulling in a hash crate;
/// this is a matching key, not a cryptographic secret store.
pub fn pattern_digest(value: &str) -> String {
    fn fnv(bytes: &[u8], seed: u64) -> u64 {
        let mut hash = seed;
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
        hash
    }
    let bytes = value.as_bytes();
    format!(
        "{:016x}{:016x}",
        fnv(bytes, 0xcbf2_9ce4_8422_2325),
        fnv(bytes, 0x8422_2325_cbf2_9ce4)
    )
}

/// Digest of a call's *complete* target list, in the order the tools expose it
/// (primary target first).
///
/// "Always Allow" on a batch edit must remember the whole batch, not just its
/// first file: otherwise a rule for `A` would silently approve a later call
/// touching `A` plus an arbitrary `B`. Joining with a separator that cannot
/// appear in a path keeps the key unambiguous. A single-target call digests to
/// exactly [`pattern_digest`], so rules stored by earlier builds keep working.
pub fn pattern_digest_for_targets(targets: &[&str]) -> Option<String> {
    match targets {
        [] => None,
        [one] => Some(pattern_digest(one)),
        many => Some(pattern_digest(&many.join("\u{1f}"))),
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionDecision {
    Allow,
    #[default]
    Ask,
    Deny,
}

/// The scope a stored rule applies to.
///
/// `Workspace` is keyed on the run's `ToolContext::workspace_id`. `Global`
/// applies to every workspace. The legacy `Always` value is treated as an alias
/// for `Global` — see [`PermissionRule::scope`] for the normalisation.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleScope {
    Global,
    #[default]
    Workspace,
    /// Lives in memory until the app exits. Never written to the database.
    Session,
}

impl RuleScope {
    /// Parse the value persisted on disk, accepting legacy spellings.
    pub fn parse(value: &str) -> Self {
        match value {
            "global" | "always" => RuleScope::Global,
            "session" => RuleScope::Session,
            _ => RuleScope::Workspace,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            RuleScope::Global => "global",
            RuleScope::Workspace => "workspace",
            RuleScope::Session => "session",
        }
    }
}

/// A single permission rule as stored on disk.
///
/// `pattern` is a glob matched against the call's *target* (a file path for
/// `files`/`edit`/`grep`/`glob`, the executed command for `terminal`, the URL
/// for `network`/`web_fetch`). `None` matches any target.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermissionRule {
    pub tool_id: String,
    pub scope: RuleScope,
    pub decision: PermissionDecision,
    #[serde(default)]
    pub pattern: Option<String>,
    /// When present, matching uses this digest of the raw target rather than
    /// the (redacted, display-only) `pattern` glob.
    #[serde(default)]
    pub pattern_digest: Option<String>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub updated_at: Option<chrono::DateTime<chrono::Utc>>,
}

impl PermissionRule {
    /// Where this rule falls in the precedence ladder. Lower wins.
    ///
    /// `Workspace + pattern` is the most specific (a single workspace, a single
    /// path), and `Global + None` is the most general. Within a bucket the
    /// caller falls back to `updated_at` / id order.
    pub fn precedence_bucket(&self) -> u8 {
        // Approval-driven rules keep a digest of the raw target and only a
        // redacted (possibly empty) glob for display. Such a rule is still
        // target-scoped, so it must not fall into the generic bucket where a
        // broader rule could override it.
        let targeted = self.pattern.is_some() || self.pattern_digest.is_some();
        match (self.scope, targeted) {
            (RuleScope::Session, true) => 0,
            (RuleScope::Session, false) => 1,
            (RuleScope::Workspace, true) => 2,
            (RuleScope::Workspace, false) => 3,
            (RuleScope::Global, true) => 4,
            (RuleScope::Global, false) => 5,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(scope: RuleScope, pattern: Option<&str>, digest: Option<&str>) -> PermissionRule {
        PermissionRule {
            tool_id: "terminal".into(),
            scope,
            decision: PermissionDecision::Deny,
            pattern: pattern.map(str::to_string),
            pattern_digest: digest.map(str::to_string),
            workspace_id: None,
            updated_at: None,
        }
    }

    #[test]
    fn digest_without_display_pattern_keeps_its_specificity() {
        // A redacted command can leave no display glob at all. The rule still
        // targets one remembered call, so it must outrank a generic rule.
        let specific = rule(RuleScope::Workspace, None, Some("digest"));
        let generic = rule(RuleScope::Workspace, None, None);
        assert!(specific.precedence_bucket() < generic.precedence_bucket());
        assert_eq!(specific.precedence_bucket(), 2);
    }

    #[test]
    fn secret_paths_are_caught_in_any_directory() {
        for path in [
            ".env",
            ".env.local",
            "config/.env.production",
            "./.ssh/id_rsa",
            "/home/me/.gnupg/pubring.kbx",
            "C:\\Users\\me\\.ssh\\id_ed25519",
            ".aws/credentials",
            "keys/ID_RSA",
            ".envrc",
            "config/.npmrc",
            "deploy/secrets.yaml",
            "certs/server.pem",
            "keys/credentials.json",
            // Windows spellings: trailing dots/spaces are ignored by Win32
            // path normalisation and `:stream` is an alternate data stream.
            "id_rsa.",
            "id_ed25519 ",
            "keys/id_rsa:$DATA",
            "config/.env.local.",
        ] {
            assert!(is_secret_path(path), "{path}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_to_a_credential_is_a_secret_path() {
        let dir = std::env::temp_dir().join(format!("mixd-perm-symlink-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let secret = dir.join(".env.local");
        std::fs::write(&secret, "KEY=value\n").unwrap();
        let link = dir.join("safe.txt");
        std::os::unix::fs::symlink(&secret, &link).unwrap();

        assert!(!is_secret_path("safe.txt"));
        assert!(is_secret_path_resolved(&link.to_string_lossy(), None));
        // Workspace-relative callers get the same answer when the root is
        // supplied: the symlink itself is named innocuously.
        assert!(is_secret_path_resolved("safe.txt", Some(&dir)));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn ordinary_paths_are_not_secrets() {
        for path in [
            "src/main.rs",
            "environments/dev.yaml",
            ".ssh-config-backup.txt",
            "README.md",
            ".env.example",
            ".env.template",
            "config/.env.sample",
        ] {
            assert!(!is_secret_path(path), "{path}");
        }
    }
}
