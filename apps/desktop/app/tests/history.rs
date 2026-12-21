//! Integration coverage for the history read path (`list_messages`,
//! `list_conversations` preview, `list_run_events`) against a temporary
//! SQLite database — the same shape `dispatch_run` writes.

use mix_agent_desktop::commands::conversations::{
    fetch_conversation_stats, fetch_conversation_summaries, fetch_conversation_summaries_page,
    fetch_conversation_summary, fetch_messages, fetch_messages_before, fork_conversation_with,
    plan_rollback, purge_temporary_run, search_conversation_summaries, search_messages_with,
    truncate_messages_from, truncate_rollback,
};
use mix_agent_desktop::commands::runs::{
    fetch_run_events, import_run_events_rows, render_run_markdown, search_run_events_with,
};
use mixd_storage::records::SINGLE_USER_ID;
use mixd_storage::Storage;
use sqlx::Row;

async fn temp_storage() -> Storage {
    let dir = std::env::temp_dir().join(format!("mixd-app-test-{}", uuid::Uuid::new_v4()));
    Storage::open(&dir).await.expect("open temp storage")
}

async fn insert_conversation(pool: &sqlx::Pool<sqlx::Sqlite>, id: &str, title: &str) {
    let data = serde_json::json!({
        "title": title,
        "mode": "agent",
        "modelId": "prov:model-x",
        "updatedAt": "2026-01-02T03:04:05Z",
        "state": "active",
    });
    sqlx::query("INSERT INTO conversations (id, owner_id, data) VALUES (?, ?, ?)")
        .bind(id)
        .bind(SINGLE_USER_ID)
        .bind(data.to_string())
        .execute(pool)
        .await
        .expect("insert conversation");
}

async fn insert_message(
    pool: &sqlx::Pool<sqlx::Sqlite>,
    id: &str,
    conversation_id: &str,
    data: serde_json::Value,
) {
    sqlx::query("INSERT INTO messages (id, owner_id, data, conversation_id) VALUES (?, ?, ?, ?)")
        .bind(id)
        .bind(SINGLE_USER_ID)
        .bind(data.to_string())
        .bind(conversation_id)
        .execute(pool)
        .await
        .expect("insert message");
}

#[tokio::test]
async fn list_messages_surfaces_auto_selection_and_feedback() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-fb", "Feedback").await;

    insert_message(
        pool,
        "m-auto",
        "conv-fb",
        serde_json::json!({
            "role": "assistant",
            "content": "auto answer",
            "modelId": "prov:model-x",
            "runId": "run-auto",
            "kind": "assistant",
            "autoSelection": {
                "selected_id": "prov:model-x",
                "profile": "balanced",
                "reason": "Auto: balanced の実績から選択",
            },
        }),
    )
    .await;
    insert_message(
        pool,
        "m-manual",
        "conv-fb",
        serde_json::json!({
            "role": "assistant",
            "content": "manual answer",
            "modelId": "prov:model-x",
            "runId": "run-manual",
            "kind": "assistant",
        }),
    )
    .await;
    sqlx::query(
        "INSERT INTO message_feedback (id, owner_id, data, message_id) VALUES (?, ?, ?, ?)",
    )
    .bind("fb-1")
    .bind(SINGLE_USER_ID)
    .bind(
        serde_json::json!({
            "modelId": "prov:model-x",
            "profile": "balanced",
            "value": "up",
        })
        .to_string(),
    )
    .bind("m-auto")
    .execute(pool)
    .await
    .expect("insert feedback");

    let messages = fetch_messages(pool, "conv-fb", 100).await.expect("fetch");
    assert_eq!(messages.len(), 2);
    // The Auto-routed answer is rateable and carries the stored rating.
    assert!(messages[0].auto_selection);
    assert_eq!(messages[0].feedback.as_deref(), Some("up"));
    assert_eq!(
        messages[0].auto_reason.as_deref(),
        Some("Auto: balanced の実績から選択")
    );
    // A manually-routed answer has no selection, so the UI must not offer
    // thumbs (the backend would reject the write).
    assert!(!messages[1].auto_selection);
    assert_eq!(messages[1].feedback, None);
}

#[tokio::test]
async fn a_json_null_auto_selection_is_not_treated_as_auto() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-null-auto", "Null auto").await;
    insert_message(
        pool,
        "m-null-auto",
        "conv-null-auto",
        serde_json::json!({
            "role": "assistant",
            "content": "answer",
            "modelId": "prov:model-x",
            "runId": "run-null-auto",
            "kind": "assistant",
            "autoSelection": null,
        }),
    )
    .await;

    let messages = fetch_messages(pool, "conv-null-auto", 10)
        .await
        .expect("fetch");
    assert_eq!(messages.len(), 1);
    assert!(
        !messages[0].auto_selection,
        "JSON null is not a selection object"
    );
    assert_eq!(messages[0].auto_reason, None);
}

#[tokio::test]
async fn list_messages_returns_history_with_reasoning_and_attachments() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-1", "History test").await;

    insert_message(
        pool,
        "m-1",
        "conv-1",
        serde_json::json!({
            "role": "user",
            "content": "こんにちは",
            "modelId": "prov:model-x",
            "runId": "run-1",
            "kind": "user",
            "attachments": [{
                "kind": "image",
                "mimeType": "image/png",
                "dataBase64": "AAAA",
                "filename": "chart.png"
            }],
        }),
    )
    .await;
    insert_message(
        pool,
        "m-2",
        "conv-1",
        serde_json::json!({
            "role": "assistant",
            "content": "了解しました",
            "reasoning": "まず日本語を確認",
            "modelId": "prov:model-x",
            "runId": "run-1",
            "kind": "assistant",
        }),
    )
    .await;

    let messages = fetch_messages(pool, "conv-1", 100).await.expect("fetch");
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0].role, "user");
    assert_eq!(messages[0].content, "こんにちは");
    assert_eq!(messages[0].attachments.len(), 1);
    assert_eq!(messages[0].attachments[0].mime_type, "image/png");
    assert_eq!(
        messages[0].attachments[0].filename.as_deref(),
        Some("chart.png")
    );
    assert_eq!(messages[1].role, "assistant");
    // `reasoning` is only in the raw JSON payload, not in `MessageData`.
    assert_eq!(messages[1].reasoning.as_deref(), Some("まず日本語を確認"));
    assert_eq!(messages[1].run_id.as_deref(), Some("run-1"));

    // Ordering is created_at ASC; same-millisecond ties fall back to rowid.
    assert!(messages[0].id == "m-1");
}

#[tokio::test]
async fn list_messages_limit_is_applied() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-2", "Limit test").await;
    for i in 0..5 {
        insert_message(
            pool,
            &format!("m-{i}"),
            "conv-2",
            serde_json::json!({ "role": "user", "content": i.to_string(), "kind": "user" }),
        )
        .await;
        // Force distinct created_at values so ordering is deterministic.
        sqlx::query("UPDATE messages SET created_at = ? WHERE id = ?")
            .bind(format!("2026-01-01T00:00:0{i}.000Z"))
            .bind(format!("m-{i}"))
            .execute(pool)
            .await
            .expect("stamp");
    }

    let limited = fetch_messages(pool, "conv-2", 3).await.expect("fetch");
    assert_eq!(limited.len(), 3);
    // The *newest* three, returned oldest-first. Keeping the oldest three meant
    // a long conversation showed the user only its first lines forever.
    assert_eq!(limited[0].content, "2");
    assert_eq!(limited[1].content, "3");
    assert_eq!(limited[2].content, "4");
}

/// `seq` is the pagination cursor and pages never overlap or skip a row.
#[tokio::test]
async fn older_message_pages_use_the_row_cursor() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-page", "Paging").await;
    for i in 0..5 {
        insert_message(
            pool,
            &format!("m-{i}"),
            "conv-page",
            serde_json::json!({ "role": "user", "content": i.to_string(), "kind": "user" }),
        )
        .await;
    }

    let newest = fetch_messages(pool, "conv-page", 2).await.expect("page 1");
    assert_eq!(
        newest
            .iter()
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>(),
        vec!["3", "4"]
    );
    assert!(
        newest.windows(2).all(|w| w[0].seq < w[1].seq),
        "rows render oldest-first"
    );

    let middle = fetch_messages_before(pool, "conv-page", 2, Some(newest[0].seq))
        .await
        .expect("page 2");
    assert_eq!(
        middle
            .iter()
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>(),
        vec!["1", "2"]
    );

    let oldest = fetch_messages_before(pool, "conv-page", 2, Some(middle[0].seq))
        .await
        .expect("page 3");
    assert_eq!(
        oldest
            .iter()
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>(),
        vec!["0"]
    );

    let exhausted = fetch_messages_before(pool, "conv-page", 2, Some(oldest[0].seq))
        .await
        .expect("page 4");
    assert!(
        exhausted.is_empty(),
        "no duplicate row past the oldest page"
    );
}

/// The command palette's transcript search joins the FTS index back to the
/// live rows and returns the conversation needed to open the hit.
#[tokio::test]
async fn message_search_returns_the_conversation_and_a_snippet() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-search", "Search target").await;
    insert_message(
        pool,
        "m-search",
        "conv-search",
        serde_json::json!({
            "role": "assistant",
            "content": "The retrieval pipeline uses a trigram index for Japanese text.",
            "kind": "assistant"
        }),
    )
    .await;

    let hits = search_messages_with(pool, "trigram", Some(10), None, None)
        .await
        .expect("search");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].conversation_id, "conv-search");
    assert_eq!(hits[0].conversation_title, "Search target");
    assert_eq!(hits[0].role, "assistant");
    assert!(
        hits[0].excerpt.contains("trigram"),
        "snippet should include the match: {}",
        hits[0].excerpt
    );

    // A 1–2 character query cannot use trigram; it must return cleanly rather
    // than letting FTS surface a syntax error to the palette.
    let short = search_messages_with(pool, "a", Some(10), None, None)
        .await
        .expect("short query");
    assert!(short.is_empty());
}

/// Forking copies the prefix up to the chosen message, detaches it from the
/// original run, and leaves the original untouched.
#[tokio::test]
async fn forking_a_conversation_copies_the_prefix_and_detaches_runs() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-fork", "Original").await;
    insert_message(
        pool,
        "m-1",
        "conv-fork",
        serde_json::json!({ "role": "user", "content": "one", "kind": "user" }),
    )
    .await;
    insert_message(
        pool,
        "m-2",
        "conv-fork",
        serde_json::json!({
            "role": "assistant",
            "content": "two",
            "kind": "assistant",
            "runId": "run-1"
        }),
    )
    .await;
    insert_message(
        pool,
        "m-3",
        "conv-fork",
        serde_json::json!({ "role": "user", "content": "three", "kind": "user" }),
    )
    .await;

    let fork_id = fork_conversation_with(pool, "conv-fork", "m-2")
        .await
        .expect("fork");
    assert_ne!(fork_id, "conv-fork");

    let forked = fetch_messages(pool, &fork_id, 10).await.expect("forked");
    assert_eq!(
        forked
            .iter()
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>(),
        vec!["one", "two"],
        "the fork stops at the selected message"
    );
    assert!(
        forked[1].run_id.is_none(),
        "the copied assistant turn must not point at the original run"
    );
    assert!(forked.iter().all(|m| m.id != "m-1" && m.id != "m-2"));

    let original = fetch_messages(pool, "conv-fork", 10)
        .await
        .expect("original");
    assert_eq!(original.len(), 3, "the source conversation is unchanged");
    let title: String =
        sqlx::query_scalar("SELECT json_extract(data, '$.title') FROM conversations WHERE id = ?")
            .bind(&fork_id)
            .fetch_one(pool)
            .await
            .expect("fork title");
    assert_eq!(title, "Original (fork)");
}

#[tokio::test]
async fn conversation_summaries_carry_preview_and_count() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-3", "Preview test").await;
    insert_message(
        pool,
        "m-10",
        "conv-3",
        serde_json::json!({ "role": "user", "content": "最初", "kind": "user" }),
    )
    .await;
    insert_message(
        pool,
        "m-11",
        "conv-3",
        serde_json::json!({ "role": "assistant", "content": "最後の返答", "kind": "assistant" }),
    )
    .await;

    let summaries = fetch_conversation_summaries(pool).await.expect("fetch");
    let conv = summaries.iter().find(|s| s.id == "conv-3").expect("found");
    assert_eq!(conv.title, "Preview test");
    assert_eq!(conv.message_count, 2);
    // Preview comes from the newest message.
    assert_eq!(conv.preview.as_deref(), Some("最後の返答"));
}

#[tokio::test]
async fn conversation_pages_use_a_stable_cursor_and_report_more() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    // Same `updatedAt` on purpose: the `id` tie-breaker is what stops a page
    // boundary from repeating or skipping a row.
    for id in ["conv-a", "conv-b", "conv-c"] {
        insert_conversation(pool, id, id).await;
    }
    sqlx::query(
        "UPDATE conversations SET data = json_set(data, '$.updatedAt', '2026-01-02T03:04:05Z')",
    )
    .execute(pool)
    .await
    .expect("pin timestamps");

    let first = fetch_conversation_summaries_page(pool, 2, None, None)
        .await
        .expect("first page");
    assert_eq!(first.items.len(), 2);
    assert!(first.has_more, "a third row must set has_more");
    let first_ids: Vec<&str> = first.items.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(first_ids, vec!["conv-c", "conv-b"]);

    let tail = first.items.last().expect("cursor row");
    let second = fetch_conversation_summaries_page(pool, 2, Some(&tail.cursor), Some(&tail.id))
        .await
        .expect("second page");
    assert_eq!(second.items.len(), 1);
    assert!(!second.has_more);
    assert_eq!(second.items[0].id, "conv-a");
}

#[tokio::test]
async fn run_events_are_returned_in_sequence_order() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-x", "Run events test").await;
    sqlx::query(
        "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
         VALUES ('run-9', ?, '{}', 'conv-x', 'completed', 'rk')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert run");

    // Insert out of order; the query must sort by sequence.
    for (id, seq, kind) in [
        ("e-3", 3, "text"),
        ("e-1", 1, "status"),
        ("e-2", 2, "tool_started"),
    ] {
        sqlx::query(
            "INSERT INTO run_events (id, run_id, sequence, kind, data) VALUES (?, 'run-9', ?, ?, ?)",
        )
        .bind(id)
        .bind(seq)
        .bind(kind)
        .bind(serde_json::json!({ "delta": "x" }).to_string())
        .execute(pool)
        .await
        .expect("insert event");
    }

    let events = fetch_run_events(pool, "run-9").await.expect("fetch");
    assert_eq!(events.len(), 3);
    let kinds: Vec<&str> = events.iter().map(|e| e.kind.as_str()).collect();
    assert_eq!(kinds, vec!["status", "tool_started", "text"]);
    assert!(events[0].data.is_object());
    assert_eq!(events[0].run_id, "run-9");

    // Unknown run yields an empty list, not an error.
    let empty = fetch_run_events(pool, "run-missing").await.expect("fetch");
    assert!(empty.is_empty());
}

/// A JSONL dump round-trips through export-shaped rows and import: rows land
/// back in `run_events`, re-importing is a no-op, and another run's rows are
/// rejected instead of being re-homed.
#[tokio::test]
async fn run_event_jsonl_import_round_trips() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-io", "Import test").await;
    for run in ["run-io", "run-other"] {
        sqlx::query(
            "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
             VALUES (?, ?, '{}', 'conv-io', 'completed', ?)",
        )
        .bind(run)
        .bind(SINGLE_USER_ID)
        .bind(format!("rk-{run}"))
        .execute(pool)
        .await
        .expect("insert run");
    }

    let jsonl = "{\"run_id\":\"run-io\",\"sequence\":1,\"kind\":\"text\",\
                 \"data\":{\"delta\":\"hello\"},\"created_at\":\"2026-01-02T03:04:05Z\"}\n\
                 {\"run_id\":\"run-io\",\"sequence\":2,\"kind\":\"status\",\
                 \"data\":{\"status\":\"completed\"},\"created_at\":\"2026-01-02T03:04:06Z\"}\n";
    let inserted = import_run_events_rows(pool, "run-io", jsonl)
        .await
        .expect("import");
    assert_eq!(inserted, 2);
    // Importing the same dump twice inserts nothing.
    let again = import_run_events_rows(pool, "run-io", jsonl)
        .await
        .expect("re-import");
    assert_eq!(again, 0);

    let markdown = render_run_markdown(
        "run-io",
        &fetch_run_events(pool, "run-io").await.expect("fetch"),
    );
    assert!(
        markdown.contains("hello"),
        "streamed text lands in markdown"
    );
    assert!(markdown.contains("completed"), "status lands in markdown");

    // Another run's row must not be importable into this run.
    let foreign = jsonl.replace("run-io", "run-other");
    let err = import_run_events_rows(pool, "run-io", &foreign)
        .await
        .expect_err("foreign run_id");
    assert!(err.contains("does not match"), "unexpected error: {err}");

    // Malformed lines fail loudly with a line number.
    let bad = import_run_events_rows(pool, "run-io", "not json\n")
        .await
        .expect_err("malformed");
    assert!(bad.contains("line 1"), "unexpected error: {bad}");
}

/// The run-event FTS index finds tool arguments and streamed text that
/// transcript search never sees.
#[tokio::test]
async fn run_event_search_finds_tool_arguments() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-se", "Search events").await;
    sqlx::query(
        "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
         VALUES ('run-se', ?, '{}', 'conv-se', 'completed', 'rk-se')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert run");
    sqlx::query(
        "INSERT INTO run_events (id, run_id, sequence, kind, data) \
         VALUES ('e-se-1', 'run-se', 1, 'tool_started', \
                 '{\"name\":\"terminal\",\"arguments\":{\"command\":\"cargo nextest\"}}')",
    )
    .execute(pool)
    .await
    .expect("insert event");

    let hits = search_run_events_with(pool, "nextest", Some(10))
        .await
        .expect("search");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].run_id, "run-se");
    assert_eq!(hits[0].kind, "tool_started");
    assert_eq!(hits[0].conversation_id.as_deref(), Some("conv-se"));

    // Scoped transcript search still works alongside the new filters.
    let scoped = search_messages_with(pool, "pipeline", Some(10), Some("nope"), None)
        .await
        .expect("scoped search");
    assert!(scoped.is_empty());
    let short = search_run_events_with(pool, "ab", Some(10))
        .await
        .expect("short query");
    assert!(short.is_empty());
}

#[tokio::test]
async fn replay_window_keeps_the_head_and_the_latest_events() {
    use mixd_core::runs::events::load_replay_window;

    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-trunc", "Truncation test").await;
    sqlx::query(
        "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
         VALUES ('run-trunc', ?, '{}', 'conv-trunc', 'completed', 'rk-trunc')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert run");
    for sequence in 1..=10 {
        sqlx::query(
            "INSERT INTO run_events (id, run_id, sequence, kind, data) \
             VALUES (?, 'run-trunc', ?, 'text', ?)",
        )
        .bind(format!("trunc-{sequence}"))
        .bind(sequence)
        .bind(serde_json::json!({ "delta": sequence.to_string() }).to_string())
        .execute(pool)
        .await
        .expect("insert event");
    }

    let window = load_replay_window(pool, "run-trunc", 4)
        .await
        .expect("window");
    assert_eq!(window.total, 10);
    let sequences: Vec<i64> = window.rows.iter().map(|row| row.1).collect();
    // Two oldest + two newest: the tool timeline survives, and so does the
    // latest answer/status that a head-only window used to drop.
    assert_eq!(sequences, vec![1, 2, 9, 10]);

    let complete = load_replay_window(pool, "run-trunc", 100)
        .await
        .expect("window");
    assert_eq!(complete.total, 10);
    assert_eq!(complete.rows.len(), 10);
    assert_eq!(complete.omitted(100), 0);
}

#[tokio::test]
async fn truncate_messages_from_drops_the_turn_and_its_run() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-edit", "Edit test").await;

    // Three turns, each with a distinct timestamp and its own Run.
    for i in 0..3 {
        let run = format!("run-{i}");
        sqlx::query(
            "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
             VALUES (?, ?, '{}', 'conv-edit', 'completed', ?)",
        )
        .bind(&run)
        .bind(SINGLE_USER_ID)
        .bind(format!("rk-{i}"))
        .execute(pool)
        .await
        .expect("insert run");
        insert_message(
            pool,
            &format!("m-{i}"),
            "conv-edit",
            serde_json::json!({
                "role": "user",
                "content": format!("turn {i}"),
                "runId": run,
                "kind": "user",
            }),
        )
        .await;
        sqlx::query("UPDATE messages SET created_at = ? WHERE id = ?")
            .bind(format!("2026-01-01T00:00:0{i}.000Z"))
            .bind(format!("m-{i}"))
            .execute(pool)
            .await
            .expect("stamp");
        sqlx::query(
            "INSERT INTO run_events (id, run_id, sequence, kind, data) VALUES (?, ?, 1, 'text', '{}')",
        )
        .bind(format!("e-{i}"))
        .bind(&run)
        .execute(pool)
        .await
        .expect("insert event");
    }

    // Branch from the second turn: it and everything after it go.
    let rowid: i64 = sqlx::query_scalar("SELECT rowid FROM messages WHERE id = 'm-1'")
        .fetch_one(pool)
        .await
        .expect("target rowid");
    let mut conn = pool.acquire().await.expect("acquire");
    truncate_messages_from(&mut conn, "conv-edit", "2026-01-01T00:00:01.000Z", rowid)
        .await
        .expect("truncate");
    drop(conn);

    let messages = fetch_messages(pool, "conv-edit", 100).await.expect("fetch");
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].content, "turn 0");

    // The edited turn's Run and its events go with the transcript, so the
    // activity panel cannot show a Run that has nothing behind it.
    let runs: i64 =
        sqlx::query_scalar("SELECT count(*) FROM runs WHERE conversation_id = 'conv-edit'")
            .fetch_one(pool)
            .await
            .expect("count runs");
    assert_eq!(runs, 1);
    let events: i64 = sqlx::query_scalar("SELECT count(*) FROM run_events")
        .fetch_one(pool)
        .await
        .expect("count events");
    assert_eq!(events, 1);
}

/// `PRAGMA foreign_keys` is ON (see `storage/tests/fk.rs`), so the truncation
/// has to remove `approvals` before `tool_calls` and both before `runs`. With
/// the old leaf-last ordering, branching away from *any* turn that had ever
/// been approved failed with `FOREIGN KEY constraint failed` and rolled the
/// whole edit back.
#[tokio::test]
async fn truncate_drops_tool_calls_approvals_and_feedback_before_their_parents() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-fk", "FK test").await;

    sqlx::query(
        "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
         VALUES ('run-fk', ?, '{}', 'conv-fk', 'completed', 'rk-fk')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert run");

    sqlx::query(
        "INSERT INTO tool_calls (id, owner_id, data, run_id, status) \
         VALUES ('tc-fk', ?, '{}', 'run-fk', 'done')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert tool call");

    sqlx::query(
        "INSERT INTO approvals (id, owner_id, data, run_id, tool_call_id, status, expires) \
         VALUES ('ap-fk', ?, '{}', 'run-fk', 'tc-fk', 'approved', '2099-01-01T00:00:00Z')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert approval");

    insert_message(
        pool,
        "m-fk",
        "conv-fk",
        serde_json::json!({ "role": "assistant", "content": "hi", "runId": "run-fk" }),
    )
    .await;
    sqlx::query("UPDATE messages SET created_at = ? WHERE id = ?")
        .bind("2026-01-01T00:00:05.000Z")
        .bind("m-fk")
        .execute(pool)
        .await
        .expect("stamp");

    sqlx::query(
        "INSERT INTO message_feedback (id, owner_id, data, message_id) VALUES (?, ?, '{}', 'm-fk')",
    )
    .bind("fb-fk")
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert feedback");

    let rowid: i64 = sqlx::query_scalar("SELECT rowid FROM messages WHERE id = 'm-fk'")
        .fetch_one(pool)
        .await
        .expect("target rowid");
    let mut conn = pool.acquire().await.expect("acquire");
    truncate_messages_from(&mut conn, "conv-fk", "2026-01-01T00:00:05.000Z", rowid)
        .await
        .expect("truncate must succeed despite tool_calls/approvals/feedback");
    drop(conn);

    for table in ["runs", "tool_calls", "approvals", "message_feedback"] {
        let count: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM {table}"))
            .fetch_one(pool)
            .await
            .expect("count");
        assert_eq!(count, 0, "{table} must be emptied by the cascade");
    }
    let messages: i64 = sqlx::query_scalar("SELECT count(*) FROM messages")
        .fetch_one(pool)
        .await
        .expect("count messages");
    assert_eq!(messages, 0);
}

/// `delete_run_cascade` is the shared leaf-first delete used by truncation and
/// by conversation deletion; it must unlink the nullable history references
/// rather than fail on them.
#[tokio::test]
async fn delete_run_cascade_unlinks_nullable_history_and_removes_the_run() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-cascade", "Cascade").await;

    sqlx::query("INSERT INTO scheduled_jobs (id, owner_id, data) VALUES ('job-1', ?, '{}')")
        .bind(SINGLE_USER_ID)
        .execute(pool)
        .await
        .expect("insert job");
    sqlx::query(
        "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
         VALUES ('run-c', ?, '{}', 'conv-cascade', 'completed', 'rk-c')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert run");
    sqlx::query(
        "INSERT INTO scheduled_runs (id, owner_id, data, job_id, scheduled_at, status, run_id) \
         VALUES ('sr-1', ?, '{}', 'job-1', '2026-01-01T00:00:00Z', 'done', 'run-c')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert scheduled run");
    sqlx::query(
        "INSERT INTO memory_processing_jobs (id, owner_id, data, run_id, status) \
         VALUES ('mpj-1', ?, '{}', 'run-c', 'pending')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert memory job");

    let mut conn = pool.acquire().await.expect("acquire");
    mix_agent_desktop::commands::conversations::delete_run_cascade(&mut conn, "run-c")
        .await
        .expect("cascade delete");

    let runs: i64 = sqlx::query_scalar("SELECT count(*) FROM runs")
        .fetch_one(&mut *conn)
        .await
        .expect("count runs");
    assert_eq!(runs, 0);
    // The scheduled job's own history row survives, just unlinked.
    let linked: Option<String> =
        sqlx::query_scalar("SELECT run_id FROM scheduled_runs WHERE id = 'sr-1'")
            .fetch_one(&mut *conn)
            .await
            .expect("read link");
    assert_eq!(
        linked, None,
        "scheduled_runs.run_id must be unlinked, not deleted"
    );
    let jobs: i64 = sqlx::query_scalar("SELECT count(*) FROM memory_processing_jobs")
        .fetch_one(&mut *conn)
        .await
        .expect("count memory jobs");
    assert_eq!(
        jobs, 0,
        "memory_processing_jobs.run_id is NOT NULL and goes"
    );
}

#[tokio::test]
async fn messages_index_exists_for_conversation_created_at() {
    let storage = temp_storage().await;
    let row = sqlx::query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'messages_conv_created_idx'",
    )
    .fetch_one(storage.pool())
    .await
    .expect("index row");
    assert_eq!(
        row.try_get::<String, _>("name").unwrap(),
        "messages_conv_created_idx"
    );
}

#[tokio::test]
async fn purge_temporary_run_removes_only_this_turns_rows() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-temp", "Temp").await;
    // A prior turn in the same thread must survive the purge.
    insert_message(
        pool,
        "m-prior",
        "conv-temp",
        serde_json::json!({
            "role": "user",
            "content": "earlier",
            "runId": "run-prior",
            "kind": "user",
        }),
    )
    .await;
    sqlx::query(
        "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
         VALUES ('run-temp', ?, '{}', 'conv-temp', 'completed', 'rk-temp')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert run");
    insert_message(
        pool,
        "m-temp-user",
        "conv-temp",
        serde_json::json!({
            "role": "user",
            "content": "secret",
            "runId": "run-temp",
            "kind": "user",
        }),
    )
    .await;
    insert_message(
        pool,
        "m-temp-assistant",
        "conv-temp",
        serde_json::json!({
            "role": "assistant",
            "content": "answer",
            "runId": "run-temp",
            "kind": "assistant",
        }),
    )
    .await;

    purge_temporary_run(pool, "conv-temp", "run-temp", false)
        .await
        .expect("purge");

    let runs: i64 = sqlx::query_scalar("SELECT count(*) FROM runs WHERE id = 'run-temp'")
        .fetch_one(pool)
        .await
        .expect("count runs");
    assert_eq!(runs, 0, "the temporary run row goes");

    let remaining: Vec<String> = sqlx::query_scalar("SELECT id FROM messages ORDER BY id")
        .fetch_all(pool)
        .await
        .expect("list messages");
    assert_eq!(
        remaining,
        vec!["m-prior".to_string()],
        "only the prior turn survives"
    );

    let conversations: i64 = sqlx::query_scalar("SELECT count(*) FROM conversations")
        .fetch_one(pool)
        .await
        .expect("count conversations");
    assert_eq!(conversations, 1, "an existing thread is kept");
}

#[tokio::test]
async fn purge_temporary_run_deletes_a_thread_it_created() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-only", "Fresh").await;
    sqlx::query(
        "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
         VALUES ('run-only', ?, '{}', 'conv-only', 'completed', 'rk-only')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert run");
    insert_message(
        pool,
        "m-only",
        "conv-only",
        serde_json::json!({
            "role": "user",
            "content": "hi",
            "runId": "run-only",
            "kind": "user",
        }),
    )
    .await;

    purge_temporary_run(pool, "conv-only", "run-only", true)
        .await
        .expect("purge");

    let conversations: i64 = sqlx::query_scalar("SELECT count(*) FROM conversations")
        .fetch_one(pool)
        .await
        .expect("count conversations");
    assert_eq!(conversations, 0, "a thread created for the turn is removed");
}

/// The palette/project/approval views no longer need the bounded
/// `list_conversations`; these point lookups and the title search are what let
/// them work past 200 threads.
#[tokio::test]
async fn conversation_lookup_search_and_stats_see_every_thread() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-a", "Release notes").await;
    insert_conversation(pool, "conv-b", "Expense report").await;
    insert_conversation(pool, "conv-c", "100% complete").await;
    for (id, content) in [("m-a1", "one"), ("m-a2", "two")] {
        insert_message(
            pool,
            id,
            "conv-a",
            serde_json::json!({ "role": "user", "content": content }),
        )
        .await;
    }

    let one = fetch_conversation_summary(pool, "conv-a")
        .await
        .expect("lookup")
        .expect("found");
    assert_eq!(one.title, "Release notes");
    assert!(fetch_conversation_summary(pool, "absent")
        .await
        .expect("lookup")
        .is_none());

    let stats = fetch_conversation_stats(pool).await.expect("stats");
    assert_eq!(stats.count, 3);
    assert_eq!(stats.message_count, 2);
    assert_eq!(
        stats.last_activity_at.as_deref(),
        Some("2026-01-02T03:04:05Z")
    );

    let hits = search_conversation_summaries(pool, "release", None)
        .await
        .expect("search");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, "conv-a");

    // LIKE wildcards in the user's query must be literal characters.
    let literal = search_conversation_summaries(pool, "100%", None)
        .await
        .expect("search");
    assert_eq!(literal.len(), 1);
    assert_eq!(literal[0].id, "conv-c");
}

#[tokio::test]
async fn rollback_truncation_refuses_a_tail_that_changed_after_planning() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-rb", "Rollback").await;
    for index in 0..3 {
        let run = format!("run-rb-{index}");
        sqlx::query(
            "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
             VALUES (?, ?, '{}', 'conv-rb', 'completed', ?)",
        )
        .bind(&run)
        .bind(SINGLE_USER_ID)
        .bind(format!("rk-rb-{index}"))
        .execute(pool)
        .await
        .expect("insert run");
        insert_message(
            pool,
            &format!("m-rb-{index}"),
            "conv-rb",
            serde_json::json!({
                "role": "user",
                "content": format!("turn {index}"),
                "runId": run,
                "kind": "user",
            }),
        )
        .await;
        sqlx::query("UPDATE messages SET created_at = ? WHERE id = ?")
            .bind(format!("2026-01-01T00:00:0{index}.000Z"))
            .bind(format!("m-rb-{index}"))
            .execute(pool)
            .await
            .expect("stamp");
    }

    let plan = plan_rollback(pool, "conv-rb", "m-rb-1")
        .await
        .expect("plan rollback");
    assert_eq!(plan.removed_messages, 2);
    assert_eq!(plan.run_ids, vec!["run-rb-1", "run-rb-2"]);

    // A new turn lands while the workspace revert is in flight.
    sqlx::query(
        "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
         VALUES ('run-rb-3', ?, '{}', 'conv-rb', 'completed', 'rk-rb-3')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert new run");
    insert_message(
        pool,
        "m-rb-3",
        "conv-rb",
        serde_json::json!({
            "role": "user",
            "content": "late turn",
            "runId": "run-rb-3",
            "kind": "user",
        }),
    )
    .await;
    sqlx::query("UPDATE messages SET created_at = '2026-01-01T00:00:03.000Z' WHERE id = 'm-rb-3'")
        .execute(pool)
        .await
        .expect("stamp late message");

    let err = truncate_rollback(pool, "conv-rb", &plan)
        .await
        .expect_err("a changed tail must not be truncated with the stale plan");
    assert!(err.contains("更新"), "unexpected error: {err}");
    let messages: i64 = sqlx::query_scalar("SELECT count(*) FROM messages")
        .fetch_one(pool)
        .await
        .expect("count messages");
    assert_eq!(messages, 4, "nothing may be deleted on a stale plan");
    let runs: i64 = sqlx::query_scalar("SELECT count(*) FROM runs")
        .fetch_one(pool)
        .await
        .expect("count runs");
    assert_eq!(runs, 4, "no run may be dropped un-reverted");

    // Re-planning sees the late turn and truncates everything from the target.
    let fresh = plan_rollback(pool, "conv-rb", "m-rb-1")
        .await
        .expect("fresh plan");
    assert_eq!(fresh.removed_messages, 3);
    assert_eq!(fresh.run_ids, vec!["run-rb-1", "run-rb-2", "run-rb-3"]);
    truncate_rollback(pool, "conv-rb", &fresh)
        .await
        .expect("truncate");
    let remaining: Vec<String> =
        sqlx::query_scalar("SELECT id FROM messages WHERE conversation_id = 'conv-rb'")
            .fetch_all(pool)
            .await
            .expect("remaining messages");
    assert_eq!(remaining, vec!["m-rb-0".to_string()]);
    let runs: i64 =
        sqlx::query_scalar("SELECT count(*) FROM runs WHERE conversation_id = 'conv-rb'")
            .fetch_one(pool)
            .await
            .expect("count runs");
    assert_eq!(runs, 1, "only the untouched earlier run survives");
}

#[tokio::test]
async fn rollback_plan_refuses_while_a_run_is_live() {
    let storage = temp_storage().await;
    let pool = storage.pool();
    insert_conversation(pool, "conv-live", "Live").await;
    sqlx::query(
        "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
         VALUES ('run-live', ?, '{}', 'conv-live', 'running', 'rk-live')",
    )
    .bind(SINGLE_USER_ID)
    .execute(pool)
    .await
    .expect("insert live run");
    insert_message(
        pool,
        "m-live",
        "conv-live",
        serde_json::json!({ "role": "user", "content": "hi", "kind": "user" }),
    )
    .await;
    let err = plan_rollback(pool, "conv-live", "m-live")
        .await
        .expect_err("live run must block rollback");
    assert!(err.contains("実行中"), "unexpected error: {err}");
}
