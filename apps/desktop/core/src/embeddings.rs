//! Shared write path for stored embeddings.
//!
//! Memory and Knowledge keep their vectors in the row's `data` JSON blob
//! (`$.embedding` / `$.embedding_model`), so the batching, timeout, rate
//! limiting and failure policy are identical. Keeping one implementation means
//! a fix to one backfill cannot silently miss the other.

use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use mixd_storage::Storage;
use tokio::sync::Semaphore;

use crate::retrieval::EmbeddingSource;

/// Table whose `data` blob carries the vector.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EmbeddingTable {
    Memories,
    Knowledge,
}

impl EmbeddingTable {
    /// Table name. Kept private and only ever used to build the two fixed
    /// statements below, never interpolated from user input.
    fn name(self) -> &'static str {
        match self {
            Self::Memories => "memories",
            Self::Knowledge => "knowledge",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Memories => "memory",
            Self::Knowledge => "knowledge",
        }
    }

    fn key(self) -> u8 {
        match self {
            Self::Memories => 0,
            Self::Knowledge => 1,
        }
    }
}

/// Bulk embedding gets a longer leash than an interactive query.
const BACKFILL_TIMEOUT: Duration = Duration::from_secs(30);
/// Texts per provider call. One batch is also one write transaction.
const BATCH: usize = 16;
/// How many background embedding calls (backfills and per-row follow-ups) may
/// run at once. A bulk import and the startup backfill used to race each other
/// and could embed the same row twice while flooding the provider.
static BACKGROUND_PERMITS: Semaphore = Semaphore::const_new(2);
/// Rows already being embedded by another task. The startup backfill and a
/// post-ingest embed can otherwise race over the same chunks, spending two
/// provider calls to write the same vector. The guard removes ids on every
/// exit path so a failed pass does not leave them claimed forever.
///
/// The claim is only as strong as its holder: `embed_pending` and
/// `embed_and_write_one` keep it across the provider call *and* the write.
/// `embed_one` and `write_embedding` on their own do not claim an id (they do
/// not know both the row and the call), so callers with a row id must use the
/// combined helper instead of composing them.
static IN_FLIGHT: LazyLock<Mutex<HashSet<(u8, String)>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

fn claim_pending(table: EmbeddingTable, pending: Vec<(String, String)>) -> Vec<(String, String)> {
    let key = table.key();
    let mut in_flight = IN_FLIGHT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    pending
        .into_iter()
        .filter(|(id, _)| in_flight.insert((key, id.clone())))
        .collect()
}

struct ClaimGuard {
    key: u8,
    ids: Vec<String>,
}

impl Drop for ClaimGuard {
    fn drop(&mut self) {
        let mut in_flight = IN_FLIGHT
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for id in &self.ids {
            in_flight.remove(&(self.key, id.clone()));
        }
    }
}

/// Outcome of one embedding pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EmbedProgress {
    /// Rows whose vector was persisted.
    pub written: usize,
    /// The provider failed and the pass stopped early. Remaining rows still
    /// rank lexically, so this is a supported partial result, not an error.
    pub stopped: bool,
}

/// Persist one vector into a row's `data` blob.
pub async fn write_embedding(
    storage: &Storage,
    table: EmbeddingTable,
    id: &str,
    model: &str,
    embedding: &[f64],
) -> anyhow::Result<()> {
    let values = serde_json::to_string(embedding)?;
    let sql = format!(
        "UPDATE {} SET data = json_set(data, '$.embedding', json(?1), \
         '$.embedding_model', ?2) WHERE id = ?3",
        table.name()
    );
    sqlx::query(&sql)
        .bind(&values)
        .bind(model)
        .bind(id)
        .execute(storage.pool())
        .await?;
    Ok(())
}

/// Embed one text under the background concurrency cap.
///
/// A single embed still counts against the same budget as a backfill batch so
/// a burst of writes cannot open unlimited provider calls. This helper only
/// knows the *text*, not a row id: it deliberately does not claim `IN_FLIGHT`,
/// and neither does [`write_embedding`]. For a per-row follow-up use
/// [`embed_and_write_one`], which holds the claim over both steps.
pub async fn embed_one(source: &EmbeddingSource, text: &str) -> Option<Vec<f64>> {
    let Ok(_permit) = BACKGROUND_PERMITS.acquire().await else {
        return None;
    };
    source.embed(text).await
}

/// Embed one row and persist its vector under a single per-id claim.
///
/// This is the post-ingest counterpart to [`embed_pending`]: the claim spans
/// the provider call *and* the write, so a startup backfill cannot spend a
/// second provider call on the same chunk or overwrite a freshly written
/// vector with a stale one. `Ok(false)` means another task already owns the
/// row, embedding is unavailable, or the background semaphore was closed.
pub async fn embed_and_write_one(
    storage: &Storage,
    table: EmbeddingTable,
    source: &EmbeddingSource,
    id: &str,
    text: &str,
) -> anyhow::Result<bool> {
    let key = table.key();
    {
        let mut in_flight = IN_FLIGHT
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !in_flight.insert((key, id.to_string())) {
            return Ok(false);
        }
    }
    let _claim = ClaimGuard {
        key,
        ids: vec![id.to_string()],
    };
    let Ok(_permit) = BACKGROUND_PERMITS.acquire().await else {
        return Ok(false);
    };
    let Some(vector) = source.embed(text).await else {
        return Ok(false);
    };
    write_embedding(storage, table, id, &source.model, &vector).await?;
    Ok(true)
}

/// Embed `(id, text)` pairs in batches and persist each vector.
///
/// A failed batch stops the pass and reports how many rows were written: those
/// rows are usable, and the rest keep their lexical fallback. Storage failures
/// still surface as `Err` because a half-written row is not a supported state.
pub async fn embed_pending(
    storage: &Storage,
    table: EmbeddingTable,
    source: &EmbeddingSource,
    pending: Vec<(String, String)>,
) -> anyhow::Result<EmbedProgress> {
    if pending.is_empty() {
        return Ok(EmbedProgress {
            written: 0,
            stopped: false,
        });
    }
    // Skip rows another task is already embedding. The guard covers the early
    // provider-failure return below as well as normal completion.
    let pending = claim_pending(table, pending);
    if pending.is_empty() {
        return Ok(EmbedProgress {
            written: 0,
            stopped: false,
        });
    }
    let _claims = ClaimGuard {
        key: table.key(),
        ids: pending.iter().map(|(id, _)| id.clone()).collect(),
    };
    let source = source.clone().with_timeout(BACKFILL_TIMEOUT);
    let update = format!(
        "UPDATE {} SET data = json_set(data, '$.embedding', json(?1), \
         '$.embedding_model', ?2) WHERE id = ?3",
        table.name()
    );
    let mut written = 0usize;
    for chunk in pending.chunks(BATCH) {
        let texts: Vec<String> = chunk.iter().map(|(_, text)| text.clone()).collect();
        let vectors = {
            let Ok(_permit) = BACKGROUND_PERMITS.acquire().await else {
                anyhow::bail!("the background embedding semaphore was closed");
            };
            source.embed_batch(&texts).await
        };
        let Some(vectors) = vectors else {
            tracing::warn!(
                table = table.label(),
                written,
                "embedding pass stopped; the remaining rows rank lexically"
            );
            return Ok(EmbedProgress {
                written,
                stopped: true,
            });
        };
        // One transaction per batch: a failed write rolls the batch back and
        // leaves every row in it on the lexical path instead of half-embedded.
        let mut tx = storage.pool().begin().await?;
        for ((id, _), vector) in chunk.iter().zip(vectors) {
            let values = serde_json::to_string(&vector)?;
            sqlx::query(&update)
                .bind(&values)
                .bind(&source.model)
                .bind(id)
                .execute(&mut *tx)
                .await?;
            written += 1;
        }
        tx.commit().await?;
    }
    Ok(EmbedProgress {
        written,
        stopped: false,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    use async_trait::async_trait;
    use mixd_providers::{Provider, ProviderCapabilities, ProviderId, ProviderRequest, StreamBox};

    use super::*;

    struct CountingProvider {
        name: String,
        calls: Arc<AtomicUsize>,
    }

    #[async_trait]
    impl Provider for CountingProvider {
        fn id(&self) -> &ProviderId {
            &self.name
        }
        fn label(&self) -> &str {
            "counting embedder"
        }
        fn capabilities(&self) -> ProviderCapabilities {
            ProviderCapabilities {
                vision: false,
                tool_calling: false,
                reasoning: false,
                streaming: false,
            }
        }
        async fn stream(&self, _req: ProviderRequest) -> anyhow::Result<StreamBox> {
            anyhow::bail!("embedding tests never stream")
        }
        async fn embed(&self, _model: &str, texts: &[String]) -> anyhow::Result<Vec<Vec<f64>>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            // Widen the race window: without the per-id claim both tasks would
            // reach the provider and the later write could overwrite the
            // fresher vector.
            tokio::time::sleep(Duration::from_millis(20)).await;
            Ok(texts.iter().map(|_| vec![1.0, 0.0]).collect())
        }
    }

    impl CountingProvider {
        fn new() -> (Self, Arc<AtomicUsize>) {
            let calls = Arc::new(AtomicUsize::new(0));
            (
                Self {
                    name: "counting-embedder".to_string(),
                    calls: calls.clone(),
                },
                calls,
            )
        }
    }

    /// A backfill and a post-ingest follow-up for the same row must spend one
    /// provider call, and the loser must not write any vector at all.
    #[tokio::test]
    async fn one_row_cannot_be_embedded_twice_concurrently() {
        let dir = std::env::temp_dir().join(format!("mixd-embed-claim-{}", uuid::Uuid::new_v4()));
        let storage = Storage::open(&dir).await.expect("open temp storage");
        sqlx::query("INSERT INTO knowledge (id, owner_id, data) VALUES ('k1', 'local', ?)")
            .bind(serde_json::json!({"text": "hello"}).to_string())
            .execute(storage.pool())
            .await
            .expect("insert knowledge");

        let (provider, calls) = CountingProvider::new();
        let source = EmbeddingSource::new(Arc::new(provider), "stub-model");
        let (first, second) = tokio::join!(
            embed_and_write_one(&storage, EmbeddingTable::Knowledge, &source, "k1", "hello"),
            embed_and_write_one(&storage, EmbeddingTable::Knowledge, &source, "k1", "hello"),
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1, "provider called twice");
        assert_ne!(
            first.unwrap(),
            second.unwrap(),
            "both tasks claimed the row"
        );

        let model: Option<String> = sqlx::query_scalar(
            "SELECT json_extract(data, '$.embedding_model') FROM knowledge WHERE id = 'k1'",
        )
        .fetch_one(storage.pool())
        .await
        .expect("read embedding model");
        assert_eq!(model.as_deref(), Some("stub-model"));
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
}
