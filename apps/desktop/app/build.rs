fn main() {
    // Compile-time overrides for the in-app updater. `app/src/commands/update.rs`
    // bakes these into the binary and applies them over the `plugins.updater`
    // values in `tauri.conf.json`:
    //   MIX_UPDATER_ENDPOINTS="https://host/latest.json[,https://fallback/latest.json]"
    //   MIX_UPDATER_PUBKEY="<minisign public key>"
    // When unset, the checked-in `tauri.conf.json` values below are baked in, so
    // local/dev builds need no extra setup and a release pipeline can point
    // updates at a staging feed without editing the config. The private signing
    // key (`TAURI_SIGNING_PRIVATE_KEY`) never belongs here — it lives only in
    // CI secrets (see `commands/update.rs`).
    emit_updater_env(
        "MIX_UPDATER_ENDPOINTS",
        "https://github.com/taitai2661/MIX-agent/releases/latest/download/latest.json",
    );
    emit_updater_env(
        "MIX_UPDATER_PUBKEY",
        "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDNERDg4M0JBMDZBMDk1REMKUldUY2xhQUd1b1BZVWlIK29sOGxkcGJ0M3lkQmQyd2RoNDU3WmRkL3B4K1hXZG5oVEdodXRhCg==",
    );
    tauri_build::build();
}

/// Bake `var` into the binary via `cargo:rustc-env` (readable with `env!`),
/// defaulting to `fallback` — the matching `tauri.conf.json` value — when the
/// compile-time environment does not provide it.
fn emit_updater_env(var: &str, fallback: &str) {
    let value = std::env::var(var).unwrap_or_else(|_| fallback.to_string());
    println!("cargo:rustc-env={var}={value}");
    println!("cargo:rerun-if-env-changed={var}");
}
