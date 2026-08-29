#!/bin/sh
# Build a pinned whisper.cpp release and download iris's default model.

set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
WHISPER_DIR="$SCRIPT_DIR/whisper.cpp"
WHISPER_REPO="https://github.com/ggml-org/whisper.cpp.git"
# whisper.cpp v1.8.6. Pin the immutable commit, not a branch or moving tag.
WHISPER_COMMIT="23ee03506a91ac3d3f0071b40e66a430eebdfa1d"
MODEL_NAME="ggml-small-q5_1.bin"
MODEL_URL="${IRIS_WHISPER_MODEL_URL:-https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$MODEL_NAME}"
# Official Hugging Face LFS object id for ggml-small-q5_1.bin.
DEFAULT_MODEL_SHA256="ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb"
MODEL_SHA256="${IRIS_WHISPER_MODEL_SHA256:-$DEFAULT_MODEL_SHA256}"
NEW_CHECKOUT=0

if [ ! -d "$WHISPER_DIR" ]; then
  echo "==> cloning whisper.cpp v1.8.6"
  git clone --filter=blob:none --no-checkout "$WHISPER_REPO" "$WHISPER_DIR"
  NEW_CHECKOUT=1
elif [ ! -d "$WHISPER_DIR/.git" ]; then
  echo "error: $WHISPER_DIR exists but is not a git checkout" >&2
  exit 1
fi

if [ "$NEW_CHECKOUT" -eq 0 ] &&
   { ! git -C "$WHISPER_DIR" diff --quiet ||
     ! git -C "$WHISPER_DIR" diff --cached --quiet; }; then
  echo "error: tracked changes exist in $WHISPER_DIR; refusing to overwrite them" >&2
  exit 1
fi

if [ "$(git -C "$WHISPER_DIR" rev-parse HEAD 2>/dev/null || true)" != "$WHISPER_COMMIT" ]; then
  echo "==> fetching pinned whisper.cpp commit"
  git -C "$WHISPER_DIR" fetch --depth 1 origin "$WHISPER_COMMIT"
  git -C "$WHISPER_DIR" checkout --detach "$WHISPER_COMMIT"
fi

if [ "$(git -C "$WHISPER_DIR" rev-parse HEAD)" != "$WHISPER_COMMIT" ]; then
  echo "error: whisper.cpp checkout did not match the pinned commit" >&2
  exit 1
fi

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)
    BACKEND_ARGS="-DGGML_METAL=ON -DGGML_BLAS=ON"
    BACKEND_LABEL="Metal + Accelerate"
    ;;
  Darwin-*)
    BACKEND_ARGS="-DGGML_METAL=OFF -DGGML_BLAS=ON"
    BACKEND_LABEL="CPU + Accelerate"
    ;;
  *)
    BACKEND_ARGS="-DGGML_METAL=OFF -DGGML_BLAS=OFF"
    BACKEND_LABEL="portable CPU"
    ;;
esac

cd "$WHISPER_DIR"

echo "==> configuring ($BACKEND_LABEL)"
# Intentional word splitting: BACKEND_ARGS is a fixed list defined above.
# shellcheck disable=SC2086
cmake -B build -DBUILD_SHARED_LIBS=OFF $BACKEND_ARGS

echo "==> building"
cmake --build build -j "${IRIS_BUILD_JOBS:-4}" --config Release

case "$MODEL_SHA256" in
  *[!0-9A-Fa-f]*)
    echo "error: IRIS_WHISPER_MODEL_SHA256 must contain exactly 64 hex characters" >&2
    exit 1
    ;;
esac
if [ "${#MODEL_SHA256}" -ne 64 ]; then
  echo "error: IRIS_WHISPER_MODEL_SHA256 must contain exactly 64 hex characters" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  MODEL_ACTUAL_SHA256=$(sha256sum "models/$MODEL_NAME" 2>/dev/null | awk '{print $1}' || true)
elif command -v shasum >/dev/null 2>&1; then
  MODEL_ACTUAL_SHA256=$(shasum -a 256 "models/$MODEL_NAME" 2>/dev/null | awk '{print $1}' || true)
else
  echo "error: sha256sum or shasum is required to verify the model" >&2
  exit 1
fi

if [ "$(printf '%s' "$MODEL_ACTUAL_SHA256" | tr 'A-F' 'a-f')" != "$(printf '%s' "$MODEL_SHA256" | tr 'A-F' 'a-f')" ]; then
  echo "==> downloading ggml-small-q5_1 model (~181 MB)"
  MODEL_TMP=$(mktemp "models/.${MODEL_NAME}.XXXXXX")
  cleanup_model() {
    rm -f "$MODEL_TMP"
  }
  trap cleanup_model EXIT HUP INT TERM
  curl --fail --location --proto '=https' --tlsv1.2 --output "$MODEL_TMP" "$MODEL_URL"
  if command -v sha256sum >/dev/null 2>&1; then
    MODEL_DOWNLOADED_SHA256=$(sha256sum "$MODEL_TMP" | awk '{print $1}')
  else
    MODEL_DOWNLOADED_SHA256=$(shasum -a 256 "$MODEL_TMP" | awk '{print $1}')
  fi
  if [ "$(printf '%s' "$MODEL_DOWNLOADED_SHA256" | tr 'A-F' 'a-f')" != "$(printf '%s' "$MODEL_SHA256" | tr 'A-F' 'a-f')" ]; then
    echo "error: whisper model SHA-256 mismatch" >&2
    exit 1
  fi
  mv "$MODEL_TMP" "models/$MODEL_NAME"
  trap - EXIT HUP INT TERM
fi

echo
echo "whisper.cpp ready."
echo "  binary: $WHISPER_DIR/build/bin/whisper-cli"
echo "  model:  $WHISPER_DIR/models/$MODEL_NAME"
echo
echo "iris uses small-q5_1 by default (~3s per turn on CPU, strong"
echo "Mandarin + English accuracy). Set IRIS_WHISPER_MODEL at runtime"
echo "if you independently install and verify a different model."
