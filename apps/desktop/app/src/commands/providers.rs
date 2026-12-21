use crate::AppState;
use mixd_providers::chatgpt::{is_chatgpt, ChatGptCredentials, BASE_URL};
use mixd_providers::preset as preset_catalog;
use serde::{Deserialize, Serialize};
use tauri::State;

#[derive(Serialize)]
pub struct ProviderView {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub base_url: Option<String>,
    pub enabled: bool,
    pub has_api_key: bool,
    pub preset: Option<String>,
    pub auth: Option<serde_json::Value>,
    pub status: Option<String>,
    pub billing_mode: Option<String>,
    /// True for the single dedicated ChatGPT integration row. Generic
    /// provider lists hide these; the ChatGPT settings tab owns them.
    pub dedicated: bool,
}

/// `(id, kind, label, base_url, enabled, preset, auth, status, billing_mode)`
type ProviderRow = (
    String,
    Option<String>,
    String,
    Option<String>,
    i64,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

/// Whether a provider row targets a runtime on this machine.
///
/// The preset catalogue says what kind of runtime the row represents; the base
/// URL says where it actually runs. Both are needed: an `ollama` preset pointed
/// at a GPU server on the LAN is not a local runtime, and a hand-written
/// OpenAI-compatible row pointed at `127.0.0.1:8080` is.
pub fn is_local_provider(kind: Option<&str>, preset: Option<&str>, base_url: Option<&str>) -> bool {
    // The base URL decides when there is one: an `ollama` preset pointed at a
    // cloud gateway is not local. Only rows that predate the URL column (or are
    // still being validated) fall back to the preset/kind.
    if let Some(url) = base_url.map(str::trim).filter(|url| !url.is_empty()) {
        return mixd_providers::discovery::is_local_base_url(url);
    }
    matches!(kind, Some("ollama") | Some("lmstudio"))
        || preset.is_some_and(preset_catalog::is_local_slug)
}

/// Whether the provider points at a runtime this app may start, stop and
/// manage.
///
/// This is strictly narrower than [`is_local_provider`]. A model server on the
/// LAN is "local" for the API-key gate and for Auto's cost model, but spawning
/// `ollama serve` for it would start a second server on this machine and
/// applying the loopback context cap would throttle a remote GPU. Lifecycle
/// belongs to loopback only.
pub fn is_managed_provider(
    kind: Option<&str>,
    preset: Option<&str>,
    base_url: Option<&str>,
) -> bool {
    if let Some(url) = base_url.map(str::trim).filter(|url| !url.is_empty()) {
        return mixd_providers::discovery::is_loopback_base_url(url);
    }
    matches!(kind, Some("ollama") | Some("lmstudio"))
        || preset.is_some_and(preset_catalog::is_local_slug)
}

/// Local-run settings that depend on where the selected provider lives.
#[derive(Debug, Clone, Copy)]
pub struct ProviderLocality {
    /// Network-local (loopback, LAN, mDNS, Tailscale): no API key needed.
    pub is_local: bool,
    /// Loopback only: the app may own the process and cap `num_ctx`.
    pub is_managed: bool,
    pub is_ollama: bool,
}

pub async fn provider_locality(
    pool: &sqlx::Pool<sqlx::Sqlite>,
    provider_id: &str,
) -> ProviderLocality {
    let row: Option<(Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT json_extract(data, '$.kind'), json_extract(data, '$.preset'), \
                json_extract(data, '$.baseUrl') \
         FROM providers WHERE id = ?",
    )
    .bind(provider_id)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten();
    let Some((kind, preset, base_url)) = row else {
        return ProviderLocality {
            is_local: false,
            is_managed: false,
            is_ollama: false,
        };
    };
    ProviderLocality {
        is_local: is_local_provider(kind.as_deref(), preset.as_deref(), base_url.as_deref()),
        is_managed: is_managed_provider(kind.as_deref(), preset.as_deref(), base_url.as_deref()),
        is_ollama: kind.as_deref() == Some("ollama"),
    }
}

pub async fn provider_is_local(pool: &sqlx::Pool<sqlx::Sqlite>, provider_id: &str) -> bool {
    provider_locality(pool, provider_id).await.is_local
}

#[tauri::command]
pub async fn list_providers(state: State<'_, AppState>) -> Result<Vec<ProviderView>, String> {
    provider_views(&state).await
}

/// Shared by `list_providers`, `chatgpt_status` and the dedicated ChatGPT
/// command family. The ChatGPT row is returned (models and the run engine need
/// its id) but marked `dedicated` so the generic provider UI can hide it.
pub async fn provider_views(state: &AppState) -> Result<Vec<ProviderView>, String> {
    let pool = state.storage.pool();
    let rows: Vec<ProviderRow> = sqlx::query_as(
        "SELECT id, json_extract(data, '$.kind') AS kind, json_extract(data, '$.label') AS label, \
         json_extract(data, '$.baseUrl') AS base_url, json_extract(data, '$.enabled') AS enabled, \
         json_extract(data, '$.preset') AS preset, json_extract(data, '$.auth') AS auth, \
         json_extract(data, '$.status') AS status, json_extract(data, '$.billingMode') AS billing_mode \
         FROM providers ORDER BY created_at DESC",
    )
    .fetch_all(pool)
    .await
    .map_err(crate::error::cmd_err)?;
    let mut out = Vec::new();
    for (id, kind, label, base_url, enabled, preset, auth, status, billing_mode) in rows {
        let kind = kind.unwrap_or_default();
        let key_purpose = format!("provider/{}", id);
        let chatgpt = is_chatgpt(preset.as_deref(), &kind);
        // One secret read per row, not two: a ChatGPT row only has an OAuth
        // credential, and every other kind only has an API key. Reading both
        // for every provider turned opening Settings into a burst of decrypt
        // jobs on the secret store.
        let oauth_raw = if chatgpt {
            state.secrets.get_string(&key_purpose, "oauth").await.ok()
        } else {
            None
        };
        let has_api_key = if chatgpt {
            false
        } else {
            state.secrets.get(&key_purpose, "api_key").await.is_ok()
        };
        // The stored `status` can go stale if a background refresh failed.
        // Derive it from the credential blob for ChatGPT rows so "sign in
        // again" appears without waiting for a manual DB update.
        let status = if chatgpt {
            let creds = ChatGptCredentials::from_secret(oauth_raw.as_deref());
            Some(
                if creds.connected() && !creds.auth_failed {
                    "ready"
                } else {
                    "needs_login"
                }
                .to_string(),
            )
        } else {
            status
        };
        let auth = auth.and_then(|raw| serde_json::from_str(&raw).ok());
        out.push(ProviderView {
            id,
            kind,
            label,
            base_url,
            enabled: enabled != 0,
            has_api_key,
            preset,
            auth,
            status,
            billing_mode,
            dedicated: chatgpt,
        });
    }
    Ok(out)
}

#[derive(Deserialize)]
pub struct ProviderCreate {
    pub preset_slug: Option<String>,
    pub kind: String,
    pub label: String,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub enabled: Option<bool>,
    /// Explicit acknowledgement of the unofficial ChatGPT integration.
    pub acknowledge_unofficial: Option<bool>,
}

#[tauri::command]
pub async fn create_provider(
    state: State<'_, AppState>,
    input: ProviderCreate,
) -> Result<ProviderView, String> {
    if is_chatgpt(input.preset_slug.as_deref(), &input.kind) {
        return Err(
            "ChatGPT is not a provider preset; configure it in Settings → ChatGPT".to_string(),
        );
    }
    insert_provider(
        &state,
        input.preset_slug,
        &input.kind,
        &input.label,
        input.base_url.as_deref().unwrap_or_default(),
        input.api_key.as_deref(),
        input.enabled,
    )
    .await
}

/// Write a provider row and, when a key is given, its Keychain entry.
///
/// Shared by `create_provider` and the local-runtime import, so an imported
/// provider lands in the database exactly like a hand-entered one.
pub async fn insert_provider(
    state: &AppState,
    preset_slug: Option<String>,
    kind: &str,
    label: &str,
    base_url: &str,
    api_key: Option<&str>,
    enabled: Option<bool>,
) -> Result<ProviderView, String> {
    validate_provider_input(kind, label, base_url)?;
    let chatgpt = is_chatgpt(preset_slug.as_deref(), kind);
    let kind = if chatgpt { "chatgpt" } else { kind };
    let base_url = if chatgpt {
        BASE_URL
    } else {
        base_url.trim().trim_end_matches('/')
    };
    // Labels identify providers in the UI; a duplicate silently splits models
    // across two rows with the same name.
    let duplicate: Option<String> =
        sqlx::query_scalar("SELECT id FROM providers WHERE json_extract(data, '$.label') = ?")
            .bind(label.trim())
            .fetch_optional(state.storage.pool())
            .await
            .map_err(crate::error::cmd_err)?;
    if duplicate.is_some() {
        return Err(format!(
            "a provider named `{}` already exists",
            label.trim()
        ));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let enabled = enabled.unwrap_or(true);
    // A local provider carries the runtime identity even before the first scan
    // sees it again, so the Start button works without re-discovering. No
    // `autoStart` is written: the global setting is the default, and writing
    // `true` here would opt every import into spawning a server at launch.
    let local_runtime = if is_managed_provider(Some(kind), preset_slug.as_deref(), Some(base_url)) {
        preset_slug
            .as_deref()
            .or(Some(kind))
            .and_then(mixd_providers::discovery::RuntimeId::from_slug)
            .filter(|runtime| {
                matches!(
                    runtime,
                    mixd_providers::discovery::RuntimeId::Ollama
                        | mixd_providers::discovery::RuntimeId::LmStudio
                )
            })
    } else {
        None
    };
    let local = local_runtime.map(|runtime| {
        let executable = mixd_providers::discovery::launch_spec(runtime)
            .map(|spec| spec.program.display().to_string());
        serde_json::json!({
            "runtime": runtime.slug(),
            "executable": executable,
        })
    });
    let mut data = serde_json::json!({
        "kind": kind,
        "label": label,
        "baseUrl": if base_url.is_empty() { serde_json::Value::Null } else { serde_json::Value::String(base_url.to_string()) },
        "enabled": enabled,
        "preset": preset_slug,
        "extra": {},
        "local": local,
    });
    if chatgpt {
        data["billingMode"] = serde_json::Value::String("subscription".to_string());
        data["status"] = serde_json::Value::String("needs_login".to_string());
    }
    sqlx::query("INSERT INTO providers (id, owner_id, data) VALUES (?, ?, ?)")
        .bind(&id)
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(data.to_string())
        .execute(state.storage.pool())
        .await
        .map_err(crate::error::cmd_err)?;
    let has_api_key = if chatgpt {
        false
    } else {
        match api_key {
            Some(key) if !key.is_empty() => {
                state
                    .secrets
                    .put(&format!("provider/{}", id), "api_key", key.as_bytes())
                    .await
                    .map_err(crate::error::cmd_err)?;
                true
            }
            _ => false,
        }
    };
    mixd_providers::quota::clear_cache(Some(&id));
    // The Run Engine only knows about adapters in the live registry, so a
    // provider that is merely in the table is unusable until the next launch.
    // Registering here is what makes "add a provider, fetch its models, send a
    // message" work in one sitting instead of after a restart.
    crate::register_adapter(
        &state.engine.providers,
        state.secrets.as_ref(),
        &id,
        kind,
        preset_slug.as_deref(),
        base_url,
        enabled,
    )
    .await;
    // A new provider may become the embedding source (or the one that was
    // cached may no longer be the default's), so the answer is re-derived on
    // the next recall rather than at the next launch.
    state.embeddings.invalidate();
    Ok(ProviderView {
        id,
        kind: kind.to_string(),
        label: label.to_string(),
        base_url: (!base_url.is_empty()).then(|| base_url.to_string()),
        enabled,
        has_api_key,
        preset: preset_slug,
        auth: None,
        status: chatgpt.then(|| "needs_login".to_string()),
        billing_mode: chatgpt.then(|| "subscription".to_string()),
        dedicated: chatgpt,
    })
}

/// Reject empty kinds/labels and malformed base URLs before a row is written.
fn validate_provider_input(kind: &str, label: &str, base_url: &str) -> Result<(), String> {
    if kind.trim().is_empty() {
        return Err("provider kind must not be empty".to_string());
    }
    if label.trim().is_empty() {
        return Err("provider label must not be empty".to_string());
    }
    if label.chars().count() > 100 {
        return Err("provider label too long (max 100 chars)".to_string());
    }
    let base_url = base_url.trim().trim_end_matches('/');
    if !base_url.is_empty() {
        let parsed: url::Url = base_url
            .parse()
            .map_err(|_| format!("invalid base_url: {base_url}"))?;
        match parsed.scheme() {
            "https" => {}
            "http" if mixd_providers::discovery::is_local_base_url(base_url) => {}
            "http" => {
                return Err(format!(
                    "base_url must use https unless it targets a local host: {base_url}"
                ));
            }
            _ => return Err(format!("invalid base_url scheme: {base_url}")),
        }
        if parsed.host_str().is_none() {
            return Err(format!("invalid base_url: {base_url}"));
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct ProviderUpdate {
    pub id: String,
    pub label: Option<String>,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub enabled: Option<bool>,
}

#[tauri::command]
pub async fn update_provider(
    state: State<'_, AppState>,
    input: ProviderUpdate,
) -> Result<ProviderView, String> {
    let mut tx = state
        .storage
        .pool()
        .begin()
        .await
        .map_err(crate::error::cmd_err)?;
    let row: Option<(String,)> = sqlx::query_as("SELECT data FROM providers WHERE id = ?")
        .bind(&input.id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(crate::error::cmd_err)?;
    let mut data: serde_json::Value = match row {
        Some((existing,)) => {
            serde_json::from_str(&existing).unwrap_or_else(|_| serde_json::json!({}))
        }
        None => return Err(format!("provider not found: {}", input.id)),
    };
    if let Some(label) = &input.label {
        if label.trim().is_empty() {
            return Err("provider label must not be empty".to_string());
        }
        if label.chars().count() > 100 {
            return Err("provider label too long (max 100 chars)".to_string());
        }
        data["label"] = serde_json::Value::String(label.clone());
    }
    let chatgpt = is_chatgpt(
        data.get("preset").and_then(|v| v.as_str()),
        data.get("kind").and_then(|v| v.as_str()).unwrap_or(""),
    );
    if let Some(url) = &input.base_url {
        if chatgpt && url.trim().trim_end_matches('/') != BASE_URL {
            return Err("the ChatGPT connection URL cannot be changed".to_string());
        }
        validate_provider_input(
            data.get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("openai"),
            data.get("label")
                .and_then(|v| v.as_str())
                .unwrap_or("provider"),
            url,
        )?;
        data["baseUrl"] = serde_json::Value::String(if chatgpt {
            BASE_URL.to_string()
        } else {
            url.clone()
        });
    }
    if let Some(enabled) = input.enabled {
        data["enabled"] = serde_json::Value::Bool(enabled);
    }
    if chatgpt {
        // Repair rows written before the preset/kind gate was unified, and make
        // the invariant explicit even on an edit that omits base_url.
        data["kind"] = serde_json::Value::String("chatgpt".to_string());
        data["baseUrl"] = serde_json::Value::String(BASE_URL.to_string());
        data["billingMode"] = serde_json::Value::String("subscription".to_string());
    }
    sqlx::query("UPDATE providers SET data = ? WHERE id = ?")
        .bind(data.to_string())
        .bind(&input.id)
        .execute(&mut *tx)
        .await
        .map_err(crate::error::cmd_err)?;
    tx.commit().await.map_err(crate::error::cmd_err)?;
    if !chatgpt {
        if let Some(key) = input.api_key.as_deref() {
            if !key.is_empty() {
                state
                    .secrets
                    .put(&format!("provider/{}", input.id), "api_key", key.as_bytes())
                    .await
                    .map_err(crate::error::cmd_err)?;
            }
        }
    }
    // Any edit (key, base URL, enabled flag) must not leave a snapshot from
    // the previous credentials visible in the quota poller.
    mixd_providers::quota::clear_cache(Some(&input.id));
    let kind = data
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let preset = data
        .get("preset")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let base_url = data
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let enabled = data
        .get("enabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    // The adapter in the registry captured the old base URL and the old key at
    // construction time, so an edit here used to reach the database but not the
    // running engine: a corrected key kept failing with 401 until a restart.
    // Re-registering also covers `enabled`, where the adapter has to disappear
    // rather than merely be flagged.
    crate::register_adapter(
        &state.engine.providers,
        state.secrets.as_ref(),
        &input.id,
        &kind,
        preset.as_deref(),
        &base_url,
        enabled,
    )
    .await;
    // The cached embedding source captured the old base URL / key / enabled
    // flag; drop it so the next recall rebuilds from the edited row.
    state.embeddings.invalidate();
    Ok(ProviderView {
        id: input.id.clone(),
        kind,
        label: data
            .get("label")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        base_url: (!base_url.is_empty()).then_some(base_url),
        enabled,
        has_api_key: if chatgpt {
            false
        } else {
            state
                .secrets
                .get(&format!("provider/{}", input.id), "api_key")
                .await
                .is_ok()
        },
        preset: data
            .get("preset")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        auth: data.get("auth").cloned().filter(|v| !v.is_null()),
        status: if chatgpt {
            let oauth_raw = state
                .secrets
                .get_string(&format!("provider/{}", input.id), "oauth")
                .await
                .ok();
            let creds = ChatGptCredentials::from_secret(oauth_raw.as_deref());
            Some(
                if creds.connected() && !creds.auth_failed {
                    "ready"
                } else {
                    "needs_login"
                }
                .to_string(),
            )
        } else {
            data.get("status")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        },
        billing_mode: data
            .get("billingMode")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        dedicated: chatgpt,
    })
}

#[tauri::command]
pub async fn delete_provider(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let mut tx = state
        .storage
        .pool()
        .begin()
        .await
        .map_err(crate::error::cmd_err)?;
    // Same transaction on purpose: a provider row without its models (or the
    // other way round) is exactly the orphaned state this deletes.
    super::models::delete_models_for_provider(&mut *tx, &id)
        .await
        .map_err(crate::error::cmd_err)?;
    sqlx::query("DELETE FROM providers WHERE id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await
        .map_err(crate::error::cmd_err)?;
    tx.commit().await.map_err(crate::error::cmd_err)?;
    // Without this the adapter stayed reachable for the rest of the session:
    // `resolve_provider_id` matched the model's `provider:` prefix against the
    // registry, not against the table, so a deleted provider kept accepting
    // turns and failing them at the network layer.
    state.engine.providers.unregister(&id).await;
    mixd_providers::quota::clear_cache(Some(&id));
    if let Err(err) = state
        .secrets
        .delete(&format!("provider/{}", id), "api_key")
        .await
    {
        tracing::error!(provider = %id, %err, "removing the stored API key failed");
    }
    // Deleting the row must not leave a usable refresh token on OpenAI's side.
    // Best-effort: a network failure still lets the local delete complete.
    if let Ok(raw) = state
        .secrets
        .get_string(&format!("provider/{}", id), "oauth")
        .await
    {
        let creds = ChatGptCredentials::from_secret(Some(&raw));
        let _ = mixd_providers::chatgpt::revoke_credentials(&creds).await;
    }
    if let Err(err) = state
        .secrets
        .delete(&format!("provider/{}", id), "oauth")
        .await
    {
        tracing::error!(provider = %id, %err, "removing the stored OAuth credentials failed");
    }
    // The deleted row may have been the cached embedding source; the next
    // recall falls back to another provider or to lexical ranking.
    state.embeddings.invalidate();
    Ok(())
}

#[derive(Serialize)]
pub struct ProviderPresetView {
    pub slug: String,
    pub label: String,
    pub category: String,
    pub kind: String,
    pub default_url: String,
    pub api_key_required: bool,
    pub allow_private_default: bool,
    pub notes: String,
}

#[tauri::command]
pub async fn provider_presets() -> Result<Vec<ProviderPresetView>, String> {
    Ok(preset_catalog::PRESETS
        .iter()
        .map(|p| ProviderPresetView {
            slug: p.slug.to_string(),
            label: p.label.to_string(),
            category: p.category.to_string(),
            kind: p.kind.as_str().to_string(),
            default_url: p.default_url.to_string(),
            api_key_required: p.api_key_required,
            allow_private_default: p.allow_private_default,
            notes: p.notes.to_string(),
        })
        .collect())
}

/// Fetch the model list from a Provider and persist it. Equivalent to the
/// Docker edition's "モデル取得" action.
#[derive(serde::Deserialize)]
pub struct ConnectInput {
    pub id: String,
    pub discover: bool,
}

#[tauri::command]
pub async fn connect_provider(
    state: State<'_, AppState>,
    input: ConnectInput,
) -> Result<usize, String> {
    use mixd_providers::anthropic::ANTHROPIC_VERSION;
    use mixd_providers::discovery::join_api;
    use mixd_providers::preset::ProviderKind;

    /// How a provider expects the model-list call to be authenticated.
    enum ModelDiscoveryAuth {
        None,
        Bearer(String),
        Anthropic(String),
    }

    #[derive(Deserialize)]
    struct ModelList {
        #[serde(default)]
        data: Vec<ModelEntry>,
        #[serde(default)]
        models: Vec<ModelEntry>,
    }

    #[derive(Deserialize)]
    struct ModelEntry {
        #[serde(default)]
        id: String,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        context_length: Option<u32>,
        #[serde(default)]
        input_token_limit: Option<u32>,
    }

    type Row = (String, Option<String>, Option<i64>, Option<String>);
    let row: Option<Row> = sqlx::query_as(
        "SELECT json_extract(data, '$.kind') AS kind, json_extract(data, '$.baseUrl') AS base_url, \
         json_extract(data, '$.enabled') AS enabled, json_extract(data, '$.preset') AS preset \
         FROM providers WHERE id = ?",
    )
    .bind(&input.id)
    .fetch_optional(state.storage.pool())
    .await
    .map_err(crate::error::cmd_err)?;
    let (kind, base_url, enabled, preset) = row.ok_or("provider not found")?;
    let enabled = enabled.unwrap_or(1) != 0;
    let base_url = base_url.ok_or("provider has no base url")?;
    // Re-connecting or re-discovering refreshes credentials/models; drop any
    // stale quota snapshot for this provider before it can be served again.
    mixd_providers::quota::clear_cache(Some(&input.id));
    let api_key = state
        .secrets
        .get_string(&format!("provider/{}", input.id), "api_key")
        .await
        .ok();

    if is_chatgpt(preset.as_deref(), &kind) {
        if !input.discover {
            crate::register_adapter(
                &state.engine.providers,
                state.secrets.as_ref(),
                &input.id,
                "chatgpt",
                Some("chatgpt"),
                &base_url,
                enabled,
            )
            .await;
            return Ok(0);
        }
        let raw = state
            .secrets
            .get_string(&format!("provider/{}", input.id), "oauth")
            .await
            .ok();
        let provider = mixd_providers::chatgpt::ChatGptProvider::new(
            input.id.clone(),
            base_url.clone(),
            crate::chatgpt_credential_store(state.secrets.as_ref(), &input.id),
            raw.as_deref(),
        );
        let discovered = provider
            .discover_models()
            .await
            .map_err(|err| format!("model discovery failed: {err}"))?;
        if discovered.is_empty() {
            return Err("provider returned no models".into());
        }
        let _ = sqlx::query(
            "UPDATE providers SET data = json_set(data, '$.status', 'ready') WHERE id = ?",
        )
        .bind(&input.id)
        .execute(state.storage.pool())
        .await;
        let written =
            super::models::sync_models(state.storage.pool(), &input.id, &discovered).await?;
        crate::register_adapter(
            &state.engine.providers,
            state.secrets.as_ref(),
            &input.id,
            "chatgpt",
            Some("chatgpt"),
            &base_url,
            enabled,
        )
        .await;
        return Ok(written.len());
    }

    // Model discovery differs per API family: the path *and* the auth header
    // are not interchangeable (Anthropic uses /v1/models + x-api-key, Gemini
    // takes the key as a query parameter, local runtimes need no auth at all).
    // `join_api` keeps a base URL that already ends in `/v1` from producing
    // `/v1/v1/models`, which is the form the local presets ship.
    let (url, auth) = match ProviderKind::parse(&kind) {
        Some(ProviderKind::Gemini) => (
            format!(
                "{}/v1beta/models?key={}",
                base_url.trim_end_matches('/'),
                api_key.clone().unwrap_or_default()
            ),
            ModelDiscoveryAuth::None,
        ),
        Some(ProviderKind::Anthropic) => (
            join_api(&base_url, "/v1/models"),
            match &api_key {
                Some(k) => ModelDiscoveryAuth::Anthropic(k.clone()),
                None => ModelDiscoveryAuth::None,
            },
        ),
        // Ollama and LM Studio both serve the OpenAI list unauthenticated.
        Some(ProviderKind::Ollama)
        | Some(ProviderKind::LMStudio)
        | Some(ProviderKind::Compatible) => {
            (join_api(&base_url, "/v1/models"), ModelDiscoveryAuth::None)
        }
        _ => (
            join_api(&base_url, "/models"),
            match &api_key {
                Some(k) => ModelDiscoveryAuth::Bearer(k.clone()),
                None => ModelDiscoveryAuth::None,
            },
        ),
    };

    // A dead endpoint has to fail fast: without a timeout a model-discovery
    // click against a stopped local server blocks on the OS connect timeout.
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_millis(1500))
        .timeout(std::time::Duration::from_secs(20))
        .no_proxy()
        .build()
        .map_err(crate::error::cmd_err)?;
    let mut req = client.get(&url);
    match &auth {
        ModelDiscoveryAuth::None => {}
        ModelDiscoveryAuth::Bearer(k) => req = req.bearer_auth(k),
        ModelDiscoveryAuth::Anthropic(k) => {
            req = req
                .header("x-api-key", k)
                .header("anthropic-version", ANTHROPIC_VERSION);
        }
    }
    let response = req
        .send()
        .await
        .map_err(|e| format!("model discovery failed: {}", e))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("model discovery returned {}", status));
    }
    let value: serde_json::Value = response.json().await.map_err(crate::error::cmd_err)?;
    let list: ModelList = serde_json::from_value(value).map_err(crate::error::cmd_err)?;
    let entries = if !list.data.is_empty() {
        list.data
    } else {
        list.models
    };
    if entries.is_empty() {
        return Err("provider returned no models".into());
    }

    let discovered: Vec<mixd_providers::discovery::DiscoveredModel> = entries
        .into_iter()
        .filter(|entry| !entry.id.is_empty())
        .map(|entry| mixd_providers::discovery::DiscoveredModel {
            label: entry.name.clone().unwrap_or_else(|| entry.id.clone()),
            id: entry.id.clone(),
            context_window: entry
                .context_length
                .or(entry.input_token_limit)
                .unwrap_or(0),
            ..Default::default()
        })
        .collect();

    // Stamp the provider so a later listing can tell "never probed" from
    // "probed and answered".
    let _ =
        sqlx::query("UPDATE providers SET data = json_set(data, '$.status', 'ready') WHERE id = ?")
            .bind(&input.id)
            .execute(state.storage.pool())
            .await;
    let _ = input.discover;
    let written = super::models::sync_models(state.storage.pool(), &input.id, &discovered).await?;
    // Fetching a model list is the moment the user decides this provider is
    // ready, and it is also the first point at which the base URL is known to
    // be reachable. Registering here means the models just written are usable
    // on the next message, whether or not the provider predates this session.
    crate::register_adapter(
        &state.engine.providers,
        state.secrets.as_ref(),
        &input.id,
        &kind,
        preset.as_deref(),
        &base_url,
        enabled,
    )
    .await;
    Ok(written.len())
}

/// Latest usage snapshot for any provider whose preset supports it.
///
/// ChatGPT/Codex and the API-key presets (OpenCode Go/Zen, OpenRouter) share
/// the same command so the UI has one quota poller.
#[tauri::command]
pub async fn provider_quota(
    state: State<'_, AppState>,
    provider_id: String,
    force: Option<bool>,
) -> Result<Option<mixd_providers::QuotaSnapshot>, String> {
    let provider = if let Some(found) = state.engine.providers.get(&provider_id).await {
        found
    } else {
        let (kind, preset, base_url, enabled) =
            crate::providers::provider_row(&state.storage, &provider_id)
                .await
                .map_err(crate::error::cmd_err)?
                .ok_or_else(|| "provider not found".to_string())?;
        crate::register_adapter(
            &state.engine.providers,
            state.secrets.as_ref(),
            &provider_id,
            &kind,
            preset.as_deref(),
            &base_url,
            enabled,
        )
        .await;
        state
            .engine
            .providers
            .get(&provider_id)
            .await
            .ok_or_else(|| "provider is not registered".to_string())?
    };
    let result = if force.unwrap_or(false) {
        provider.refresh_quota().await
    } else {
        provider.quota().await
    };
    result.map_err(|err| format!("{err:#}"))
}

#[cfg(test)]
mod tests {
    use super::{is_local_provider, is_managed_provider, validate_provider_input};

    #[test]
    fn provider_base_url_requires_https_for_public_hosts() {
        assert!(validate_provider_input("openai", "Acme", "https://api.example.com/v1").is_ok());
        assert!(validate_provider_input("openai", "Acme", "http://api.example.com/v1").is_err());
        assert!(validate_provider_input("openai", "Acme", "http://127.0.0.1:8080/v1").is_ok());
        assert!(validate_provider_input("ollama", "Local", "http://localhost:11434/v1").is_ok());
        assert!(validate_provider_input("openai", "Acme", "http://192.168.1.19:8000/v1").is_ok());
    }

    #[test]
    fn only_loopback_runtimes_are_managed() {
        // Network-local, but not ours to start: a LAN GPU box.
        assert!(is_local_provider(
            Some("ollama"),
            Some("ollama"),
            Some("http://192.168.1.20:11434/v1"),
        ));
        assert!(!is_managed_provider(
            Some("ollama"),
            Some("ollama"),
            Some("http://192.168.1.20:11434/v1"),
        ));
        assert!(!is_managed_provider(
            Some("ollama"),
            Some("ollama"),
            Some("http://mac-mini.local:11434/v1"),
        ));
        assert!(is_managed_provider(
            Some("ollama"),
            Some("ollama"),
            Some("http://127.0.0.1:11434/v1"),
        ));
        assert!(is_managed_provider(Some("ollama"), None, None));
    }

    #[test]
    fn a_remote_ollama_is_not_a_local_runtime() {
        assert!(!is_local_provider(
            Some("ollama"),
            Some("ollama"),
            Some("http://192.0.2.10:11434/v1"),
        ));
        assert!(!is_local_provider(
            Some("ollama"),
            Some("ollama"),
            Some("https://gpu.example.com/v1"),
        ));
    }

    #[test]
    fn loopback_wins_regardless_of_preset() {
        assert!(is_local_provider(
            Some("compatible"),
            Some("custom"),
            Some("http://127.0.0.1:8080/v1"),
        ));
        assert!(is_local_provider(
            Some("ollama"),
            Some("ollama"),
            Some("http://localhost:11434/v1"),
        ));
    }

    #[test]
    fn a_row_without_a_url_falls_back_to_its_preset() {
        assert!(is_local_provider(Some("ollama"), None, None));
        assert!(is_local_provider(None, Some("lmstudio"), Some("")));
        assert!(!is_local_provider(Some("openai"), Some("openai"), None));
    }
}
