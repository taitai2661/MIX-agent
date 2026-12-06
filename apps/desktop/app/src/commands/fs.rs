//! Workspace-scoped read helpers for the UI.
//!
//! The WebView is denied direct `fs` plugin access; these commands are the
//! surface it uses instead. Path resolution mirrors the `files` Tool
//! (`mixd_tools::files`): the root is the active project's folder when one is
//! given, otherwise the app's current directory, and every path is checked
//! against traversal.

use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::commands::access::{ensure_access, ensure_root};
use crate::diff;
use crate::path_grants::PathGrants;
use crate::AppState;

#[derive(Deserialize)]
pub struct DiffInput {
    pub path: String,
    #[serde(default)]
    pub content: String,
    /// Project root to resolve `path` against; `None` → process CWD.
    #[serde(default)]
    pub root_path: Option<String>,
    /// For an `edit` call: apply this replacement to the on-disk content.
    /// `content` is a whole-file proposal and cannot represent an edit, so
    /// passing the `@@` preview as `content` diffed a five-line snippet against
    /// the entire file.
    #[serde(default)]
    pub old_string: Option<String>,
    #[serde(default)]
    pub new_string: Option<String>,
}

#[derive(Serialize)]
pub struct FileDiffView {
    pub path: String,
    pub unified_diff: String,
    pub added: u32,
    pub removed: u32,
    pub is_new: bool,
    /// True when the preview is degraded (binary old content or read error).
    pub truncated: bool,
}

/// Upper bound on the on-disk file a diff preview will read. Larger files are
/// shown as a whole-file replacement instead of loading them into memory.
const MAX_DIFF_BYTES: u64 = 2 * 1024 * 1024;

/// Resolve the on-disk path a diff preview will read.
///
/// With `root_path = None` the root is the process CWD, which for a
/// double-clicked GUI app can be `/`. `safe_join` then happily resolves a
/// relative path like `etc/some/file` to a real system file, so the resolved
/// target — not just the root — must go through the grant check below.
fn resolve_diff_target(root_path: Option<&str>, path: &str) -> Result<std::path::PathBuf, String> {
    let root = mixd_tools::files::FilesTool::resolve_context_root(root_path)
        .map_err(crate::error::cmd_err)?;
    mixd_tools::files::FilesTool::safe_join(&root, path).map_err(crate::error::cmd_err)
}

/// True when the resolved target needs a fresh confirmation.
///
/// A grant on a *folder root* covers its children, so the common
/// `root_path = Some(project)` flow stays a single prompt. A relative path that
/// lands outside every granted root (including the implicit CWD root) is not
/// covered and must be confirmed before any bytes are read.
fn diff_target_needs_confirmation(grants: &PathGrants, target: &Path) -> bool {
    !grants.is_granted(target)
}

/// Preview what a `files` write would change, without touching the file.
#[tauri::command]
pub async fn preview_file_diff(
    app: AppHandle,
    state: State<'_, AppState>,
    input: DiffInput,
) -> Result<FileDiffView, String> {
    let path = input.path.trim();
    if path.is_empty() {
        return Err("path required".to_string());
    }
    // The root decides which files are reachable, so an ungranted root gets
    // the same confirmation as a directly-read file.
    if let Some(root_path) = input.root_path.as_deref().filter(|r| !r.trim().is_empty()) {
        let requested = std::path::Path::new(root_path);
        if !requested.is_dir() {
            return Err(format!("フォルダが見つかりません: {root_path}"));
        }
        let canonical = requested.canonicalize().map_err(crate::error::cmd_err)?;
        ensure_root(&app, &state, &canonical).await?;
    }
    let target = resolve_diff_target(input.root_path.as_deref(), path)?;
    // Always gate the resolved target. The root check above grants the project
    // folder, but with `root_path = None` there is no root check at all and a
    // relative path could point at any file below the process CWD. When the
    // target is already covered by a grant this is a no-op.
    if diff_target_needs_confirmation(&state.grants, &target) {
        ensure_access(&app, &state, &target, "読み込む").await?;
    }

    // Symlink guard before the read: `safe_join` resolves symlink *components*,
    // but a symlink swapped in at the leaf afterwards would make `read_to_string`
    // follow it. The `files` Tool opens with `O_NOFOLLOW` (`open_no_follow`);
    // this preview path keeps the plain read as the minimal fix, so a leaf
    // symlink is detected here and re-validated after canonicalization instead
    // of being read blindly.
    if let Ok(link_meta) = tokio::fs::symlink_metadata(&target).await {
        if link_meta.file_type().is_symlink() {
            let canonical = tokio::fs::canonicalize(&target)
                .await
                .map_err(crate::error::cmd_err)?;
            let root_canon =
                mixd_tools::files::FilesTool::resolve_context_root(input.root_path.as_deref())
                    .map_err(crate::error::cmd_err)?;
            if !canonical.starts_with(&root_canon) {
                return Err("path escapes the workspace".to_string());
            }
            // Re-gate the resolved target: a swapped symlink must not inherit
            // the grant of the name that was checked above.
            if diff_target_needs_confirmation(&state.grants, &canonical) {
                ensure_access(&app, &state, &canonical, "読み込む").await?;
            }
        }
    }

    let meta = tokio::fs::metadata(&target).await.ok();
    let exists = meta.is_some();
    // A diff is a preview, not the file itself. Reading a multi-hundred-megabyte
    // workspace file (or a generated bundle) into memory only to show three
    // lines of context used to stall the async executor; the read is capped and
    // degrades to a whole-file replacement like the binary case does.
    let too_large = meta
        .as_ref()
        .map(|m| m.len() > MAX_DIFF_BYTES)
        .unwrap_or(false);
    let read = if exists && !too_large {
        tokio::fs::read_to_string(&target).await
    } else {
        Ok(String::new())
    };
    let (disk, truncated) = match read {
        Ok(content) => (content, too_large),
        // Non-UTF-8 (binary) old content: degrade to a whole-file replacement.
        Err(_) => (String::new(), true),
    };

    let proposed = match (input.old_string.as_deref(), input.new_string.as_deref()) {
        (Some(old), Some(new)) if !old.is_empty() => match disk.find(old) {
            Some(pos) => {
                let mut out =
                    String::with_capacity(disk.len().saturating_sub(old.len()) + new.len());
                out.push_str(&disk[..pos]);
                out.push_str(new);
                out.push_str(&disk[pos + old.len()..]);
                out
            }
            // The file itself could not be read (too large / non-UTF-8): we
            // have no basis to claim the anchor is missing, so degrade to the
            // whole-file replacement the truncation already promises.
            None if truncated => format!("{disk}{new}"),
            // The edit already landed (or the anchor drifted): the file on disk
            // *is* the result, so there is nothing pending to show. But if the
            // disk does not contain the new content either, the anchor drifted
            // and showing an empty diff would mask the problem.
            None if disk.contains(new) => disk.clone(),
            None => {
                return Err(
                    "anchor not found in file and file does not already contain the new content"
                        .to_string(),
                );
            }
        },
        // `append` / `create`: `new_string` is added to what is already there.
        (_, Some(new)) => format!("{disk}{new}"),
        _ => input.content.clone(),
    };

    let result = diff::unified_diff(path, &disk, &proposed, 3);
    Ok(FileDiffView {
        path: path.to_string(),
        unified_diff: result.unified,
        added: result.added,
        removed: result.removed,
        is_new: result.is_new && !exists,
        truncated,
    })
}

/// Hard cap for user-picked attachments (the model context is the real limit).
const MAX_ATTACHMENT_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Serialize)]
pub struct AttachmentPayload {
    pub kind: String,
    pub mime_type: String,
    pub data_base64: String,
    pub filename: String,
}

/// Read a file the user picked with the OS dialog so it can be attached to a
/// message. The path never comes from the WebView's own logic, only from the
/// dialog result, and the size is capped.
#[tauri::command]
pub async fn read_attachment(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<AttachmentPayload, String> {
    let path = std::path::PathBuf::from(path.trim());
    ensure_access(&app, &state, &path, "読み込む").await?;
    let filename = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "attachment".to_string());
    // TOCTOU hardening: open first, then fstat the handle. A metadata-then-
    // read sequence lets a swapped path grow past the cap between the two
    // calls; the handle pins the inode and the second size check plus the
    // capped read below bound what is actually loaded.
    let file = tokio::fs::File::open(&path)
        .await
        .map_err(|e| format!("cannot read {filename}: {e}"))?;
    let meta = file
        .metadata()
        .await
        .map_err(|e| format!("cannot read {filename}: {e}"))?;
    if !meta.is_file() {
        return Err(format!("{filename} is not a file"));
    }
    if meta.len() > MAX_ATTACHMENT_BYTES {
        return Err(format!(
            "{filename} is {} MB; the limit is 8 MB",
            meta.len() / (1024 * 1024)
        ));
    }
    use tokio::io::AsyncReadExt as _;
    let mut limited = file.take(MAX_ATTACHMENT_BYTES + 1);
    let mut bytes = Vec::new();
    limited
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| format!("cannot read {filename}: {e}"))?;
    if bytes.len() as u64 > MAX_ATTACHMENT_BYTES {
        return Err(format!("{filename} exceeds the 8 MB limit"));
    }
    let mime = mime_from_name(&filename);
    let kind = if mime.starts_with("image/") {
        "image"
    } else {
        "file"
    };
    Ok(AttachmentPayload {
        kind: kind.to_string(),
        mime_type: mime.to_string(),
        data_base64: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes),
        filename,
    })
}

fn mime_from_name(name: &str) -> String {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "pdf" => "application/pdf",
        "txt" | "md" | "log" => "text/plain",
        "json" => "application/json",
        "csv" => "text/csv",
        _ => "application/octet-stream",
    }
    .to_string()
}

/// Open a URL in the user's default handler. Only `http`/`https` (browser),
/// `mailto` (mail client) and `file` (local file, workspace-granted only) are
/// allowed; anything else (`javascript:`, custom app schemes, …) is rejected
/// so a rendered string can never become an arbitrary protocol launch.
/// `file:` targets go through the same grant confirmation as any other file
/// read — without it a WebView-forged path could open a sensitive local file
/// in another application.
#[tauri::command]
pub async fn open_external(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
) -> Result<(), String> {
    const ALLOWED_SCHEMES: &[&str] = &["http", "https", "mailto", "file"];
    let parsed = url::Url::parse(url.trim()).map_err(crate::error::cmd_err)?;
    if !ALLOWED_SCHEMES.contains(&parsed.scheme()) {
        return Err("only http(s), mailto and file URLs can be opened".to_string());
    }
    if parsed.scheme() == "file" {
        let file_path = parsed
            .to_file_path()
            .map_err(|_| "invalid file URL".to_string())?;
        ensure_access(&app, &state, &file_path, "開く").await?;
    }
    let url = parsed.to_string();
    #[cfg(target_os = "macos")]
    let mut command = tokio::process::Command::new("open");
    #[cfg(target_os = "linux")]
    let mut command = tokio::process::Command::new("xdg-open");
    // Do not route this through `cmd /C start`: Rust passes arguments using
    // the MSVCRT quoting rules, not cmd's, so a URL containing `&` (common in
    // query strings) would be split into a second command by cmd.exe.
    // `rundll32` invokes the URL handler directly and receives the URL as one
    // argument.
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut c = tokio::process::Command::new("rundll32.exe");
        c.arg("url.dll,FileProtocolHandler");
        c
    };
    command
        .arg(&url)
        .spawn()
        .map_err(|e| format!("failed to open URL: {e}"))?;
    Ok(())
}

/// Write UTF-8 text to a path the user picked with the OS save dialog (used
/// by the Markdown export). Parent directories must already exist.
///
/// TOCTOU note: the grant check above (`ensure_access`) and the write below
/// are not atomic — a path the user approved could be swapped for a symlink
/// (or replaced by a huge file) in between. Fully closing that window needs an
/// `open(O_NOFOLLOW)`-then-`fstat` write path; as a minimal hardening step the
/// written file is re-checked *after* the write (not a symlink, within the
/// size cap) and a mismatch is reported instead of silently succeeding.
#[tauri::command]
pub async fn save_text_file(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    content: String,
) -> Result<u64, String> {
    const MAX_WRITE_BYTES: u64 = 2 * 1024 * 1024;
    let path = std::path::PathBuf::from(path.trim());
    if path.as_os_str().is_empty() {
        return Err("path required".to_string());
    }
    if content.len() as u64 > MAX_WRITE_BYTES {
        return Err(format!(
            "content is {} bytes; the limit is {MAX_WRITE_BYTES} bytes",
            content.len()
        ));
    }
    ensure_access(&app, &state, &path, "書き込む").await?;
    reject_pre_write_symlink(&path)?;
    let bytes = content.len() as u64;
    tokio::fs::write(&path, content)
        .await
        .map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    verify_written_file(&path, bytes, MAX_WRITE_BYTES)?;
    Ok(bytes)
}

/// Verify a just-written file: it must not be a symlink and must still be
/// within the size cap. Best-effort post-write re-check against a
/// grant-check/write TOCTOU swap; a mismatch is an error, never silent.
fn verify_written_file(path: &Path, expected_bytes: u64, max_bytes: u64) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(path)
        .map_err(|e| format!("cannot verify {}: {e}", path.display()))?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "{} became a symlink during the write; refusing to trust it",
            path.display()
        ));
    }
    if !meta.is_file() {
        return Err(format!("{} is not a file after the write", path.display()));
    }
    if meta.len() > max_bytes || meta.len() != expected_bytes {
        return Err(format!(
            "{} changed during the write (now {} bytes); refusing to trust it",
            path.display(),
            meta.len()
        ));
    }
    Ok(())
}

/// Refuse an obvious pre-write symlink swap. Does not close the TOCTOU
/// window (see the post-write `verify_written_file`), just fails fast.
fn reject_pre_write_symlink(path: &Path) -> Result<(), String> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "{} is a symlink; refusing to write through it",
                path.display()
            ));
        }
    }
    Ok(())
}

/// Write base64-decoded bytes to a path from the OS save dialog (used by the
/// skill ZIP export).
///
/// Same TOCTOU note as `save_text_file`: the grant check and the write are
/// not atomic, so the result is re-verified after the write and a mismatch
/// is an error.
#[tauri::command]
pub async fn save_base64_file(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    data_base64: String,
) -> Result<u64, String> {
    const MAX_WRITE_BYTES: u64 = 8 * 1024 * 1024;
    const MAX_BASE64_CHARS: usize = 12 * 1024 * 1024;
    let path = std::path::PathBuf::from(path.trim());
    if path.as_os_str().is_empty() {
        return Err("path required".to_string());
    }
    if data_base64.len() > MAX_BASE64_CHARS {
        return Err("base64 payload is too large".to_string());
    }
    ensure_access(&app, &state, &path, "書き込む").await?;
    reject_pre_write_symlink(&path)?;
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data_base64)
        .map_err(|e| format!("invalid base64: {e}"))?;
    if bytes.len() as u64 > MAX_WRITE_BYTES {
        return Err(format!(
            "decoded file is {} bytes; the limit is {MAX_WRITE_BYTES} bytes",
            bytes.len()
        ));
    }
    let len = bytes.len() as u64;
    tokio::fs::write(&path, bytes)
        .await
        .map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    verify_written_file(&path, len, MAX_WRITE_BYTES)?;
    Ok(len)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_relative_path_outside_an_explicitly_granted_root_needs_confirmation() {
        let base =
            std::env::temp_dir().join(format!("mix-diff-access-{}", uuid::Uuid::new_v4().simple()));
        let root = base.join("project");
        let nested = root.join("nested");
        std::fs::create_dir_all(&nested).expect("create project");
        std::fs::write(nested.join("ok.txt"), "inside").expect("write inside");
        // This is where `root_path = None` would land when the process CWD is
        // the parent of the granted project: a sibling, not a child.
        std::fs::write(base.join("secret.txt"), "outside").expect("write outside");

        let grants = PathGrants::default();
        grants.grant_permanent(&root);

        let inside = resolve_diff_target(Some(root.to_str().unwrap()), "nested/ok.txt")
            .expect("resolve inside");
        assert!(!diff_target_needs_confirmation(&grants, &inside));

        let outside = resolve_diff_target(Some(root.to_str().unwrap()), "../secret.txt");
        // safe_join itself refuses to escape an explicit root; the important
        // assertion below is that a resolved path outside the grant is not
        // silently trusted (the implicit-CWD case).
        assert!(
            outside.is_err() || diff_target_needs_confirmation(&grants, &base.join("secret.txt"))
        );
        assert!(diff_target_needs_confirmation(
            &grants,
            &base.join("secret.txt")
        ));

        std::fs::remove_dir_all(&base).ok();
    }
}
