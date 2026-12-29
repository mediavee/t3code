#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUTPUT="$SCRIPT_DIR/.build/release/t3-desktop-driver"

while [ $# -gt 0 ]; do
  case "$1" in
    --output)
      OUTPUT="$2"
      shift 2
      ;;
    -*)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
    *)
      OUTPUT="$1/t3-desktop-driver"
      shift
      ;;
  esac
done

mkdir -p "$(dirname "$OUTPUT")"

CC="${CC:-cc}"
for hdr in /usr/include/X11/Xlib.h /usr/include/X11/extensions/XTest.h /usr/include/jpeglib.h; do
  if [ ! -f "$hdr" ]; then
    echo "Missing $hdr. On Debian/Ubuntu install: sudo apt-get install -y libx11-dev libxtst-dev libjpeg-dev xvfb" >&2
    exit 1
  fi
done

# Prefer static libjpeg.a so the binary is portable across Ubuntu (libjpeg.so.8) and Debian/Fedora (libjpeg.so.62).
LIBJPEG_STATIC="$("$CC" -print-file-name=libjpeg.a 2>/dev/null || true)"
if [ -n "$LIBJPEG_STATIC" ] && [ -f "$LIBJPEG_STATIC" ]; then
  JPEG_LINK=("$LIBJPEG_STATIC")
else
  JPEG_LINK=(-ljpeg)
fi

XSHM_FLAGS=()
if [ -f /usr/include/X11/extensions/XShm.h ] && [ -f /usr/include/sys/shm.h ]; then
  XSHM_FLAGS=(-DHAVE_XSHM -lXext)
fi

"$CC" -O2 -Wall -Wextra -std=c99 \
  "$SCRIPT_DIR/main.c" \
  -lX11 -lXtst "${XSHM_FLAGS[@]}" "${JPEG_LINK[@]}" -lpthread \
  -o "$OUTPUT"

chmod 0755 "$OUTPUT"
echo "Built $OUTPUT"
