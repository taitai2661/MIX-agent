//! Workspace browsing commands for the file tree / review UI.
//!
//! The WebView has no `fs` / `shell` access, so directory listing, file
//! preview and git status all go through these commands. Every path is
//! resolved against the requested project root with the same traversal checks
//! as the `files` Tool.

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::AppState;

/// Hard cap per directory listing (defensive against huge folders).
const MAX_DIR_ENTRIES: usize = 2_000;
/// Hard cap for a previewed file.
const MAX_FILE_BYTES: u64 = 1024 * 1024;
/// Cap for git diff output handed to the UI.
const MAX_DIFF_BYTES: usize = 512 * 1024;
/// Wall-clock limit for git subprocesses.
const GIT_TIMEOUT_MS: u64 = 10_000;

/// Directory names hidden from the tree by default (always-hidden noise).
const HIDDEN_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".venv",
    "venv",
    "__pycache__",
];

async fn resolve_root(
    app: &AppHandle,
    state: &AppState,
    root_path: &str,
) -> Result<std::path::PathBuf, String> {
    let trimmed = root_path.trim();
    if trimmed.is_empty() {
        return Err("root_path required".to_string());
    }
    let path = std::path::PathBuf::from(trimmed);
    if !path.is_dir() {
        return Err(format!("フォルダが見つかりません: {trimmed}"));
    }
    let root = path.canonicalize().map_err(crate::error::cmd_err)?;
    crate::commands::access::ensure_root(app, state, &root).await?;
    Ok(root)
}

#[derive(Serialize)]
pub struct DirEntryView {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub hidden: bool,
}

/// List one directory level for the file tree. `path` is root-relative;
/// dotfiles are returned with `hidden: true` so the tree can filter them.
#[tauri::command]
pub async fn list_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    path: String,
) -> Result<Vec<DirEntryView>, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let target =
        mixd_tools::files::FilesTool::safe_join(&root, &path).map_err(crate::error::cmd_err)?;
    if !target.is_dir() {
        return Ok(Vec::new());
    }
    let read = tokio::task::spawn_blocking(move || -> Result<Vec<DirEntryView>, String> {
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(&target).map_err(crate::error::cmd_err)? {
            let entry = entry.map_err(crate::error::cmd_err)?;
            let meta = match entry.metadata() {
                Ok(meta) => meta,
                Err(_) => continue,
            };
            let name = entry.file_name().to_string_lossy().to_string();
            let hidden = name.starts_with('.') || HIDDEN_DIRS.contains(&name.as_str());
            entries.push(DirEntryView {
                is_dir: meta.is_dir(),
                size: meta.len(),
                name,
                hidden,
            });
            if entries.len() >= MAX_DIR_ENTRIES {
                break;
            }
        }
        entries.sort_by(|a, b| {
            (b.is_dir, a.name.to_lowercase()).cmp(&(a.is_dir, b.name.to_lowercase()))
        });
        Ok(entries)
    })
    .await
    .map_err(crate::error::cmd_err)??;
    Ok(read)
}

#[derive(Serialize)]
pub struct FileContentView {
    pub path: String,
    pub content: String,
    pub truncated: bool,
    pub is_binary: bool,
    /// Modification time (ms since the Unix epoch) used as the optimistic
    /// concurrency token when the editor saves this file back.
    pub mtime_ms: Option<u64>,
}

fn file_mtime_ms(meta: &std::fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis() as u64)
}

/// Read a project file for the read-only preview pane.
#[tauri::command]
pub async fn read_workspace_file(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    path: String,
) -> Result<FileContentView, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let target =
        mixd_tools::files::FilesTool::safe_join(&root, &path).map_err(crate::error::cmd_err)?;
    if !target.is_file() {
        return Err(format!("ファイルが見つかりません: {path}"));
    }
    let meta = tokio::fs::metadata(&target)
        .await
        .map_err(crate::error::cmd_err)?;
    if meta.len() > MAX_FILE_BYTES {
        return Err(format!(
            "ファイルが大きすぎます（{} KB / 上限 1024 KB）",
            meta.len() / 1024
        ));
    }
    let bytes = tokio::fs::read(&target)
        .await
        .map_err(crate::error::cmd_err)?;
    let mtime_ms = file_mtime_ms(&meta);
    match String::from_utf8(bytes) {
        Ok(content) => Ok(FileContentView {
            path,
            content,
            truncated: false,
            is_binary: false,
            mtime_ms,
        }),
        Err(err) => {
            if looks_binary(err.as_bytes()) {
                Ok(FileContentView {
                    path,
                    content: String::new(),
                    truncated: false,
                    is_binary: true,
                    mtime_ms,
                })
            } else {
                Err("UTF-8 として読み込めません".to_string())
            }
        }
    }
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8_000).any(|b| *b == 0)
}

/// Find workspace files respecting .gitignore and default exclusion lists.
/// Returns relative paths, up to `limit` entries (default 300).
#[tauri::command]
pub async fn find_workspace_files(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<String>, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let max = limit.unwrap_or(300).min(1000);
    let q = query
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());

    let files = tokio::task::spawn_blocking(move || {
        let mut builder = ignore::WalkBuilder::new(&root);
        builder.hidden(true);
        builder.git_ignore(true);
        builder.git_global(true);
        builder.git_exclude(true);
        builder.parents(true);

        for &dir in HIDDEN_DIRS {
            builder.add_custom_ignore_filename(dir);
        }

        let mut results = Vec::new();
        for result in builder.build() {
            let entry = match result {
                Ok(e) => e,
                Err(_) => continue,
            };
            if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                continue;
            }
            let path = entry.path();
            let Ok(rel) = path.strip_prefix(&root) else {
                continue;
            };
            let rel_str = rel.to_string_lossy().to_string();

            if let Some(ref needle) = q {
                if !rel_str.to_lowercase().contains(needle) {
                    continue;
                }
            }

            results.push(rel_str);
            if results.len() >= max {
                break;
            }
        }
        results
    })
    .await
    .map_err(crate::error::cmd_err)?;

    Ok(files)
}

/// Restore a file's working tree or staged state (git restore / discard).
#[tauri::command]
pub async fn write_workspace_file(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    path: String,
    content: String,
    expected_mtime_ms: Option<u64>,
) -> Result<u64, String> {
    const MAX_WRITE_BYTES: usize = 2 * 1024 * 1024;
    if content.len() > MAX_WRITE_BYTES {
        return Err("ファイルが大きすぎます（上限 2 MB）".to_string());
    }
    let root = resolve_root(&app, &state, &root_path).await?;
    if mixd_tools::permission::is_secret_path(&path) {
        return Err("認証情報を含むファイルはエディタから保存できません".to_string());
    }
    let target =
        mixd_tools::files::FilesTool::safe_join(&root, &path).map_err(crate::error::cmd_err)?;
    if mixd_tools::permission::is_secret_path_resolved(&path, Some(&root)) {
        return Err("認証情報を含むファイルはエディタから保存できません".to_string());
    }
    if target.is_dir() {
        return Err("フォルダには書き込めません".to_string());
    }
    let parent = target
        .parent()
        .ok_or_else(|| "保存先のフォルダがありません".to_string())?;
    if !parent.is_dir() {
        return Err("保存先のフォルダが存在しません".to_string());
    }
    let write_target = target.clone();
    let bytes = content.into_bytes();
    tokio::task::spawn_blocking(move || -> Result<u64, String> {
        let current_mtime = std::fs::symlink_metadata(&write_target)
            .ok()
            .filter(|meta| meta.is_file())
            .and_then(|meta| file_mtime_ms(&meta));
        if let Some(expected) = expected_mtime_ms {
            let unchanged = current_mtime.is_some_and(|actual| {
                // Some filesystems truncate mtimes; treat a small rounding
                // difference as unchanged.
                actual.abs_diff(expected) <= 2
            });
            if !unchanged {
                return Err(
                    "ファイルがエディタの外で変更されました。再読み込みしてから保存してください。"
                        .to_string(),
                );
            }
        }
        mixd_tools::files::atomic_write_bytes(&write_target, &bytes)
            .map_err(crate::error::cmd_err)?;
        let meta = std::fs::metadata(&write_target).map_err(crate::error::cmd_err)?;
        Ok(file_mtime_ms(&meta).unwrap_or(0))
    })
    .await
    .map_err(crate::error::cmd_err)?
}

mod git;
mod search;

pub use git::*;
pub use search::*;
