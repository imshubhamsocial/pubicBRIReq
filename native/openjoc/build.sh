#!/bin/sh
# Build the OpenJOC E-AC-3 JOC decoder into vendor/openjoc/ from its public
# source plus openjoc.patch: explicit decoder settings and object gain in the C
# interface, and faster transforms (FFT in place of direct sums, SIMD-friendly
# loops). tests/openjoc-pcm.mjs compares its output with an earlier build.
# Usage: build.sh [checkout]; without one, the source is cloned into
# native/target/openjoc.
set -eu
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
COMMIT=7047e3830ec5ba65055dbecccbec295c6dd850ad
HERE="$(pwd)"
OUT="$HERE/../../vendor/openjoc"
SRC="${1:-$HERE/../target/openjoc}"
if [ ! -d "$SRC" ]; then
  git clone --quiet https://github.com/chyinan/OpenJOC "$SRC"
  git -C "$SRC" checkout --quiet "$COMMIT"
  git -C "$SRC" apply "$HERE/openjoc.patch"
fi
( cd "$SRC" && RUSTFLAGS="-C target-feature=+simd128 --remap-path-prefix=$HOME=~" cargo build -p openjoc-wasm --release \
    --target wasm32-unknown-unknown --no-default-features --features external-builtin-hrtf-assets )
mkdir -p "$OUT"
wasm-opt -O3 --strip-debug --strip-producers --enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int \
  --enable-sign-ext --enable-mutable-globals \
  "$SRC/target/wasm32-unknown-unknown/release/openjoc_wasm.wasm" -o "$OUT/openjoc.wasm"
cp "$SRC/LICENSE" "$OUT/LICENSE-upstream.txt"
{
  echo "openjoc.wasm: OpenJOC E-AC-3 JOC decoder, WASM bridge (speaker renderer)"
  echo "source: https://github.com/chyinan/OpenJOC $COMMIT + native/openjoc/openjoc.patch"
  echo "license: Apache-2.0 (LICENSE-upstream.txt);"
  echo "rustc: $(rustc --version)"
  echo "built: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$OUT/VERSION.txt"
( cd "$OUT" && shasum -a 256 openjoc.wasm > SHA256SUMS.txt )
ls -l "$OUT"
