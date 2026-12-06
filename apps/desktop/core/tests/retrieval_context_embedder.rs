//! Automatic context injection must use the same hybrid ranking as an explicit
//! recall when the caller can name an embedding source.
//!
//! The regression this covers is `retrieve_all`: it used to pass no embedder at
//! all, so a configured embedding provider still produced lexical-only context.
//! The lexical-only entry point is kept and tested alongside it.

use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use mixd_core::retrieval::{retrieve_all, retrieve_all_with_source, EmbeddingSource};
use mixd_providers::{Provider, ProviderCapabilities, ProviderId, ProviderRequest, StreamBox};
use mixd_storage::Storage;

const MODEL: &str = "stub-2d";

struct StubEmbedder {
    name: String,
    vectors: HashMap<String, Vec<f64>>,
}

impl StubEmbedder {
    fn new(text: &str, vector: Vec<f64>) -> Self {
        Self {
            name: "stub-embedder".to_string(),
            vectors: HashMap::from([(text.to_string(), vector)]),
        }
    }
}

#[async_trait]
impl Provider for StubEmbedder {
    fn id(&self) -> &ProviderId {
        &self.name
    }
    fn label(&self) -> &str {
        "stub embedder"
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
        anyhow::bail!("the retrieval tests never stream")
    }
    async fn embed(&self, _model: &str, texts: &[String]) -> anyhow::Result<Vec<Vec<f64>>> {
        texts
            .iter()
            .map(|text| {
                self.vectors
                    .get(text)
                    .cloned()
                    .ok_or_else(|| anyhow::anyhow!("no canned vector for {text:?}"))
            })
            .collect()
    }
}

async fn temp_storage() -> Storage {
    let dir = std::env::temp_dir().join(format!("mixd-context-embedder-{}", uuid::Uuid::new_v4()));
    Storage::open(&dir).await.expect("open temp storage")
}

/// Insert a row whose vector points at the query but whose text shares no
/// word with it — the case only the vector term can find.
async fn insert_embedded_memory(storage: &Storage, id: &str, text: &str, vector: Vec<f64>) {
    let data = serde_json::json!({
        "title": "Pochi",
        "content": text,
        "embedding": vector,
        "embedding_model": MODEL,
    });
    let now = Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO memories (id, owner_id, data, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(id)
    .bind(mixd_storage::records::SINGLE_USER_ID)
    .bind(data.to_string())
    .bind(&now)
    .bind(&now)
    .execute(storage.pool())
    .await
    .expect("insert memory");
}

#[tokio::test]
async fn an_embedding_source_changes_automatic_context_injection() {
    let storage = temp_storage().await;
    insert_embedded_memory(
        &storage,
        "dog",
        "The family dog answers to Pochi.",
        vec![1.0, 0.0],
    )
    .await;

    // No source: the lexical-only path cannot match "canine" to "dog".
    let lexical = retrieve_all(&storage, "canine")
        .await
        .expect("lexical recall");
    assert!(
        lexical.memories.is_empty(),
        "the lexical-only path must stay unchanged"
    );
    assert!(!lexical.degraded, "the store is small and fully scanned");

    // With a source: the query vector is comparable to the row's, so the
    // hybrid weights pick it up even with zero lexical overlap.
    let source = EmbeddingSource::new(Arc::new(StubEmbedder::new("canine", vec![1.0, 0.0])), MODEL);
    let hybrid = retrieve_all_with_source(&storage, "canine", Some(&source))
        .await
        .expect("hybrid recall");
    assert_eq!(hybrid.memories.len(), 1, "the vector found the memory");
    assert_eq!(hybrid.memories[0].id, "dog");
    assert!(
        hybrid.debug.expect("debug").weights.vector > 0.0,
        "the debug weights must report that a vector term was used"
    );
    assert!(!hybrid.degraded);
}

/// A source that cannot embed must leave the lexical path exactly where it was.
#[tokio::test]
async fn a_source_that_cannot_embed_keeps_the_lexical_path() {
    let storage = temp_storage().await;
    insert_embedded_memory(&storage, "dog", "canine", vec![1.0, 0.0]).await;

    struct NoEmbeddings {
        name: String,
    }
    #[async_trait]
    impl Provider for NoEmbeddings {
        fn id(&self) -> &ProviderId {
            &self.name
        }
        fn label(&self) -> &str {
            "no embeddings"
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
            anyhow::bail!("never streamed")
        }
    }

    let source = EmbeddingSource::new(
        Arc::new(NoEmbeddings {
            name: "no-embeddings".to_string(),
        }),
        MODEL,
    );
    let block = retrieve_all_with_source(&storage, "canine", Some(&source))
        .await
        .expect("recall");
    assert_eq!(block.memories.len(), 1);
    assert_eq!(block.memories[0].id, "dog");
}
