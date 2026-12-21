#!/bin/sh
# Build the experimental upmix71 WASM cores (ABI 4) into vendor/upmix71/.
# Requires rustup with the wasm32-unknown-unknown target (see rust-toolchain.toml).
# Variants:
#   upmix71.wasm       PART=128 scalar  (low latency, default)
#   upmix71-512.wasm   PART=512 +simd128 (efficient: 4x fewer partitions/MACs,
#                      +512-sample block latency drained via the core queue)
set -eu
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
command -v cargo >/dev/null || { echo "cargo not found - install rustup first" >&2; exit 1; }
OUT="../../vendor/upmix71"
mkdir -p "$OUT"

cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/upmix71_core.wasm "$OUT/upmix71.wasm"

RUSTFLAGS="--cfg upmix512 --check-cfg cfg(upmix512) -C target-feature=+simd128" \
  cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/upmix71_core.wasm "$OUT/upmix71-512.wasm"

rm -f "$OUT/upmix71-simd.wasm"
{
  echo "upmix71 WASM cores (experimental virtual-7.1 upmix + binaural fold, ABI 4)"
  echo "source: native/upmix71/ (Rust, no_std, wasm32-unknown-unknown)"
  echo "variants: upmix71.wasm (PART=128 scalar), upmix71-512.wasm (PART=512 +simd128)"
  echo "rustc: $(rustc --version)"
  echo "built: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$OUT/VERSION.txt"
( cd "$OUT" && shasum -a 256 upmix71.wasm upmix71-512.wasm > SHA256SUMS.txt )
echo "built: $OUT/upmix71.wasm + $OUT/upmix71-512.wasm"
ls -l "$OUT"
