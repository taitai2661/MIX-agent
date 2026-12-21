//! Workspace content search and LSP diagnostics commands.

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::AppState;

use super::{resolve_root, HIDDEN_DIRS};

#[derive(Serialize, Clone)]
pub struct ContentMatchView {
    pub path: String,
    pub line: u32,
    pub column: u32,
    pub preview: String,
}

/// Find `needle_lower` (already lowercased) in `line`, case-insensitively,
/// and return its original byte offset and 1-based column.
///
/// Lowercasing can change byte lengths (e.g. `İ` → `i\u{307}`), so the byte
/// offset in the lowercased string must never be used to slice the original
/// line directly — that can land inside a multi-byte character and panic.
fn find_case_insensitive(line: &str, needle_lower: &str) -> Option<(usize, usize)> {
    if needle_lower.is_empty() {
        return None;
    }
    let mut lower = String::with_capacity(line.len());
    // (byte offset in `lower`, byte offset in `line`) for each source char.
    let mut starts: Vec<(usize, usize)> = Vec::with_capacity(line.len());
    for (orig_idx, ch) in line.char_indices() {
        starts.push((lower.len(), orig_idx));
        for lowered in ch.to_lowercase() {
            lower.push(lowered);
        }
    }
    let lower_idx = lower.find(needle_lower)?;
    let position = starts.partition_point(|(lower_start, _)| *lower_start <= lower_idx);
    let orig_idx = if position == 0 {
        0
    } else {
        starts[position - 1].1
    };
    let column = line[..orig_idx].chars().count() + 1;
    Some((orig_idx, column))
}

/// Case-insensitive text search across workspace files (ignored dirs excluded).
///
/// Capped to a bounded number of matches and a 1 MB per-file scan so a broad
/// query cannot freeze the UI or walk a generated bundle.
#[tauri::command]
pub async fn search_workspace_content(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<ContentMatchView>, String> {
    const MAX_SCAN_BYTES: u64 = 1024 * 1024;
    const MAX_TOTAL_SCAN_BYTES: u64 = 32 * 1024 * 1024;
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let root = resolve_root(&app, &state, &root_path).await?;
    let max = limit.unwrap_or(200).clamp(1, 500);
    let matches = tokio::task::spawn_blocking(move || {
        let mut builder = ignore::WalkBuilder::new(&root);
        builder.hidden(true);
        builder.git_ignore(true);
        builder.git_global(true);
        builder.git_exclude(true);
        builder.parents(true);
        for &dir in HIDDEN_DIRS {
            builder.add_custom_ignore_filename(dir);
        }
        let mut out: Vec<ContentMatchView> = Vec::new();
        let mut files_scanned = 0usize;
        let mut scanned_bytes = 0u64;
        for result in builder.build() {
            let Ok(entry) = result else { continue };
            if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                continue;
            }
            if files_scanned >= 2000 || out.len() >= max || scanned_bytes >= MAX_TOTAL_SCAN_BYTES {
                break;
            }
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.len() > MAX_SCAN_BYTES {
                continue;
            }
            let Ok(rel) = path.strip_prefix(&root) else {
                continue;
            };
            let rel_str = rel.to_string_lossy().to_string();
            if mixd_tools::permission::is_secret_path(&rel_str) {
                continue;
            }
            if scanned_bytes.saturating_add(meta.len()) > MAX_TOTAL_SCAN_BYTES {
                continue;
            }
            let Ok(bytes) = std::fs::read(path) else {
                continue;
            };
            scanned_bytes = scanned_bytes.saturating_add(bytes.len() as u64);
            if bytes.iter().take(4096).any(|b| *b == 0) {
                continue;
            }
            files_scanned += 1;
            let Ok(text) = String::from_utf8(bytes) else {
                continue;
            };
            for (line_index, line) in text.lines().enumerate() {
                let Some((_, column)) = find_case_insensitive(line, &needle) else {
                    continue;
                };
                let preview: String = line.chars().take(240).collect();
                out.push(ContentMatchView {
                    path: rel_str.clone(),
                    line: (line_index + 1) as u32,
                    column: column as u32,
                    preview,
                });
                if out.len() >= max {
                    break;
                }
            }
        }
        out
    })
    .await
    .map_err(crate::error::cmd_err)?;
    Ok(matches)
}

const CANDIDATE_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(30);
/// Upper bound on cached workspace roots. One entry per workspace ever opened
/// would otherwise live for the whole process lifetime.
const MAX_LSP_CANDIDATE_CACHE_ENTRIES: usize = 32;
type LspCandidateCache = std::sync::Mutex<
    std::collections::HashMap<std::path::PathBuf, (std::time::Instant, Vec<std::path::PathBuf>)>,
>;

fn lsp_candidate_cache() -> &'static LspCandidateCache {
    static CACHE: std::sync::OnceLock<LspCandidateCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Drop expired roots and, if still at the cap, the least recently cached one
/// so the following insert stays within [`MAX_LSP_CANDIDATE_CACHE_ENTRIES`].
fn prune_lsp_candidate_cache(
    cache: &mut std::collections::HashMap<
        std::path::PathBuf,
        (std::time::Instant, Vec<std::path::PathBuf>),
    >,
    now: std::time::Instant,
) {
    cache.retain(|_, (at, _)| now.saturating_duration_since(*at) < CANDIDATE_CACHE_TTL);
    while cache.len() >= MAX_LSP_CANDIDATE_CACHE_ENTRIES {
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

/// Walk the workspace for language-server-backed files, most recently
/// modified first. The candidate list is cached per root for 30 s so the
/// Problems panel's 15 s poll does not re-walk a large repository every time.
fn recent_lsp_candidates(root: &std::path::Path) -> Vec<std::path::PathBuf> {
    let cache = lsp_candidate_cache();
    if let Ok(guard) = cache.lock() {
        if let Some((at, cached)) = guard.get(root) {
            if at.elapsed() < CANDIDATE_CACHE_TTL {
                return cached.clone();
            }
        }
    }
    let mut builder = ignore::WalkBuilder::new(root);
    builder.hidden(true);
    builder.git_ignore(true);
    builder.git_global(true);
    builder.git_exclude(true);
    builder.parents(true);
    for &dir in HIDDEN_DIRS {
        builder.add_custom_ignore_filename(dir);
    }
    let mut found: Vec<(std::time::SystemTime, std::path::PathBuf)> = Vec::new();
    for result in builder.build() {
        let Ok(entry) = result else { continue };
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let path = entry.path();
        if !mixd_tools::registry::ToolRegistry::lsp_supports_path(path) {
            continue;
        }
        let modified = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .unwrap_or(std::time::UNIX_EPOCH);
        found.push((modified, path.to_path_buf()));
        if found.len() >= 4000 {
            break;
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    let candidates: Vec<std::path::PathBuf> =
        found.into_iter().take(12).map(|(_, path)| path).collect();
    if let Ok(mut guard) = cache.lock() {
        let now = std::time::Instant::now();
        prune_lsp_candidate_cache(&mut guard, now);
        guard.insert(root.to_path_buf(), (now, candidates.clone()));
    }
    candidates
}

#[derive(Serialize)]
pub struct WorkspaceDiagnosticsView {
    /// False when no supported language server binary is installed; the UI
    /// then falls back to diagnostics recorded in the conversation history.
    pub available: bool,
    pub diagnostics: Vec<serde_json::Value>,
}

/// Discover workspace source files for live language-server diagnostics,
/// most recently modified first, while always including explicitly requested
/// files (the file currently open in the editor) first.
#[tauri::command]
pub async fn workspace_diagnostics(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    paths: Option<Vec<String>>,
    wait_ms: Option<u64>,
) -> Result<WorkspaceDiagnosticsView, String> {
    let root = resolve_root(&app, &state, &root_path).await?;
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Some(list) = paths {
        for p in list {
            if candidates.len() >= 24 {
                break;
            }
            let Ok(path) = mixd_tools::files::FilesTool::safe_join(&root, &p) else {
                continue;
            };
            if mixd_tools::registry::ToolRegistry::lsp_supports_path(&path)
                && !candidates.contains(&path)
            {
                candidates.push(path);
            }
        }
    }
    let scan_root = root.clone();
    let recent = tokio::task::spawn_blocking(move || recent_lsp_candidates(&scan_root))
        .await
        .unwrap_or_default();
    for path in recent {
        if candidates.len() >= 12 {
            break;
        }
        if !candidates.contains(&path) {
            candidates.push(path);
        }
    }
    let registry = state.engine.tools.read().await.clone();
    let available = registry.lsp_available();
    let diagnostics = if available {
        registry
            .workspace_diagnostics(&root, &candidates, wait_ms.unwrap_or(1_200))
            .await
    } else {
        Vec::new()
    };
    Ok(WorkspaceDiagnosticsView {
        available,
        diagnostics,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        find_case_insensitive, prune_lsp_candidate_cache, CANDIDATE_CACHE_TTL,
        MAX_LSP_CANDIDATE_CACHE_ENTRIES,
    };
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    #[test]
    fn lsp_candidate_cache_prunes_stale_roots_and_stays_bounded() {
        let now = Instant::now();
        let stale_at = now
            .checked_sub(CANDIDATE_CACHE_TTL + Duration::from_secs(1))
            .unwrap_or(now);
        let mut cache = HashMap::new();
        cache.insert(PathBuf::from("/stale"), (stale_at, Vec::new()));
        cache.insert(PathBuf::from("/fresh"), (now, vec![PathBuf::from("a.rs")]));
        prune_lsp_candidate_cache(&mut cache, now);
        assert!(!cache.contains_key(&PathBuf::from("/stale")));
        assert!(cache.contains_key(&PathBuf::from("/fresh")));

        let mut cache = HashMap::new();
        for index in 0..(MAX_LSP_CANDIDATE_CACHE_ENTRIES + 10) {
            let stamp = now + Duration::from_millis(index as u64);
            prune_lsp_candidate_cache(&mut cache, stamp);
            cache.insert(
                PathBuf::from(format!("/workspace/{index}")),
                (stamp, Vec::new()),
            );
            assert!(cache.len() <= MAX_LSP_CANDIDATE_CACHE_ENTRIES);
        }
        assert_eq!(cache.len(), MAX_LSP_CANDIDATE_CACHE_ENTRIES);
        assert!(
            !cache.contains_key(&PathBuf::from("/workspace/0")),
            "the least recently cached workspace is evicted at the cap"
        );
    }

    #[test]
    fn case_insensitive_search_stays_on_char_boundaries() {
        // Lowercasing `İ` expands to `i` + combining dot, shifting later byte
        // offsets; the old slice used the lowered offset against the original.
        let (idx, column) = find_case_insensitive("İéx", "é").expect("match must be found");
        assert_eq!(idx, "İ".len());
        assert_eq!(column, 2);
        let (idx, column) = find_case_insensitive("Hello World", "world").expect("match");
        assert_eq!(idx, 6);
        assert_eq!(column, 7);
        assert!(find_case_insensitive("abc", "zzz").is_none());
    }
}
