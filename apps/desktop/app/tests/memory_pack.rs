//! Command-layer coverage for the Memory share pack wiring.
//!
//! `#[tauri::command]` functions cannot be called from a test directly, so
//! these exercise the exact function the import command delegates to, with a
//! real SQLite store. The contract under test is the trust boundary: bad
//! content is rejected before any write, and the default is a no-write dry run.

use mix_agent_desktop::commands::memory_pack::{import_pack_from_content, ImportMemoryPackInput};
use mixd_core::memory_pack::ImportOptions;
use mixd_storage::Storage;

const EXAMPLE: &str = include_str!("../../../../packs/memory-share-pack/example.memory-pack.json");

async fn temp_storage() -> Storage {
    let dir = std::env::temp_dir().join(format!("mixd-pack-test-{}", uuid::Uuid::new_v4()));
    Storage::open(&dir).await.expect("open temp storage")
}

async fn row_count(storage: &Storage, table: &str) -> i64 {
    sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}"))
        .fetch_one(storage.pool())
        .await
        .expect("count rows")
}

#[tokio::test]
async fn invalid_content_is_rejected_without_writing() {
    let storage = temp_storage().await;
    let bad = EXAMPLE.replace("mixd-memory-pack/1", "not-a-pack");
    let err = import_pack_from_content(&storage, &bad, &ImportOptions::default())
        .await
        .expect_err("an unsupported format must be rejected");
    assert!(err.to_string().contains("format"), "{err}");
    assert_eq!(row_count(&storage, "memories").await, 0);
    assert_eq!(row_count(&storage, "memory_links").await, 0);
}

#[tokio::test]
async fn a_sensitive_pack_is_rejected_before_the_preview() {
    let storage = temp_storage().await;
    let bad = EXAMPLE.replace(
        "ユーザは Zed を既定のエディタにしている",
        "api_key: sk-live-1234567890",
    );
    let err = import_pack_from_content(&storage, &bad, &ImportOptions::default())
        .await
        .expect_err("§8 must reject secrets in a pack too");
    assert!(err.to_string().contains("sensitive"), "{err}");
    assert_eq!(row_count(&storage, "memories").await, 0);
}

#[tokio::test]
async fn the_default_import_is_a_dry_run_that_writes_nothing() {
    // The WebView may omit both flags entirely.
    let input: ImportMemoryPackInput = serde_json::from_str(r#"{"content":"{}"}"#).expect("parse");
    assert!(input.dry_run, "dry run must be the safe default");
    assert!(!input.trust, "trust must be an explicit opt-in");

    let storage = temp_storage().await;
    let view = import_pack_from_content(&storage, EXAMPLE, &ImportOptions::default())
        .await
        .expect("valid pack");
    assert!(view.dry_run);
    assert!(!view.trusted);
    assert_eq!(view.items, 2);
    assert_eq!(view.report.created, 2);
    assert_eq!(view.report.links_restored, 1);
    assert!(
        view.warnings.iter().any(|w| w.contains("dry run")),
        "the UI must be told that nothing was written: {:?}",
        view.warnings
    );
    assert_eq!(row_count(&storage, "memories").await, 0, "no writes");
    assert_eq!(row_count(&storage, "memory_links").await, 0, "no writes");
    assert_eq!(
        row_count(&storage, "memory_revisions").await,
        0,
        "no writes"
    );
}

#[tokio::test]
async fn an_explicit_write_imports_memories_and_links_as_candidates() {
    let storage = temp_storage().await;
    let options = ImportOptions {
        trust: false, // explicit, but still untrusted: demote to candidate
        dry_run: false,
    };
    let view = import_pack_from_content(&storage, EXAMPLE, &options)
        .await
        .expect("import");
    assert!(!view.dry_run);
    assert_eq!(view.report.created, 2);
    assert_eq!(view.report.links_restored, 1);
    assert_eq!(row_count(&storage, "memories").await, 2);
    assert_eq!(row_count(&storage, "memory_links").await, 1);
    assert_eq!(row_count(&storage, "memory_revisions").await, 2);

    let states: Vec<String> = sqlx::query_scalar("SELECT lifecycle_state FROM memories")
        .fetch_all(storage.pool())
        .await
        .expect("states");
    assert!(
        states.iter().all(|state| state == "candidate"),
        "an untrusted pack must not import established memories: {states:?}"
    );
}
