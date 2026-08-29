#!/bin/sh
# Download the Paraformer-zh ONNX model for iris.
#
# Paraformer is Alibaba DAMO Academy's Chinese ASR. State of the art
# on Mandarin benchmarks, runs locally via sherpa-onnx-node (in-process
# C++ addon, no Python sidecar). The model file is ~232 MB.
#
# After running this script you can start iris normally; the server
# auto-detects the installed model and routes Chinese-language turns
# to paraformer while leaving English + auto-detect on whisper.

set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/.." && pwd)
MODEL_DIR="$REPO_ROOT/models/paraformer-zh"
ARCHIVE_URL="${IRIS_PARAFORMER_URL:-https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-paraformer-zh-2023-09-14.tar.bz2}"
# SHA-256 of the fixed 2023-09-14 asset downloaded from the official
# k2-fsa/sherpa-onnx GitHub release. A custom mirror must provide its own digest.
DEFAULT_ARCHIVE_SHA256="9c49fd9c6fb63de8e18c1054cf3d100f804741b7e608e187923cd8ff09fa9f03"
ARCHIVE_SHA256="${IRIS_PARAFORMER_SHA256:-$DEFAULT_ARCHIVE_SHA256}"
ARCHIVE_NAME="sherpa-onnx-paraformer-zh-2023-09-14.tar.bz2"
EXTRACTED_NAME="sherpa-onnx-paraformer-zh-2023-09-14"
CHECKSUM_FILE="$MODEL_DIR/.archive.sha256"

mkdir -p "$MODEL_DIR"

case "$ARCHIVE_SHA256" in
  *[!0-9A-Fa-f]*)
    echo "error: IRIS_PARAFORMER_SHA256 must contain exactly 64 hex characters" >&2
    exit 1
    ;;
esac
if [ "${#ARCHIVE_SHA256}" -ne 64 ]; then
  echo "error: IRIS_PARAFORMER_SHA256 must contain exactly 64 hex characters" >&2
  exit 1
fi

if [ -f "$MODEL_DIR/model.int8.onnx" ] &&
   [ -f "$MODEL_DIR/tokens.txt" ] &&
   [ -f "$CHECKSUM_FILE" ] &&
   [ "$(sed -n '1p' "$CHECKSUM_FILE")" = "$ARCHIVE_SHA256" ]; then
  echo "paraformer-zh already installed and verified at $MODEL_DIR"
  exit 0
fi

STAGING_DIR=$(mktemp -d "$MODEL_DIR/.install.XXXXXX")
TMP_ARCHIVE="$STAGING_DIR/$ARCHIVE_NAME"
cleanup() {
  rm -rf "$STAGING_DIR"
}
trap cleanup EXIT HUP INT TERM

echo "==> downloading paraformer-zh (~223 MB)"
curl --fail --location --proto '=https' --tlsv1.2 --output "$TMP_ARCHIVE" "$ARCHIVE_URL"

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA256=$(sha256sum "$TMP_ARCHIVE" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA256=$(shasum -a 256 "$TMP_ARCHIVE" | awk '{print $1}')
else
  echo "error: sha256sum or shasum is required to verify the archive" >&2
  exit 1
fi

if [ "$(printf '%s' "$ACTUAL_SHA256" | tr 'A-F' 'a-f')" != "$(printf '%s' "$ARCHIVE_SHA256" | tr 'A-F' 'a-f')" ]; then
  echo "error: paraformer archive SHA-256 mismatch" >&2
  exit 1
fi

echo "==> extracting"
tar -xjf "$TMP_ARCHIVE" -C "$STAGING_DIR"

SOURCE_DIR="$STAGING_DIR/$EXTRACTED_NAME"
if [ ! -f "$SOURCE_DIR/model.int8.onnx" ] || [ ! -f "$SOURCE_DIR/tokens.txt" ]; then
  echo "error: verified archive does not contain the expected model files" >&2
  exit 1
fi

mv "$SOURCE_DIR/model.int8.onnx" "$MODEL_DIR/model.int8.onnx"
mv "$SOURCE_DIR/tokens.txt" "$MODEL_DIR/tokens.txt"
printf '%s\n' "$ARCHIVE_SHA256" > "$CHECKSUM_FILE"

echo
echo "paraformer ready."
echo "  model:  $MODEL_DIR/model.int8.onnx"
echo "  tokens: $MODEL_DIR/tokens.txt"
echo
echo "Chinese turns (language=zh in the UI) will now route through"
echo "paraformer instead of whisper. English + auto stay on whisper."
