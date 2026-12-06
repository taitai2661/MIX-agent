//! Error formatting helpers for the Tauri command boundary.
//!
//! Every `#[tauri::command]` returns its failures as a `String` that the
//! WebView displays verbatim. Using `Display` (`to_string()`) on an
//! `anyhow::Error` only prints the outermost message and throws away the
//! context chain that was painstakingly attached while the error bubbled up,
//! so the user ends up seeing things like "database error" with no hint about
//! which statement or which record failed.
//!
//! [`cmd_err`] formats with `{:#}`, which for `anyhow::Error` renders the full
//! chain (`outer: middle: root`) and for every other `Display` type is
//! identical to `{}`. That makes it a safe, mechanical replacement for
//! `.map_err(|e| e.to_string())` at the boundary.
//!
//! ## Typed migration pattern (new code)
//!
//! New / migrated commands should return `Result<T, CmdError>` instead of
//! `Result<T, String>`:
//!
//! ```ignore
//! use crate::error::{CmdError, CmdErrorCode};
//!
//! #[tauri::command]
//! pub async fn my_command(state: State<'_, AppState>) -> Result<Foo, CmdError> {
//!     let rows = sqlx::query_as::<_, Row>("SELECT …")
//!         .fetch_all(pool)
//!         .await
//!         .map_err(|e| CmdError::with_code(CmdErrorCode::Database, e))?;
//!     Ok(rows.into())
//! }
//! ```
//!
//! `CmdError` serializes as `{ "code": "DATABASE", "message": "…" }` so the
//! WebView can branch on `code` instead of substring-matching prose. The
//! legacy `cmd_err` / `cmd_err_with_code` helpers (returning `String`) stay
//! for the ~27 files not yet migrated; do NOT add new `Result<T, String>`
//! commands. Only 2–3 commands are migrated so far — the pattern above is the
//! establishment, not the completion.

/// Error code carried across the Tauri IPC boundary.
///
/// Keeps the wire format a plain `String` (WebView displays it verbatim) but
/// prefixes a machine-readable `CODE: message` so the UI can branch on
/// `DATABASE_UNAVAILABLE` vs `PROVIDER_AUTH` instead of substring-matching
/// Japanese/English prose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CmdErrorCode {
    /// Catch-all for `anyhow` chains without a specific mapping.
    Internal,
    Database,
    ProviderAuth,
    ProviderRateLimit,
    Network,
    Filesystem,
    PermissionDenied,
    NotFound,
}

impl CmdErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Internal => "INTERNAL",
            Self::Database => "DATABASE",
            Self::ProviderAuth => "PROVIDER_AUTH",
            Self::ProviderRateLimit => "PROVIDER_RATE_LIMIT",
            Self::Network => "NETWORK",
            Self::Filesystem => "FILESYSTEM",
            Self::PermissionDenied => "PERMISSION_DENIED",
            Self::NotFound => "NOT_FOUND",
        }
    }
}

/// Serializable error for the Tauri IPC boundary.
///
/// Serializes as `{ code, message }`. `Display` renders the legacy
/// `CODE: message` shape so logs and `parse_cmd_error` keep working during
/// the migration.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct CmdError {
    pub code: String,
    pub message: String,
}

impl CmdError {
    pub fn new(code: CmdErrorCode, message: impl Into<String>) -> Self {
        Self {
            code: code.as_str().to_string(),
            message: message.into(),
        }
    }

    pub fn internal(message: impl std::fmt::Display) -> Self {
        Self::new(CmdErrorCode::Internal, format!("{message:#}"))
    }

    pub fn with_code(code: CmdErrorCode, err: impl std::fmt::Display) -> Self {
        Self::new(code, format!("{err:#}"))
    }

    pub fn code(&self) -> CmdErrorCode {
        match self.code.as_str() {
            "DATABASE" => CmdErrorCode::Database,
            "PROVIDER_AUTH" => CmdErrorCode::ProviderAuth,
            "PROVIDER_RATE_LIMIT" => CmdErrorCode::ProviderRateLimit,
            "NETWORK" => CmdErrorCode::Network,
            "FILESYSTEM" => CmdErrorCode::Filesystem,
            "PERMISSION_DENIED" => CmdErrorCode::PermissionDenied,
            "NOT_FOUND" => CmdErrorCode::NotFound,
            _ => CmdErrorCode::Internal,
        }
    }
}

impl std::fmt::Display for CmdError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for CmdError {}

impl From<anyhow::Error> for CmdError {
    fn from(err: anyhow::Error) -> Self {
        Self::internal(err)
    }
}

impl From<sqlx::Error> for CmdError {
    fn from(err: sqlx::Error) -> Self {
        Self::with_code(CmdErrorCode::Database, err)
    }
}

impl From<std::io::Error> for CmdError {
    fn from(err: std::io::Error) -> Self {
        Self::with_code(CmdErrorCode::Filesystem, err)
    }
}

// Backward-compat: legacy `Result<T, String>` commands use `.map_err(cmd_err)`.
// `From<CmdError> for String` lets migrated helpers feed old signatures too.
impl From<CmdError> for String {
    fn from(err: CmdError) -> String {
        err.to_string()
    }
}

/// Format an error for transport across the Tauri IPC boundary.
///
/// `anyhow::Error` keeps its whole context chain; other error types render as
/// plain `Display`.
///
/// Legacy helper: returns the `CODE: message`-less plain string. New code
/// should return `Result<T, CmdError>` and use `CmdError::with_code` instead.
pub fn cmd_err<E: std::fmt::Display>(err: E) -> String {
    format!("{err:#}")
}

/// Same as [`cmd_err`] but with a stable `CODE: ` prefix for programmatic
/// handling on the TypeScript side (`parseCmdError`).
///
/// Legacy helper: new code should construct `CmdError::with_code` directly.
pub fn cmd_err_with_code<E: std::fmt::Display>(code: CmdErrorCode, err: E) -> String {
    format!("{}: {err:#}", code.as_str())
}

/// Typed variant of [`cmd_err`]: wraps any displayable error as an `INTERNAL`
/// [`CmdError`], preserving the `{:#}` chain rendering.
pub fn cmd_err_typed<E: std::fmt::Display>(err: E) -> CmdError {
    CmdError::internal(err)
}

/// Split a `CODE: message` payload back into its parts. Returns
/// `(CmdErrorCode::Internal, whole)` when no known prefix is present, so old
/// plain-string errors keep working.
pub fn parse_cmd_error(payload: &str) -> (CmdErrorCode, &str) {
    let (code, rest) = match payload.split_once(": ") {
        Some(pair) => pair,
        None => return (CmdErrorCode::Internal, payload),
    };
    let code = match code {
        "DATABASE" => CmdErrorCode::Database,
        "PROVIDER_AUTH" => CmdErrorCode::ProviderAuth,
        "PROVIDER_RATE_LIMIT" => CmdErrorCode::ProviderRateLimit,
        "NETWORK" => CmdErrorCode::Network,
        "FILESYSTEM" => CmdErrorCode::Filesystem,
        "PERMISSION_DENIED" => CmdErrorCode::PermissionDenied,
        "NOT_FOUND" => CmdErrorCode::NotFound,
        "INTERNAL" => CmdErrorCode::Internal,
        _ => return (CmdErrorCode::Internal, payload),
    };
    (code, rest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_errors_default_to_internal() {
        let (code, msg) = parse_cmd_error("database error");
        assert_eq!(code, CmdErrorCode::Internal);
        assert_eq!(msg, "database error");
    }

    #[test]
    fn round_trip_keeps_chain() {
        let err = anyhow::anyhow!("open failed").context("read settings");
        let payload = cmd_err_with_code(CmdErrorCode::Filesystem, err);
        let (code, msg) = parse_cmd_error(&payload);
        assert_eq!(code, CmdErrorCode::Filesystem);
        assert!(msg.contains("read settings"));
        assert!(msg.contains("open failed"));
    }

    #[test]
    fn typed_error_round_trips_through_display() {
        let err = CmdError::with_code(CmdErrorCode::Database, "open failed");
        assert_eq!(err.code(), CmdErrorCode::Database);
        let rendered = err.to_string();
        let (code, msg) = parse_cmd_error(&rendered);
        assert_eq!(code, CmdErrorCode::Database);
        assert!(msg.contains("open failed"));
        let json = serde_json::to_string(&err).expect("serialize");
        let back: CmdError = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, err);
    }
}
