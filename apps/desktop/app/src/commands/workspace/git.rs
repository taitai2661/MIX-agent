//! Git commands for the workspace review / branch UI.

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::AppState;

use super::{resolve_root, GIT_TIMEOUT_MS, MAX_DIFF_BYTES};

#[derive(Serialize)]
pub struct GitStatusEntry {
    /// Root-relative path (renames show the new path), unquoted.
    pub path: String,
    /// The compact XY status used by the file-tree badge.
    pub status: String,
    /// Index (staged) side of the XY pair. Space means "no change".
    pub index_status: String,
    /// Worktree (unstaged) side of the XY pair. Space means "no change".
    pub worktree_status: String,
}

#[derive(Serialize)]
pub struct GitStatusView {
    /// False when git is missing or the folder is not a repository.
    pub available: bool,
    pub branch: Option<String>,
    pub entries: Vec<GitStatusEntry>,
}

/// Apply the environment isolation shared by every git/gh subprocess in this
/// module. A repository's own `.git/config` is attacker-controlled when the
/// user opens an untrusted project, and inherited `GIT_*` variables can point
/// git at another repository, object store, external diff or SSH wrapper.
fn isolate_git_env(cmd: &mut tokio::process::Command) {
    cmd.env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ATTR_NOSYSTEM", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
        .env_remove("GIT_EXTERNAL_DIFF")
        .env_remove("GIT_ASKPASS")
        .env_remove("GIT_SSH_COMMAND")
        .env_remove("GIT_PROXY_COMMAND");
}

/// The single hardened git command builder used by local and network
/// subprocesses alike.
///
/// Every invocation neutralizes repo-level executable config (`core.fsmonitor`,
/// hooks, untracked cache) and the environment paths above. Network operations
/// additionally force `core.sshCommand=ssh` and clear `credential.helper=`
/// because a repository's `.git/config` could otherwise run an arbitrary
/// program during push/fetch. Trade-off: HTTPS credential helpers are disabled
/// for these calls (and terminal prompts are off), so same-machine auth relies
/// on SSH keys/agent or environment-provided credentials. That is deliberate:
/// opening an untrusted repository must not execute its config.
fn hardened_git_command(root: &std::path::Path, network: bool) -> tokio::process::Command {
    use tokio::process::Command;
    let mut cmd = Command::new("git");
    cmd.arg("-c")
        .arg("core.fsmonitor=false")
        .arg("-c")
        .arg("core.hooksPath=/dev/null")
        .arg("-c")
        .arg("core.untrackedCache=false");
    if network {
        cmd.arg("-c")
            .arg("core.sshCommand=ssh")
            .arg("-c")
            .arg("credential.helper=");
    }
    cmd.current_dir(root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    isolate_git_env(&mut cmd);
    cmd
}

async fn run_git(root: &std::path::Path, args: &[&str]) -> Result<std::process::Output, String> {
    // Same `kill_on_drop(true)` + `timeout` shape as the tools-side `run_once`
    // (`tools/src/terminal.rs`): a hung git must not outlive the call. Keep
    // the two in step; see the cross-reference there.
    let mut cmd = hardened_git_command(root, false);
    cmd.args(args);
    tokio::time::timeout(
        std::time::Duration::from_millis(GIT_TIMEOUT_MS),
        cmd.output(),
    )
    .await
    .map_err(|_| "git timed out".to_string())?
    .map_err(crate::error::cmd_err)
}

/// `git apply` reads the patch on stdin. Same hardening as [`run_git`], plus
/// one timeout covering both the stdin write and the process wait so a bad
/// patch cannot hang the UI thread.
async fn run_git_stdin(
    root: &std::path::Path,
    args: &[&str],
    input: &[u8],
) -> Result<std::process::Output, String> {
    use tokio::io::AsyncWriteExt;

    let fut = async {
        let mut cmd = hardened_git_command(root, false);
        cmd.args(args).stdin(std::process::Stdio::piped());
        let mut child = cmd.spawn().map_err(crate::error::cmd_err)?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(input)
                .await
                .map_err(|e| format!("git apply stdin failed: {e}"))?;
            // Dropping stdin closes the pipe so git reaches EOF.
        }
        child
            .wait_with_output()
            .await
            .map_err(crate::error::cmd_err)
    };
    tokio::time::timeout(std::time::Duration::from_millis(GIT_TIMEOUT_MS), fut)
        .await
        .map_err(|_| "git timed out".to_string())?
}

/// Branch names are re-read at most this often. `git status` is polled every
/// 15 s, and `rev-parse` used to be a second subprocess on every poll even
/// though the branch changes far less often.
const BRANCH_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(30);
/// Bound the process-global branch cache: one entry per workspace ever opened
/// would otherwise live for the life of the app.
const MAX_BRANCH_CACHE_ENTRIES: usize = 64;

type BranchCache = std::collections::HashMap<std::path::PathBuf, (std::time::Instant, String)>;

fn branch_cache() -> &'static std::sync::Mutex<BranchCache> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<BranchCache>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Drop expired entries and, if still at the cap, the oldest one so the next
/// insert leaves the map within [`MAX_BRANCH_CACHE_ENTRIES`].
fn prune_branch_cache(cache: &mut BranchCache, now: std::time::Instant) {
    cache.retain(|_, (at, _)| now.saturating_duration_since(*at) < BRANCH_CACHE_TTL);
    while cache.len() >= MAX_BRANCH_CACHE_ENTRIES {
        let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, (at, _))| *at)
            .map(|(path, _)| path.clone())
        else {
            break;
        };
        cache.remove(&oldest);
    }
}

async fn current_branch(root: &std::path::Path) -> Option<String> {
    if let Ok(cache) = branch_cache().lock() {
        if let Some((at, branch)) = cache.get(root) {
            if at.elapsed() < BRANCH_CACHE_TTL {
                return Some(branch.clone());
            }
        }
    }
    let branch = run_git(root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .await
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())?;
    if branch.is_empty() {
        return None;
    }
    if let Ok(mut cache) = branch_cache().lock() {
        let now = std::time::Instant::now();
        prune_branch_cache(&mut cache, now);
        cache.insert(root.to_path_buf(), (now, branch.clone()));
    }
    Some(branch)
}

/// `git status --porcelain` for the file tree decorations.
///
/// `all_untracked` controls `-uall` (one record per untracked file) versus
/// `-unormal` (untracked directories collapsed to one entry). The file tree
/// and titlebar only need the directory marker, so they use the cheap form;
/// the Changes pane opts into `-uall` because it lists individual files.
#[tauri::command]
pub async fn git_status(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    all_untracked: Option<bool>,
) -> Result<GitStatusView, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    // `-z` returns paths verbatim (space-separated records are NUL terminated).
    // Without it git C-quotes names with spaces or non-ASCII characters
    // (`"my notes.md"`, `"\346\227\245..."`); the UI then displayed the quotes
    // and passed them back to `git diff`, which matched nothing.
    let untracked = if all_untracked.unwrap_or(false) {
        "-uall"
    } else {
        "-unormal"
    };
    let output = match run_git(&root, &["status", "--porcelain=v1", "-z", untracked]).await {
        Ok(output) => output,
        Err(_) => {
            return Ok(GitStatusView {
                available: false,
                branch: None,
                entries: Vec::new(),
            })
        }
    };
    if !output.status.success() {
        // Not a repository (exit 128) or similar → git UI stays hidden.
        return Ok(GitStatusView {
            available: false,
            branch: None,
            entries: Vec::new(),
        });
    }
    let branch = current_branch(&root).await;

    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(GitStatusView {
        available: true,
        branch,
        entries: parse_porcelain_z(&stdout),
    })
}

/// Parse `git status --porcelain=v1 -z` records.
///
/// Records are `XY<space>path\0`; a rename/copy is followed by one extra
/// record with the original path. Keeping the two status letters separate lets
/// the Changes pane filter staged vs unstaged entries, and using `-z` means the
/// path is already raw (no C-style quoting for spaces or non-ASCII names).
fn parse_porcelain_z(stdout: &str) -> Vec<GitStatusEntry> {
    let mut entries = Vec::new();
    let mut records = stdout.split('\0');
    while let Some(line) = records.next() {
        if line.len() < 4 {
            continue;
        }
        // `split_at(2)` panics when byte 2 is not a UTF-8 boundary, which a
        // mangled path in `git status` can produce. `get` returns `None`
        // instead, so an unparseable line is skipped rather than crashing.
        let Some(xy) = line.get(..2) else {
            continue;
        };
        let index_status = xy.get(0..1).unwrap_or(" ").to_string();
        let worktree_status = xy.get(1..2).unwrap_or(" ").to_string();
        // `-z` uses `XY<space>path`; strip exactly the separator, not all
        // leading whitespace (a filename may legitimately begin with a space).
        let rest = line.get(2..).unwrap_or("");
        let path = rest.strip_prefix(' ').unwrap_or(rest);
        // Rename/copy records carry the original path as the next NUL record;
        // the new path is the one we display and act on.
        if index_status == "R"
            || index_status == "C"
            || worktree_status == "R"
            || worktree_status == "C"
        {
            records.next();
        }
        if path.is_empty() {
            continue;
        }
        entries.push(GitStatusEntry {
            path: path.to_string(),
            status: xy.trim().to_string(),
            index_status,
            worktree_status,
        });
    }
    entries
}

#[derive(Serialize)]
pub struct GitDiffView {
    pub available: bool,
    pub scope: String,
    pub unified_diff: String,
    pub truncated: bool,
}

/// Unified diff of the working tree (`unstaged`), the index (`staged`) or a
/// single file (`scope = "file"` with `path` set → both stages for that file).
#[tauri::command]
pub async fn git_diff(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    scope: String,
    path: Option<String>,
) -> Result<GitDiffView, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let mut args: Vec<String> = vec![
        "diff".into(),
        "--no-ext-diff".into(),
        "--no-textconv".into(),
        "--no-color".into(),
    ];
    let path = path.filter(|p| !p.trim().is_empty());
    match scope.as_str() {
        "staged" => args.push("--cached".into()),
        "file" => {}
        // Default: full working tree (unstaged) diff.
        _ => {}
    }
    // Validate the path against traversal before handing it to git, then use
    // the normalized root-relative form so `a/../b` cannot smuggle a
    // different target past the check into the subprocess.
    let mut rel_holder: Option<String> = None;
    if let Some(p) = &path {
        let target =
            mixd_tools::files::FilesTool::safe_join(&root, p).map_err(crate::error::cmd_err)?;
        let rel = target
            .strip_prefix(&root)
            .map(|r| r.to_string_lossy().to_string())
            .unwrap_or_else(|_| p.clone());
        rel_holder = Some(rel);
    }
    if let Some(rel) = rel_holder.as_deref() {
        args.push("--".into());
        args.push(rel.to_string());
    }
    let args_ref: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let output = match run_git(&root, &args_ref).await {
        Ok(output) => output,
        Err(_) => {
            return Ok(GitDiffView {
                available: false,
                scope,
                unified_diff: String::new(),
                truncated: false,
            })
        }
    };
    if !output.status.success() {
        return Ok(GitDiffView {
            available: false,
            scope,
            unified_diff: String::from_utf8_lossy(&output.stderr).to_string(),
            truncated: false,
        });
    }
    let mut unified = String::from_utf8_lossy(&output.stdout).to_string();
    let truncated = unified.len() > MAX_DIFF_BYTES;
    if truncated {
        // Shared boundary walk with the terminal tool
        // (`mixd_tools::terminal::truncate_to_char_boundary`): a byte cut
        // inside a multi-byte character panics, and the release profile aborts.
        let cut = mixd_tools::terminal::truncate_to_char_boundary(&unified, MAX_DIFF_BYTES).len();
        unified.truncate(cut);
    }
    Ok(GitDiffView {
        available: true,
        scope,
        unified_diff: unified,
        truncated,
    })
}

#[tauri::command]
pub async fn git_restore(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    path: String,
    staged: bool,
) -> Result<(), String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let target =
        mixd_tools::files::FilesTool::safe_join(&root, &path).map_err(crate::error::cmd_err)?;
    let rel = target
        .strip_prefix(&root)
        .map(|r| r.to_string_lossy().to_string())
        .unwrap_or_else(|_| path.clone());

    let args_vec: Vec<String> = if staged {
        vec![
            "restore".to_string(),
            "--staged".to_string(),
            "--".to_string(),
            rel.clone(),
        ]
    } else {
        vec!["restore".to_string(), "--".to_string(), rel.clone()]
    };
    let args: Vec<&str> = args_vec.iter().map(|s| s.as_str()).collect();

    let output = run_git(&root, &args)
        .await
        .map_err(|e| format!("git restore failed: {e}"))?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        if !staged && err.contains("did not match any file") && target.is_file() {
            let _ = tokio::fs::remove_file(&target).await;
            return Ok(());
        }
        return Err(format!("git restore error: {err}"));
    }

    Ok(())
}

/// Commit the currently staged changes.
///
/// Signing is disabled for this invocation: `commit.gpgsign` and `gpg.program`
/// live in the repository's own config, which is attacker-controlled when the
/// user opens an untrusted project. The UI manages staging explicitly, so the
/// command commits exactly what the user reviewed in the "ステージ済み" tab.
#[tauri::command]
pub async fn git_commit(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    message: String,
) -> Result<String, String> {
    const MAX_MESSAGE_BYTES: usize = 8 * 1024;
    let message = message.trim();
    if message.is_empty() {
        return Err("コミットメッセージを入力してください".to_string());
    }
    if message.len() > MAX_MESSAGE_BYTES {
        return Err(format!(
            "コミットメッセージが長すぎます（最大 {MAX_MESSAGE_BYTES} バイト）"
        ));
    }

    let root = resolve_root(&app, &state, &root_path).await?;
    let output = run_git(
        &root,
        &[
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            message,
            "--quiet",
        ],
    )
    .await
    .map_err(|e| format!("git commit failed: {e}"))?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let err = err.trim();
        return Err(format!(
            "git commit error: {}",
            if err.is_empty() { "unknown error" } else { err }
        ));
    }

    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

const MAX_PATCH_BYTES: usize = 2 * 1024 * 1024;

/// Decode a git C-quoted path (used for quotes/backslashes/non-UTF-8 bytes)
/// when the header carries one. A quote that is not a well-formed quoted path
/// is rejected rather than treated as literal filename text.
fn decode_git_path(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    if !raw.starts_with('"') {
        if raw.contains('"') {
            return Err("patch contains a malformed quoted path".to_string());
        }
        return Ok(raw.to_string());
    }
    if raw.len() < 2 || !raw.ends_with('"') {
        return Err("patch contains a malformed quoted path".to_string());
    }
    let inner = &raw[1..raw.len() - 1];
    let bytes = inner.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != b'\\' {
            out.push(bytes[index]);
            index += 1;
            continue;
        }
        index += 1;
        let Some(&escaped) = bytes.get(index) else {
            return Err("patch contains a malformed quoted path".to_string());
        };
        match escaped {
            b'\\' => {
                out.push(b'\\');
                index += 1;
            }
            b'"' => {
                out.push(b'"');
                index += 1;
            }
            b'n' => {
                out.push(b'\n');
                index += 1;
            }
            b't' => {
                out.push(b'\t');
                index += 1;
            }
            b'r' => {
                out.push(b'\r');
                index += 1;
            }
            b'0'..=b'7' => {
                let mut value = 0u32;
                let mut digits = 0;
                while digits < 3 {
                    let Some(&digit) = bytes.get(index) else {
                        break;
                    };
                    if !(b'0'..=b'7').contains(&digit) {
                        break;
                    }
                    value = value * 8 + u32::from(digit - b'0');
                    index += 1;
                    digits += 1;
                }
                if digits == 0 || value > 0xff {
                    return Err("patch contains a malformed quoted path".to_string());
                }
                out.push(value as u8);
            }
            _ => return Err("patch contains a malformed quoted path".to_string()),
        }
    }
    String::from_utf8(out).map_err(|_| "patch contains a non-UTF-8 path".to_string())
}

fn validate_patch_path(raw: &str) -> Result<(), String> {
    let raw = raw.trim();
    if raw.is_empty() || raw == "/dev/null" {
        return Ok(());
    }
    let decoded = decode_git_path(raw)?;
    let path = decoded.trim();
    if path.is_empty() || path == "/dev/null" {
        return Ok(());
    }
    // `git apply` defaults to -p1 for these UI patches; validate both the raw
    // and stripped spelling so `a/.env` cannot slip past the credential check.
    let stripped = path
        .strip_prefix("a/")
        .or_else(|| path.strip_prefix("b/"))
        .unwrap_or(path);
    if stripped.len() > 4096 || stripped.contains('\0') || stripped.chars().any(|c| c.is_control())
    {
        return Err("patch contains an invalid path".to_string());
    }
    if stripped.starts_with('/') || stripped.starts_with('\\') || {
        let bytes = stripped.as_bytes();
        bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
    } {
        return Err(format!("patch path must be relative: {path}"));
    }
    if stripped
        .split(['/', '\\'])
        .any(|component| component == "..")
    {
        return Err(format!("patch path escapes the workspace: {path}"));
    }
    if mixd_tools::permission::is_secret_path(path)
        || mixd_tools::permission::is_secret_path(stripped)
    {
        return Err(format!(
            "patch touches a restricted credential path: {stripped}"
        ));
    }
    Ok(())
}

/// Split a `diff --git` path pair while keeping quoted paths (which may
/// contain spaces and C-style escapes) as one token for decoding.
fn split_git_path_tokens(rest: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut chars = rest.chars();
    let mut quoted = false;
    while let Some(ch) = chars.next() {
        if quoted {
            current.push(ch);
            if ch == '\\' {
                if let Some(escaped) = chars.next() {
                    current.push(escaped);
                }
            } else if ch == '"' {
                quoted = false;
            }
        } else if ch == '"' {
            quoted = true;
            current.push(ch);
        } else if ch.is_whitespace() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
        } else {
            current.push(ch);
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// Remaining old/new line counts from a unified hunk header
/// (`@@ -old_start[,count] +new_start[,count] @@`).
fn parse_hunk_counts(line: &str) -> Option<(u32, u32)> {
    let rest = line.strip_prefix("@@ ")?;
    let end = rest.find(" @@")?;
    let mut parts = rest[..end].split_whitespace();
    let old = parts.next()?.strip_prefix('-')?;
    let new = parts.next()?.strip_prefix('+')?;
    let count = |spec: &str| -> Option<u32> {
        match spec.split_once(',') {
            Some((_, raw)) => raw.parse().ok(),
            None => Some(1),
        }
    };
    Some((count(old)?, count(new)?))
}

/// Reject patches that create/modify symlinks (or gitlinks), touch candidate
/// credential files, or contain suspicious/escaping paths before `git apply`
/// sees stdin. The UI only composes ordinary file hunks; these checks are a
/// defence against a crafted patch body.
fn validate_patch(patch: &str) -> Result<(), String> {
    let mut hunk: Option<(u32, u32)> = None;
    for line in patch.lines() {
        let line = line.trim_end_matches('\r');
        if let Some((old_left, new_left)) = hunk {
            let first = line.chars().next();
            let is_hunk_line =
                line.is_empty() || matches!(first, Some(' ') | Some('+') | Some('-') | Some('\\'));
            if is_hunk_line {
                let (next_old, next_new) = match first {
                    Some('-') => (old_left.saturating_sub(1), new_left),
                    Some('+') => (old_left, new_left.saturating_sub(1)),
                    Some('\\') => (old_left, new_left),
                    _ => (old_left.saturating_sub(1), new_left.saturating_sub(1)),
                };
                hunk = if next_old == 0 && next_new == 0 {
                    None
                } else {
                    Some((next_old, next_new))
                };
                continue;
            }
            // A non-hunk line before the declared counts ran out means the
            // header was malformed; parse this line as a header instead.
            hunk = None;
        }
        if let Some(rest) = line.strip_prefix("diff --git ") {
            for token in split_git_path_tokens(rest) {
                validate_patch_path(&token)?;
            }
            continue;
        }
        if line.starts_with("@@") {
            hunk = parse_hunk_counts(line);
            continue;
        }
        for prefix in [
            "new file mode ",
            "deleted file mode ",
            "old mode ",
            "new mode ",
        ] {
            if let Some(mode) = line.strip_prefix(prefix) {
                let mode = mode.trim();
                if mode == "120000" || mode == "160000" {
                    return Err("patch cannot create or modify symlinks or submodules".to_string());
                }
            }
        }
        if let Some(rest) = line.strip_prefix("index ") {
            if rest
                .split_whitespace()
                .last()
                .is_some_and(|mode| mode == "120000" || mode == "160000")
            {
                return Err("patch cannot create or modify symlinks or submodules".to_string());
            }
        }
        if let Some(rest) = line
            .strip_prefix("--- ")
            .or_else(|| line.strip_prefix("+++ "))
        {
            let raw = rest.split('\t').next().unwrap_or(rest).trim();
            validate_patch_path(raw)?;
        } else if let Some(rest) = line
            .strip_prefix("rename from ")
            .or_else(|| line.strip_prefix("rename to "))
            .or_else(|| line.strip_prefix("copy from "))
            .or_else(|| line.strip_prefix("copy to "))
        {
            validate_patch_path(rest.trim())?;
        }
    }
    Ok(())
}

/// Apply (or reverse-apply) a single-hunk patch.
///
/// The UI composes the file header plus one hunk from the diff it is showing.
/// `--recount` lets the hunk apply even when the UI dropped surrounding
/// context; `--cached` targets the index only, so reverting a staged hunk
/// leaves the working tree untouched (it becomes an unstaged change).
#[tauri::command]
pub async fn git_apply_patch(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    patch: String,
    reverse: bool,
    cached: bool,
) -> Result<(), String> {
    if patch.trim().is_empty() {
        return Err("patch is empty".to_string());
    }
    if patch.len() > MAX_PATCH_BYTES {
        return Err(format!("patch is too large (max {MAX_PATCH_BYTES} bytes)"));
    }
    validate_patch(&patch)?;
    let root = resolve_root(&app, &state, &root_path).await?;
    let mut args = vec![
        "apply",
        "--recount",
        "--unidiff-zero",
        "--whitespace=nowarn",
    ];
    if reverse {
        args.push("--reverse");
    }
    if cached {
        args.push("--cached");
    }
    args.push("-");

    let output = run_git_stdin(&root, &args, patch.as_bytes())
        .await
        .map_err(|e| format!("git apply failed: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let err = err.trim();
        return Err(format!(
            "git apply error: {}",
            if err.is_empty() { "unknown error" } else { err }
        ));
    }
    Ok(())
}

/// Stage or unstage a file (git add / git restore --staged).
#[tauri::command]
pub async fn git_stage(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    path: String,
    unstage: bool,
) -> Result<(), String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let target =
        mixd_tools::files::FilesTool::safe_join(&root, &path).map_err(crate::error::cmd_err)?;
    let rel = target
        .strip_prefix(&root)
        .map(|r| r.to_string_lossy().to_string())
        .unwrap_or_else(|_| path.clone());

    let args_vec: Vec<String> = if unstage {
        vec![
            "restore".to_string(),
            "--staged".to_string(),
            "--".to_string(),
            rel,
        ]
    } else {
        vec!["add".to_string(), "--".to_string(), rel]
    };
    let args: Vec<&str> = args_vec.iter().map(|s| s.as_str()).collect();

    let output = run_git(&root, &args)
        .await
        .map_err(|e| format!("git stage failed: {e}"))?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git stage error: {err}"));
    }

    Ok(())
}

/// Save an edited workspace file from the built-in editor.
///
/// The path goes through the same `safe_join` traversal checks as previews,
/// and credential filenames stay off-limits. Existing files keep their
/// permissions; new files must live in an existing directory. `expected_mtime_ms`
/// is the mtime observed when the editor loaded the file: if it no longer
/// matches, the file changed outside the editor (agent, terminal, another app)
/// and the save is refused instead of silently overwriting that change.
/// Returns the new modification time.

#[derive(Serialize)]
pub struct GitBranchesView {
    pub current: Option<String>,
    pub branches: Vec<String>,
    /// Remote-tracking branches (`origin/main`, …), excluding `*/HEAD`.
    pub remotes: Vec<String>,
}

#[derive(Serialize)]
pub struct GitCommitView {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub author: String,
    pub date: String,
}

/// Local branch names are validated before being passed to git (never through
/// a shell, but a leading `-` would still be parsed as an option).
fn validate_branch_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 200 {
        return Err("ブランチ名を入力してください".to_string());
    }
    if trimmed.starts_with('-')
        || trimmed.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
        })
        || trimmed.contains("..")
        || trimmed.ends_with('/')
    {
        return Err(format!("ブランチ名が不正です: {trimmed}"));
    }
    Ok(trimmed.to_string())
}

fn parse_branches(stdout: &str, head: Option<&str>) -> GitBranchesView {
    let branches: Vec<String> = stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && *line != "(HEAD detached at)")
        .map(str::to_string)
        .collect();
    let current = head
        .map(str::trim)
        .filter(|h| !h.is_empty() && *h != "HEAD")
        .map(str::to_string);
    GitBranchesView {
        current,
        branches,
        remotes: Vec::new(),
    }
}

fn parse_remote_branches(stdout: &str) -> Vec<String> {
    let mut remotes: Vec<String> = stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.ends_with("/HEAD"))
        .map(str::to_string)
        .collect();
    remotes.sort_by_key(|name| name.to_lowercase());
    remotes.dedup();
    remotes
}

#[tauri::command]
pub async fn git_branches(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
) -> Result<GitBranchesView, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let list = run_git(
        &root,
        &[
            "-c",
            "color.ui=false",
            "for-each-ref",
            "--format=%(refname:short)",
            "refs/heads",
        ],
    )
    .await?;
    if !list.status.success() {
        let err = String::from_utf8_lossy(&list.stderr);
        return Err(format!("git branch error: {}", err.trim()));
    }
    let head = run_git(&root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .await
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    let mut view = parse_branches(&String::from_utf8_lossy(&list.stdout), head.as_deref());
    let remotes = run_git(
        &root,
        &[
            "-c",
            "color.ui=false",
            "for-each-ref",
            "--format=%(refname:short)",
            "refs/remotes",
        ],
    )
    .await
    .ok()
    .filter(|output| output.status.success())
    .map(|output| parse_remote_branches(&String::from_utf8_lossy(&output.stdout)))
    .unwrap_or_default();
    view.remotes = remotes;
    // Put the current branch first, the rest alphabetically.
    view.branches.sort_by(|a, b| {
        let ac = view.current.as_deref() == Some(a.as_str());
        let bc = view.current.as_deref() == Some(b.as_str());
        bc.cmp(&ac)
            .then_with(|| a.to_lowercase().cmp(&b.to_lowercase()))
    });
    Ok(view)
}

/// Create a local tracking branch from a remote-tracking branch (e.g.
/// `origin/feature/x` → `feature/x`) and switch to it.
#[tauri::command]
pub async fn git_checkout_remote_branch(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    remote_branch: String,
) -> Result<String, String> {
    let remote_branch = validate_branch_name(&remote_branch)?;
    if !remote_branch.contains('/') {
        return Err(format!("リモートブランチ名が不正です: {remote_branch}"));
    }
    let root = resolve_root(&app, &state, &root_path).await?;
    let output = run_git(&root, &["checkout", "--track", &remote_branch])
        .await
        .map_err(|e| format!("git checkout failed: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git checkout error: {}", err.trim()));
    }
    if let Ok(mut cache) = branch_cache().lock() {
        cache.remove(&root);
    }
    Ok(String::from_utf8_lossy(&output.stderr).trim().to_string())
}

#[tauri::command]
pub async fn git_checkout_branch(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    branch: String,
) -> Result<String, String> {
    let branch = validate_branch_name(&branch)?;
    let root = resolve_root(&app, &state, &root_path).await?;
    let output = run_git(&root, &["checkout", &branch])
        .await
        .map_err(|e| format!("git checkout failed: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git checkout error: {}", err.trim()));
    }
    if let Ok(mut cache) = branch_cache().lock() {
        cache.remove(&root);
    }
    Ok(String::from_utf8_lossy(&output.stderr).trim().to_string())
}

#[tauri::command]
pub async fn git_create_branch(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    branch: String,
) -> Result<String, String> {
    let branch = validate_branch_name(&branch)?;
    let root = resolve_root(&app, &state, &root_path).await?;
    let output = run_git(&root, &["checkout", "-b", &branch])
        .await
        .map_err(|e| format!("git checkout -b failed: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git checkout -b error: {}", err.trim()));
    }
    if let Ok(mut cache) = branch_cache().lock() {
        cache.remove(&root);
    }
    Ok(branch)
}

fn parse_log(stdout: &str) -> Vec<GitCommitView> {
    stdout
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| {
            let mut parts = line.split('\x1f');
            let hash = parts.next()?.to_string();
            let short_hash = parts.next().unwrap_or_default().to_string();
            let subject = parts.next().unwrap_or_default().to_string();
            let author = parts.next().unwrap_or_default().to_string();
            let date = parts.next().unwrap_or_default().to_string();
            Some(GitCommitView {
                hash,
                short_hash,
                subject,
                author,
                date,
            })
        })
        .collect()
}

#[tauri::command]
pub async fn git_log(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    limit: Option<u32>,
) -> Result<Vec<GitCommitView>, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let n = limit.unwrap_or(20).clamp(1, 100).to_string();
    let output = run_git(
        &root,
        &[
            "-c",
            "color.ui=false",
            "log",
            &format!("-{n}"),
            "--date=iso-strict",
            "--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI",
        ],
    )
    .await
    .map_err(|e| format!("git log failed: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        // An empty repository has no commits yet; not an error worth a banner.
        if err.contains("does not have any commits yet")
            || err.contains("your current branch")
            || err.contains("unknown revision")
        {
            return Ok(Vec::new());
        }
        return Err(format!("git log error: {}", err.trim()));
    }
    Ok(parse_log(&String::from_utf8_lossy(&output.stdout)))
}

/// Longer-running git operation (push talks to a remote). Same hardening as
/// `run_git` plus the network-only config neutralization, with a 90 second
/// wall clock.
async fn run_git_network(
    root: &std::path::Path,
    args: &[&str],
) -> Result<std::process::Output, String> {
    let mut cmd = hardened_git_command(root, true);
    cmd.args(args);
    tokio::time::timeout(std::time::Duration::from_secs(90), cmd.output())
        .await
        .map_err(|_| "git timed out".to_string())?
        .map_err(crate::error::cmd_err)
}

/// Turn a failed network git command into an actionable message, adding a
/// credential hint when git failed because it could not authenticate.
fn network_error(action: &str, stdout: &str, stderr: &str) -> String {
    let message = if stderr.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };
    let lower = message.to_lowercase();
    let auth_failure = lower.contains("could not read username")
        || lower.contains("could not read password")
        || lower.contains("authentication failed")
        || lower.contains("permission denied")
        || lower.contains("terminal prompts disabled")
        || lower.contains("access denied")
        || lower.contains("repository not found");
    if auth_failure {
        format!(
            "{action}に失敗しました: {message}\nGit の認証情報（SSH キーまたは credential helper）を確認してください。"
        )
    } else {
        format!("{action}に失敗しました: {message}")
    }
}

async fn run_network_action(
    root: &std::path::Path,
    args: &[&str],
    action: &str,
) -> Result<String, String> {
    let output = run_git_network(root, args).await?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        return Err(network_error(action, &stdout, &stderr));
    }
    Ok(if stderr.is_empty() { stdout } else { stderr })
}

#[tauri::command]
pub async fn git_push(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
) -> Result<String, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let upstream = run_git(
        &root,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .await
    .ok()
    .filter(|o| o.status.success());
    if upstream.is_some() {
        run_network_action(&root, &["push"], "プッシュ").await
    } else {
        let branch = current_branch(&root)
            .await
            .ok_or_else(|| "現在のブランチを特定できません".to_string())?;
        run_network_action(&root, &["push", "-u", "origin", &branch], "プッシュ").await
    }
}

#[tauri::command]
pub async fn git_fetch(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
) -> Result<String, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let result = run_network_action(&root, &["fetch", "--prune"], "フェッチ").await?;
    if let Ok(mut cache) = branch_cache().lock() {
        cache.remove(&root);
    }
    Ok(result)
}

#[tauri::command]
pub async fn git_pull(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
) -> Result<String, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    // `--ff-only` refuses to create a merge commit behind the user's back; a
    // diverged branch reports an error instead of opening an editor/conflict.
    let result = run_network_action(&root, &["pull", "--ff-only"], "プル").await?;
    if let Ok(mut cache) = branch_cache().lock() {
        cache.remove(&root);
    }
    Ok(result)
}

/// Stash uncommitted changes (including untracked files).
#[tauri::command]
pub async fn git_stash_push(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
) -> Result<String, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let output = run_git(&root, &["stash", "push", "--include-untracked"])
        .await
        .map_err(|e| format!("git stash failed: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git stash error: {}", err.trim()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[tauri::command]
pub async fn git_stash_pop(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
) -> Result<String, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let output = run_git(&root, &["stash", "pop"])
        .await
        .map_err(|e| format!("git stash pop failed: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git stash pop error: {}", err.trim()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Create a pull request with the GitHub CLI (`gh`) for the current branch.
#[tauri::command]
pub async fn git_create_pr(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    title: String,
    body: String,
    base: Option<String>,
) -> Result<String, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let title = title.trim();
    if title.is_empty() {
        return Err("PR タイトルを入力してください".to_string());
    }
    if title.chars().count() > 200 || body.len() > 64 * 1024 {
        return Err("PR のタイトルまたは本文が長すぎます".to_string());
    }
    let mut args: Vec<String> = vec![
        "pr".into(),
        "create".into(),
        "--title".into(),
        title.to_string(),
        // Pass the body on stdin (`--body-file -`) instead of argv: large
        // descriptions exceed Windows' ~32K command-line limit when passed as
        // an argument.
        "--body-file".into(),
        "-".into(),
    ];
    if let Some(base) = base.map(|b| b.trim().to_string()).filter(|b| !b.is_empty()) {
        let base = validate_branch_name(&base)?;
        args.push("--base".into());
        args.push(base);
    }
    let output = tokio::time::timeout(std::time::Duration::from_secs(90), async {
        let mut cmd = tokio::process::Command::new("gh");
        cmd.args(&args)
            .current_dir(&root)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        // `gh` shells out to git; carry the same environment isolation so an
        // inherited GIT_* variable or repo-controlled helper cannot run.
        isolate_git_env(&mut cmd);
        let mut child = cmd.spawn().map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                "GitHub CLI (gh) が見つかりません。インストールしてログインしてください。"
                    .to_string()
            } else {
                format!("gh を実行できません: {err}")
            }
        })?;
        if let Some(mut stdin) = child.stdin.take() {
            use tokio::io::AsyncWriteExt as _;
            stdin
                .write_all(body.as_bytes())
                .await
                .map_err(|err| format!("PR 本文を gh へ渡せません: {err}"))?;
            // Dropping stdin signals EOF so `gh` proceeds.
        }
        child
            .wait_with_output()
            .await
            .map_err(|err| format!("gh を実行できません: {err}"))
    })
    .await
    .map_err(|_| "gh pr create timed out".to_string())??;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let out = String::from_utf8_lossy(&output.stdout);
        let message = if err.trim().is_empty() {
            out.trim()
        } else {
            err.trim()
        };
        return Err(format!("PR を作成できません: {message}"));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        hardened_git_command, parse_branches, parse_log, parse_porcelain_z, parse_remote_branches,
        prune_branch_cache, validate_branch_name, validate_patch, BRANCH_CACHE_TTL,
        MAX_BRANCH_CACHE_ENTRIES,
    };

    #[test]
    fn remote_branches_drop_head_symbolic_refs() {
        let remotes =
            parse_remote_branches("origin/HEAD\norigin/main\nupstream/feature/x\norigin/main\n");
        assert_eq!(
            remotes,
            vec!["origin/main".to_string(), "upstream/feature/x".to_string()]
        );
    }

    #[test]
    fn parses_paths_verbatim_including_spaces_and_non_ascii() {
        let entries = parse_porcelain_z(" M my notes.md\0?? 日本語.md\0");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].path, "my notes.md");
        assert_eq!(entries[0].index_status, " ");
        assert_eq!(entries[0].worktree_status, "M");
        assert_eq!(entries[1].path, "日本語.md");
        assert_eq!(entries[1].status, "??");
    }

    #[test]
    fn keeps_the_new_path_of_a_rename_and_skips_its_old_path() {
        let entries = parse_porcelain_z("RM renamed 日本.md\0日本語.md\0");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "renamed 日本.md");
        assert_eq!(entries[0].index_status, "R");
        assert_eq!(entries[0].worktree_status, "M");
    }

    #[test]
    fn skips_unparseable_records_instead_of_panicking() {
        assert!(parse_porcelain_z("M\0\u{FFFD}\0").is_empty());
        assert!(parse_porcelain_z("").is_empty());
    }

    #[test]
    fn branches_put_current_first_and_drop_detached_head() {
        let view = parse_branches("main\nfeature/x\n", Some("main"));
        assert_eq!(view.current.as_deref(), Some("main"));
        assert_eq!(
            view.branches,
            vec!["main".to_string(), "feature/x".to_string()]
        );
        let detached = parse_branches("", Some("HEAD"));
        assert!(detached.current.is_none());
    }

    #[test]
    fn log_parser_splits_unit_separators() {
        let raw = "abc123\x1fabc\x1ffix bug\x1fAlice\x1f2026-01-02T03:04:05Z\n";
        let commits = parse_log(raw);
        assert_eq!(commits.len(), 1);
        assert_eq!(commits[0].subject, "fix bug");
        assert_eq!(commits[0].author, "Alice");
    }

    #[test]
    fn branch_names_reject_options_and_whitespace() {
        assert!(validate_branch_name("feature/login").is_ok());
        assert!(validate_branch_name("--help").is_err());
        assert!(validate_branch_name("bad name").is_err());
        assert!(validate_branch_name("a..b").is_err());
        assert!(validate_branch_name("").is_err());
    }

    #[test]
    fn hardened_git_command_applies_env_and_network_config_isolation() {
        let std_cmd = |cmd: &tokio::process::Command| {
            cmd.as_std()
                .get_envs()
                .map(|(key, value)| {
                    (
                        key.to_string_lossy().into_owned(),
                        value.map(|v| v.to_string_lossy().into_owned()),
                    )
                })
                .collect::<Vec<_>>()
        };
        let args = |cmd: &tokio::process::Command| {
            cmd.as_std()
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
        };

        let local = hardened_git_command(std::path::Path::new("."), false);
        let local_env = std_cmd(&local);
        for (key, expected) in [
            ("GIT_CONFIG_GLOBAL", Some("/dev/null")),
            ("GIT_CONFIG_SYSTEM", Some("/dev/null")),
            ("GIT_CONFIG_NOSYSTEM", Some("1")),
            ("GIT_ATTR_NOSYSTEM", Some("1")),
            ("GIT_TERMINAL_PROMPT", Some("0")),
            ("GIT_DIR", None),
            ("GIT_SSH_COMMAND", None),
            ("GIT_ASKPASS", None),
            ("GIT_PROXY_COMMAND", None),
            ("GIT_EXTERNAL_DIFF", None),
            ("GIT_ALTERNATE_OBJECT_DIRECTORIES", None),
        ] {
            let found = local_env
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.clone());
            assert_eq!(
                found,
                Some(expected.map(str::to_string)),
                "environment entry {key}"
            );
        }
        let local_args = args(&local);
        assert!(local_args
            .windows(2)
            .any(|w| w[0] == "-c" && w[1] == "core.fsmonitor=false"));
        assert!(!local_args.iter().any(|a| a == "credential.helper="));

        let network = hardened_git_command(std::path::Path::new("."), true);
        let network_args = args(&network);
        for setting in [
            "core.sshCommand=ssh",
            "credential.helper=",
            "core.fsmonitor=false",
            "core.hooksPath=/dev/null",
        ] {
            assert!(
                network_args
                    .windows(2)
                    .any(|w| w[0] == "-c" && w[1] == setting),
                "missing network config {setting}"
            );
        }
    }

    #[test]
    fn patch_validation_rejects_secrets_traversal_and_symlinks() {
        let ordinary = "diff --git a/src/lib.rs b/src/lib.rs\n\
--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-old\n+new\n";
        assert!(validate_patch(ordinary).is_ok());

        let new_file = "diff --git a/notes.txt b/notes.txt\n\
new file mode 100644\nindex 0000000..abc\n--- /dev/null\n+++ b/notes.txt\n\
@@ -0,0 +1 @@\n+hello\n";
        assert!(validate_patch(new_file).is_ok());

        let secret = "diff --git a/.env b/.env\n\
--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-A=1\n+A=2\n";
        let err = validate_patch(secret).expect_err("secret path must be rejected");
        assert!(err.contains("credential"), "unexpected error: {err}");

        let quoted_secret = "diff --git \"a/\\056env\" \"b/\\056env\"\n\
old mode 100644\nnew mode 100755\n";
        assert!(validate_patch(quoted_secret).is_err());

        let traversal = "diff --git a/../outside b/../outside\n\
--- a/../outside\n+++ b/../outside\n@@ -1 +1 @@\n-a\n+b\n";
        assert!(validate_patch(traversal).is_err());

        let absolute = "diff --git a//etc/passwd b//etc/passwd\n\
--- /etc/passwd\n+++ /etc/passwd\n@@ -1 +1 @@\n-a\n+b\n";
        assert!(validate_patch(absolute).is_err());

        let symlink = "diff --git a/link b/link\n\
new file mode 120000\nindex 0000000..abc\n--- /dev/null\n+++ b/link\n\
@@ -0,0 +1 @@\n+target\n";
        let err = validate_patch(symlink).expect_err("symlink mode must be rejected");
        assert!(err.contains("symlink"), "unexpected error: {err}");
    }

    #[test]
    fn patch_validation_ignores_header_like_hunk_content() {
        // A removed line whose content starts with `--` is emitted as
        // `--- ...` inside the hunk; it must not be parsed as a file header.
        let patch = "diff --git a/query.sql b/query.sql\n\
--- a/query.sql\n+++ b/query.sql\n@@ -1 +1 @@\n\
--- .env is only a comment\n+-- fixed\n";
        assert!(validate_patch(patch).is_ok());
    }

    #[test]
    fn patch_validation_checks_second_file_in_multi_file_patch() {
        let patch = "--- a/one.txt\n+++ b/one.txt\n@@ -1 +1 @@\n-a\n+b\n\
--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-A=1\n+A=2\n";
        let err = validate_patch(patch).expect_err("second file header must be checked");
        assert!(err.contains("credential"), "unexpected error: {err}");
    }

    #[test]
    fn branch_cache_prunes_stale_entries_and_stays_bounded() {
        use std::collections::HashMap;
        use std::path::PathBuf;
        use std::time::{Duration, Instant};

        let now = Instant::now();
        let mut cache = HashMap::new();
        let stale_at = now
            .checked_sub(BRANCH_CACHE_TTL + Duration::from_secs(1))
            .unwrap_or(now);
        cache.insert(PathBuf::from("/stale"), (stale_at, "old".to_string()));
        cache.insert(PathBuf::from("/fresh"), (now, "main".to_string()));
        prune_branch_cache(&mut cache, now);
        assert!(!cache.contains_key(&PathBuf::from("/stale")));
        assert!(cache.contains_key(&PathBuf::from("/fresh")));

        let mut cache = HashMap::new();
        for index in 0..(MAX_BRANCH_CACHE_ENTRIES + 10) {
            let stamp = now + Duration::from_millis(index as u64);
            prune_branch_cache(&mut cache, stamp);
            cache.insert(
                PathBuf::from(format!("/repo/{index}")),
                (stamp, "main".into()),
            );
            assert!(cache.len() <= MAX_BRANCH_CACHE_ENTRIES);
        }
        assert_eq!(cache.len(), MAX_BRANCH_CACHE_ENTRIES);
        assert!(
            !cache.contains_key(&PathBuf::from("/repo/0")),
            "the oldest entry is evicted at the cap"
        );
    }
}
