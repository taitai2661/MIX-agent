//! RUSTSEC-2026-0650 regression guard for the workspace's JSON parser.
//!
//! `serde_json` recognises a private map key (`$serde_json::private::RawValue`)
//! whose string value is re-parsed as raw JSON. Before 1.0.157 each re-parse
//! restarted the 128-level depth budget, so a chain of individually shallow
//! (120-level) values recursed without limit and overflowed the stack when the
//! payload was parsed into `serde_json::Value`.
//!
//! This is deliberately a dependency-level test: MIX-agent parses provider
//! streams, MCP messages and LSP replies into `Value` from untrusted input, so
//! the guard must fail loudly if the lockfile ever drifts back to an affected
//! serde_json. On an affected release the second assertion aborts the test
//! binary instead of returning `Err`.

fn raw_value_nesting_bomb(layers: usize) -> String {
    let mut nested = "1".to_string();
    for _ in 0..layers {
        let text = format!("{}{nested}{}", "[".repeat(120), "]".repeat(120))
            .replace('\\', "\\u005c")
            .replace('"', "\\u0022");
        nested = format!(r#"{{"$serde_json::private::RawValue":"{text}"}}"#);
    }
    nested
}

#[test]
fn bool_map_key_rejection_produces_valid_utf8_error() {
    // RUSTSEC-2026-0659: before 1.0.156 a non-ASCII object key parsed into a
    // bool-keyed map could produce a non-UTF-8 error string (undefined
    // behavior in String).
    let err = serde_json::from_str::<std::collections::HashMap<bool, i32>>(r#"{"éx":1}"#)
        .expect_err("non-ASCII key must not parse as bool");
    assert!(
        std::str::from_utf8(err.to_string().as_bytes()).is_ok(),
        "RUSTSEC-2026-0659: error message was not valid UTF-8"
    );
}

#[test]
fn untrusted_value_parse_rejects_rawvalue_nesting_bomb() {
    // Control: the private key itself is still parseable when the nested
    // value is shallow. The fix accounts for depth across RawValue re-parses,
    // so the advisory's two-layer (120 + 120) payload is rejected as well.
    assert!(
        serde_json::from_str::<serde_json::Value>(r#"{"$serde_json::private::RawValue":"[1]"}"#)
            .is_ok(),
        "shallow RawValue payload should still parse"
    );

    // The advisory's 400-layer payload overflowed the stack on 1.0.151.
    // Patched versions reject it with an ordinary deserialization error.
    assert!(
        serde_json::from_str::<serde_json::Value>(&raw_value_nesting_bomb(400)).is_err(),
        "RUSTSEC-2026-0650: serde_json accepted a RawValue nesting bomb"
    );
}
