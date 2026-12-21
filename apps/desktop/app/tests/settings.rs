//! Integration coverage for the settings command layer.
//!
//! `app_settings` holds exactly one row (`id = 'singleton'`). Saves merge the
//! incoming document into it with SQLite `json_patch`: the input wins per key,
//! while keys written by another build or window survive. The WebView sends
//! the whole form back on autosave, so fields this build knows are rewritten
//! on every save — but that is a merge, not a document replacement.

use mix_agent_desktop::commands::settings::{read_settings, write_settings, SettingsView};
use mixd_storage::Storage;

async fn temp_storage() -> Storage {
    let dir = std::env::temp_dir().join(format!("mixd-settings-test-{}", uuid::Uuid::new_v4()));
    Storage::open(&dir).await.expect("open temp storage")
}

fn full_settings() -> SettingsView {
    SettingsView {
        default_model_id: Some("prov:model-a".into()),
        default_mode: Some("agent".into()),
        egress_allowlist: vec!["https://api.example.com".into()],
        browser_allow_local: true,
        language: Some("ja".into()),
        theme: Some("dark".into()),
        projects_root: Some("/tmp/projects".into()),
        project_doc_max_bytes: Some(65_536),
        project_doc_fallback_filenames: vec!["TEAM_GUIDE.md".into()],
        verify_command: Some("cargo test --workspace".into()),
        format_command: Some("cargo fmt".into()),
        sandbox_terminal: true,
        sandbox_terminal_network: cfg!(target_os = "macos"),
        sandbox_terminal_strict: true,
        // Non-default so the round trip proves the review floor survives.
        review_edits: true,
        // Non-default so the round trip proves the key survives.
        approval_ttl_minutes: 240,
        // Kept in the contract as `"status"` only; the legacy `"banner"` value
        // is normalised instead of being carried through a round trip.
        approval_display: "status".into(),
        monthly_budget_usd: Some(25.0),
        memory_auto_formation: false,
        // Non-default on purpose: the default is `true`, so carrying `false`
        // proves the key survived rather than being re-derived.
        discover_user_skills: false,
        // Non-default on purpose: `true` is what proves the round trip carried
        // the key rather than re-deriving §4's `false`.
        memory_link_embedding_neighbors: true,
        // Non-default on purpose so the round trip proves the key survives.
        chatgpt_enabled: true,
        // Not available yet: only `false` is accepted, so the round trip must
        // carry the honest value rather than re-deriving it.
        database_encryption: false,
        onboarding_completed: Some(true),
        auto_check_updates: false,
        auto_download_updates: false,
        // Non-default on purpose, so the round trip proves the Spotlight keys
        // survive alongside the update flags.
        spotlight_enabled: true,
        spotlight_index_body: true,
        local_scan_on_start: false,
        local_stop_on_exit: false,
        local_auto_start: false,
        local_keep_alive: Some("30m".into()),
        local_context_window: Some(16384),
        local_prefer: true,
        // Non-default on purpose, so the round trip proves the key survives.
        auto_priority: "speed".into(),
        auto_fallback_attempts: 2,
        // Non-default on purpose: the shipped default is `true`, so carrying
        // `false` proves the key survives a settings round trip.
        live_activities_enabled: false,
        // Non-default on purpose, so the round trip proves the privacy key
        // survives alongside the enable flag.
        live_activities_show_details: true,
    }
}

#[tokio::test]
async fn a_missing_row_reads_back_as_the_defaults() {
    let storage = temp_storage().await;
    let read = read_settings(storage.pool()).await.expect("read");
    assert_eq!(read, SettingsView::default());
    assert!(read.egress_allowlist.is_empty());
    assert_eq!(read.language, None);
    assert_eq!(read.onboarding_completed, None);
    // One approval surface: the run status bar opens the review drawer.
    assert_eq!(read.approval_display, "status");
    // Codex parity: database encryption defaults off.
    assert!(
        !read.database_encryption,
        "database encryption must default off (Codex parity)"
    );
    // Memory spec §6: auto formation ships enabled; `false` is an opt-out.
    assert!(read.memory_auto_formation, "auto formation defaults to on");
    // Live Activities ship enabled and can be turned off in Settings.
    assert!(
        read.live_activities_enabled,
        "Live Activities default to on (no-op on unsupported platforms)"
    );
    assert!(
        !read.live_activities_show_details,
        "Live Activity titles/details default off so menu-bar content stays private"
    );
    assert!(
        read.discover_user_skills,
        "personal skills ship enabled; only an explicit false disables them"
    );
    // Memory spec §4 「(3) は既定オフ」: the embedding-neighbour source ships
    // disabled, so `false` is the contract rather than a derived accident.
    assert!(
        !read.memory_link_embedding_neighbors,
        "embedding-neighbour links must default off (spec §4)"
    );
    // The update flow ships on: check and stage a download, then install on
    // the next normal quit. Neither action restarts the app by itself.
    assert!(
        read.auto_check_updates,
        "the launch update check ships enabled"
    );
    assert!(
        read.auto_download_updates,
        "background update downloads ship enabled"
    );
}

/// A row written before the onboarding flag existed has no such key. Serde must
/// fill it in rather than failing the whole document, otherwise upgrading the
/// app would hand every existing user the wizard again — which is also the
/// behaviour a fresh install depends on.
#[tokio::test]
async fn a_row_without_the_onboarding_key_reads_back_as_never_onboarded() {
    let storage = temp_storage().await;
    sqlx::query("INSERT INTO app_settings (id, owner_id, data) VALUES ('singleton', ?, ?)")
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(r#"{"default_mode":"agent","theme":"dark"}"#)
        .execute(storage.pool())
        .await
        .expect("insert legacy row");

    let read = read_settings(storage.pool()).await.expect("read");
    assert_eq!(read.onboarding_completed, None);
    // The rest of the legacy document still deserializes.
    assert_eq!(read.default_mode.as_deref(), Some("agent"));
    assert_eq!(read.theme.as_deref(), Some("dark"));
    // A document that predates the approval-display key reads as the compact
    // status bar, not as the opt-in banner.
    assert_eq!(read.approval_display, "status");
    // A document that predates the auto-formation key reads as enabled.
    assert!(
        read.memory_auto_formation,
        "a legacy row must not silently disable memory auto formation"
    );
    // The opposite contract: a document that predates the §4 source-(3) key
    // must read as *off*, because §4 says the source ships off.
    assert!(
        !read.memory_link_embedding_neighbors,
        "a legacy row must not silently enable embedding-neighbour links"
    );
    assert!(
        !read.database_encryption,
        "a legacy row must not silently enable database encryption"
    );
}

/// Older builds wrote `database_encryption: true` even though the connection
/// never applied a SQLCipher passphrase. That row must read back as `false` so
/// the UI and diagnostics cannot keep claiming an at-rest protection that does
/// not exist.
#[tokio::test]
async fn a_legacy_encryption_flag_reads_back_as_unencrypted() {
    let storage = temp_storage().await;
    sqlx::query("INSERT INTO app_settings (id, owner_id, data) VALUES ('singleton', ?, ?)")
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(r#"{"database_encryption":true,"theme":"dark"}"#)
        .execute(storage.pool())
        .await
        .expect("insert legacy row");

    let read = read_settings(storage.pool()).await.expect("read");
    assert!(
        !read.database_encryption,
        "the staged encryption flag must not outlive the unimplemented wiring"
    );
    assert_eq!(read.theme.as_deref(), Some("dark"));
}

/// An unknown value must not poison every later save: the UI would keep the
/// value it read and the next autosave would be rejected by validation with no
/// visible cause. Normalize on read so the document stays honest.
#[tokio::test]
async fn an_unknown_approval_display_reads_back_as_the_default() {
    let storage = temp_storage().await;
    sqlx::query("INSERT INTO app_settings (id, owner_id, data) VALUES ('singleton', ?, ?)")
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(r#"{"approval_display":"top","theme":"dark"}"#)
        .execute(storage.pool())
        .await
        .expect("insert legacy row");

    let read = read_settings(storage.pool()).await.expect("read");
    assert_eq!(read.approval_display, "status");
    // The rest of the row is left alone by the normalization.
    assert_eq!(read.theme.as_deref(), Some("dark"));
}

/// A user who had opted into the old banner must see the single status surface
/// after upgrading. The stored row is left intact until an explicit save.
#[tokio::test]
async fn a_legacy_banner_row_reads_back_as_the_single_status_surface() {
    let storage = temp_storage().await;
    let raw_row = r#"{"approval_display":"banner","theme":"dark"}"#;
    sqlx::query("INSERT INTO app_settings (id, owner_id, data) VALUES ('singleton', ?, ?)")
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(raw_row)
        .execute(storage.pool())
        .await
        .expect("insert legacy row");

    let read = read_settings(storage.pool()).await.expect("read");
    assert_eq!(read.approval_display, "status");
    assert_eq!(read.theme.as_deref(), Some("dark"));

    let stored: (String,) = sqlx::query_as("SELECT data FROM app_settings WHERE id = 'singleton'")
        .fetch_one(storage.pool())
        .await
        .expect("row preserved");
    assert_eq!(stored.0, raw_row, "a read must not rewrite the stored row");

    // An explicit save is where the legacy value is replaced.
    let written = write_settings(storage.pool(), read).await.expect("write");
    assert_eq!(written.approval_display, "status");
    let stored: (String,) = sqlx::query_as("SELECT data FROM app_settings WHERE id = 'singleton'")
        .fetch_one(storage.pool())
        .await
        .expect("stored row");
    let stored: serde_json::Value = serde_json::from_str(&stored.0).expect("json");
    assert_eq!(stored["approval_display"], "status");
}

/// Normalization is view-only. A row written by a newer build must survive a
/// read untouched: downgrading it in the database would silently destroy a
/// value this build cannot even name.
#[tokio::test]
async fn normalizing_an_unknown_approval_display_does_not_rewrite_the_row() {
    let storage = temp_storage().await;
    let raw_row = r#"{"approval_display":"future-mode","theme":"dark"}"#;
    sqlx::query("INSERT INTO app_settings (id, owner_id, data) VALUES ('singleton', ?, ?)")
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(raw_row)
        .execute(storage.pool())
        .await
        .expect("insert future row");

    let read = read_settings(storage.pool()).await.expect("read");
    assert_eq!(
        read.approval_display, "status",
        "view is normalized for the UI"
    );
    assert_eq!(read.theme.as_deref(), Some("dark"));

    let stored: (String,) = sqlx::query_as("SELECT data FROM app_settings WHERE id = 'singleton'")
        .fetch_one(storage.pool())
        .await
        .expect("row preserved");
    assert_eq!(stored.0, raw_row, "read must not persist the downgrade");
}

/// An explicit `write_settings` is where a normalised value gets persisted:
/// validation still rejects invalid input, so a future value cannot be saved
/// through this build's command surface.
#[tokio::test]
async fn write_settings_rejects_an_invalid_approval_display() {
    let storage = temp_storage().await;
    let input = SettingsView {
        approval_display: "top".into(),
        ..Default::default()
    };

    let err = write_settings(storage.pool(), input)
        .await
        .expect_err("an unknown display mode must be rejected");
    assert!(err.contains("approval_display"), "unexpected error: {err}");
    assert!(
        err.contains("top"),
        "offending value must be reported: {err}"
    );

    // No partial write: a later read still sees the defaults.
    let read = read_settings(storage.pool()).await.expect("read");
    assert_eq!(read, SettingsView::default());
}

/// Reads normalise without rewriting the row; an explicit save is what replaces
/// the stored value. `write_settings` must return the same normalised shape as
/// `read_settings`, otherwise `get_settings` and `update_settings` disagree.
#[tokio::test]
async fn an_explicit_save_normalizes_and_returns_the_same_view_as_a_read() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    sqlx::query("INSERT INTO app_settings (id, owner_id, data) VALUES ('singleton', ?, ?)")
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(r#"{"approval_display":"future-mode","database_encryption":true,"theme":"dark"}"#)
        .execute(pool)
        .await
        .expect("insert future row");

    let input = SettingsView {
        theme: Some("dark".into()),
        ..Default::default()
    };
    let written = write_settings(pool, input).await.expect("write");
    assert_eq!(written.approval_display, "status");
    assert!(!written.database_encryption);
    assert_eq!(written.theme.as_deref(), Some("dark"));

    let read = read_settings(pool).await.expect("read");
    assert_eq!(written, read, "the write and read paths must agree");

    // Unlike a read, the save is allowed to replace the invalid values.
    let stored: (String,) = sqlx::query_as("SELECT data FROM app_settings WHERE id = 'singleton'")
        .fetch_one(pool)
        .await
        .expect("stored row");
    let stored: serde_json::Value = serde_json::from_str(&stored.0).expect("json");
    assert_eq!(stored["approval_display"], "status");
    assert_eq!(stored["database_encryption"], false);
}

#[tokio::test]
async fn a_full_row_round_trips() {
    let storage = temp_storage().await;
    let expected = full_settings();
    write_settings(storage.pool(), expected.clone())
        .await
        .expect("write");

    let read = read_settings(storage.pool()).await.expect("read");
    assert_eq!(read, expected);
}

/// Saves are a `json_patch` merge, not a document replacement: two saves leave
/// one row, known fields take the second value, and a key this build does not
/// know survives because the patch never mentions it.
#[tokio::test]
async fn a_second_save_merges_known_fields_and_keeps_unknown_ones() {
    let storage = temp_storage().await;
    let pool = storage.pool();

    write_settings(pool, full_settings())
        .await
        .expect("first write");
    sqlx::query("UPDATE app_settings SET data = json_set(data, '$.futureKey', 'kept') WHERE id = 'singleton'")
        .execute(pool)
        .await
        .expect("seed future key");

    let cleared = SettingsView::default();
    write_settings(pool, cleared.clone())
        .await
        .expect("second write");

    let ids: Vec<(String,)> = sqlx::query_as("SELECT id FROM app_settings")
        .fetch_all(pool)
        .await
        .expect("list rows");
    assert_eq!(ids.len(), 1, "settings must stay a single row");
    assert_eq!(ids[0].0, "singleton");

    let read = read_settings(pool).await.expect("read");
    assert_eq!(read, cleared, "the first write must not bleed through");
    assert_eq!(read.default_model_id, None);
    assert_eq!(read.language, None);
    assert_eq!(read.theme, None);
    assert!(read.egress_allowlist.is_empty());
    assert_eq!(read.onboarding_completed, None);

    let stored: (String,) = sqlx::query_as("SELECT data FROM app_settings WHERE id = 'singleton'")
        .fetch_one(pool)
        .await
        .expect("stored row");
    let stored: serde_json::Value = serde_json::from_str(&stored.0).expect("json");
    assert_eq!(
        stored["futureKey"], "kept",
        "json_patch must merge, not replace"
    );
}

/// A corrupt row must surface an error — not silently reset every preference
/// to the defaults — so the caller can preserve the row instead of blanking it.
#[tokio::test]
async fn an_unreadable_row_returns_an_error_and_preserves_the_row() {
    let storage = temp_storage().await;
    sqlx::query(
        "INSERT INTO app_settings (id, owner_id, data) VALUES ('singleton', ?, 'not json')",
    )
    .bind(mixd_storage::records::SINGLE_USER_ID)
    .execute(storage.pool())
    .await
    .expect("insert garbage row");

    let err = read_settings(storage.pool())
        .await
        .expect_err("a corrupt row must not read as defaults");
    assert!(err.contains("corrupt"), "unexpected error: {err}");

    // The row is untouched: nothing was overwritten with defaults.
    let raw: (String,) = sqlx::query_as("SELECT data FROM app_settings WHERE id = 'singleton'")
        .fetch_one(storage.pool())
        .await
        .expect("row preserved");
    assert_eq!(raw.0, "not json");
}
