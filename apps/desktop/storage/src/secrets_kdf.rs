//! Argon2 key-derivation for the secret store (split-prep step).
//!
//! First extraction from `secrets.rs` (1529 lines): the master-key KDF moves
//! here so the planned `secrets/{mod.rs,crypto.rs,keyring.rs,migrate.rs}`
//! split has a seam to follow. Next candidates: `SealedPayload` +
//! `encrypt_with_key`/`decrypt_with_key` → `crypto.rs`; `FileBackend`,
//! `KeychainBackend`, `SeedStore` → `keyring.rs`; `FileSeedBackend` migration
//! → `migrate.rs`.
//!
//! [`derive_master_key`] is deterministic: same seed ⇒ same 32-byte key. The
//! salt is derived from the Keychain `SERVICE` name (not random-per-call) so
//! existing sealed values stay decryptable across launches.

use anyhow::{anyhow, Context};
use argon2::password_hash::SaltString;
use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;

/// Service name binding the KDF salt. Must stay identical to the Keychain
/// `SERVICE` in `secrets.rs` and to `identifier` in `app/tauri.conf.json`.
pub(crate) const KDF_SERVICE: &str = "io.github.taitai2661.mix-agent-desktop";

/// Derive the 32-byte AES-GCM master key from a seed via Argon2id.
///
/// Uses `argon2` default [`Params`] (m=19 MiB, t=2, p=1): ~100 ms per call on
/// modern hardware. Callers cache the result (`master_keys_cache`) and must
/// never call this per-secret on a hot path.
pub(crate) fn derive_master_key(seed: &str) -> anyhow::Result<[u8; 32]> {
    let salt = SaltString::from_b64(&BASE64.encode(format!("{KDF_SERVICE}|master")))
        .map_err(|e| anyhow!("salt: {}", e))?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, Params::default());
    let mut out = [0u8; 32];
    argon
        .hash_password_into(seed.as_bytes(), salt.as_str().as_bytes(), &mut out)
        .map_err(|e| anyhow!("argon2: {}", e))
        .context("deriving the secret-store master key")?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derivation_is_deterministic_and_seed_sensitive() {
        let a = derive_master_key("seed-a").expect("derive");
        assert_eq!(derive_master_key("seed-a").expect("derive"), a);
        assert_ne!(derive_master_key("seed-b").expect("derive"), a);
    }
}
