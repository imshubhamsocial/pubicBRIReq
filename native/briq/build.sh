#!/bin/sh
# Build the briq DSP cores (ABI 1) into vendor/briq/.
# Requires rustup with the wasm32-unknown-unknown target (see rust-toolchain.toml).
# Variants:
#   briq.wasm       scalar baseline
#   briq-simd.wasm  simd128 (SIMD MAC kernels + rustfft wasm_simd)
set -eu
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
command -v cargo >/dev/null || { echo "cargo not found - install rustup first" >&2; exit 1; }
OUT="../../vendor/briq"
mkdir -p "$OUT"

STACK="-C link-arg=-zstack-size=262144"
RUSTFLAGS="$STACK" cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/briq.wasm "$OUT/briq.wasm"

RUSTFLAGS="-C target-feature=+simd128 $STACK" \
  cargo build --release --target wasm32-unknown-unknown --features wasm_simd
cp target/wasm32-unknown-unknown/release/briq.wasm "$OUT/briq-simd.wasm"

{
  echo "briq WASM DSP core (BRIR convolution, PEQ, tilt, crossfeed, blend, balance, volume, matrix, delays)"
  echo "source: native/briq/ (Rust, wasm32-unknown-unknown)"
  echo "variants: briq.wasm (scalar), briq-simd.wasm (+simd128)"
  echo "rustc: $(rustc --version)"
  echo "built: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$OUT/VERSION.txt"
( cd "$OUT" && shasum -a 256 briq.wasm briq-simd.wasm > SHA256SUMS.txt )
echo "built: $OUT/briq.wasm + briq-simd.wasm"
ls -l "$OUT"
