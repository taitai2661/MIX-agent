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
        "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDNERDg4M0JBMDZBMDk1REMKUldUY2xhQUd1b1BZUFVpSCtvOGw1ZHBidTN5ZEJjMndkaDR1N1pjRC9wUStUeFdOaG5UR2hjdGEK",
    );
    build_macos_activity_bridge();
    tauri_build::build();
}

/// Compile the Swift ActivityKit bridge into a static archive and link it
/// into the Rust binary on macOS. The extension itself is built later by
/// Tauri's `beforeBundleCommand`; both compile the same shared attributes file.
///
/// The bridge is optional at build time: a contributor or CI machine without
/// Xcode 27.3 still gets a working cross-platform build (the runtime falls
/// back to the unsupported no-op host). Set `MIX_DISABLE_LIVE_ACTIVITY=1` to
/// force that fallback even on a supported SDK.
fn build_macos_activity_bridge() {
    println!("cargo:rustc-check-cfg=cfg(live_activity_bridge)");
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let shared = format!("{manifest_dir}/macos/shared/RunActivityAttributes.swift");
    let bridge = format!("{manifest_dir}/macos/bridge/ActivityBridge.swift");
    for path in [&shared, &bridge] {
        println!("cargo:rerun-if-changed={path}");
    }
    println!("cargo:rerun-if-env-changed=DEVELOPER_DIR");
    println!("cargo:rerun-if-env-changed=SDKROOT");
    println!("cargo:rerun-if-env-changed=MIX_DISABLE_LIVE_ACTIVITY");

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "macos" {
        return;
    }
    if matches!(
        std::env::var("MIX_DISABLE_LIVE_ACTIVITY").as_deref(),
        Ok("1") | Ok("true") | Ok("TRUE") | Ok("yes")
    ) {
        println!(
            "cargo:warning=MIX_DISABLE_LIVE_ACTIVITY is set; building without macOS Live Activities"
        );
        return;
    }

    let out_dir = std::env::var("OUT_DIR").expect("OUT_DIR");
    let target = std::env::var("TARGET").expect("TARGET");
    // A universal build is driven as one TARGET, but Swift needs one concrete
    // slice per compile. Skip rather than emit a bogus `universal-apple-...`
    // swiftc target; per-arch Tauri builds still pick up the bridge.
    let arch = match target.split('-').next() {
        Some("aarch64") => "arm64",
        Some("x86_64") => "x86_64",
        other => {
            println!(
                "cargo:warning=unsupported macOS target architecture for Live Activity bridge ({:?}); continuing without it",
                other.unwrap_or("")
            );
            return;
        }
    };
    let swift_target = format!("{arch}-apple-macos12.0");

    let swiftc = std::process::Command::new("xcrun")
        .args(["--find", "swiftc"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::process::Command::new("which")
                .arg("swiftc")
                .output()
                .ok()
                .filter(|output| output.status.success())
                .and_then(|output| String::from_utf8(output.stdout).ok())
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        });
    let Some(swiftc) = swiftc else {
        println!(
            "cargo:warning=swiftc not found; building without macOS Live Activities (install Xcode 27.3 or newer to enable them)"
        );
        return;
    };
    let swiftc_ok = std::process::Command::new(&swiftc)
        .arg("--version")
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false);
    if !swiftc_ok {
        println!("cargo:warning=swiftc is not runnable; building without macOS Live Activities");
        return;
    }

    let sdk = std::process::Command::new("xcrun")
        .args(["--sdk", "macosx", "--show-sdk-path"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let Some(sdk) = sdk else {
        println!("cargo:warning=macOS SDK not found; building without macOS Live Activities");
        return;
    };

    let sdk_version = std::process::Command::new("xcrun")
        .args(["--sdk", "macosx", "--show-sdk-version"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|value| value.trim().to_string())
        .unwrap_or_default();
    let version_ok = sdk_version
        .split('.')
        .take(2)
        .filter_map(|part| part.parse::<u32>().ok())
        .collect::<Vec<_>>();
    let supports_activitykit = version_ok.len() == 2
        && (version_ok[0] > 27 || (version_ok[0] == 27 && version_ok[1] >= 3));
    if !supports_activitykit {
        println!(
            "cargo:warning=macOS SDK {} is older than 27.3; building without macOS Live Activities",
            if sdk_version.is_empty() {
                "unknown"
            } else {
                &sdk_version
            }
        );
        return;
    }

    let archive = format!("{out_dir}/libmix_activity_bridge.a");
    let mut command = std::process::Command::new(&swiftc);
    command.args([
        "-sdk",
        &sdk,
        "-target",
        &swift_target,
        "-swift-version",
        "5",
    ]);
    command.args([
        "-emit-library",
        "-static",
        "-module-name",
        "MIXAgentActivityBridge",
        "-o",
        &archive,
        &shared,
        &bridge,
    ]);
    let status = command
        .status()
        .expect("failed to launch swiftc for the Live Activity bridge");
    if !status.success() {
        panic!("swiftc failed to build the Live Activity bridge");
    }

    println!("cargo:rustc-cfg=live_activity_bridge");
    println!("cargo:rustc-link-search=native={out_dir}");
    println!("cargo:rustc-link-lib=static=mix_activity_bridge");
    // Swift's autolink entries resolve the concurrency runtime via @rpath in
    // Rust's final link; the OS runtime lives in /usr/lib/swift.
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");

    // Swift's static archive autolinks the toolchain compatibility libraries,
    // which live next to swiftc rather than in the macOS SDK.
    if let Ok(swiftc_path) = std::fs::canonicalize(&swiftc) {
        if let Some(usr_dir) = swiftc_path.parent().and_then(|bin| bin.parent()) {
            let swift_lib = usr_dir.join("lib/swift/macosx");
            if swift_lib.is_dir() {
                println!("cargo:rustc-link-search=native={}", swift_lib.display());
            }
        }
    }
}

/// Bake `var` into the binary via `cargo:rustc-env` (readable with `env!`),
/// defaulting to `fallback` — the matching `tauri.conf.json` value — when the
/// compile-time environment does not provide it.
fn emit_updater_env(var: &str, fallback: &str) {
    let value = std::env::var(var).unwrap_or_else(|_| fallback.to_string());
    println!("cargo:rustc-env={var}={value}");
    println!("cargo:rerun-if-env-changed={var}");
}
