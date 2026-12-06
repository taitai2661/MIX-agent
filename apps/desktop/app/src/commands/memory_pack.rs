//! B10: Memory共有パックの export / import コマンド。
//!
//! 型と検証は `mixd_core::memory_pack` が持ち、ここは Tauri の境界と
//! `MemoryService` / `memory_links` への永続化だけを担当する。import は
//! 必ず `MemoryPack::validate()` を通し、既定では dry run（`trust` は明示的な
//! オプトイン）。検証に成功したパックだけが DB に触れる。

use std::collections::{HashMap, HashSet};

use crate::AppState;
use chrono::Utc;
use mixd_core::memory::MemoryService;
use mixd_core::memory_pack::{
    ImportOptions, ImportReport, MemoryPack, PackItem, PackLink, PACK_FORMAT, PACK_ITEM_LIMIT,
    PACK_LINK_LIMIT,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

/// Import arguments sent by the WebView.
///
/// `content` is the pack JSON itself; `path` is an absolute path the user
/// picked in a native dialog (read with an access grant, so a forged path
/// cannot bypass the picker). `dry_run` defaults to **true** and `trust` to
/// **false**: both have to be opting in explicitly.
#[derive(Debug, Deserialize)]
#[serde(default)]
pub struct ImportMemoryPackInput {
    pub content: Option<String>,
    pub path: Option<String>,
    pub trust: bool,
    pub dry_run: bool,
}

impl Default for ImportMemoryPackInput {
    fn default() -> Self {
        Self {
            content: None,
            path: None,
            trust: false,
            dry_run: true,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct MemoryPackExportView {
    /// Pretty JSON, ready for `save_text_file`.
    pub json: String,
    pub items: usize,
    pub links: usize,
    /// The store has more than the pack's item ceiling; only the first
    /// `PACK_ITEM_LIMIT` rows were exported.
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
pub struct MemoryPackImportView {
    pub dry_run: bool,
    pub trusted: bool,
    pub items: usize,
    pub links: usize,
    pub report: ImportReport,
    /// Shown verbatim by the settings pane. A dry run that would change
    /// lifecycles is not a silent success.
    pub warnings: Vec<String>,
}

/// Build a pack from the current store, bounded by the schema's own limits.
pub async fn build_pack(storage: &mixd_storage::Storage) -> anyhow::Result<(MemoryPack, bool)> {
    let rows = MemoryService::list(storage, PACK_ITEM_LIMIT + 1).await?;
    let truncated = rows.len() > PACK_ITEM_LIMIT;
    let items: Vec<PackItem> = rows
        .into_iter()
        .take(PACK_ITEM_LIMIT)
        .map(|m| PackItem {
            id: m.id,
            title: m.title,
            content: m.content,
            role: m.role,
            scope: m.scope,
            source_kind: m.source_kind,
            lifecycle_state: m.lifecycle_state,
            verification: m.verification,
            confidence: m.confidence,
            salience: m.salience,
            strength: m.strength,
            pinned: m.pinned,
        })
        .collect();
    let included: HashSet<&str> = items.iter().map(|item| item.id.as_str()).collect();

    let rows: Vec<(String, String, String, f64)> = sqlx::query_as(
        "SELECT source_memory_id, target_memory_id, kind, weight FROM memory_links \
         WHERE owner_id = ? ORDER BY created_at ASC LIMIT ?",
    )
    .bind(mixd_storage::records::SINGLE_USER_ID)
    .bind(PACK_LINK_LIMIT as i64)
    .fetch_all(storage.pool())
    .await?;
    let links: Vec<PackLink> = rows
        .into_iter()
        .filter(|(source, target, _, _)| {
            included.contains(source.as_str()) && included.contains(target.as_str())
        })
        .map(|(source, target, kind, weight)| PackLink {
            source,
            target,
            kind,
            weight,
        })
        .collect();

    Ok((
        MemoryPack {
            format: PACK_FORMAT.to_string(),
            meta: mixd_core::memory_pack::PackMeta {
                exported_at: Utc::now(),
                exporter: "desktop".to_string(),
                source: "desktop".to_string(),
                count: items.len(),
            },
            items,
            links,
        },
        truncated,
    ))
}

#[tauri::command]
pub async fn export_memory_pack(
    state: State<'_, AppState>,
) -> Result<MemoryPackExportView, String> {
    let (pack, truncated) = build_pack(state.storage.as_ref())
        .await
        .map_err(crate::error::cmd_err)?;
    let items = pack.items.len();
    let links = pack.links.len();
    let json = serde_json::to_string_pretty(&pack).map_err(crate::error::cmd_err)?;
    Ok(MemoryPackExportView {
        json,
        items,
        links,
        truncated,
    })
}

fn normalized(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Parse, validate, preview and (only when `dry_run` is false) apply a pack.
///
/// Deliberately free of `State` / `AppHandle` so the command's behaviour can be
/// exercised from an integration test. No row is written until validation and
/// the whole preview have succeeded.
pub async fn import_pack_from_content(
    storage: &mixd_storage::Storage,
    content: &str,
    options: &ImportOptions,
) -> anyhow::Result<MemoryPackImportView> {
    let pack: MemoryPack = serde_json::from_str(content)
        .map_err(|err| anyhow::anyhow!("invalid memory pack JSON: {err}"))?;
    pack.validate()?;

    let mut warnings = Vec::new();
    if !options.trust {
        warnings.push(
            "信頼していないため、取り込む Memory の lifecycle はすべて candidate になります。"
                .to_string(),
        );
    }
    if options.dry_run {
        warnings.push("これは dry run です。書き込みは行われていません。".to_string());
    }

    // Resolve pack ids to the rows the import would touch: an exact content
    // match is reinforced, everything else gets a fresh id. The same map is
    // used for links, so an edge can never point at an id the pack invented
    // for a row that was not actually created.
    let mut resolved: HashMap<String, String> = HashMap::new();
    let mut by_content: HashMap<String, String> = HashMap::new();
    let mut report = ImportReport::default();
    for item in &pack.items {
        let content_key = normalized(&item.content);
        if let Some(id) = by_content.get(&content_key) {
            resolved.insert(item.id.clone(), id.clone());
            report.reinforced += 1;
            continue;
        }
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT id FROM memories WHERE owner_id = ? \
             AND json_extract(data, '$.content') = ? LIMIT 1",
        )
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(item.content.trim())
        .fetch_optional(storage.pool())
        .await?;
        let id = match existing {
            Some(id) => {
                report.reinforced += 1;
                id
            }
            None => {
                report.created += 1;
                uuid::Uuid::new_v4().to_string()
            }
        };
        by_content.insert(content_key, id.clone());
        resolved.insert(item.id.clone(), id);
    }
    let link_count = pack
        .links
        .iter()
        .filter(|link| resolved.contains_key(&link.source) && resolved.contains_key(&link.target))
        .count();
    report.links_restored = link_count;
    if pack.links.len() != link_count {
        warnings.push("一部のリンクは端点が見つからず復元されません。".to_string());
    }

    if options.dry_run {
        return Ok(MemoryPackImportView {
            dry_run: true,
            trusted: options.trust,
            items: pack.items.len(),
            links: link_count,
            report,
            warnings,
        });
    }

    // One transaction: a half-imported pack would leave links pointing at
    // rows that never arrived.
    let mut tx = storage.pool().begin().await?;
    let now = Utc::now().to_rfc3339();
    for item in &pack.items {
        let Some(id) = resolved.get(&item.id) else {
            anyhow::bail!(
                "memory pack item `{}` was resolved during preview but is missing at import time",
                item.id
            );
        };
        let lifecycle = MemoryPack::import_lifecycle(item, options);
        let data = serde_json::json!({
            "title": item.title,
            "content": item.content,
            "role": item.role,
            "scope": item.scope,
            "sourceKind": item.source_kind,
            "verification": item.verification,
            "pinned": item.pinned,
        });
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM memories WHERE id = ?)")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
        if exists {
            // The row already carried this content; keep its history and only
            // count the reinforcement. Rewriting its fields would erase an
            // unrelated local edit made since the pack was exported.
            sqlx::query(
                "UPDATE memories SET activation_count = activation_count + 1, \
                 last_reinforced_at = ?, updated_at = ? WHERE id = ?",
            )
            .bind(&now)
            .bind(&now)
            .bind(id)
            .execute(&mut *tx)
            .await?;
            continue;
        }
        sqlx::query(
            "INSERT INTO memories (id, owner_id, data, created_at, lifecycle_state, role, scope, \
             source_kind, confidence, salience, strength, updated_at, verification) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(id)
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(data.to_string())
        .bind(&now)
        .bind(lifecycle)
        .bind(&item.role)
        .bind(&item.scope)
        .bind(&item.source_kind)
        .bind(item.confidence)
        .bind(item.salience)
        .bind(item.strength)
        .bind(&now)
        .bind(&item.verification)
        .execute(&mut *tx)
        .await?;
        let revision = serde_json::json!({
            "memoryId": id,
            "title": item.title,
            "content": item.content,
            "lifecycle_state": lifecycle,
            "superseded_by_id": null,
            "disputed_by_id": null,
            "pinned": item.pinned,
        });
        sqlx::query(
            "INSERT INTO memory_revisions (id, owner_id, data, created_at) VALUES (?, ?, ?, ?)",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(revision.to_string())
        .bind(&now)
        .execute(&mut *tx)
        .await?;
    }

    let mut restored = 0usize;
    for link in &pack.links {
        let (Some(source), Some(target)) = (resolved.get(&link.source), resolved.get(&link.target))
        else {
            continue;
        };
        let result = sqlx::query(
            "INSERT INTO memory_links \
             (id, owner_id, source_memory_id, target_memory_id, kind, weight, \
              coactivation_count, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?) \
             ON CONFLICT(owner_id, source_memory_id, target_memory_id, kind) DO NOTHING",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(source)
        .bind(target)
        .bind(&link.kind)
        .bind(link.weight.clamp(0.0, 1.0))
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        restored += result.rows_affected() as usize;
    }
    report.links_restored = restored;
    tx.commit().await?;

    Ok(MemoryPackImportView {
        dry_run: false,
        trusted: options.trust,
        items: pack.items.len(),
        links: restored,
        report,
        warnings,
    })
}

#[tauri::command]
pub async fn import_memory_pack(
    app: AppHandle,
    state: State<'_, AppState>,
    input: ImportMemoryPackInput,
) -> Result<MemoryPackImportView, String> {
    let content = match (input.content.as_deref(), input.path.as_deref()) {
        (Some(content), _) => content.to_string(),
        (None, Some(path)) => {
            crate::commands::access::ensure_access(
                &app,
                &state,
                std::path::Path::new(path),
                "読み込む",
            )
            .await?;
            tokio::fs::read_to_string(path)
                .await
                .map_err(crate::error::cmd_err)?
        }
        (None, None) => {
            return Err("メモリパックの内容またはファイルを指定してください".to_string())
        }
    };
    let options = ImportOptions {
        trust: input.trust,
        dry_run: input.dry_run,
    };
    import_pack_from_content(state.storage.as_ref(), &content, &options)
        .await
        .map_err(crate::error::cmd_err)
}
