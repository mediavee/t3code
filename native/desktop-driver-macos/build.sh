#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ARCH="$(uname -m)"
if [ "$ARCH" = "x86_64" ]; then ARCH="x64"; fi
OUTPUT="$SCRIPT_DIR/.build/release/t3-desktop-driver"
MIN_MACOS="14.0"

while [ $# -gt 0 ]; do
  case "$1" in
    --arch)
      ARCH="$2"
      shift 2
      ;;
    --output)
      OUTPUT="$2"
      shift 2
      ;;
    -*)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
    *)
      # Positional directory argument for convenience.
      OUTPUT="$1/t3-desktop-driver"
      shift
      ;;
  esac
done

mkdir -p "$(dirname "$OUTPUT")"

compile_slice() {
  local slice_arch="$1"
  local slice_out="$2"
  local target_triple
  case "$slice_arch" in
    arm64) target_triple="arm64-apple-macosx${MIN_MACOS}" ;;
    x64|x86_64) target_triple="x86_64-apple-macosx${MIN_MACOS}" ;;
    *)
      echo "Unsupported macOS arch: $slice_arch" >&2
      exit 1
      ;;
  esac
  swiftc \
    -O \
    -parse-as-library \
    -target "$target_triple" \
    -framework ScreenCaptureKit \
    -framework CoreGraphics \
    -framework CoreImage \
    -framework CoreMedia \
    -framework CoreVideo \
    -framework ImageIO \
    -framework UniformTypeIdentifiers \
    -framework AppKit \
    -framework ApplicationServices \
    -framework Carbon \
    "$SCRIPT_DIR/main.swift" \
    -o "$slice_out"
}

if [ "$ARCH" = "universal" ]; then
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  compile_slice arm64 "$TMP_DIR/t3-desktop-driver-arm64"
  compile_slice x64 "$TMP_DIR/t3-desktop-driver-x64"
  lipo -create "$TMP_DIR/t3-desktop-driver-arm64" "$TMP_DIR/t3-desktop-driver-x64" -output "$OUTPUT"
else
  compile_slice "$ARCH" "$OUTPUT"
fi

chmod 0755 "$OUTPUT"
echo "Built $OUTPUT ($ARCH, macOS ${MIN_MACOS}+)"
