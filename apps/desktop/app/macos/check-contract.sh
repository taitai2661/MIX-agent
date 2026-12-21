#!/bin/bash
# Verify that the shared RunActivityAttributes.ContentState Swift model decodes
# the same wire fixture the Rust side serializes/round-trips in `model.rs`.
# Skips cleanly when the host SDK cannot compile ActivityKit (macOS < 27.3).
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
SDK_VERSION="$(xcrun --sdk macosx --show-sdk-version 2>/dev/null || true)"
if ! python3 - "$SDK_VERSION" <<'PY'
import sys
parts = sys.argv[1].split(".")
try:
    major, minor = int(parts[0]), int(parts[1])
except (ValueError, IndexError):
    raise SystemExit(1)
raise SystemExit(0 if (major, minor) >= (27, 3) else 1)
PY
then
  echo "live-activity-contract: skipped (macOS SDK 27.3+ required, found ${SDK_VERSION:-unknown})"
  exit 0
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "live-activity-contract: skipped (swiftc not found)"
  exit 0
fi

SDK="$(xcrun --sdk macosx --show-sdk-path)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/mix-la-contract.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

cat > "$TMP/Check.swift" <<'SWIFT'
import Foundation

@main
struct Check {
    static func main() throws {
        guard CommandLine.arguments.count == 2 else {
            fputs("usage: check <fixture.json>\n", stderr)
            exit(2)
        }
        let url = URL(fileURLWithPath: CommandLine.arguments[1])
        let data = try Data(contentsOf: url)
        let state = try JSONDecoder().decode(
            RunActivityAttributes.ContentState.self,
            from: data
        )
        guard state.schemaVersion == 1,
              !state.runs.isEmpty,
              state.runs[0].runId == state.primaryRunId else {
            fputs("fixture decoded but invariants did not match\n", stderr)
            exit(1)
        }
        print("live-activity-contract: ok (runs=\(state.runs.count), language=\(state.language))")
    }
}
SWIFT

swiftc \
  -sdk "$SDK" \
  -target "$(uname -m)-apple-macos27.3" \
  -swift-version 5 \
  -parse-as-library \
  -o "$TMP/check" \
  "$DIR/shared/RunActivityAttributes.swift" \
  "$TMP/Check.swift"

"$TMP/check" "$DIR/shared/content-state.example.json"
