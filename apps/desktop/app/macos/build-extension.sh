#!/bin/bash
# Build and sign the macOS Live Activity WidgetKit extension.
#
# Invoked by Tauri's `beforeBundleCommand` on macOS only. The resulting .appex
# is copied into Contents/PlugIns by `bundle.macOS.files` in
# tauri.macos.conf.json; Tauri then performs the outer bundle signing.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$(cd "$DIR/.." && pwd)"

# Release runners without Xcode 27.3+ set this (see desktop-release.yml):
# skip the extension build and let the app use the no-op Live Activity host
# instead of failing the whole bundle.
if [[ "${MIX_DISABLE_LIVE_ACTIVITY:-}" == "1" ]]; then
  echo "MIX_DISABLE_LIVE_ACTIVITY=1: skipping Live Activity extension build" >&2
  exit 0
fi

# Match the Rust target architecture. Tauri exposes the requested arch/triple
# through its build hook environment; plain local builds fall back to uname.
# A universal bundle compiles both slices and combines them with lipo.
ARCHS=()
TRIPLE="${TAURI_ENV_TARGET_TRIPLE:-}"
if [[ "$TRIPLE" == universal-* ]] || [[ "${TAURI_ENV_ARCH:-}" == "universal" ]]; then
  ARCHS=(arm64 x86_64)
else
  case "$TRIPLE" in
    aarch64-*) ARCHS=(arm64) ;;
    x86_64-*) ARCHS=(x86_64) ;;
  esac
  if [ "${#ARCHS[@]}" -eq 0 ]; then
    case "${TAURI_ENV_ARCH:-${CARGO_BUILD_TARGET:-$(uname -m)}}" in
      aarch64|arm64) ARCHS=(arm64) ;;
      x86_64) ARCHS=(x86_64) ;;
      *)
        echo "unsupported macOS architecture for Live Activity extension: ${TAURI_ENV_ARCH:-${CARGO_BUILD_TARGET:-$(uname -m)}}" >&2
        exit 1
        ;;
    esac
  fi
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "swiftc is required to build the macOS Live Activity extension (install Xcode 27.3 or newer)" >&2
  exit 1
fi

SDK="$(xcrun --sdk macosx --show-sdk-path)"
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
  echo "macOS SDK 27.3 or newer is required to bundle the Live Activity extension (found: ${SDK_VERSION:-unknown}). Install Xcode 27.3+ (desktop-release selects a matching Xcode automatically); for a cargo source build without Live Activities, set MIX_DISABLE_LIVE_ACTIVITY=1." >&2
  exit 1
fi

OUT="$DIR/build/MIXAgentLiveActivityExtension.appex"
EXECUTABLE="$OUT/Contents/MacOS/MIXAgentLiveActivityExtension"
TMPDIR_SLICES="$(mktemp -d "${TMPDIR:-/tmp}/mix-la-slices.XXXXXX")"
trap 'rm -rf "$TMPDIR_SLICES"' EXIT

rm -rf "$OUT"
mkdir -p "$OUT/Contents/MacOS"

build_slice() {
  local arch="$1"
  local output="$2"
  swiftc \
    -sdk "$SDK" \
    -target "${arch}-apple-macos27.3" \
    -swift-version 5 \
    -parse-as-library \
    -emit-executable \
    -module-name MIXAgentLiveActivityExtension \
    -framework ActivityKit \
    -framework SwiftUI \
    -framework WidgetKit \
    -o "$output" \
    "$DIR/shared/RunActivityAttributes.swift" \
    "$DIR/extension/MIXAgentLiveActivity.swift"
}

if [ "${#ARCHS[@]}" -eq 1 ]; then
  build_slice "${ARCHS[0]}" "$EXECUTABLE"
else
  SLICES=()
  for arch in "${ARCHS[@]}"; do
    slice="$TMPDIR_SLICES/$arch"
    build_slice "$arch" "$slice"
    SLICES+=("$slice")
  done
  lipo -create "${SLICES[@]}" -output "$EXECUTABLE"
fi

cp "$DIR/extension/Info.plist" "$OUT/Contents/Info.plist"

VERSION="$(python3 - "$APP_DIR/tauri.conf.json" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    print(json.load(fh).get("version", "0.0.0"))
PY
)"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$OUT/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $VERSION" "$OUT/Contents/Info.plist"

printf 'APPL????' > "$OUT/Contents/PkgInfo"

IDENTITY="${WIDGET_SIGN_IDENTITY:-${APPLE_SIGNING_IDENTITY:--}}"
if [ -z "$IDENTITY" ] || [ "$IDENTITY" = "-" ]; then
  codesign --force --sign - --entitlements "$DIR/extension/Extension.entitlements" "$OUT"
else
  codesign --force --timestamp --options runtime --sign "$IDENTITY" \
    --entitlements "$DIR/extension/Extension.entitlements" "$OUT"
fi
codesign --verify --strict --verbose=2 "$OUT"

echo "built Live Activity extension: $OUT (${ARCHS[*]}, version $VERSION)"
